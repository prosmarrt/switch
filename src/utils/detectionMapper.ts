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
import { loadImageElement, LocalScanSummary, runLocalDrawingAnalysis } from '../services/localAnalysis';
import { geminiQueue } from '../services/geminiQueue';

export interface ServerAnalysisDetection {
  category: 'light_switch' | 'shutter' | 'ac' | 'gateway' | 'unknown';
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
    case 'shutter':
    case 'shutter_switch':
      return 'shutter_switch';
    case 'ac':
    case 'ac_control':
      return 'ac_control';
    case 'gateway':
      return 'gateway';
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
  mode: 'legend' | 'quadrant' | 'full';
  quadrantHint?: string;
  legendContext?: string;
  originX?: number;
  originY?: number;
  quadrantWidth?: number;
  quadrantHeight?: number;
}): Promise<RawServerResponse> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 65_000);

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
  codeSettings?: CodeCounterSettings
) {
  return runLocalDrawingAnalysis(project, drawing, pageNumber, img, codeSettings);
}

/**
 * Analyzes one drawing page.
 *
 * Images and PDF pages: Gemini reads the whole sheet first (that is the primary path). The
 * request goes through the client queue, so several drawings dropped together are analyzed
 * one at a time with a gap and retried on a quota error. If Gemini is unavailable for any
 * reason — no key on the Worker, quota exhausted, network, timeout, invalid answer, or no
 * symbols found — the deterministic offline counter takes over and the result is marked
 * approximate.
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

  const force = options.force ?? 'gemini';
  const img = await loadImageElement(drawing.dataUrl);

  if (force === 'local') {
    const local = runLocal(project, drawing, pageNumber, img, options.codeSettings);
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
      localCheckCount: local.detections.length,
      localSummary: local.summary,
      crops: local.crops,
    };
  }

  // One full-sheet read: legend, sheet type and detections in a single call.
  const sheetRegion = renderRegionToJpeg(img, 0, 0, 1, 1, {
    upscaleFactor: 1,
    maxLongestSide: 2200,
    jpegQuality: 0.85,
  });

  let geminiError: string | undefined;
  let rawResult: RawServerResponse | null = null;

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
  } catch (err: any) {
    geminiError = err?.message || 'Gemini analysis failed.';
    console.warn('[analyze-drawing] Gemini path failed, using the local counter:', err);
  }

  if (rawResult) {
    const mapped = mapServerDetections(project, drawing, pageNumber, rawResult.detections);

    // Cross-check with the offline counter so the user can see both numbers.
    let localCheckCount: number | undefined;
    try {
      localCheckCount = runLocal(project, drawing, pageNumber, img, options.codeSettings).detections.length;
    } catch (err) {
      console.warn('[analyze-drawing] Local cross-check failed:', err);
    }

    if (mapped.length > 0) {
      return {
        path: 'gemini',
        detections: mapped,
        building: rawResult.building,
        unreadable: rawResult.unreadable,
        drawingNotes: rawResult.drawingNotes,
        detectedRooms: rawResult.detectedRooms,
        complete: true,
        unreadAreas: [],
        model: rawResult.model,
        approximate: false,
        localCheckCount,
      };
    }

    // Gemini answered but found nothing. If the local counter does see symbols, use them.
    if (localCheckCount && localCheckCount > 0) {
      geminiError = 'Gemini found no switch symbols on this page, so the local counter was used instead.';
    } else {
      return {
        path: 'gemini',
        detections: [],
        building: rawResult.building,
        unreadable: rawResult.unreadable,
        drawingNotes: rawResult.drawingNotes,
        detectedRooms: rawResult.detectedRooms,
        complete: true,
        unreadAreas: [],
        model: rawResult.model,
        approximate: false,
        localCheckCount: 0,
      };
    }
  }

  const local = runLocal(project, drawing, pageNumber, img, options.codeSettings);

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
    geminiError,
    localCheckCount: local.detections.length,
    localSummary: local.summary,
    crops: local.crops,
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
