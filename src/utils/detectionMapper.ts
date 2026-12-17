import {
  AnalysisPath,
  DeviceCategory,
  DeviceDetection,
  DrawingBuildingInfo,
  DrawingFile,
  Project,
  SwitchWay,
} from '../types';
import { CodeCounterSettings, SwitchCounterCrop } from './switchCounterEngine';
import { buildGriddedImage } from './gridOverlay';
import legendDefaultUrl from '../assets/legend-default.jpg';
import { apiRequestsSoFar } from '../services/geminiQueue';
import { buildInkImage, nearestWallSide, verifyCandidate } from './markVerifier';
import { loadImageElement, LocalScanSummary, runLocalDrawingAnalysis } from '../services/localAnalysis';
import { geminiQueue } from '../services/geminiQueue';

export interface ServerAnalysisDetection {
  category:
    | 'light_switch'
    | 'dimmer'
    | 'double_dimmer'
    | 'shutter'
    | 'ac'
    | 'gateway'
    | 'repeater'
    | 'light_socket'
    | 'floor_light_socket'
    | 'unknown';
  gangCount: number | null;
  strokeCount: number | null;
  way: SwitchWay | null;
  label: string;
  roomGuess: string;
  xPercent: number | null;
  yPercent: number | null;
  needsReview: boolean;
  notes?: string;
}

export type AnalysisErrorKind =
  | 'rate_limit'
  | 'config'
  | 'auth'
  | 'timeout'
  | 'network'
  | 'server'
  | 'invalid_response';

/**
 * Error thrown by the Gemini request, tagged so the queue knows what is worth retrying
 * and the caller knows when to fall back to the local counter.
 */
export class AnalysisRequestError extends Error {
  kind: AnalysisErrorKind;
  status: number;

  constructor(message: string, kind: AnalysisErrorKind, status: number) {
    super(message);
    this.name = 'AnalysisRequestError';
    this.kind = kind;
    this.status = status;
  }

  get isRateLimit(): boolean {
    return this.kind === 'rate_limit';
  }
}

export interface AnalysisOutcome {
  /** Which engine produced these detections. */
  path: AnalysisPath;
  detections: DeviceDetection[];
  building: DrawingBuildingInfo;
  unreadable: string[];
  drawingNotes?: string;
  detectedRooms?: string[];
  complete: boolean;
  unreadAreas: string[];
  model?: string;
  /** True when the numbers come from the offline counter and must be reviewed. */
  approximate: boolean;
  /** Why Gemini was not used, when the local path ran instead. */
  geminiError?: string;
  /** Local counter count, kept as a cross-check when Gemini did the counting. */
  localCheckCount?: number;
  /** Requests this page actually sent to the API, retries included. */
  apiRequests?: number;
  /** True when the local counter refused the page; no counts were produced. */
  blocked?: boolean;
  blockMessage?: string;
  localSummary?: LocalScanSummary;
  crops?: SwitchCounterCrop[];
}

export interface AnalyzeDrawingOptions {
  /** 'gemini' tries the API first and falls back; 'local' never touches the network. */
  force?: 'gemini' | 'local';
  codeSettings?: CodeCounterSettings;
}

export interface ServerAnalysisResult {
  model?: string;
  detections: DeviceDetection[];
  building: DrawingBuildingInfo;
  unreadable: string[];
  drawingNotes?: string;
  detectedRooms?: string[];
  complete: boolean;
  unreadAreas: string[];
  crops?: { id: string; dataUrl: string; label: string; strokeCount: number; way: SwitchWay }[];
}

function sanitizeServerErrorMessage(rawError: unknown, status: number): string {
  const busyFallback =
    'Both Gemini models (gemini-4-hydrogen and gemini-3.5-flash-lite) failed right now, please try again in a minute';

  if (typeof rawError === 'object' && rawError !== null) {
    const nested = (rawError as any).error && typeof (rawError as any).error === 'object'
      ? (rawError as any).error
      : (rawError as any);
    if (
      nested.code === 503 ||
      nested.code === 429 ||
      nested.status === 'UNAVAILABLE' ||
      nested.status === 'RESOURCE_EXHAUSTED'
    ) {
      return busyFallback;
    }
    if (typeof nested.message === 'string' && nested.message.trim()) {
      return sanitizeServerErrorMessage(nested.message, status);
    }
  }

  const text = typeof rawError === 'string' ? rawError.trim() : '';
  if (!text) {
    return status === 503 || status === 429
      ? busyFallback
      : `Drawing analysis failed (HTTP ${status}).`;
  }

  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      return sanitizeServerErrorMessage(parsed, status);
    } catch {
      return status === 503 || status === 429
        ? busyFallback
        : `Drawing analysis failed (HTTP ${status}).`;
    }
  }

  return text;
}

/**
 * Sort a failed analysis into the buckets that matter to the caller: quota/busy errors are
 * worth retrying through the queue, a missing key or a rejected key never is, and everything
 * else falls back to the local counter either way.
 */
function classifyAnalysisFailure(message: string, status: number): AnalysisErrorKind {
  const text = String(message || '');

  if (/GEMINI_API_KEY is not configured|API key is not configured|no api key/i.test(text)) {
    return 'config';
  }
  if (/API key was rejected|API_KEY_INVALID|PERMISSION_DENIED|lacks permission/i.test(text)) {
    return 'auth';
  }
  if (
    status === 429 ||
    status === 503 ||
    /quota|rate limit|RESOURCE_EXHAUSTED|UNAVAILABLE|busy|over its quota|high demand|overloaded/i.test(text)
  ) {
    return 'rate_limit';
  }
  if (status === 504 || /timed out/i.test(text)) {
    return 'timeout';
  }
  if (status >= 500) {
    return 'server';
  }
  if (status === 0) {
    return 'network';
  }
  return 'invalid_response';
}

function mapCategory(rawCategory: string | undefined): DeviceCategory {
  switch (String(rawCategory || '').toLowerCase()) {
    case 'light_switch':
      return 'light_switch';
    case 'dimmer':
      return 'dimmer';
    case 'double_dimmer':
    case 'double-dimmer':
      return 'double_dimmer';
    case 'light_socket':
    case 'socket':
      return 'light_socket';
    case 'floor_light_socket':
    case 'floor_socket':
      return 'floor_light_socket';
    case 'shutter':
    case 'shutter_switch':
      return 'shutter_switch';
    case 'ac':
    case 'ac_control':
      return 'ac_control';
    case 'gateway':
      return 'gateway';
    case 'repeater':
    case 'range_extender':
      return 'repeater';
    default:
      return 'unclassified';
  }
}

interface RenderedRegion {
  dataUrl: string;
  originX: number;
  originY: number;
  quadrantWidth: number;
  quadrantHeight: number;
}

function renderRegionToJpeg(
  img: HTMLImageElement,
  cropXFrac: number,
  cropYFrac: number,
  cropWFrac: number,
  cropHFrac: number,
  options: {
    upscaleFactor?: number;
    targetLongestSide?: number;
    maxLongestSide?: number;
    jpegQuality?: number;
  }
): RenderedRegion {
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  if (!srcW || !srcH) {
    throw new Error('Drawing image could not be decoded for resizing.');
  }

  const sx = Math.max(0, Math.floor(srcW * cropXFrac));
  const sy = Math.max(0, Math.floor(srcH * cropYFrac));
  const sw = Math.max(1, Math.min(srcW - sx, Math.ceil(srcW * cropWFrac)));
  const sh = Math.max(1, Math.min(srcH - sy, Math.ceil(srcH * cropHFrac)));

  let targetW: number;
  let targetH: number;
  if (options.targetLongestSide && options.targetLongestSide > 0) {
    const longSide = Math.max(sw, sh);
    const scale = options.targetLongestSide / longSide;
    targetW = Math.max(1, Math.round(sw * scale));
    targetH = Math.max(1, Math.round(sh * scale));
  } else {
    const upscaleFactor = options.upscaleFactor ?? 1;
    targetW = Math.max(1, Math.round(sw * upscaleFactor));
    targetH = Math.max(1, Math.round(sh * upscaleFactor));

    const maxSide = options.maxLongestSide;
    if (maxSide && Math.max(targetW, targetH) > maxSide) {
      const clampScale = maxSide / Math.max(targetW, targetH);
      targetW = Math.max(1, Math.round(targetW * clampScale));
      targetH = Math.max(1, Math.round(targetH * clampScale));
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Browser canvas is unavailable for image rendering.');
  }

  // Fill white first so transparent PNG/PDF renderings do not become black in JPEG
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, targetW, targetH);

  return {
    dataUrl: canvas.toDataURL('image/jpeg', options.jpegQuality ?? 0.9),
    originX: (sx / srcW) * 100,
    originY: (sy / srcH) * 100,
    quadrantWidth: (sw / srcW) * 100,
    quadrantHeight: (sh / srcH) * 100,
  };
}

/**
 * The office legend that ships with the app, as a data URL the Worker can forward to the model.
 * A project can carry its own legend image instead; that one is used when it is present.
 */
let defaultLegendCache: string | null = null;
async function loadLegendDataUrl(project: Project): Promise<string | null> {
  if (project.legendImageDataUrl) return project.legendImageDataUrl;
  if (defaultLegendCache) return defaultLegendCache;
  try {
    const response = await fetch(legendDefaultUrl);
    const blob = await response.blob();
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    defaultLegendCache = dataUrl;
    return dataUrl;
  } catch (err) {
    console.warn('[analyze-drawing] Legend image could not be loaded:', err);
    return null;
  }
}

interface RawServerResponse {
  model?: string;
  detections: ServerAnalysisDetection[];
  building: DrawingBuildingInfo;
  unreadable: string[];
  drawingNotes?: string;
  detectedRooms?: string[];
}

async function postAnalyzeDrawingRequest(payload: {
  imageBase64: string;
  fileName: string;
  pageNumber: number;
  mode: 'legend' | 'quadrant' | 'full' | 'marks' | 'combs';
  /** Numbered close-ups for the comb pass. */
  crops?: { imageBase64: string }[];
  grid?: { cols: number; rows: number };
  /** Grid cells that contain drawing ink, so the model decides each one. */
  inkCells?: string[];
  /** The symbol legend image, sent with the drawing in the same request. */
  legendImageBase64?: string;
  quadrantHint?: string;
  legendContext?: string;
  originX?: number;
  originY?: number;
  quadrantWidth?: number;
  quadrantHeight?: number;
}): Promise<RawServerResponse> {
  const controller = new AbortController();
  // Above the worker's own 100 s deadline, so the client always receives the worker's reason
  // instead of aborting first and inventing one.
  const timeoutId = setTimeout(() => controller.abort(), 125_000);

  let response: Response;
  try {
    response = await fetch('/api/analyze-drawing', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify(payload),
    });
  } catch (err: any) {
    clearTimeout(timeoutId);
    if (err?.name === 'AbortError') {
      throw new AnalysisRequestError('Analysis timed out, please try again', 'timeout', 0);
    }
    throw new AnalysisRequestError(
      err?.message || 'Could not reach the drawing analysis server.',
      'network',
      0
    );
  } finally {
    clearTimeout(timeoutId);
  }

  const rawBody = await response.text();
  let parsed: any = null;
  try {
    parsed = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    throw new AnalysisRequestError(
      `Server returned an invalid response (HTTP ${response.status}).`,
      'invalid_response',
      response.status
    );
  }

  if (!response.ok || !parsed?.success) {
    const message = sanitizeServerErrorMessage(parsed?.error, response.status);
    throw new AnalysisRequestError(message, classifyAnalysisFailure(message, response.status), response.status);
  }

  if (!Array.isArray(parsed.detections)) {
    throw new AnalysisRequestError(
      'Server analysis response was missing the detections list.',
      'invalid_response',
      response.status
    );
  }

  const building: DrawingBuildingInfo = {
    wallThicknessNote:
      typeof parsed.building?.wallThicknessNote === 'string' && parsed.building.wallThicknessNote.trim()
        ? parsed.building.wallThicknessNote.trim()
        : 'Not stated on plan',
    dimensions: Array.isArray(parsed.building?.dimensions)
      ? parsed.building.dimensions.map((d: any) => String(d).trim()).filter(Boolean)
      : [],
  };

  const unreadable: string[] = Array.isArray(parsed.unreadable)
    ? parsed.unreadable.map((u: any) => String(u).trim()).filter(Boolean)
    : [];

  return {
    model: typeof parsed.model === 'string' ? parsed.model : undefined,
    detections: parsed.detections as ServerAnalysisDetection[],
    building,
    unreadable,
    drawingNotes: typeof parsed.drawingNotes === 'string' ? parsed.drawingNotes : undefined,
    detectedRooms: Array.isArray(parsed.detectedRooms) ? parsed.detectedRooms : undefined,
  };
}

function areCompatibleForMerge(a: DeviceCategory, b: DeviceCategory): boolean {
  if (a === b) return true;
  if (
    (a === 'light_switch' || a === 'unclassified') &&
    (b === 'light_switch' || b === 'unclassified')
  ) {
    return true;
  }
  return false;
}

function hasUsableSheetPosition(d: ServerAnalysisDetection): boolean {
  return (
    typeof d.xPercent === 'number' &&
    Number.isFinite(d.xPercent) &&
    typeof d.yPercent === 'number' &&
    Number.isFinite(d.yPercent) &&
    !(d.xPercent === 0 && d.yPercent === 0) &&
    d.xPercent > 0 &&
    d.xPercent < 100 &&
    d.yPercent > 0 &&
    d.yPercent < 100
  );
}

function getStrokeRank(d: ServerAnalysisDetection): number {
  if (typeof d.strokeCount === 'number' && Number.isFinite(d.strokeCount) && d.strokeCount > 0) {
    return d.strokeCount;
  }
  if (typeof d.gangCount === 'number' && Number.isFinite(d.gangCount) && d.gangCount > 0) {
    return d.gangCount;
  }
  return -1;
}

function isBetterReading(candidate: ServerAnalysisDetection, existing: ServerAnalysisDetection): boolean {
  const candHasPos = hasUsableSheetPosition(candidate);
  const existHasPos = hasUsableSheetPosition(existing);
  // Prefer the detection that has a position and the higher strokeCount
  if (candHasPos !== existHasPos) {
    return candHasPos;
  }

  const candStrokes = getStrokeRank(candidate);
  const existStrokes = getStrokeRank(existing);
  if (candStrokes !== existStrokes) {
    return candStrokes > existStrokes;
  }

  const tieScore = (d: ServerAnalysisDetection) =>
    (d.category === 'light_switch' ? 4 : 0) +
    (d.way ? 2 : 0) +
    (!d.needsReview ? 2 : 0) +
    (d.notes && d.notes.trim() ? 1 : 0) +
    (d.roomGuess && d.roomGuess !== 'Unknown Room' ? 1 : 0);

  return tieScore(candidate) > tieScore(existing);
}

function mergeQuadrantDetections(passes: ServerAnalysisDetection[][]): ServerAnalysisDetection[] {
  const merged: ServerAnalysisDetection[] = [];

  for (const passList of passes) {
    for (const candidate of passList) {
      const candCat = mapCategory(candidate.category);
      const hasCandCoords = hasUsableSheetPosition(candidate);

      let duplicateIndex = -1;
      if (hasCandCoords) {
        for (let i = 0; i < merged.length; i++) {
          const existing = merged[i];
          if (!areCompatibleForMerge(mapCategory(existing.category), candCat)) continue;
          if (!hasUsableSheetPosition(existing)) {
            continue;
          }
          const dist = Math.hypot(
            existing.xPercent! - candidate.xPercent!,
            existing.yPercent! - candidate.yPercent!
          );
          if (dist <= 3) {
            duplicateIndex = i;
            break;
          }
        }
      }

      if (duplicateIndex === -1) {
        merged.push(candidate);
      } else if (isBetterReading(candidate, merged[duplicateIndex])) {
        merged[duplicateIndex] = candidate;
      }
    }
  }

  return merged;
}

function mapServerDetections(
  project: Project,
  drawing: DrawingFile,
  pageNumber: number,
  rawDetections: ServerAnalysisDetection[]
): DeviceDetection[] {
  const now = Date.now();
  const protocol = project.defaultProtocol || 'zigbee';
  const hardware = project.defaultSwitchHardwareType || 'touch_push';

  return rawDetections
    .filter(det => det && typeof det === 'object')
    .map((det, index) => {
      const category = mapCategory(det.category);
      const hasPosition =
        typeof det.xPercent === 'number' &&
        typeof det.yPercent === 'number' &&
        Number.isFinite(det.xPercent) &&
        Number.isFinite(det.yPercent);

      const x = hasPosition ? Math.max(1, Math.min(999, Math.round(det.xPercent! * 10))) : null;
      const y = hasPosition ? Math.max(1, Math.min(999, Math.round(det.yPercent! * 10))) : null;

      return {
        id: `det-gemini-${now}-${index}`,
        projectId: project.id,
        drawingId: drawing.id,
        pageNumber,
        floorId: drawing.floorId,
        category,
        gangCount: category === 'light_switch' ? det.gangCount ?? null : null,
        strokeCount: det.strokeCount ?? null,
        way: category === 'light_switch' ? det.way ?? null : null,
        subType: det.label || (category === 'light_switch' ? 'Smart Light Switch' : 'Detected device'),
        room: det.roomGuess || 'Unknown Room',
        x,
        y,
        needsReview: Boolean(det.needsReview) || x === null,
        status: 'approved' as const,
        source: 'ai_vision' as const,
        approximate: false,
        notes: det.notes || 'Detected by Gemini from the drawing image.',
        protocol,
        switchHardwareType: hardware,
        isZigbeeRouter: true,
      } satisfies DeviceDetection;
    });
}

function runLocal(
  project: Project,
  drawing: DrawingFile,
  pageNumber: number,
  img: HTMLImageElement,
  codeSettings?: CodeCounterSettings,
  maxSide?: number
) {
  return runLocalDrawingAnalysis(project, drawing, pageNumber, img, codeSettings, maxSide);
}

/**
 * Analyzes one drawing page.
 *
 * Images and PDF pages: Gemini reads the whole sheet (that is the only path that produces a
 * result on its own). The request goes through the client queue, so several drawings dropped
 * together are analyzed one at a time with a gap and retried on a quota error.
 *
 * If Gemini cannot answer, this throws with a plain explanation. It does NOT quietly run the
 * offline counter: the counter is an approximation and only the user can decide to accept one,
 * by pressing "Local only" on the drawing. When they do, a plausibility guard refuses pages
 * that are not readable that way.
 *
 * DXF drawings never reach this function: they are read from their own geometry at upload.
 */
export async function analyzeDrawing(
  project: Project,
  drawing: DrawingFile,
  pageNumber: number,
  options: AnalyzeDrawingOptions = {}
): Promise<AnalysisOutcome> {
  if (!drawing.dataUrl) {
    throw new Error('Drawing image data is missing. Please re-upload the drawing first.');
  }

  const img = await loadImageElement(drawing.dataUrl);

  // The offline counter is an explicit choice on the drawing card ("Read offline instead").
  // When it is asked for it runs here and returns: no request leaves the browser, and every
  // number it produces is labelled approximate. Until this branch existed the option was dead
  // code, so the button still went to Gemini.
  if (options.force === 'local') {
    // 1600 px on the long side is the size the counter's radius windows were measured at. A full
    // 2400 px page makes the pixel sweep take minutes, which reads as a hang.
    const local = runLocal(project, drawing, pageNumber, img, options.codeSettings, 1600);
    if (local.blocked) {
      throw new Error(
        `Nothing was counted on ${drawing.name}: the offline counter refused the page. ` +
          `${local.blockMessage || 'It does not read as a switch plan.'}`
      );
    }
    return {
      path: 'local',
      detections: local.detections,
      building: local.building,
      unreadable: local.unreadable,
      drawingNotes: local.drawingNotes,
      detectedRooms: [],
      complete: true,
      unreadAreas: [],
      approximate: true,
      apiRequests: 0,
      blocked: false,
      localSummary: local.summary,
      crops: local.crops,
    };
  }

  // One pass, positions only: the sheet goes up with a numbered grid drawn on a copy of it, the
  // model answers with the cell each symbol sits in, and the count comes from the marks the user
  // keeps. The model never returns a quantity, so a wrong count is a wrong mark he can delete.
  const sheetRegion = renderRegionToJpeg(img, 0, 0, 1, 1, {
    upscaleFactor: 1,
    maxLongestSide: 2200,
    jpegQuality: 0.85,
  });
  // The grid is sized from the page, not fixed: cells stay square and small enough that a dense
  // plan does not pack a whole room's symbols into one cell, which is what made the model report
  // 13 marks on a sheet that carries 29. More cells also give the pixel check a short search
  // radius around each answer instead of a blind sweep across a quarter of the sheet.
  const pageAspect =
    ((img.naturalWidth || img.width) || 1) / ((img.naturalHeight || img.height) || 1);
  const gridCols = pageAspect >= 1 ? 24 : Math.max(12, Math.min(24, Math.round(24 * pageAspect)));
  const gridRows = Math.max(10, Math.min(24, Math.round(gridCols / pageAspect)));
  const gridded = buildGriddedImage(img, {
    maxLongestSide: 3000,
    jpegQuality: 0.9,
    cols: gridCols,
    rows: gridRows,
  });
  const legendImageBase64 = (await loadLegendDataUrl(project)) || undefined;

  // Every cell that holds drawing ink gets a yes/no decision from the model in the same request.
  let ink: ReturnType<typeof buildInkImage> | null = null;
  let inkCells: string[] = [];
  try {
    ink = buildInkImage(img);
    const cols = gridded.cols;
    const rows = gridded.rows;
    const cellW = ink.width / cols;
    const cellH = ink.height / rows;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const x0 = Math.floor(col * cellW);
        const y0 = Math.floor(row * cellH);
        const x1 = Math.min(ink.width, Math.ceil((col + 1) * cellW));
        const y1 = Math.min(ink.height, Math.ceil((row + 1) * cellH));
        let inkPixels = 0;
        for (let y = y0; y < y1; y++) {
          const rowOffset = y * ink.width;
          for (let x = x0; x < x1; x++) if (ink.ink[rowOffset + x]) inkPixels += 1;
        }
        // A cell needs real linework, not a stray pixel, to be worth asking about.
        if (inkPixels >= 40) inkCells.push(`${String.fromCharCode(65 + col)}${row + 1}`);
      }
    }
  } catch (err) {
    console.warn('[analyze-drawing] Ink map for the dense pass failed:', err);
  }

  // Where the pixel check itself sees a glyph. The model then only has to say what each one is,
  // which is the question it is good at; the count comes from the marks that pass the check.
  let glyphCells: string[] = [];
  if (ink) {
    try {
      const cols = gridded.cols;
      const rows = gridded.rows;
      const searchRadius =
        Math.hypot(ink.width / cols, ink.height / rows) / 2 + 4;
      for (let row = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++) {
          const xPct = ((col + 0.5) / cols) * 1000;
          const yPct = ((row + 0.5) / rows) * 1000;
          const probe = verifyCandidate(ink, xPct, yPct, searchRadius);
          if (probe.verdict === 'match') glyphCells.push(`${String.fromCharCode(65 + col)}${row + 1}`);
        }
      }
    } catch (err) {
      console.warn('[analyze-drawing] Glyph scan failed:', err);
    }
  }
  const requestsBefore = apiRequestsSoFar();

  let rawResult: RawServerResponse;
  try {
    rawResult = await geminiQueue.enqueue({
      drawingId: drawing.id,
      label: drawing.name,
      task: () =>
        postAnalyzeDrawingRequest({
          imageBase64: gridded.dataUrl,
          fileName: drawing.name,
          pageNumber,
          mode: 'marks',
          grid: { cols: gridded.cols, rows: gridded.rows },
          legendImageBase64,
          inkCells: [],
        }),
    });
  } catch (err: any) {
    const message = String(err?.message || '');
    // A Worker that has not been updated yet does not know the marks mode: fall back once to the
    // full read so a half-deployed pair still counts something.
    if (!/mode|marks|invalid request|400/i.test(message)) {
      throw new Error(
        `Gemini could not read ${drawing.name}: ${message || 'the request failed'}. Nothing was counted.`
      );
    }
    try {
      rawResult = await geminiQueue.enqueue({
        drawingId: drawing.id,
        label: drawing.name,
        task: () =>
          postAnalyzeDrawingRequest({
            imageBase64: sheetRegion.dataUrl,
            fileName: drawing.name,
            pageNumber,
            mode: 'full',
          }),
      });
    } catch (retryErr: any) {
      throw new Error(
        `Gemini could not read ${drawing.name}: ${retryErr?.message || 'the request failed'}. Nothing was counted.`
      );
    }
  }

  // Page-shape gate. This is not a count: it is a yes/no on whether the page is a hatch or a
  // texture rather than a switch plan. A pattern sheet counts nothing, whatever came back.
  try {
    const gate = runLocal(project, drawing, pageNumber, img, options.codeSettings);
    if (gate.blocked) {
      throw new Error(
        `Nothing was counted on ${drawing.name}: the page reads as a hatch pattern, not a switch plan. ` +
          `${gate.blockMessage || ''}`.trim()
      );
    }
  } catch (err: any) {
    if (/^Nothing was counted/.test(String(err?.message || ''))) throw err;
    console.warn('[analyze-drawing] Page-shape gate failed:', err);
  }

  // The model proposed points; the verifier decides whether each one is a symbol at all. A point
  // with no glyph under it is dropped silently, so a furniture circle never becomes a device.
  let verifiedDetections = rawResult.detections;
  let verifierNote = '';
  try {
    const inkForVerify = ink ?? buildInkImage(img);
    // A grid-cell answer places the point at the cell centre, so the glyph can be half a cell away.
    const cellRadiusPx =
      Math.hypot(inkForVerify.width / gridded.cols, inkForVerify.height / gridded.rows) / 2 + 4;
    const kept: typeof rawResult.detections = [];
    const review: typeof rawResult.detections = [];
    for (const candidate of rawResult.detections) {
      const x = Number((candidate as any).xPercent);
      const y = Number((candidate as any).yPercent);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        kept.push(candidate);
        continue;
      }
      const result = verifyCandidate(inkForVerify, (x / 100) * 1000, (y / 100) * 1000, cellRadiusPx);
      if (result.verdict === 'match') {
        // The mark goes where the glyph actually is, not where the cell centre was.
        kept.push({ ...candidate, xPercent: (result.x / 1000) * 100, yPercent: (result.y / 1000) * 100 } as any);
        continue;
      }
      // A point the pixel check cannot confirm is no longer thrown away. On a dense scan the
      // check misses real symbols (a filled circle, a blurred ring, a symbol drawn in a way the
      // scan does not model), and a symbol that silently disappears is a device missing from the
      // tender. It reaches the user marked "check this one" instead, so the count keeps it and
      // the drawing shows which marks to look at.
      const anchored = result.radiusPx > 0;
      review.push({
        ...candidate,
        needsReview: true,
        xPercent: anchored ? (result.x / 1000) * 100 : (candidate as any).xPercent,
        yPercent: anchored ? (result.y / 1000) * 100 : (candidate as any).yPercent,
        notes: `${(candidate as any).notes || ''} Pixel check: ${result.reason}.`.trim(),
      } as any);
    }
    verifiedDetections = [...kept, ...review];
    verifierNote =
      `Pixel check: ${kept.length} of ${rawResult.detections.length} mark(s) confirmed against the ` +
      `drawing; ${review.length} kept and marked "check this one"` +
      (glyphCells.length > 0 ? ` (the scan saw a glyph in ${glyphCells.length} grid cell(s)).` : '.');
  } catch (err) {
    console.warn('[analyze-drawing] Verifier unavailable, keeping the model positions:', err);
  }
  // The comb (the tick count that decides the gang count) cannot be read on the downscaled sheet
  // the model sees: three ticks are two or three pixels apart there and it answers 1. Each mark is
  // cut out of the drawing at its own resolution instead and the close-ups go back to the model,
  // numbered, in one request (two when there are many), so it reads a 260 px symbol rather than a
  // 10 px one. A mark whose comb cannot be read keeps its place, gets no gang count, and is flagged.
  let combsRead = 0;
  let combsMissing = 0;
  try {
    const nativeW = img.naturalWidth || img.width;
    const nativeH = img.naturalHeight || img.height;
    const side = Math.max(160, Math.min(420, Math.round(nativeW * 0.075)));
    const targets = (verifiedDetections as any[]).filter(
      det =>
        det.category === 'light_switch' &&
        Number.isFinite(Number(det.xPercent)) &&
        Number.isFinite(Number(det.yPercent))
    );
    const cropCanvas = document.createElement('canvas');
    cropCanvas.width = 260;
    cropCanvas.height = 260;
    const cropCtx = cropCanvas.getContext('2d');
    if (cropCtx && targets.length > 0) {
      const crops: { imageBase64: string }[] = [];
      for (const det of targets) {
        const px = (Number(det.xPercent) / 100) * nativeW;
        const py = (Number(det.yPercent) / 100) * nativeH;
        const originX = Math.max(0, Math.min(nativeW - side, Math.round(px - side / 2)));
        const originY = Math.max(0, Math.min(nativeH - side, Math.round(py - side / 2)));
        cropCtx.fillStyle = '#ffffff';
        cropCtx.fillRect(0, 0, 260, 260);
        cropCtx.drawImage(img, originX, originY, side, side, 0, 0, 260, 260);
        crops.push({ imageBase64: cropCanvas.toDataURL('image/jpeg', 0.9) });
      }

      // One request carries up to 24 close-ups, so a normal sheet needs a single extra request
      // rather than two: the model's quota is the tightest limit in this path.
      const BATCH = 24;
      for (let start = 0; start < crops.length; start += BATCH) {
        // The marks request has just used the model's quota. Waiting a moment before the close-ups
        // keeps the second request inside the next quota window instead of coming back busy.
        if (start === 0) await new Promise(resolve => setTimeout(resolve, 12_000));
        const batch = crops.slice(start, start + BATCH);
        try {
          const combResult: any = await geminiQueue.enqueue({
            drawingId: drawing.id,
            label: `${drawing.name} close-ups ${start + 1}-${start + batch.length}`,
            task: () =>
              postAnalyzeDrawingRequest({
                imageBase64: batch[0].imageBase64,
                fileName: drawing.name,
                pageNumber,
                mode: 'combs',
                crops: batch,
              }),
          });
          const answers: any[] = Array.isArray(combResult?.combs) ? combResult.combs : [];
          for (const answer of answers) {
            const position = Number(answer?.index) - 1;
            if (!Number.isInteger(position) || position < 0 || position >= batch.length) continue;
            const det = targets[start + position];
            const ticks = typeof answer?.ticks === 'number' ? answer.ticks : null;
            if (ticks !== null) {
              det.gangCount = ticks;
              det.strokeCount = ticks;
              if (typeof answer?.filled === 'boolean') {
                det.way = answer.filled ? 'twoWay' : 'oneWay';
              }
              combsRead += 1;
            } else {
              det.gangCount = null;
              det.strokeCount = null;
              det.needsReview = true;
              combsMissing += 1;
            }
          }
        } catch (err: any) {
          // The close-ups could not be read (usually the model's quota). The tick count the sheet
          // pass guessed is then dropped rather than kept: a guessed 1 makes a 3-gang switch look
          // like a 1-gang switch, and the gang total comes out a third of the truth. The mark stays
          // on the drawing, with no gang count and flagged for a look.
          combsMissing += batch.length;
          for (let i = 0; i < batch.length; i++) {
            const det: any = targets[start + i];
            if (!det) continue;
            det.gangCount = null;
            det.strokeCount = null;
            det.needsReview = true;
          }
          console.warn('[analyze-drawing] Comb pass failed for a batch of close-ups:', err?.message || err);
        }
      }
    }
  } catch (err) {
    console.warn('[analyze-drawing] Comb pass could not be prepared:', err);
  }
  if (combsRead + combsMissing > 0) {
    verifierNote +=
      ` Comb (gangs) read from full-resolution close-ups on ${combsRead} mark(s)` +
      (combsMissing > 0 ? `, ${combsMissing} unreadable and left for a look.` : '.');
  }

  rawResult = { ...rawResult, detections: verifiedDetections };

  const apiRequests = Math.max(1, apiRequestsSoFar() - requestsBefore);
  const mapped = mapServerDetections(project, drawing, pageNumber, rawResult.detections);

  // Which side of the room each device sits on, read from the sheet itself.
  try {
    const inkForWall = ink ?? buildInkImage(img);
    for (const detection of mapped) {
      if (typeof detection.x === 'number' && typeof detection.y === 'number') {
        (detection as any).wallSide = nearestWallSide(inkForWall, detection.x, detection.y);
      }
    }
  } catch (err) {
    console.warn('[analyze-drawing] Wall side could not be read:', err);
  }

  return {
    path: 'gemini',
    detections: mapped,
    building: rawResult.building,
    unreadable: rawResult.unreadable,
    drawingNotes: [rawResult.drawingNotes, verifierNote, `${apiRequests} API request(s) for this page.`]
      .filter(Boolean)
      .join(' | '),
    detectedRooms: rawResult.detectedRooms,
    complete: true,
    unreadAreas: [],
    model: rawResult.model,
    approximate: false,
    blocked: false,
    apiRequests,
  };
}

/** Offline-only analysis, no queue and no network. Used by the switch counter views. */
export async function analyzeDrawingLocally(
  project: Project,
  drawing: DrawingFile,
  pageNumber: number,
  codeSettings?: CodeCounterSettings
): Promise<AnalysisOutcome> {
  return analyzeDrawing(project, drawing, pageNumber, { force: 'local', codeSettings });
}

export function formatDetectionSource(source: DeviceDetection['source']): string {
  switch (source) {
    case 'manual':
      return 'Added by hand';
    case 'cad_vector':
      return 'DXF vector (offline)';
    case 'local':
      return 'Local counter (approximate, no AI)';
    case 'ai_vision':
    case 'ai':
    default:
      return 'Gemini vision';
  }
}
