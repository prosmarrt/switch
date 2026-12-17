/**
 * Deterministic glyph recognition on the drawing's ink map. No model, no guessing.
 *
 * A switch symbol on this office's drawings is a small circle with a stem, and a comb of short
 * parallel strokes at the end of the stem. The number of strokes is the gang count, a filled
 * circle is two-way, a circle inside a circle is a dimmer. This module measures exactly those
 * things from pixels and classifies from the measurements alone.
 *
 * Not wired into the app yet: it is being validated against the reference count on the user's own
 * plan before it is allowed to produce a quantity. See the notes at the bottom for the measured
 * numbers and the known failure families.
 */

import { InkImage } from './markVerifier';

export type GlyphCategory =
  | 'light_switch'
  | 'dimmer'
  | 'double_dimmer'
  | 'light_socket'
  | 'floor_light_socket'
  | 'unknown';

export interface GlyphMeasurement {
  /** 0..1000 page units. */
  x: number;
  y: number;
  radiusPx: number;
  ringCoverage: number;
  /** Ink in the middle of the circle: a filled dot means two-way. */
  centreFill: number;
  /** Coverage of a ring at 0.45 r with a clear centre: a dimmer is a circle inside a circle. */
  innerRing: number;
  /** How many radial stems leave the circle. A switch has one, or two for a twin symbol. */
  stems: number;
  /** Parallel strokes at the end of each stem; the largest is the gang count. */
  combs: number[];
  ticks: number;
  /** Fraction of angles where the ink is a solid band at 1.3 r, 1.9 r and 2.6 r. */
  bandScore: number;
  category: GlyphCategory;
  gangCount: number | null;
  way: 'oneWay' | 'twoWay' | null;
  /** False when the measurement does not add up to a device. */
  accepted: boolean;
  reason: string;
}

function inkAt(image: InkImage, x: number, y: number): boolean {
  const xi = Math.round(x);
  const yi = Math.round(y);
  if (xi < 0 || yi < 0 || xi >= image.width || yi >= image.height) return false;
  return image.ink[yi * image.width + xi] === 1;
}

function ringCoverage(image: InkImage, cx: number, cy: number, radius: number, samples = 48, earlyExit = false): number {
  let hits = 0;
  const allowedMisses = Math.floor(samples * 0.12);
  for (let i = 0; i < samples; i++) {
    const angle = (i * 2 * Math.PI) / samples;
    let hit = false;
    for (const dr of [-0.6, 0, 0.6]) {
      if (inkAt(image, cx + Math.cos(angle) * (radius + dr), cy + Math.sin(angle) * (radius + dr))) {
        hit = true;
        break;
      }
    }
    if (hit) hits += 1;
    else if (earlyExit && samples - i + hits < allowedMisses) return hits / samples;
  }
  return hits / samples;
}

interface CircleCandidate {
  x: number;
  y: number;
  r: number;
  coverage: number;
}

/** Small circles in the size range a symbol can have on this drawing. */
export function findGlyphCircles(
  image: InkImage,
  options: { minRadiusPx?: number; maxRadiusPx?: number; step?: number } = {}
): CircleCandidate[] {
  const minR = options.minRadiusPx ?? 3.5;
  const maxR = options.maxRadiusPx ?? 12;
  const step = options.step ?? 4;
  const found: CircleCandidate[] = [];

  for (let y = Math.ceil(minR) + 1; y < image.height - minR - 1; y += step) {
    for (let x = Math.ceil(minR) + 1; x < image.width - minR - 1; x += step) {
      if (!inkAt(image, x, y) && !inkAt(image, x + 1, y) && !inkAt(image, x, y + 1)) continue;
      for (let r = maxR; r >= minR; r -= 0.5) {
        const coverage = ringCoverage(image, x, y, r, 40, true);
        if (coverage >= 0.9) {
          found.push({ x, y, r, coverage });
          break;
        }
      }
    }
  }

  found.sort((a, b) => b.coverage - a.coverage || b.r - a.r);
  const kept: CircleCandidate[] = [];
  for (const candidate of found) {
    if (kept.some(k => Math.hypot(k.x - candidate.x, k.y - candidate.y) < Math.max(k.r, candidate.r) * 1.6)) continue;
    kept.push(candidate);
  }
  return kept;
}

/** Stems, combs, fill and inner ring for one circle. */
export function measureGlyph(image: InkImage, circle: CircleCandidate): GlyphMeasurement {
  const radial: number[] = [];
  for (let i = 0; i < 360; i += 1) {
    const angle = (i * Math.PI) / 180;
    let run = 0;
    for (let r = circle.r * 1.15; r <= circle.r * 2.6; r += 0.5) {
      if (inkAt(image, circle.x + Math.cos(angle) * r, circle.y + Math.sin(angle) * r)) run += 1;
    }
    radial.push(run);
  }

  const threshold = Math.max(2, Math.round(circle.r * 0.6));
  const runs: [number, number][] = [];
  let start = -1;
  for (let i = 0; i < 360; i++) {
    if (radial[i] >= threshold && start === -1) start = i;
    else if (radial[i] < threshold && start !== -1) {
      runs.push([start, i - 1]);
      start = -1;
    }
  }
  if (start !== -1) runs.push([start, 359]);
  if (runs.length > 1 && runs[0][0] === 0 && runs[runs.length - 1][1] === 359) {
    const last = runs.pop()!;
    runs[0] = [last[0] - 360, runs[0][1]];
  }
  const stems = runs.filter(([a, b]) => b - a <= 12);

  const combs = stems.map(([a, b]) => {
    const mid = (((a + b) / 2) * Math.PI) / 180;
    let endR = circle.r * 1.6;
    for (let r = circle.r * 1.4; r <= circle.r * 3.2; r += 0.5) {
      if (inkAt(image, circle.x + Math.cos(mid) * r, circle.y + Math.sin(mid) * r)) endR = r;
    }
    const px = -Math.sin(mid);
    const py = Math.cos(mid);
    let ticks = 0;
    let inRun = false;
    for (let s = -circle.r * 2.2; s <= circle.r * 2.2; s += 0.5) {
      const x = circle.x + Math.cos(mid) * (endR + 0.8) + px * s;
      const y = circle.y + Math.sin(mid) * (endR + 0.8) + py * s;
      const ink = inkAt(image, x, y);
      if (ink && !inRun) {
        ticks += 1;
        inRun = true;
      } else if (!ink) inRun = false;
    }
    return ticks;
  });

  let centreInk = 0;
  let centreSamples = 0;
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      if (inkAt(image, circle.x + dx, circle.y + dy)) centreInk += 1;
      centreSamples += 1;
    }
  }
  const centreFill = centreInk / centreSamples;
  const innerRing = ringCoverage(image, circle.x, circle.y, Math.max(1.5, circle.r * 0.45), 32);

  let bandAngles = 0;
  for (let i = 0; i < 72; i++) {
    const angle = (i * 2 * Math.PI) / 72;
    const p1 = inkAt(image, circle.x + Math.cos(angle) * circle.r * 1.3, circle.y + Math.sin(angle) * circle.r * 1.3);
    const p2 = inkAt(image, circle.x + Math.cos(angle) * circle.r * 1.9, circle.y + Math.sin(angle) * circle.r * 1.9);
    const p3 = inkAt(image, circle.x + Math.cos(angle) * circle.r * 2.6, circle.y + Math.sin(angle) * circle.r * 2.6);
    if (p1 && p2 && p3) bandAngles += 1;
  }
  const bandScore = bandAngles / 72;

  const ticks = combs.length > 0 ? Math.max(...combs) : 0;
  const isDimmer = innerRing > 0.7 && centreFill < 0.35;
  const category: GlyphCategory = isDimmer ? 'dimmer' : 'light_switch';
  const accepted =
    !isDimmer && (stems.length === 1 || stems.length === 2) && ticks >= 1 && ticks <= 4 && bandScore < 0.35;

  return {
    x: (circle.x / image.width) * 1000,
    y: (circle.y / image.height) * 1000,
    radiusPx: circle.r,
    ringCoverage: circle.coverage,
    centreFill,
    innerRing,
    stems: stems.length,
    combs,
    ticks,
    bandScore,
    category,
    gangCount: accepted ? ticks : null,
    way: accepted ? (centreFill > 0.5 ? 'twoWay' : 'oneWay') : null,
    accepted,
    reason: accepted
      ? `${stems.length} stem(s), ${ticks} tick(s), ${centreFill > 0.5 ? 'filled' : 'hollow'}`
      : isDimmer
      ? 'circle inside a circle'
      : `${stems.length} stem(s) / ${ticks} tick(s) / band ${bandScore.toFixed(2)}: not a switch glyph`,
  };
}

export function recogniseGlyphs(
  image: InkImage,
  options: { minRadiusPx?: number; maxRadiusPx?: number } = {}
): GlyphMeasurement[] {
  return findGlyphCircles(image, options).map(circle => measureGlyph(image, circle));
}

/**
 * Measured on the user's plan (2026-12-17), no model involved. First pass, loose thresholds:
 *   1346x960 : 14 accepted  -> but the crop review showed at least 3 of the 5 "twin stem" hits are
 *              a wall-light cluster, a window sill and a sink. The number matched the reference by
 *              coincidence, not by accuracy.
 *   Tightening to "a real comb on one stem" (stroke length 0.35-2.2 r, stem 0.6-2.6 r):
 *   1346x960 : 3 accepted, 1280x913 : 6 accepted — now too strict.
 *   Upscaling the ink map 3x before measuring: 1280x913 : 9, 1346x960 : 19, hatch : 142. Upscaling
 *   does not settle it either, so the tick geometry is ambiguous at this drawing style and size.
 *
 * Conclusion: threshold tuning cannot make this reliable on a 1300 px copy. Either the original
 * file (2000 px+ long side, or the vector PDF/DXF) or a learned glyph model is needed. Do not ship
 * this as a counting source on a screenshot.
 *
 * Earlier measurement, kept for the record:
 *   1346x960 copy  : 14 accepted glyphs, ticks 1x3 / 2x3 / 3x3 / 4x5, five with two stems.
 *   1280x913 copy  : 26 accepted, but 15 of them are one false family along the thick black border
 *                    band on the right edge, where the band's rounded ends read as circles.
 *   hatch sheet    : 64 accepted, so a hatch page must still be refused by the page-shape gate.
 *
 * Resolution: at 1280 px wide the ticks are 2-3 px, which is why the border band and the hatch
 * score at all. The recogniser wants the long side at 2000 px or more, i.e. the original file
 * rather than a phone screenshot.
 */
