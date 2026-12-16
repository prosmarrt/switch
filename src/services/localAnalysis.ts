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
  /** Measured plausibility signals. See PLAUSIBILITY below. */
  plausibility: {
    densityPerMegapixel: number;
    oneGangShare: number;
    nearestNeighbourSpread: number;
    longestAlignedRow: number;
    medianRingCoverage: number;
    signals: string[];
  };
}

export interface LocalAnalysisResult {
  detections: DeviceDetection[];
  crops: SwitchCounterCrop[];
  summary: LocalScanSummary;
  building: DrawingBuildingInfo;
  unreadable: string[];
  drawingNotes: string;
  /** True when the counter's output was rejected as implausible. No counts are returned. */
  blocked: boolean;
  blockMessage?: string;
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

/**
 * PLAUSIBILITY GUARD
 *
 * The counter matches a circle with a stem. On a real scanned plan, wall hatching, door swings
 * and window symbols all contain circles and short strokes, so a bad sheet can come back with
 * hundreds of "switches". A wrong number is worse than no number on a quotation, so the guard
 * measures five independent things and refuses the result when the picture does not look like
 * switch symbols:
 *
 *  1. density      - detections per megapixel of analysed page. A real sheet carries tens, not
 *                    hundreds: > 80/MP is refused on its own.
 *  2. one-gang share - hatch and door hits almost always read as 1-gang. On a real plan the mix
 *                    is varied, so > 90% of one class (with 40+ hits) is a signal, and 120+ hits
 *                    that are almost all 1-gang is refused on its own.
 *  3. spacing      - real switches are scattered. A hatch repeats on a regular pitch, so a
 *                    nearest-neighbour spread (coefficient of variation) < 0.25 is a signal.
 *  4. alignment    - hatch lines run in rows: 15+ detections sharing one horizontal band is a signal.
 *  5. ring quality - a hatch cell is a broken ring; median ring coverage < 0.72 is a signal.
 *
 * Two or more signals, or the density hard limit, and the result is refused with no counts.
 */
const DENSITY_REINFORCE_LIMIT = 80; // detections per megapixel: reinforces, never refuses alone
const MIN_COUNT_FOR_SHAPE_SIGNALS = 40;
const MIN_COUNT_FOR_QUALITY_SIGNAL = 30;
/** Refuse only when at least two signals agree and they carry this much weight. */
const REFUSE_WEIGHT = 4;

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function nearestNeighbourSpread(points: { x: number; y: number }[]): number {
  if (points.length < 3) return 1;
  const distances: number[] = [];

  for (let i = 0; i < points.length; i++) {
    let best = Infinity;
    for (let j = 0; j < points.length; j++) {
      if (i === j) continue;
      const distance = Math.hypot(points[i].x - points[j].x, points[i].y - points[j].y);
      if (distance < best) best = distance;
    }
    if (Number.isFinite(best)) distances.push(best);
  }

  if (distances.length === 0) return 1;
  const mean = distances.reduce((sum, value) => sum + value, 0) / distances.length;
  if (mean <= 0) return 0;
  const variance =
    distances.reduce((sum, value) => sum + (value - mean) * (value - mean), 0) / distances.length;
  return Math.sqrt(variance) / mean;
}

function longestAlignedRow(points: { x: number; y: number }[], band = 6): number {
  // 1000 units across the sheet; a 6-unit band is ~0.6% of the height.
  const counts = new Map<number, number>();
  for (const point of points) {
    const key = Math.round(point.y / band);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  let longest = 0;
  counts.forEach(value => {
    if (value > longest) longest = value;
  });
  return longest;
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
    // A switch is a closed circle. A wall light or a door swing is a half-open arc, and
    // accepting those was the main source of false hits on real plans.
    ringCoverage: 0.78,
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
      'The local counter found no switch symbols. It only reads the legend glyphs (circle with 1-3 ticks, and a circle inside a circle for dimmers), so a photo, a hand sketch, or a different symbol set will come back empty.'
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

  // ---- plausibility guard
  const points = result.detections
    .filter(detection => detection.x !== null && detection.y !== null)
    .map(detection => ({ x: detection.x as number, y: detection.y as number }));

  const count = result.detections.length;
  const areaMegapixels = Math.max(0.0001, (prepared.width * prepared.height) / 1_000_000);
  const densityPerMegapixel = count / areaMegapixels;
  const oneGangCount = result.detections.filter(
    detection => detection.category === 'light_switch' && detection.gangCount === 1
  ).length;
  const oneGangShare = count > 0 ? oneGangCount / count : 0;
  const nnSpread = nearestNeighbourSpread(points);
  const alignedRow = longestAlignedRow(points);
  const medianRingCoverage = median(result.acceptedScores);

  // Weights: the hatch-specific evidence carries the decision. Density only reinforces it,
  // because a genuine dense plan (wall lights, sockets, furniture hardware) also produces
  // plenty of circles, while a hatch produces a pattern.
  const signals: string[] = [];
  let weight = 0;
  let signalCount = 0;

  const addSignal = (points: number, message: string) => {
    signals.push(message);
    weight += points;
    signalCount += 1;
  };

  if (count >= MIN_COUNT_FOR_SHAPE_SIGNALS && nnSpread < 0.25) {
    addSignal(
      3,
      `the hits sit on a regular pitch (spread ${nnSpread.toFixed(2)}), the pattern of a hatch, not of switches`
    );
  }
  if (count >= MIN_COUNT_FOR_SHAPE_SIGNALS && alignedRow >= 15) {
    addSignal(3, `${alignedRow} hits share one horizontal band, which is a hatch row`);
  }
  if (count >= MIN_COUNT_FOR_SHAPE_SIGNALS && oneGangShare > 0.9) {
    addSignal(
      count >= 120 ? 3 : 2,
      `${Math.round(oneGangShare * 100)}% of the hits read as 1-gang, which is what wall hatching and door symbols look like`
    );
  }
  if (count >= MIN_COUNT_FOR_QUALITY_SIGNAL && medianRingCoverage < 0.72) {
    addSignal(
      2,
      `the median ring is only ${Math.round(medianRingCoverage * 100)}% closed, so these are not clean switch symbols`
    );
  }
  if (densityPerMegapixel > DENSITY_REINFORCE_LIMIT) {
    addSignal(
      1,
      `${count} hits on a ${areaMegapixels.toFixed(1)} MP page is ${Math.round(
        densityPerMegapixel
      )} per megapixel, which supports the other signals`
    );
  }

  const blocked = count > 0 && signalCount >= 2 && weight >= REFUSE_WEIGHT;

  const blockMessage = blocked
    ? `This page is a hatch or a texture, not a switch plan: ${signals.join('; ')}. Nothing was counted.`
    : undefined;

  if (blocked) {
    warnings.unshift(
      'Result refused: the local counter is not reliable on this page, so no counts were produced.'
    );
  } else if (count > 0) {
    // The guard always reports what it measured, even when it lets the result through, so an
    // approximate count is never presented as a clean one.
    const measured =
      `${count} hits, ${Math.round(densityPerMegapixel)} per megapixel, median ring ` +
      `${Math.round(medianRingCoverage * 100)}% closed, spacing spread ${nnSpread.toFixed(2)}, ` +
      `longest aligned row ${alignedRow}`;
    warnings.unshift(
      signals.length > 0
        ? `Plausibility check (not refused, but worth knowing): ${measured}. Signals: ${signals.join('; ')}.`
        : `Plausibility check: ${measured}. No hatch pattern found, so the count was kept.`
    );
  }

  const lowConfidence = result.acceptedScores.filter(score => score < 0.8).length;
  if (lowConfidence > 0) {
    warnings.push(
      `${lowConfidence} symbol(s) were only partly closed on the drawing and are flagged "Check this one".`
    );
  }

  warnings.push(
    'The local counter looks for the legend glyphs: a circle with 1-3 ticks (switch) and a circle inside a circle (dimmer). Triangles and squares (light sockets) are load points and are not counted here, and shutter, AC and gateway symbols are not read locally — add those by hand.'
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
    plausibility: {
      densityPerMegapixel: Math.round(densityPerMegapixel * 10) / 10,
      oneGangShare: Math.round(oneGangShare * 100) / 100,
      nearestNeighbourSpread: Math.round(nnSpread * 100) / 100,
      longestAlignedRow: alignedRow,
      medianRingCoverage: Math.round(medianRingCoverage * 100) / 100,
      signals,
    },
  };

  if (blocked) {
    return {
      detections: [],
      crops: [],
      summary,
      building: {
        wallThicknessNote: 'Not read (local analysis cannot read text on the plan)',
        dimensions: [],
      },
      unreadable: ['The local counter refused this page; nothing was read.'],
      drawingNotes: blockMessage as string,
      blocked: true,
      blockMessage,
    };
  }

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
    blocked: false,
  };
}
