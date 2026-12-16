/**
 * Offline analysis for images and PDF pages.
 *
 * Nothing in this file talks to the network. It reads the drawing's pixels with the
 * deterministic circle-and-stem counter in `src/utils/switchCounterEngine.ts` and adds
 * the few geometric checks that make the result presentable:
 *
 *  - adaptive ink threshold (Otsu on the drawing's own histogram) instead of a fixed 140,
 *    so light pencil scans and heavy CAD plots both separate ink from paper,
 *  - a radius range scaled to the rendered image size, because a switch symbol is a fixed
 *    size on paper but an unknown number of pixels on screen,
 *  - a downscale guard so a 6000 px scan does not lock the browser,
 *  - honest diagnostics: what it looked for, what it found, and where it is likely wrong.
 *
 * What it cannot do: read text, tell a switch from a socket that happens to be a circle,
 * read a photo of a hand sketch, or find shutter/AC/gateway symbols that are not the
 * circle-and-stem shape. Those limits are reported in `summary.warnings` and shown in the UI.
 */
import { DeviceDetection, DrawingBuildingInfo, DrawingFile, Project } from '../types';
import {
  CodeCounterSettings,
  runDeterministicSwitchCounter,
  SwitchCounterCrop,
} from '../utils/switchCounterEngine';

export interface LocalScanSummary {
  accepted: number;
  candidates: number;
  threshold: number;
  minRadius: number;
  maxRadius: number;
  analysedWidth: number;
  analysedHeight: number;
  downscaled: boolean;
  inkRatio: number;
  warnings: string[];
  durationMs: number;
}

export interface LocalAnalysisResult {
  detections: DeviceDetection[];
  crops: SwitchCounterCrop[];
  summary: LocalScanSummary;
  building: DrawingBuildingInfo;
  unreadable: string[];
  drawingNotes: string;
}

const DEFAULT_MAX_SIDE = 2600;
const REFERENCE_LONG_SIDE = 1600;

export function loadImageElement(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Drawing image could not be loaded in the browser.'));
    img.src = dataUrl;
  });
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

interface PreparedImage {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  downscaled: boolean;
  threshold: number;
  inkRatio: number;
  meanGray: number;
}

/**
 * Otsu's method on the grayscale histogram: the threshold that best separates the two
 * dominant tones in the image (paper vs ink). Clamped to a sane band so a blank page
 * cannot produce a threshold that turns everything into "ink".
 */
function otsuThreshold(histogram: number[], total: number): number {
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * histogram[i];

  let sumB = 0;
  let weightB = 0;
  let bestVariance = -1;
  let bestThreshold = 128;

  for (let t = 0; t < 256; t++) {
    weightB += histogram[t];
    if (weightB === 0) continue;
    const weightF = total - weightB;
    if (weightF === 0) break;

    sumB += t * histogram[t];
    const meanB = sumB / weightB;
    const meanF = (sum - sumB) / weightF;
    const variance = weightB * weightF * (meanB - meanF) * (meanB - meanF);
    if (variance > bestVariance) {
      bestVariance = variance;
      bestThreshold = t;
    }
  }

  return bestThreshold;
}

function prepareImage(img: HTMLImageElement, maxSide: number): PreparedImage {
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  if (!srcW || !srcH) {
    throw new Error('Drawing image could not be decoded for local analysis.');
  }

  const longest = Math.max(srcW, srcH);
  const scale = longest > maxSide ? maxSide / longest : 1;
  const width = Math.max(1, Math.round(srcW * scale));
  const height = Math.max(1, Math.round(srcH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Browser canvas is unavailable for local analysis.');
  }
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, width, height);

  const data = ctx.getImageData(0, 0, width, height).data;
  const histogram = new Array(256).fill(0);
  let graySum = 0;
  const total = width * height;

  for (let i = 0; i < data.length; i += 4) {
    const gray = Math.round((data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000);
    histogram[gray]++;
    graySum += gray;
  }

  const rawThreshold = otsuThreshold(histogram, total);
  const threshold = clamp(rawThreshold, 90, 200);

  let ink = 0;
  for (let i = 0; i < threshold; i++) ink += histogram[i];

  return {
    canvas,
    width,
    height,
    downscaled: scale < 1,
    threshold,
    inkRatio: total > 0 ? ink / total : 0,
    meanGray: total > 0 ? graySum / total : 255,
  };
}

function radiusRangeFor(width: number, height: number): { minRadius: number; maxRadius: number } {
  const longest = Math.max(width, height);
  const scale = clamp(longest / REFERENCE_LONG_SIDE, 0.6, 3);
  const minRadius = Math.round(clamp(4 * scale, 3, 14));
  const maxRadius = Math.round(clamp(14 * scale, minRadius + 5, 44));
  return { minRadius, maxRadius };
}

export function runLocalDrawingAnalysis(
  project: Project,
  drawing: DrawingFile,
  pageNumber: number,
  img: HTMLImageElement,
  overrides?: Partial<CodeCounterSettings>,
  maxSide: number = DEFAULT_MAX_SIDE
): LocalAnalysisResult {
  const startedAt = Date.now();
  const prepared = prepareImage(img, maxSide);
  const range = radiusRangeFor(prepared.width, prepared.height);

  const settings: CodeCounterSettings = {
    inkThreshold: prepared.threshold,
    minRadius: range.minRadius,
    maxRadius: range.maxRadius,
    ringCoverage: 0.6,
    ...overrides,
  };

  const result = runDeterministicSwitchCounter(
    project,
    drawing,
    pageNumber,
    prepared.canvas as unknown as HTMLImageElement,
    settings
  );

  const warnings: string[] = [];

  if (result.detections.length === 0) {
    warnings.push(
      'The local counter found no switch symbols. It only reads the circle-and-stem switch symbol, so a photo, a hand sketch, or a different symbol set will come back empty.'
    );
  }

  if (prepared.inkRatio > 0.35) {
    warnings.push(
      'This page is very dark or noisy (more than a third of it reads as ink). A photo or a heavy scan usually breaks the local counter — treat the count as a floor, not a total.'
    );
  }

  if (prepared.inkRatio < 0.0005) {
    warnings.push(
      'Almost nothing reads as ink on this page. The drawing may be very light, or the image may not be the plan itself.'
    );
  }

  if (prepared.downscaled) {
    warnings.push(
      `The page was scaled down to ${prepared.width}×${prepared.height} px for speed, so the smallest symbols may have been lost.`
    );
  }

  const lowConfidence = result.acceptedScores.filter(score => score < 0.8).length;
  if (lowConfidence > 0) {
    warnings.push(
      `${lowConfidence} symbol(s) were only partly closed on the drawing and are flagged "Check this one".`
    );
  }

  warnings.push(
    'Shutter, AC and gateway symbols are not detected locally — add those by hand from the review table.'
  );

  const summary: LocalScanSummary = {
    accepted: result.detections.length,
    candidates: result.candidateCount,
    threshold: settings.inkThreshold,
    minRadius: settings.minRadius,
    maxRadius: settings.maxRadius,
    analysedWidth: prepared.width,
    analysedHeight: prepared.height,
    downscaled: prepared.downscaled,
    inkRatio: Math.round(prepared.inkRatio * 1000) / 1000,
    warnings,
    durationMs: Date.now() - startedAt,
  };

  const count = result.detections.length;
  const drawingNotes =
    `Local analysis cannot read the sheet text, so there are no plan notes. Counting used ` +
    `an ink threshold of ${settings.inkThreshold} and a symbol radius of ${settings.minRadius}-` +
    `${settings.maxRadius} px on a ${prepared.width}×${prepared.height} px page.`;

  return {
    detections: result.detections.map(detection => ({
      ...detection,
      notes: `${detection.notes} Source: local counter, drawing ${drawing.name} page ${pageNumber}.`,
    })),
    crops: result.crops,
    summary,
    building: {
      wallThicknessNote: 'Not read (local analysis cannot read text on the plan)',
      dimensions: [],
    },
    unreadable: ['Sheet type, legend and building notes are not read on the local path.'],
    drawingNotes,
  };
}
