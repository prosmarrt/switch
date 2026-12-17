/**
 * Decides whether a proposed point on the drawing is a symbol at all.
 *
 * The model proposes candidates from a photo; it can point at a wall light, a sink, a door swing,
 * a piece of text or a hatch line. This verifier looks at the pixels around each proposed point
 * and answers one question: is there a closed circle of symbol size here, with structure beside
 * it, drawn on a background that is not a texture? It is deterministic, it needs no network, and
 * it cannot invent a symbol.
 *
 * What it deliberately does NOT do: decide what kind of device the symbol is. The same
 * circle-and-comb motif is used for a switch and for a hob on this office's drawings, and only
 * the model sees the context that separates them. The verifier only removes points that are not
 * symbols, and flags the ones it cannot call.
 */

export interface InkImage {
  width: number;
  height: number;
  /** 1 where the pixel is drawing ink, 0 where it is paper. */
  ink: Uint8Array;
  /** Ink grown by one pixel, so a ray needs one lookup per step instead of five. */
  inkDilated: Uint8Array;
}

export interface VerificationResult {
  verdict: 'match' | 'borderline' | 'reject';
  score: number;
  /** Circle centre found near the proposal, in 0..1000 page units. */
  x: number;
  y: number;
  radiusPx: number;
  reason: string;
}

const ANGLES = 48;
// A symbol on a drawing is small: a few pixels across on a 1280 px sheet, a dozen on a 3000 px
// scan. Anything below 3.5 px is line noise and anything above 16 px is a room, not a glyph.
const MIN_CIRCLE_RADIUS_PX = 3.5;
const MAX_CIRCLE_RADIUS_PX = 16;
const MAX_SEARCH_RADIUS_PX = 26;

/** Ink map of the drawing: greyscale, Otsu threshold, 1 = ink. */
export function buildInkImage(
  source: HTMLImageElement | HTMLCanvasElement | ImageBitmap,
  maxSide = 3000
): InkImage {
  const naturalWidth = (source as any).naturalWidth || (source as any).width;
  const naturalHeight = (source as any).naturalHeight || (source as any).height;
  const scale = Math.max(naturalWidth, naturalHeight) > maxSide ? maxSide / Math.max(naturalWidth, naturalHeight) : 1;
  const width = Math.max(1, Math.round(naturalWidth * scale));
  const height = Math.max(1, Math.round(naturalHeight * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas is not available for the verifier.');
  ctx.drawImage(source as any, 0, 0, width, height);
  const { data } = ctx.getImageData(0, 0, width, height);

  const grey = new Uint8Array(width * height);
  const histogram = new Array(256).fill(0);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const value = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
    grey[p] = value;
    histogram[value] += 1;
  }

  // Otsu: one threshold for the whole sheet, so a faint photo and a crisp export both work.
  const total = grey.length;
  let sum = 0;
  for (let t = 0; t < 256; t++) sum += t * histogram[t];
  let sumBackground = 0;
  let weightBackground = 0;
  let bestVariance = -1;
  let threshold = 160;
  for (let t = 0; t < 256; t++) {
    weightBackground += histogram[t];
    if (weightBackground === 0) continue;
    const weightForeground = total - weightBackground;
    if (weightForeground === 0) break;
    sumBackground += t * histogram[t];
    const meanBackground = sumBackground / weightBackground;
    const meanForeground = (sum - sumBackground) / weightForeground;
    const variance = weightBackground * weightForeground * (meanBackground - meanForeground) ** 2;
    if (variance > bestVariance) {
      bestVariance = variance;
      threshold = t;
    }
  }
  // Papers are light and ink is dark; keep a floor so a clean white sheet does not read as ink.
  const inkThreshold = Math.min(200, Math.max(60, threshold));

  const ink = new Uint8Array(width * height);
  for (let p = 0; p < grey.length; p++) ink[p] = grey[p] <= inkThreshold ? 1 : 0;

  const inkDilated = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!ink[y * width + x]) continue;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= width) continue;
          inkDilated[yy * width + xx] = 1;
        }
      }
    }
  }

  return { width, height, ink, inkDilated };
}

function inkAt(image: InkImage, x: number, y: number): boolean {
  const xi = Math.round(x);
  const yi = Math.round(y);
  if (xi < 0 || yi < 0 || xi >= image.width || yi >= image.height) return false;
  return image.ink[yi * image.width + xi] === 1;
}

/** First ink distance from a centre along one angle, or -1 when the ray finds nothing. */
function firstInkDistance(image: InkImage, cx: number, cy: number, angle: number, maxRadius: number): number {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  for (let r = 1; r <= maxRadius; r += 1) {
    const xi = Math.round(cx + cos * r);
    const yi = Math.round(cy + sin * r);
    if (xi < 0 || yi < 0 || xi >= image.width || yi >= image.height) return -1;
    if (image.inkDilated[yi * image.width + xi] === 1) return r;
  }
  return -1;
}

interface CircleFit {
  cx: number;
  cy: number;
  radius: number;
  coverage: number;
  variation: number;
  score: number;
}

/**
 * Ring coverage as a function of radius. A drawn circle lights up one radius almost completely
 * and is dark either side of it; a rectangle, a comb, a hatch cell or a letter never does.
 */
function ringCoverage(image: InkImage, cx: number, cy: number, radius: number): number {
  let hits = 0;
  for (let i = 0; i < ANGLES; i++) {
    const angle = (i * 2 * Math.PI) / ANGLES;
    const xi = Math.round(cx + Math.cos(angle) * radius);
    const yi = Math.round(cy + Math.sin(angle) * radius);
    if (xi < 0 || yi < 0 || xi >= image.width || yi >= image.height) continue;
    if (image.inkDilated[yi * image.width + xi] === 1) hits += 1;
  }
  return hits / ANGLES;
}

function fitCircleAt(
  image: InkImage,
  cx: number,
  cy: number,
  maxRadiusPx = MAX_CIRCLE_RADIUS_PX,
  minRadiusPx = MIN_CIRCLE_RADIUS_PX
): CircleFit | null {
  // Search from the largest plausible glyph down: the true ring is the biggest radius that is
  // fully inked, and small radii are just the strokes of whatever is next to the point.
  let bestRadius = 0;
  let bestCoverage = 0;
  for (let radius = maxRadiusPx; radius >= minRadiusPx; radius -= 0.5) {
    const coverage = ringCoverage(image, cx, cy, radius);
    if (coverage >= 0.85) {
      bestCoverage = coverage;
      bestRadius = radius;
      break;
    }
  }
  if (bestRadius === 0) return null;

  // The ring must be a line, not the edge of a solid block: both sides of it go quiet.
  // Recall first: this filter must never throw away a real symbol, so it only refuses points
  // where the ink is a texture or a solid block rather than a drawn ring.
  const inside = ringCoverage(image, cx, cy, Math.max(1, bestRadius - 1.5));
  const outside = ringCoverage(image, cx, cy, bestRadius + 1.5);
  const further = ringCoverage(image, cx, cy, bestRadius + 3);
  if (inside > 0.8 && outside > 0.8) return null;
  if (outside > 0.85 && further > 0.85) return null;

  // Radius stability: a circle's ink sits at one distance; a rounded rectangle does not.
  const radii: number[] = [];
  for (let i = 0; i < ANGLES; i++) {
    const angle = (i * 2 * Math.PI) / ANGLES;
    let found = -1;
    for (let radius = Math.max(1.5, bestRadius - 2); radius <= bestRadius + 2; radius += 0.5) {
      const xi = Math.round(cx + Math.cos(angle) * radius);
      const yi = Math.round(cy + Math.sin(angle) * radius);
      if (xi < 0 || yi < 0 || xi >= image.width || yi >= image.height) continue;
      if (image.inkDilated[yi * image.width + xi] === 1) {
        found = radius;
        break;
      }
    }
    if (found > 0) radii.push(found);
  }
  const mean = radii.reduce((a, b) => a + b, 0) / Math.max(1, radii.length);
  const variance = radii.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, radii.length);
  const variation = mean > 0 ? Math.sqrt(variance) / mean : 1;
  if (variation > 0.2) return null;

  return {
    cx,
    cy,
    radius: bestRadius,
    coverage: bestCoverage,
    variation,
    score: bestCoverage * Math.max(0, 1 - variation / 0.2),
  };
}

/**
 * @param searchRadiusPx how far from the proposed point a glyph may sit. A model that names a grid
 * cell puts the point at the cell centre, so the symbol can be half a cell away; a point that came
 * with its own pixel estimate only needs a few pixels.
 */
function bestCircleNear(
  image: InkImage,
  cx: number,
  cy: number,
  searchRadiusPx = 4,
  maxRadiusPx = MAX_CIRCLE_RADIUS_PX,
  minRadiusPx = MIN_CIRCLE_RADIUS_PX
): CircleFit | null {
  const found: CircleFit[] = [];
  const consider = (x: number, y: number) => {
    const fit = fitCircleAt(image, x, y, maxRadiusPx, minRadiusPx);
    if (fit) found.push(fit);
  };
  const bestOf = (): CircleFit | null =>
    found.reduce<CircleFit | null>((best, fit) => (!best || fit.score > best.score ? fit : best), null);

  if (searchRadiusPx <= 6) {
    for (const [dx, dy] of [[0, 0], [2, 0], [-2, 0], [0, 2], [0, -2], [2, 2], [-2, 2], [2, -2], [-2, -2], [4, 0], [-4, 0], [0, 4], [0, -4]]) {
      consider(cx + dx, cy + dy);
      const quick = bestOf();
      if (quick && quick.score > 0.95) return quick;
    }
    return bestOf();
  }

  // Near the answer the sweep has to be dense: a symbol ring is only about a dozen pixels across,
  // so a lattice with a 30-40 px step walks straight past it and the mark comes back unconfirmed.
  // The first 40 px are searched every 2 px; the rest of the cell only coarsely, which still finds
  // a symbol sitting at the far edge of its cell.
  const nearLimit = Math.min(searchRadiusPx, 40);
  for (let dy = -nearLimit; dy <= nearLimit; dy += 2) {
    for (let dx = -nearLimit; dx <= nearLimit; dx += 2) {
      if (dx * dx + dy * dy > nearLimit * nearLimit) continue;
      consider(cx + dx, cy + dy);
    }
  }
  const nearBest = bestOf();
  if (nearBest) return nearBest;
  const coarse = Math.max(8, Math.round(searchRadiusPx / 4));
  for (let dy = -searchRadiusPx; dy <= searchRadiusPx; dy += coarse) {
    for (let dx = -searchRadiusPx; dx <= searchRadiusPx; dx += coarse) {
      if (dx * dx + dy * dy > searchRadiusPx * searchRadiusPx) continue;
      if (dx * dx + dy * dy < nearLimit * nearLimit) continue;
      consider(cx + dx, cy + dy);
    }
  }
  const coarseBest = bestOf();
  if (!coarseBest) return null;
  const anchorX = coarseBest.cx;
  const anchorY = coarseBest.cy;
  for (let dy = -coarse; dy <= coarse; dy += 2) {
    for (let dx = -coarse; dx <= coarse; dx += 2) {
      consider(anchorX + dx, anchorY + dy);
    }
  }
  return bestOf();
}

/** How much ink sits just outside the circle, and in how many separate runs (a comb has few). */
function structureOutside(image: InkImage, fit: CircleFit): { coverage: number; runs: number } {
  const flags: boolean[] = [];
  for (let i = 0; i < ANGLES; i++) {
    const angle = (i * 2 * Math.PI) / ANGLES;
    let hit = false;
    for (const factor of [1.35, 1.7, 2.1]) {
      const x = fit.cx + Math.cos(angle) * fit.radius * factor;
      const y = fit.cy + Math.sin(angle) * fit.radius * factor;
      if (inkAt(image, x, y) || inkAt(image, x + 1, y) || inkAt(image, x, y + 1)) {
        hit = true;
        break;
      }
    }
    flags.push(hit);
  }
  const coverage = flags.filter(Boolean).length / ANGLES;
  let runs = 0;
  for (let i = 0; i < ANGLES; i++) {
    if (flags[i] && !flags[(i - 1 + ANGLES) % ANGLES]) runs += 1;
  }
  return { coverage, runs };
}

/**
 * @param xPct candidate position on the page, 0..1000 (the app's normalised space)
 */
export function verifyCandidate(
  image: InkImage,
  xPct: number,
  yPct: number,
  searchRadiusPx = 4
): VerificationResult {
  const cx = (xPct / 1000) * image.width;
  const cy = (yPct / 1000) * image.height;
  const toX = (px: number) => (px / image.width) * 1000;
  const toY = (px: number) => (px / image.height) * 1000;

  const fit = bestCircleNear(image, cx, cy, searchRadiusPx);
  if (!fit) {
    return {
      verdict: 'reject',
      score: 0,
      x: xPct,
      y: yPct,
      radiusPx: 0,
      reason: 'no closed circle of symbol size at this point',
    };
  }

  const { coverage, runs } = structureOutside(image, fit);
  const centre = { x: toX(fit.cx), y: toY(fit.cy) };

  // Ink all the way round means a texture, not a symbol sitting on paper.
  if (coverage > 0.82) {
    return {
      verdict: 'reject',
      score: fit.score * 0.3,
      ...centre,
      radiusPx: fit.radius,
      reason: `the circle sits inside a texture (${Math.round(coverage * 100)}% of the ring outside it is inked)`,
    };
  }

  if (coverage < 0.08) {
    return {
      verdict: 'borderline',
      score: fit.score * 0.55,
      ...centre,
      radiusPx: fit.radius,
      reason: 'a clean circle with nothing drawn beside it',
    };
  }

  if (runs > 4) {
    return {
      verdict: 'borderline',
      score: fit.score * 0.6,
      ...centre,
      radiusPx: fit.radius,
      reason: `a circle with ${runs} separate marks around it, which is more than a comb`,
    };
  }

  return {
    verdict: 'match',
    score: Math.min(1, fit.score * (0.75 + Math.min(0.25, coverage))),
    ...centre,
    radiusPx: fit.radius,
    reason: `closed circle r=${fit.radius.toFixed(1)}px (${Math.round(coverage * 100)}% structure outside in ${runs} run(s))`,
  };
}

/**
 * Which side of the room the nearest drawn line sits on.
 *
 * A wall is a long straight line, so looking out from a device in eight directions, the side where
 * ink continues perpendicular to the view is the side a wall runs along. This is read from the
 * sheet, never assumed; when nothing convincing is found the answer is "Unassigned".
 */
export function nearestWallSide(image: InkImage, xPct: number, yPct: number): string {
  const cx = (xPct / 1000) * image.width;
  const cy = (yPct / 1000) * image.height;
  const names = ['North', 'North-East', 'East', 'South-East', 'South', 'South-West', 'West', 'North-West'];

  let best = { index: -1, score: 0 };
  for (let i = 0; i < 8; i++) {
    const angle = (i * Math.PI) / 4 - Math.PI / 2; // -90deg is North
    const nx = Math.cos(angle);
    const ny = Math.sin(angle);
    const px = -ny;
    const py = nx;
    let score = 0;
    for (let distance = 8; distance <= 34; distance += 2) {
      const bx = cx + nx * distance;
      const by = cy + ny * distance;
      if (!inkAt(image, bx, by)) continue;
      // A line runs across the view: ink on both sides at the same distance.
      let along = 0;
      for (const step of [-6, -4, 4, 6]) {
        if (inkAt(image, bx + px * step, by + py * step)) along += 1;
      }
      if (along >= 3) score += 1;
    }
    if (score > best.score) best = { index: i, score };
  }

  // Two solid hits mean a line was found on that side; anything less is noise.
  return best.score >= 2 ? names[best.index] : 'Unassigned';
}

/**
 * How many ticks the comb carries, read from the drawing itself.
 *
 * The model is asked for the tick count on a sheet that has been shrunk to a couple of thousand
 * pixels, where three parallel strokes are two or three pixels apart; it answers 1. The count is
 * therefore read here, from a crop of the drawing at its own resolution: find the ring, then walk
 * a circle just outside it and count the separate runs of ink. One run is the stem, and every
 * further run is one tick, which is how the office's legend draws 1, 2 and 3-gang switches.
 *
 * @param image crop ink map, in pixels
 * @param xPct  mark position inside the crop, 0..1000
 */
export function countCombTicks(
  image: InkImage,
  xPct: number,
  yPct: number,
  searchRadiusPx: number,
  maxRadiusPx = MAX_CIRCLE_RADIUS_PX,
  minRadiusPx = MIN_CIRCLE_RADIUS_PX
): { ticks: number | null; radiusPx: number; note: string } {
  const cx = (xPct / 1000) * image.width;
  const cy = (yPct / 1000) * image.height;
  const fit = bestCircleNear(image, cx, cy, searchRadiusPx, maxRadiusPx, minRadiusPx);
  if (!fit) return { ticks: null, radiusPx: 0, note: 'no ring found in the crop' };

  const samples = 96;
  const radius = fit.radius * 1.9;
  const flags: boolean[] = [];
  for (let i = 0; i < samples; i++) {
    const theta = (i * 2 * Math.PI) / samples;
    flags.push(inkAt(image, fit.cx + radius * Math.cos(theta), fit.cy + radius * Math.sin(theta)));
  }

  const runs: number[] = [];
  let current = 0;
  for (let i = 0; i < samples; i++) {
    if (flags[i]) current += 1;
    else if (current > 0) {
      runs.push(current);
      current = 0;
    }
  }
  if (current > 0) runs.push(current);
  // The scan starts anywhere on the circle: a run that wraps past the first sample is one run.
  if (runs.length >= 2 && flags[0] && flags[samples - 1]) {
    runs[0] += runs[runs.length - 1];
    runs.pop();
  }

  if (runs.length === 0) return { ticks: null, radiusPx: fit.radius, note: 'the ring is closed, nothing crosses it' };
  // One run is the stem the comb sits on; the rest are the ticks. Two ticks need three runs.
  const ticks = Math.max(1, Math.min(4, runs.length - 1));
  const gaps = runs.length;
  const note = `${runs.length} run(s) of ink across the ring (${runs.join('/')} of ${samples}) -> ${ticks} tick(s)`;
  if (gaps === 1 && fit.coverage < 0.9) {
    return { ticks: null, radiusPx: fit.radius, note: `${note}, ring only ${Math.round(fit.coverage * 100)}% closed` };
  }
  return { ticks, radiusPx: fit.radius, note };
}
