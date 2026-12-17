/**
 * /api/analyze-drawing ported from the AI Studio Express server (worker-safe, no express).
 */
import { runGeminiWithFallback } from './gemini';

const Type: Record<string, string> = { STRING:'STRING', NUMBER:'NUMBER', INTEGER:'INTEGER', BOOLEAN:'BOOLEAN', ARRAY:'ARRAY', OBJECT:'OBJECT' };
const ThinkingLevel = { LOW: 'LOW' };

function reply(status: number, payload: any) { return { status, payload }; }

function parseImageDataUrl(rawImage: string): { mimeType: string; cleanBase64: string } | { error: string } {
  let mimeType = 'image/png';
  let cleanBase64 = rawImage.trim();
  const dataUrlMatch = cleanBase64.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
  if (dataUrlMatch) {
    mimeType = dataUrlMatch[1];
    cleanBase64 = dataUrlMatch[2];
  } else if (cleanBase64.startsWith('data:')) {
    return { error: 'Unsupported image format. Please upload a PNG, JPG, or rendered PDF page.' };
  }
  if (!cleanBase64) {
    return { error: 'Uploaded drawing image data is empty.' };
  }
  return { mimeType, cleanBase64 };
}


// The project legend: switches and dimmers are controls, sockets are load points.
const VALID_CATEGORIES = new Set([
  'light_switch',
  'dimmer',
  'double_dimmer',
  'shutter',
  'ac',
  'gateway',
  'light_socket',
  'floor_light_socket',
  'unknown',
] as const);
type RawCategory =
  | 'light_switch'
  | 'dimmer'
  | 'double_dimmer'
  | 'shutter'
  | 'ac'
  | 'gateway'
  | 'light_socket'
  | 'floor_light_socket'
  | 'unknown';

export type RawWay = 'oneWay' | 'twoWay';

interface AnalyzedDetection {
  category: RawCategory;
  gangCount: number | null;
  strokeCount: number | null;
  way: RawWay | null;
  label: string;
  roomGuess: string;
  xPercent: number | null;
  yPercent: number | null;
  needsReview: boolean;
  notes?: string;
}

interface AnalyzedBuilding {
  wallThicknessNote: string;
  dimensions: string[];
}

function stripJsonFences(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('```')) {
    return trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  }
  return trimmed;
}

const PREFERRED_MODEL_ORDER = [
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
] as const;

// The fallback model can take close to a minute on a full sheet (measured 56 s on a 1280x913
// plan), so the worker's own deadline sits above that. Below 60 s the request was being killed
// mid-answer, which is what the client saw as a minute-long hang with a small error body.
const HARD_TIMEOUT_MS = 100_000;
const PER_ATTEMPT_TIMEOUT_MS = 20_000;
const RETRY_PAUSE_MS = 3_000;
const BUSY_ERROR_MESSAGE =
  'Both Gemini models (gemini-4-hydrogen and gemini-3.5-flash-lite) failed right now, please try again in a minute';
const TIMEOUT_ERROR_MESSAGE = 'Analysis timed out, please try again';

let resolvedModelChain: string[] = [...PREFERRED_MODEL_ORDER];
let listedAvailableModels = new Set<string>();
let modelChainVerified = false;
let verifyInFlight: Promise<void> | null = null;

function parseUpstreamErrorInfo(error: any): { code?: number; statusText?: string; message: string } {
  const numericStatus = Number(error?.status || error?.code);
  const rawMsg = typeof error?.message === 'string' ? error.message.trim() : '';

  if (rawMsg.startsWith('{')) {
    try {
      const parsed = JSON.parse(rawMsg);
      const nested = parsed?.error && typeof parsed.error === 'object' ? parsed.error : parsed;
      const nestedCode = Number(nested?.code || numericStatus);
      const nestedStatus = typeof nested?.status === 'string' ? nested.status : undefined;
      const nestedMessage = typeof nested?.message === 'string' ? nested.message.trim() : '';
      return {
        code: Number.isFinite(nestedCode) ? nestedCode : undefined,
        statusText: nestedStatus,
        message: nestedMessage || 'Failed to analyze drawing.',
      };
    } catch {
      // Ignore parse failure and fall back to raw message handling
    }
  }

  return {
    code: Number.isFinite(numericStatus) ? numericStatus : undefined,
    message: rawMsg || 'Failed to analyze drawing.',
  };
}

function isBusyOrQuotaError(error: any): boolean {
  const info = parseUpstreamErrorInfo(error);
  if (info.code === 503 || info.code === 429) return true;
  if (info.statusText === 'UNAVAILABLE' || info.statusText === 'RESOURCE_EXHAUSTED') return true;
  return /\b503\b|UNAVAILABLE|\b429\b|RESOURCE_EXHAUSTED|high demand|overloaded/i.test(
    `${info.message} ${String(error?.message || '')}`
  );
}

function isNotFoundError(error: any): boolean {
  const info = parseUpstreamErrorInfo(error);
  return info.code === 404 || info.statusText === 'NOT_FOUND' || /not found|no longer available/i.test(info.message);
}

function isAttemptTimeoutOrTransportError(error: any): boolean {
  if (error?.message === 'ATTEMPT_TIMEOUT' || error?.name === 'AbortError') return true;
  const msg = String(error?.message || '');
  return /GOAWAY|too_many_pings|ECONNRESET|ETIMEDOUT|socket hang up|network/i.test(msg);
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('HARD_TIMEOUT_60S'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('HARD_TIMEOUT_60S'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isCompatibleCategoryForMerge(a: RawCategory, b: RawCategory): boolean {
  if (a === b) return true;
  if (
    (a === 'light_switch' || a === 'unknown') &&
    (b === 'light_switch' || b === 'unknown')
  ) {
    return true;
  }
  return false;
}

function getDetectionStrokeRank(d: AnalyzedDetection): number {
  if (typeof d.strokeCount === 'number' && Number.isFinite(d.strokeCount) && d.strokeCount > 0) {
    return d.strokeCount;
  }
  if (typeof d.gangCount === 'number' && Number.isFinite(d.gangCount) && d.gangCount > 0) {
    return d.gangCount;
  }
  return -1;
}

function hasUsablePosition(d: AnalyzedDetection): boolean {
  return (
    typeof d.xPercent === 'number' &&
    Number.isFinite(d.xPercent) &&
    typeof d.yPercent === 'number' &&
    Number.isFinite(d.yPercent) &&
    !(d.xPercent === 0 && d.yPercent === 0)
  );
}

function isBetterAnalyzedDetection(candidate: AnalyzedDetection, existing: AnalyzedDetection): boolean {
  const candHasPos = hasUsablePosition(candidate);
  const existHasPos = hasUsablePosition(existing);
  if (candHasPos !== existHasPos) {
    return candHasPos;
  }

  const candStrokes = getDetectionStrokeRank(candidate);
  const existStrokes = getDetectionStrokeRank(existing);
  // Keep the reading with the highest strokeCount and sum nothing
  if (candStrokes !== existStrokes) {
    return candStrokes > existStrokes;
  }

  const tieScore = (d: AnalyzedDetection) =>
    (d.category === 'light_switch' ? 4 : 0) +
    (d.way ? 2 : 0) +
    (!d.needsReview ? 2 : 0) +
    (d.notes && d.notes.trim() ? 1 : 0) +
    (d.roomGuess && d.roomGuess !== 'Unknown Room' ? 1 : 0);

  return tieScore(candidate) > tieScore(existing);
}

function mergeSheetDetections(detections: AnalyzedDetection[]): AnalyzedDetection[] {
  const merged: AnalyzedDetection[] = [];

  for (const candidate of detections) {
    const hasCandCoords =
      typeof candidate.xPercent === 'number' &&
      Number.isFinite(candidate.xPercent) &&
      typeof candidate.yPercent === 'number' &&
      Number.isFinite(candidate.yPercent);

    let duplicateIndex = -1;
    if (hasCandCoords) {
      for (let i = 0; i < merged.length; i++) {
        const existing = merged[i];
        if (!isCompatibleCategoryForMerge(existing.category, candidate.category)) continue;
        if (
          typeof existing.xPercent !== 'number' ||
          !Number.isFinite(existing.xPercent) ||
          typeof existing.yPercent !== 'number' ||
          !Number.isFinite(existing.yPercent)
        ) {
          continue;
        }
        const dist = Math.hypot(
          existing.xPercent - candidate.xPercent!,
          existing.yPercent - candidate.yPercent!
        );
        if (dist <= 3) {
          duplicateIndex = i;
          break;
        }
      }
    }

    if (duplicateIndex === -1) {
      merged.push(candidate);
    } else if (isBetterAnalyzedDetection(candidate, merged[duplicateIndex])) {
      merged[duplicateIndex] = candidate;
    }
  }

  return merged;
}

// POST /api/analyze-drawing
// Supports mode: 'legend' (Call 1: sheet legend + sheetType) | 'quadrant' (Calls 2-5: 2x upscaled full-res quadrant with strokeCount, gangCount, way, and note) | 'full' (single-sheet fallback)
export async function handleAnalyzeDrawing(body: any, apiKey: string): Promise<{ status: number; payload: any }> {
  const requestStartedAt = Date.now();
  const hardDeadline = requestStartedAt + HARD_TIMEOUT_MS;
  const hardAbortController = new AbortController();
  let hardTimeoutHandle: NodeJS.Timeout | null = setTimeout(() => {
    hardAbortController.abort();
  }, HARD_TIMEOUT_MS);

  try {
    const {
      imageBase64,
      pageNumber = 1,
      fileName = 'Drawing',
      quadrantHint = '',
      legendContext = '',
      mode = 'full',
      legendImageBase64 = '',
      inkCells = [],
      originX = 0,
      originY = 0,
      quadrantWidth = 100,
      quadrantHeight = 100,
    } = body ?? {};

    if (mode !== 'combs' && (!imageBase64 || typeof imageBase64 !== 'string')) {
      return reply(400, {
        success: false,
        error: 'Drawing image data is required for analysis.',
      });
    }

    if (!apiKey) {
      return reply(503, {
        success: false,
        error: 'GEMINI_API_KEY is not configured on this Worker. Add it as a Worker secret.',
      });
    }

    // MODE COMB — the gang count.
    //
    // The sheet is sent to the model shrunk to a couple of thousand pixels, where the three ticks
    // of a 3-gang switch are two or three pixels apart and the model answers 1. This mode takes
    // numbered close-ups cut from the drawing at its own resolution (one per mark) and asks only
    // one question about each: how many strokes the comb carries. No counting, no positions.
    if (mode === 'combs') {
      const rawCrops: any[] = Array.isArray(body?.crops) ? body.crops.slice(0, 24) : [];
      if (rawCrops.length === 0) {
        return reply(400, { success: false, error: 'No symbol close-ups were supplied.' });
      }
      const parts: any[] = [
        {
          text:
            `These ${rawCrops.length} images are numbered close-ups of switch symbols cut from one ` +
            `electrical floor plan (${fileName}, page ${Number(pageNumber) || 1}). Each close-up is ` +
            `about 260 px wide and shows one symbol.`,
        },
      ];
      rawCrops.forEach((crop: any, i: number) => {
        const parsedCrop = parseImageDataUrl(String(crop?.imageBase64 || ''));
        if ('error' in parsedCrop) return;
        parts.push({ text: `SYMBOL ${i + 1}:` });
        parts.push({ inlineData: { mimeType: parsedCrop.mimeType, data: parsedCrop.cleanBase64 } });
      });

      const combsPrompt = `For every numbered symbol above, answer how many parallel strokes (the comb) the symbol carries.

THE GLYPH
A light switch on these drawings is a circle with a comb of short parallel strokes standing on a short stem. The number of strokes IS the gang count: one stroke is a 1-gang switch, three strokes is a 3-gang switch. A dimmer is a circle inside a circle and has no comb.

RULES
- Count the strokes only. Do not count the stem, the circle, the wire, a wall, hatching or text.
- Answer null when the close-up does not clearly show the strokes. Never answer 1 just because you see one stroke or cannot tell them apart: a wrong 1 turns a 3-gang switch into a 1-gang switch and the whole gang total comes out a third of the truth.
- filled: true when the circle is solid, false when it is hollow, null when there is no clear circle.
- One entry per numbered symbol, index = its number above. Never skip one and never invent one.

Return JSON ONLY matching the schema.`;

      const combsSchema = {
        type: Type.OBJECT,
        properties: {
          marks: {
            type: Type.ARRAY,
            description: 'One entry per numbered close-up, in order',
            items: {
              type: Type.OBJECT,
              properties: {
                index: { type: Type.INTEGER, description: 'The number printed above that close-up, starting at 1' },
                ticks: {
                  type: Type.INTEGER,
                  nullable: true,
                  description: 'Number of parallel strokes on the comb (1-4), or null when they are not clearly visible',
                },
                filled: {
                  type: Type.BOOLEAN,
                  nullable: true,
                  description: 'True when the circle is solid, false when hollow, null when there is no clear circle',
                },
              },
              required: ['index', 'ticks'],
            },
          },
        },
        required: ['marks'],
      };

      const combsCall = await runGeminiWithFallback({
        apiKey,
        contents: { parts: [...parts, { text: combsPrompt }] },
        responseSchema: combsSchema,
        passLabel: 'analyze-drawing Combs',
        contextTag: 'Symbol Combs',
        hardAbortController,
        hardDeadline,
        requestStartedAt,
      });

      if ('busyError' in combsCall) {
        return reply(503, { success: false, error: combsCall.busyError });
      }
      const combsText = combsCall.response.text;
      if (!combsText || !String(combsText).trim()) {
        return reply(502, { success: false, error: 'The AI model returned an empty answer for the close-ups.' });
      }
      let parsedCombs: any;
      try {
        parsedCombs = JSON.parse(stripJsonFences(String(combsText)));
      } catch {
        return reply(502, { success: false, error: 'The AI model returned invalid JSON for the close-ups.' });
      }
      const combs = (Array.isArray(parsedCombs?.marks) ? parsedCombs.marks : [])
        .map((item: any) => {
          const index = Number(item?.index);
          const ticksRaw = typeof item?.ticks === 'number' && Number.isFinite(item.ticks) ? Math.round(item.ticks) : null;
          return {
            index: Number.isFinite(index) ? index : null,
            ticks: ticksRaw !== null && ticksRaw >= 1 && ticksRaw <= 4 ? ticksRaw : null,
            filled: typeof item?.filled === 'boolean' ? item.filled : null,
          };
        })
        .filter((item: any) => item.index !== null);

      return reply(200, {
        success: true,
        model: combsCall.answeredModel,
        combs,
        drawingNotes: `Read the comb on ${combs.length} close-up(s) at full resolution.`,
      });
    }

    const parsedImage = parseImageDataUrl(imageBase64);
    if ('error' in parsedImage) {
      return reply(400, {
        success: false,
        error: parsedImage.error,
      });
    }

    const { mimeType, cleanBase64 } = parsedImage;
    const analysisMode = mode === 'legend' || mode === 'quadrant' ? mode : 'full';

    // MODE 0: MARKS — the counting path for images.
    //
    // The model does not count and does not guess pixels. It names the numbered grid cell each
    // symbol sits in, we turn cells into positions, the browser draws the marks on the drawing
    // and the count is simply the number of marks the user kept. One request per page.
    if (mode === 'marks') {
      const gridIn = body?.grid && typeof body.grid === 'object' ? body.grid : {};
      const cols = Math.min(24, Math.max(2, Math.round(Number(gridIn.cols) || 12)));
      const rows = Math.min(24, Math.max(2, Math.round(Number(gridIn.rows) || 9)));
      const lastColumn = String.fromCharCode(65 + cols - 1);

      const requestedCells: string[] = Array.isArray(inkCells)
        ? inkCells.map((c: any) => String(c).trim().toUpperCase()).filter((c: string) => /^[A-Z]\d{1,2}$/.test(c))
        : [];
      const inkCellList = requestedCells.length > 0 ? requestedCells.join(', ') : '(no cell list was supplied: decide every cell of the grid)';

      const marksPrompt = `You are an expert electrical CAD engineer reading a floor plan (${fileName}, page ${Number(pageNumber) || 1}).

THE NUMBERED GRID
This image has a grid drawn on it: ${cols} columns lettered A..${lastColumn} from left to right, and ${rows} rows numbered 1..${rows} from top to bottom. Every cell carries its own label in its top-left corner (for example D4).

YOUR TASK
Find every switch and control symbol on the sheet and report WHERE each one is. One entry per symbol. Do not count anything, do not total anything, do not write notes, and do not estimate pixel positions: the cell id is the only position you report. Work through the sheet systematically, cell by cell, so nothing is missed.

THE PROJECT SYMBOL LEGEND
- Circle with 1, 2 or 3 short parallel strokes (ticks) on a stem = a light switch. The number of ticks IS the gang count.
- Hollow/white circle = one-way. Solid filled circle = two-way. Same tick rule.
- A circle drawn inside a circle = dimmer.
- Two circles side by side = double dimmer.
- A triangle = light socket (a load point, still report it).
- A triangle inside a square = floor light socket (a load point, still report it).
- Shutter/blind/curtain SWITCH (a switch that controls a shutter): category "shutter". It is its own category and never a lighting switch, and it carries no gang count.
- A window, a roller-shutter box or a wall element drawn as double lines or a boxed opening is NOT a switch and must not be reported. If the sheet shows shutters that way, say so in unreadable[] as "shutters are drawn as window elements".
- AC thermostat or gateway/hub: only when the symbol is explicit or labelled.

FOR EACH SYMBOL RETURN
- cell: the grid cell that contains it, letter and number (for example "D4"). Required.
- category: light_switch, dimmer, double_dimmer, light_socket, floor_light_socket, shutter, ac, gateway, or unknown.
- ticks: how many parallel strokes the symbol shows (1 to 4), or null when there are none or you cannot tell. Shutters, AC and gateways have no ticks. The strokes are only a few pixels long on a scanned sheet: when you cannot see them clearly, answer null, and never answer 1 just because you see a single stroke or cannot count them. A wrong 1 turns a 3-gang switch into a 1-gang switch and the gang total comes out a third of the truth.
- filled: true when the circle is solid, false when it is hollow, null when the symbol has no circle.
- room: the room name printed on the sheet for that cell (for example "Master Bedroom"), copied as written. Use "Unassigned" when the sheet does not name the room around that cell. Never invent a room name.

HOW MANY TO EXPECT
A full floor plan of a flat or a villa floor carries roughly 20 to 40 switch and control symbols on the sheet. A sheet of that kind that comes back with fewer than fifteen entries has not been swept properly: go over the grid a second time, row by row, and report the symbols you skipped.

RULES THAT MATTER
- One entry per symbol, even when several symbols share one cell. Repeat the same cell id as many times as there are symbols in it.
- NEVER report building elements as devices: windows (a double line or a boxed opening in a wall), doors and their swing arcs, curtains or drapes, wall lights (a half circle with two short lines), kitchen hobs and burners, sinks, furniture, dimension marks, text and hatching.
- The only shutter that counts is the electric blind / roller-shutter SYMBOL (its own glyph on the sheet), category "shutter". A window or a curtain drawn as a building element is not a device and must not appear in the answer at all.
- If you can see a switch-like symbol but cannot classify it, report it as "unknown" with its cell rather than dropping it.
- An empty list is a valid answer when the sheet has no switch symbols. Never invent a cell that holds no symbol.
- Report every symbol once, in the single cell that holds it.
- COMMIT TO ONE CATEGORY. Match the glyph to one row of the legend image beside the drawing. If it does not match a row clearly, answer category "unknown" and hasDevice true; never guess between two categories.
- A dimmer is a circle drawn inside a circle with a CLEAR centre. A solid dot inside a circle is a switch, not a dimmer. Two separate circles side by side are a double dimmer; a single circle with a dot is not.

Return JSON ONLY matching the schema.`;

      const marksSchema = {
        type: Type.OBJECT,
        properties: {
          marks: {
            type: Type.ARRAY,
            description: 'One entry per listed cell, in the order the cells were listed',
            items: {
              type: Type.OBJECT,
              properties: {
                cell: {
                  type: Type.STRING,
                  description: `Grid cell id, letter A-${lastColumn} then row 1-${rows}, e.g. D4`,
                },
                hasDevice: {
                  type: Type.BOOLEAN,
                  description: 'True only when this cell holds a device symbol; false for walls, furniture, text or hatching',
                },
                category: {
                  type: Type.STRING,
                  enum: [
                    'light_switch',
                    'dimmer',
                    'double_dimmer',
                    'shutter',
                    'ac',
                    'gateway',
                    'light_socket',
                    'floor_light_socket',
                    'unknown',
                  ],
                },
                ticks: {
                  type: Type.INTEGER,
                  nullable: true,
                  description: 'Number of parallel strokes on the symbol (1 to 4), or null',
                },
                filled: {
                  type: Type.BOOLEAN,
                  nullable: true,
                  description: 'True when the circle is solid, false when hollow, null when there is no circle',
                },
                room: {
                  type: Type.STRING,
                  description: 'Room name printed on the sheet around that cell, or "Unassigned"',
                },
              },
              required: ['cell', 'hasDevice'],
            },
          },
          unreadable: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: 'Areas of the sheet that could not be read, or empty',
          },
        },
        required: ['marks'],
      };

      // The legend travels with the drawing in the same request: the model sees the actual glyph
      // shapes, not only the written rules, and it is still one request.
      const legendPart = (() => {
        if (typeof legendImageBase64 !== 'string' || legendImageBase64.length < 100) return null;
        const parsedLegend = parseImageDataUrl(legendImageBase64);
        if ('error' in parsedLegend) return null;
        return { mimeType: parsedLegend.mimeType, data: parsedLegend.cleanBase64 };
      })();

      const marksCall = await runGeminiWithFallback({
        apiKey,
        contents: {
          parts: [
            ...(legendPart
              ? [
                  {
                    text:
                      'FIRST IMAGE: the symbol legend for this office. Read the glyph shapes in it. ' +
                      'SECOND IMAGE: the drawing to analyse, which has the numbered grid on it.',
                  },
                  { inlineData: { mimeType: legendPart.mimeType, data: legendPart.data } },
                ]
              : []),
            { text: 'THE DRAWING:' },
            { inlineData: { mimeType, data: cleanBase64 } },
            { text: marksPrompt },
          ],
        },
        responseSchema: marksSchema,
        passLabel: 'analyze-drawing Marks',
        contextTag: 'Sheet Marks',
        hardAbortController,
        hardDeadline,
        requestStartedAt,
      });

      if ('busyError' in marksCall) {
        return reply(503, { success: false, error: marksCall.busyError });
      }

      const marksText = marksCall.response.text;
      if (!marksText || typeof marksText !== 'string' || !marksText.trim()) {
        return reply(502, {
          success: false,
          error: 'The AI model returned an empty answer instead of symbol positions.',
        });
      }

      let parsedMarks: any;
      try {
        parsedMarks = JSON.parse(stripJsonFences(marksText));
      } catch {
        return reply(502, {
          success: false,
          error: 'The AI model returned invalid JSON instead of symbol positions.',
        });
      }

      const rawMarks: any[] = Array.isArray(parsedMarks?.marks) ? parsedMarks.marks : [];
      const cellW = 100 / cols;
      const cellH = 100 / rows;
      const perCellCount = new Map<string, number>();
      const unplaced: string[] = [];
      const marks: AnalyzedDetection[] = [];

      for (const raw of rawMarks) {
        if (raw?.hasDevice === false) continue;
        const cellRaw = String(raw?.cell ?? '').trim().toUpperCase();
        const match = cellRaw.match(/^([A-Z])\s*-?\s*(\d{1,2})$/);
        const col = match ? match[1].charCodeAt(0) - 65 : -1;
        const row = match ? Number(match[2]) - 1 : -1;
        if (!match || col < 0 || col >= cols || row < 0 || row >= rows) {
          unplaced.push(`a symbol reported in an unknown cell "${cellRaw || 'blank'}"`);
          continue;
        }

        const rawCat = String(raw?.category || 'unknown').toLowerCase();
        const category: RawCategory = VALID_CATEGORIES.has(rawCat as RawCategory)
          ? (rawCat as RawCategory)
          : 'unknown';

        const rawTicks =
          typeof raw?.ticks === 'number' && Number.isFinite(raw.ticks) ? Math.round(raw.ticks) : null;
        const ticks = rawTicks !== null && rawTicks >= 1 && rawTicks <= 4 ? rawTicks : null;
        const filled = typeof raw?.filled === 'boolean' ? raw.filled : null;

        const isSwitchLike = category === 'light_switch';
        const gangCount = isSwitchLike ? ticks : null;
        const way: RawWay | null = isSwitchLike
          ? filled === null
            ? null
            : filled
            ? 'twoWay'
            : 'oneWay'
          : null;

        // Several symbols can share a cell: spread them a little inside it so each mark stays
        // clickable, in a fixed pattern so the same answer always draws the same picture.
        const key = `${col}:${row}`;
        const slot = perCellCount.get(key) ?? 0;
        perCellCount.set(key, slot + 1);
        const offsets = [
          [0, 0],
          [-0.24, 0],
          [0.24, 0],
          [0, -0.24],
          [0, 0.24],
          [-0.24, -0.24],
          [0.24, 0.24],
          [0.24, -0.24],
          [-0.24, 0.24],
        ];
        const [ox, oy] = offsets[slot % offsets.length];
        const xPercent = Number(
          Math.min(99, Math.max(1, (col + 0.5) * cellW + ox * cellW)).toFixed(2)
        );
        const yPercent = Number(
          Math.min(99, Math.max(1, (row + 0.5) * cellH + oy * cellH)).toFixed(2)
        );

        const label =
          category === 'light_switch'
            ? `${gangCount ?? '?'}-gang${way === 'twoWay' ? ' two-way' : way === 'oneWay' ? ' one-way' : ''} switch`
            : category.replace(/_/g, ' ');

        marks.push({
          category,
          gangCount,
          strokeCount: ticks,
          way,
          label,
          roomGuess: (() => {
            const roomRaw: string = typeof (raw as any)?.room === 'string' ? String((raw as any).room).trim() : '';
            return roomRaw.length > 0 && roomRaw.length <= 40 ? roomRaw : 'Unassigned';
          })(),
          xPercent,
          yPercent,
          needsReview: ticks === null || category === 'unknown',
          notes: `Model placed this symbol in cell ${cellRaw}.`,
        });
      }

      const unreadable: string[] = Array.isArray(parsedMarks?.unreadable)
        ? parsedMarks.unreadable.map((u: any) => String(u).trim()).filter(Boolean)
        : [];
      if (unplaced.length > 0) {
        unreadable.push(`${unplaced.length} symbol(s) the model could not place on the grid`);
      }

      const summary = marks.reduce(
        (acc, m) => {
          if (m.category === 'light_switch') {
            acc.switches += 1;
            acc.gangs += m.gangCount ?? 0;
          }
          return acc;
        },
        { switches: 0, gangs: 0 }
      );

      const drawingNotes = [
        `The AI proposed ${marks.length} symbol position(s) on a ${cols}x${rows} grid; the browser ` +
          `checks each one against the drawing before it counts.`,
        unreadable.length > 0 ? `Unreadable: ${unreadable.join('; ')}` : '',
      ]
        .filter(Boolean)
        .join(' | ');

      return reply(200, {
        success: true,
        model: marksCall.answeredModel,
        detections: marks,
        building: { wallThicknessNote: 'Not stated on plan', dimensions: [] },
        unreadable,
        drawingNotes,
        detectedRooms: [],
        marksMode: true,
        grid: { cols, rows },
      });
    }

    // MODE 1: LEGEND & SHEET TYPE ONLY (Call 1 of 5)
    if (analysisMode === 'legend') {
      const legendPrompt = `You are an expert electrical and smart-home CAD engineer inspecting a full architectural floor plan sheet (${String(fileName)}, page ${Number(pageNumber) || 1}).

Your ONLY task on this call is to read the sheet's Legend block, Title block, and Building notes:
1. Identify what kind of sheet this is in sheetType (e.g., "lighting/switches", "power/outlets", "CCTV", "HVAC / AC", "low current / data", or "combined electrical").
2. Read the sheet's Legend block (if one is printed) and summarize all relevant control/switch/lighting symbols and abbreviations in legendNotes (or "" if no separate legend block is shown).
3. Record building.wallThicknessNote ("Not stated on plan" if none) and building.dimensions ([] if none).
4. List any unreadable title/legend areas in unreadable[] ([] if everything is readable).

Return JSON ONLY matching the schema.`;

      const legendSchema = {
        type: Type.OBJECT,
        properties: {
          sheetType: {
            type: Type.STRING,
            description: 'What kind of sheet this is, e.g. lighting/switches, power/outlets, CCTV, HVAC',
          },
          legendNotes: {
            type: Type.STRING,
            description: 'Summary of sheet legend block if present, or empty string',
          },
          building: {
            type: Type.OBJECT,
            properties: {
              wallThicknessNote: {
                type: Type.STRING,
                description: 'Wall thickness or construction note printed on the plan',
              },
              dimensions: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Any dimensions printed on the plan',
              },
            },
            required: ['wallThicknessNote', 'dimensions'],
          },
          unreadable: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: 'List of legend labels or notes that could not be read',
          },
        },
        required: ['sheetType', 'legendNotes', 'building', 'unreadable'],
      };

      const callResult = await runGeminiWithFallback({
        apiKey,
        contents: {
          parts: [
            { inlineData: { mimeType, data: cleanBase64 } },
            { text: legendPrompt },
          ],
        },
        responseSchema: legendSchema,
        passLabel: 'analyze-drawing Legend',
        contextTag: 'Sheet Legend',
        hardAbortController,
        hardDeadline,
        requestStartedAt,
      });

      if ('busyError' in callResult) {
        return reply(503, {
          success: false,
          error: callResult.busyError,
        });
      }

      const { response, answeredModel } = callResult;
      const rawText = response.text;
      if (!rawText || typeof rawText !== 'string' || !rawText.trim()) {
        return reply(502, {
          success: false,
          error: 'The AI model returned an empty response while reading the sheet legend.',
        });
      }

      let parsedLegend: any;
      try {
        parsedLegend = JSON.parse(stripJsonFences(rawText));
      } catch {
        return reply(502, {
          success: false,
          error: 'The AI model returned invalid JSON while reading the sheet legend.',
        });
      }

      const rawBuilding =
        parsedLegend?.building && typeof parsedLegend.building === 'object' ? parsedLegend.building : {};
      const building: AnalyzedBuilding = {
        wallThicknessNote:
          typeof rawBuilding.wallThicknessNote === 'string' && rawBuilding.wallThicknessNote.trim()
            ? rawBuilding.wallThicknessNote.trim()
            : 'Not stated on plan',
        dimensions: Array.isArray(rawBuilding.dimensions)
          ? rawBuilding.dimensions.map((d: any) => String(d).trim()).filter(Boolean)
          : [],
      };
      const unreadable: string[] = Array.isArray(parsedLegend?.unreadable)
        ? parsedLegend.unreadable.map((u: any) => String(u).trim()).filter(Boolean)
        : [];
      const sheetType =
        typeof parsedLegend?.sheetType === 'string' && parsedLegend.sheetType.trim()
          ? parsedLegend.sheetType.trim()
          : '';
      const legendNotes =
        typeof parsedLegend?.legendNotes === 'string' && parsedLegend.legendNotes.trim()
          ? parsedLegend.legendNotes.trim()
          : '';

      const noteParts = [
        sheetType ? `Sheet type: ${sheetType}` : '',
        legendNotes ? `Legend: ${legendNotes}` : '',
        building.wallThicknessNote && building.wallThicknessNote !== 'Not stated on plan'
          ? `Walls: ${building.wallThicknessNote}`
          : '',
        building.dimensions.length > 0 ? `Dimensions: ${building.dimensions.join(', ')}` : '',
        unreadable.length > 0 ? `Unreadable: ${unreadable.join('; ')}` : '',
      ].filter(Boolean);
      const drawingNotes = noteParts.join(' | ') || 'No additional plan notes printed.';

      return reply(200, {
        success: true,
        model: answeredModel,
        detections: [],
        building,
        unreadable,
        drawingNotes,
        detectedRooms: [],
      });
    }

    // Validated quadrant bounds in full-sheet percentages (0-100).
    // Computed ONCE here on the server:
    // sheetX = originX + xPercent * quadrantWidth / 100
    // sheetY = originY + yPercent * quadrantHeight / 100
    const quadOriginX = Number.isFinite(Number(originX)) ? Number(originX) : 0;
    const quadOriginY = Number.isFinite(Number(originY)) ? Number(originY) : 0;
    const quadW =
      Number.isFinite(Number(quadrantWidth)) && Number(quadrantWidth) > 0
        ? Number(quadrantWidth)
        : 100;
    const quadH =
      Number.isFinite(Number(quadrantHeight)) && Number(quadrantHeight) > 0
        ? Number(quadrantHeight)
        : 100;

    // MODE 2: QUADRANT (2x upscaled full-res) OR FULL SINGLE-SHEET CALL
    const extraContextLines = [
      typeof quadrantHint === 'string' && quadrantHint.trim()
        ? `VIEWPORT: You are inspecting a 2x upscaled full-resolution crop: ${quadrantHint.trim()}.`
        : '',
      typeof legendContext === 'string' && legendContext.trim()
        ? `SHEET LEGEND & TYPE CONTEXT: ${legendContext.trim()}`
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    const promptText = `You are an expert electrical and smart-home CAD engineer inspecting an architectural electrical floor plan (${String(fileName)}, page ${Number(pageNumber) || 1}).
${extraContextLines ? `\n${extraContextLines}\n` : ''}
Strict instructions:
1. USE SHEET LEGEND & SCAN EVERY DOORWAY:
   - Use the sheet legend context above (and any legend visible in THIS image) to interpret every symbol.
   - IMPORTANT: Wall light switch symbols are often NOT listed in the sheet's legend block. Even if the legend does NOT list switches, scan EVERY doorway, door swing, entrance, corridor, bathroom, and room wall in THIS image from top-left to bottom-right.

2. THE PROJECT SYMBOL LEGEND — read every symbol against this table exactly:
   - LIGHT SOCKET: a triangle. FLOOR LIGHT SOCKET: a triangle inside a square.
     These are LOAD POINTS, not switches. Report them as category "light_socket" or
     "floor_light_socket" with gangCount: null, strokeCount: null, way: null. NEVER add them to a
     switch gang count.
   - SINGLE / DOUBLE / TRIPLE GANG SWITCH: an OPEN (hollow/white) circle with a stem that ends in
     1, 2 or 3 short parallel ticks.
       * gangCount = strokeCount = the number of ticks (1, 2 or 3).
       * way = "oneWay" because the circle is open.
   - SINGLE / DOUBLE / TRIPLE TWO WAY SWITCH: the same symbol with a FILLED (solid black/dark)
     circle.
       * gangCount = strokeCount = the number of ticks (1, 2 or 3).
       * way = "twoWay" because the circle is filled. The fill is the only difference, so look at
         the inside of the circle carefully.
   - DIMMER: a circle inside a circle (concentric rings), no stem.
       * category "dimmer", gangCount: null, strokeCount: null, way: null.
   - DOUBLE DIMMER: two circles side by side, no stem.
       * category "double_dimmer", gangCount: null, strokeCount: null, way: null.
   - If a circle-and-stem symbol is visible but the tick count cannot be read, still report it as
     "light_switch" with strokeCount: null, gangCount: null, needsReview: true.
   - NEVER count ceiling lights, downlights, wall sconces, power sockets or anything else as a
     switch. Only the symbols in this legend are reported.

3. OTHER CONTROL DEVICES:
   - Shutter switches are NOT in the standard legend. Only report category "shutter" when an explicit shutter/blind/curtain switch symbol (from the sheet legend or clearly labeled) is clearly present.
   - Find EVERY AC thermostat or climate controller (AC, FCU, HVAC, thermostat) -> category "ac".
   - Find ANY gateway or smart-home hub symbol -> category "gateway".
   - For non-switch devices (shutter, ac, gateway, unknown), set gangCount: null, strokeCount: null, way: null, and write a short one-sentence note describing the symbol.

4. CENTRE COORDINATES AS A PERCENTAGE OF THIS IMAGE (WORKED EXAMPLE):
   - Return xPercent and yPercent for the CENTRE of each visible symbol as a percentage of THIS image you were just given (0 to 100 from the left edge and 0 to 100 from the top edge of THIS image).
   - 0,0 is NEVER a valid answer for a symbol that is visible. Do not return 0,0 or 100,100.
   - Example: if the symbol centre is 40 percent from the left edge and 25 percent from the top edge of THIS image, return xPercent 40 and yPercent 25. A symbol near the top-left corner of the drawing would be about 2,2, never 0,0.
   - Symbols in different positions MUST have distinct coordinates matching where each symbol centre actually sits in THIS image.
   - Return null for both xPercent and yPercent ONLY if a symbol truly has no usable position.

Return JSON ONLY matching the schema.`;

    const contents = {
      parts: [
        {
          inlineData: {
            mimeType,
            data: cleanBase64,
          },
        },
        {
          text: promptText,
        },
      ],
    };

    const responseSchema = {
      type: Type.OBJECT,
      properties: {
        sheetType: {
          type: Type.STRING,
          description: 'What kind of sheet this is, e.g. lighting/switches, power/outlets, CCTV, HVAC',
        },
        legendNotes: {
          type: Type.STRING,
          description: 'Summary of sheet legend block if visible, or empty string',
        },
        detections: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              category: {
                type: Type.STRING,
                enum: [
                  'light_switch',
                  'dimmer',
                  'double_dimmer',
                  'shutter',
                  'ac',
                  'gateway',
                  'light_socket',
                  'floor_light_socket',
                  'unknown',
                ],
                description:
                  'light_switch = open or filled circle with 1-3 ticks; dimmer = circle inside a circle; double_dimmer = two circles side by side; light_socket = triangle; floor_light_socket = triangle inside a square; shutter/ac/gateway as labelled; unknown',
              },
              gangCount: {
                type: Type.INTEGER,
                nullable: true,
                description: '1 to 4 equal to strokeCount when legible, otherwise null',
              },
              strokeCount: {
                type: Type.INTEGER,
                nullable: true,
                description: 'Number of short parallel strokes ending each stem (1 to 4), or null if unclear',
              },
              way: {
                type: Type.STRING,
                enum: ['oneWay', 'twoWay'],
                nullable: true,
                description: 'oneWay for hollow/white circle, twoWay for filled solid circle, null if unclear or non-switch',
              },
              note: {
                type: Type.STRING,
                description: 'One concise sentence describing the strokes, stems, and hollow/filled circle observed on this symbol',
              },
              label: {
                type: Type.STRING,
                description: 'Short label describing the detected symbol',
              },
              roomGuess: {
                type: Type.STRING,
                description: 'Room name shown on the plan or Unknown Room',
              },
              xPercent: {
                type: Type.NUMBER,
                nullable: true,
                description: 'Centre horizontal position as percentage (0 to 100) from the left edge of THIS image (never 0,0 for a visible symbol), or null if unplaceable',
              },
              yPercent: {
                type: Type.NUMBER,
                nullable: true,
                description: 'Centre vertical position as percentage (0 to 100) from the top edge of THIS image (never 0,0 for a visible symbol), or null if unplaceable',
              },
              needsReview: {
                type: Type.BOOLEAN,
                description: 'True when the symbol or stroke count is unclear',
              },
            },
            required: [
              'category',
              'gangCount',
              'strokeCount',
              'way',
              'note',
              'label',
              'roomGuess',
              'xPercent',
              'yPercent',
              'needsReview',
            ],
          },
        },
        building: {
          type: Type.OBJECT,
          properties: {
            wallThicknessNote: {
              type: Type.STRING,
              description: 'Wall thickness or construction note printed on the plan',
            },
            dimensions: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description: 'Any dimensions printed on the plan',
            },
          },
          required: ['wallThicknessNote', 'dimensions'],
        },
        unreadable: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'List of labels, symbols, or areas that could not be read',
        },
      },
      required: ['sheetType', 'legendNotes', 'detections', 'building', 'unreadable'],
    };

    const passTag =
      typeof quadrantHint === 'string' && quadrantHint.trim() ? quadrantHint.trim() : 'Full Sheet';

    const callResult = await runGeminiWithFallback({
      apiKey,
      contents,
      responseSchema,
      passLabel: analysisMode === 'quadrant' ? 'analyze-drawing Quadrant' : 'analyze-drawing Full',
      contextTag: passTag,
      hardAbortController,
      hardDeadline,
      requestStartedAt,
    });

    if ('busyError' in callResult) {
      return reply(503, {
        success: false,
        error: callResult.busyError,
      });
    }

    const { response, answeredModel } = callResult;
    const rawText = response.text;
    if (!rawText || typeof rawText !== 'string' || !rawText.trim()) {
      return reply(502, {
        success: false,
        error: 'The AI model returned an empty response instead of drawing JSON.',
      });
    }

    let parsedData: any;
    try {
      parsedData = JSON.parse(stripJsonFences(rawText));
    } catch {
      return reply(502, {
        success: false,
        error: 'The AI model returned invalid JSON that could not be parsed. Please try again.',
      });
    }

    if (!parsedData || typeof parsedData !== 'object' || !Array.isArray(parsedData.detections)) {
      return reply(502, {
        success: false,
        error: 'The AI response JSON was missing the required detections array.',
      });
    }

    const modelObjects = parsedData.detections.filter(
      (item: any) => item && typeof item === 'object'
    );

    const rawCoordinateList = modelObjects.map((item: any, index: number) => ({
      index,
      category: item.category ?? null,
      label: item.label ?? null,
      strokeCount: item.strokeCount ?? null,
      gangCount: item.gangCount ?? null,
      way: item.way ?? null,
      xPercent: item.xPercent ?? null,
      yPercent: item.yPercent ?? null,
      needsReview: Boolean(item.needsReview),
    }));
    console.log(
      `[analyze-drawing][${passTag}] Raw model detections:`,
      JSON.stringify(rawCoordinateList)
    );

    const rawDetections: AnalyzedDetection[] = modelObjects.map((item: any) => {
      const rawCat = String(item.category || 'unknown').toLowerCase() as RawCategory;
      const category: RawCategory = VALID_CATEGORIES.has(rawCat) ? rawCat : 'unknown';

      let gangCount: number | null = null;
      let strokeCount: number | null = null;
      let unclearGang = false;
      let way: RawWay | null = null;

      if (category === 'light_switch') {
        const rawStrokeNum =
          typeof item.strokeCount === 'number' && Number.isFinite(item.strokeCount)
            ? Math.round(item.strokeCount)
            : null;
        const rawGangNum =
          typeof item.gangCount === 'number' && Number.isFinite(item.gangCount)
            ? Math.round(item.gangCount)
            : null;

        const effectiveCount =
          rawStrokeNum !== null && rawStrokeNum >= 1 && rawStrokeNum <= 4
            ? rawStrokeNum
            : rawGangNum !== null && rawGangNum >= 1 && rawGangNum <= 4
            ? rawGangNum
            : null;

        if (effectiveCount !== null) {
          gangCount = effectiveCount;
          strokeCount =
            rawStrokeNum !== null && rawStrokeNum >= 1 && rawStrokeNum <= 4
              ? rawStrokeNum
              : effectiveCount;
        } else {
          unclearGang = true;
        }

        const rawWay = typeof item.way === 'string' ? item.way.trim() : '';
        if (rawWay === 'oneWay' || rawWay === '1way' || rawWay === '1-way' || rawWay === '1W') {
          way = 'oneWay';
        } else if (rawWay === 'twoWay' || rawWay === '2way' || rawWay === '2-way' || rawWay === '2W') {
          way = 'twoWay';
        }
      }

      // Validate quadrant/image coordinates (treat missing, null, non-finite, 0,0, or edge/out-of-bounds <=0 / >=100 as unplaced)
      const hasRawX = item.xPercent !== null && item.xPercent !== undefined && item.xPercent !== '';
      const hasRawY = item.yPercent !== null && item.yPercent !== undefined && item.yPercent !== '';
      const rawX = hasRawX ? Number(item.xPercent) : NaN;
      const rawY = hasRawY ? Number(item.yPercent) : NaN;
      const isValidRawPosition =
        Number.isFinite(rawX) &&
        Number.isFinite(rawY) &&
        !(rawX === 0 && rawY === 0) &&
        rawX > 0 &&
        rawX < 100 &&
        rawY > 0 &&
        rawY < 100;

      // Single authoritative conversion to full-sheet percentages:
      // sheetX = originX + xPercent * quadrantWidth / 100
      // sheetY = originY + yPercent * quadrantHeight / 100
      let xPercent: number | null = null;
      let yPercent: number | null = null;
      if (isValidRawPosition) {
        const computedSheetX = Math.round((quadOriginX + (rawX * quadW) / 100) * 100) / 100;
        const computedSheetY = Math.round((quadOriginY + (rawY * quadH) / 100) * 100) / 100;
        if (
          Number.isFinite(computedSheetX) &&
          Number.isFinite(computedSheetY) &&
          !(computedSheetX === 0 && computedSheetY === 0) &&
          computedSheetX > 0 &&
          computedSheetX < 100 &&
          computedSheetY > 0 &&
          computedSheetY < 100
        ) {
          xPercent = computedSheetX;
          yPercent = computedSheetY;
        }
      }

      const hasUsableSheetPosition = xPercent !== null && yPercent !== null;

      const defaultLabel =
        category === 'light_switch'
          ? gangCount
            ? `${gangCount}-Gang ${way === 'twoWay' ? '2-Way ' : way === 'oneWay' ? '1-Way ' : ''}Light Switch`
            : 'Light Switch (Gang Unclear)'
          : category === 'dimmer'
          ? 'Dimmer Switch'
          : category === 'double_dimmer'
          ? 'Double Dimmer Switch'
          : category === 'shutter'
          ? 'Motorized Shutter Switch'
          : category === 'ac'
          ? 'AC Thermostat / Controller'
          : category === 'gateway'
          ? 'Smart Gateway / Hub'
          : category === 'light_socket'
          ? 'Light Socket (load point)'
          : category === 'floor_light_socket'
          ? 'Floor Light Socket (load point)'
          : 'Unidentified Control Symbol';

      const label =
        typeof item.label === 'string' && item.label.trim() ? item.label.trim() : defaultLabel;

      const roomGuess =
        typeof item.roomGuess === 'string' && item.roomGuess.trim()
          ? item.roomGuess.trim()
          : 'Unknown Room';

      const needsReview = Boolean(
        item.needsReview || category === 'unknown' || unclearGang || !hasUsableSheetPosition
      );

      const rawNote =
        typeof item.note === 'string' && item.note.trim()
          ? item.note.trim()
          : typeof item.notes === 'string' && item.notes.trim()
          ? item.notes.trim()
          : category === 'light_switch'
          ? strokeCount !== null
            ? `Observed ${way === 'twoWay' ? 'filled two-way' : way === 'oneWay' ? 'hollow one-way' : 'switch'} circle with ${strokeCount} parallel stem ${strokeCount === 1 ? 'stroke' : 'strokes'}.`
            : 'Switch circle and stem visible, but parallel stroke count could not be read clearly.'
          : `${label} located on floor plan.`;

      return {
        category,
        gangCount,
        strokeCount,
        way,
        label,
        roomGuess,
        xPercent,
        yPercent,
        needsReview,
        notes: rawNote,
      };
    });

    // If every placed detection shares the exact same coordinates, treat all as unplaced (null)
    const placedCoords = rawDetections.filter(
      d => d.xPercent !== null && d.yPercent !== null
    );
    const allShareIdenticalCoords =
      placedCoords.length >= 2 &&
      placedCoords.every(
        d => d.xPercent === placedCoords[0].xPercent && d.yPercent === placedCoords[0].yPercent
      );

    const normalizedDetections: AnalyzedDetection[] = allShareIdenticalCoords
      ? rawDetections.map(d => ({ ...d, xPercent: null, yPercent: null, needsReview: true }))
      : rawDetections;

    // 3% Euclidean duplicate merge on sheet coordinates, preferring placed + highest strokeCount
    const validatedDetections = mergeSheetDetections(normalizedDetections);

    const finalCoordinateList = validatedDetections.map((d, index) => ({
      index,
      category: d.category,
      label: d.label,
      strokeCount: d.strokeCount,
      gangCount: d.gangCount,
      way: d.way,
      xPercent: d.xPercent,
      yPercent: d.yPercent,
      needsReview: d.needsReview,
    }));
    console.log(
      `[analyze-drawing][${passTag}] Converted sheet detections:`,
      JSON.stringify(finalCoordinateList)
    );

    const rawBuilding = parsedData.building && typeof parsedData.building === 'object' ? parsedData.building : {};
    const building: AnalyzedBuilding = {
      wallThicknessNote:
        typeof rawBuilding.wallThicknessNote === 'string' && rawBuilding.wallThicknessNote.trim()
          ? rawBuilding.wallThicknessNote.trim()
          : 'Not stated on plan',
      dimensions: Array.isArray(rawBuilding.dimensions)
        ? rawBuilding.dimensions.map((d: any) => String(d).trim()).filter(Boolean)
        : [],
    };

    const unreadable: string[] = Array.isArray(parsedData.unreadable)
      ? parsedData.unreadable.map((u: any) => String(u).trim()).filter(Boolean)
      : [];

    const sheetType =
      typeof parsedData.sheetType === 'string' && parsedData.sheetType.trim()
        ? parsedData.sheetType.trim()
        : '';
    const legendNotes =
      typeof parsedData.legendNotes === 'string' && parsedData.legendNotes.trim()
        ? parsedData.legendNotes.trim()
        : '';

    const detectedRooms = Array.from(
      new Set(
        validatedDetections
          .map(d => d.roomGuess)
          .filter(room => room && room !== 'Unknown Room')
      )
    );

    const noteParts = [
      sheetType ? `Sheet type: ${sheetType}` : '',
      legendNotes ? `Legend: ${legendNotes}` : '',
      building.wallThicknessNote && building.wallThicknessNote !== 'Not stated on plan'
        ? `Walls: ${building.wallThicknessNote}`
        : '',
      building.dimensions.length > 0 ? `Dimensions: ${building.dimensions.join(', ')}` : '',
      unreadable.length > 0 ? `Unreadable: ${unreadable.join('; ')}` : '',
    ].filter(Boolean);
    const drawingNotes = noteParts.join(' | ') || 'No additional plan notes printed.';

    return reply(200, {
      success: true,
      model: answeredModel,
      detections: validatedDetections,
      building,
      unreadable,
      drawingNotes,
      detectedRooms,
    });
  } catch (error: any) {
    if (
      error?.message === 'HARD_TIMEOUT_60S' ||
      error?.name === 'AbortError' ||
      hardAbortController.signal.aborted
    ) {
      return reply(504, {
        success: false,
        error: TIMEOUT_ERROR_MESSAGE,
      });
    }

    console.error('Drawing analysis failed:', error);
    const info = parseUpstreamErrorInfo(error);
    const status = info.code || 500;

    if (isBusyOrQuotaError(error)) {
      return reply(503, {
        success: false,
        error: BUSY_ERROR_MESSAGE,
      });
    }

    let userMessage = info.message;
    if (status === 400 || status === 403 || /API_KEY_INVALID|PERMISSION_DENIED/i.test(userMessage)) {
      userMessage = 'Gemini API key was rejected or lacks permission. Please verify GEMINI_API_KEY in Settings > Secrets.';
    }

    return reply(status >= 400 && status < 600 ? status : 500, {
      success: false,
      error: userMessage,
    });
  } finally {
    if (hardTimeoutHandle) {
      clearTimeout(hardTimeoutHandle);
      hardTimeoutHandle = null;
    }
  }
}
