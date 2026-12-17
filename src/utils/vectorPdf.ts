/**
 * Reads a vector PDF exported from CAD as geometry, not as a picture.
 *
 * pdf.js hands back the page's operator list, so a CAD-exported PDF gives exact circles and exact
 * tick segments. The switch glyph in this office's legend is a closed circle with a comb of short
 * parallel ticks on one side, and the gang count is the number of ticks, so the whole count can be
 * read from the geometry with no model call, no guessing and no quota.
 *
 * What this cannot do: tell a switch from any other circle-plus-comb on the sheet (a kitchen hob
 * is drawn with the same motif). It reports what the geometry says; the user still sees the marks.
 */

import { DeviceDetection } from '../types';

export interface VectorSymbol {
  /** 0..1000 normalised position, same space the rest of the app uses. */
  x: number;
  y: number;
  radius: number;
  ticks: number;
  /** True when the glyph is a circle with a bare stem: the one-gang shape, flagged for review. */
  bareStem?: boolean;
  filled: boolean;
}

type SubPath = { pts: [number, number][]; closed: boolean };

function parseSubPath(coords: number[]): SubPath {
  const pts: [number, number][] = [];
  let closed = false;
  let i = 0;
  while (i < coords.length) {
    const op = coords[i++];
    if (op === 0 || op === 1) {
      pts.push([coords[i], coords[i + 1]]);
      i += 2;
    } else if (op === 2) {
      const [x1, y1, x2, y2, x3, y3] = [
        coords[i], coords[i + 1], coords[i + 2], coords[i + 3], coords[i + 4], coords[i + 5],
      ];
      const p0 = pts[pts.length - 1] || [x1, y1];
      // Midpoint of the cubic, enough to measure roundness without flattening the whole curve.
      pts.push([
        0.125 * p0[0] + 0.375 * x1 + 0.375 * x2 + 0.125 * x3,
        0.125 * p0[1] + 0.375 * y1 + 0.375 * y2 + 0.125 * y3,
      ]);
      pts.push([x3, y3]);
      i += 6;
    } else if (op === 3 || op === 4) {
      pts.push([coords[i + 2], coords[i + 3]]);
      i += 4;
    } else if (op === 5) {
      closed = true;
    } else {
      i += 1;
    }
  }
  if (!closed && pts.length > 2) {
    const first = pts[0];
    const last = pts[pts.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) < 1.5) closed = true;
  }
  return { pts, closed };
}

function asCircle(sub: SubPath): { cx: number; cy: number; r: number } | null {
  if (!sub.closed || sub.pts.length < 8) return null;
  const n = sub.pts.length;
  const cx = sub.pts.reduce((sum, p) => sum + p[0], 0) / n;
  const cy = sub.pts.reduce((sum, p) => sum + p[1], 0) / n;
  const radii = sub.pts.map(p => Math.hypot(p[0] - cx, p[1] - cy));
  const r = radii.reduce((a, b) => a + b, 0) / n;
  if (r < 2) return null;
  const deviation = radii.reduce((a, b) => a + Math.abs(b - r), 0) / n / r;
  if (deviation > 0.08) return null;
  return { cx, cy, r };
}

/**
 * @param operatorList page.getOperatorList() result
 * @param viewport page.getViewport({ scale: 1 }) — only width/height are used
 */
export function extractVectorSymbols(
  operatorList: { fnArray: number[]; argsArray: any[] },
  viewport: { width: number; height: number; transform?: number[] },
  ops: {
    constructPath: number;
    fill: number;
    eoFill: number;
    fillStroke: number;
    eoFillStroke: number;
    save?: number;
    restore?: number;
    transform?: number;
    paintFormXObjectBegin?: number;
    paintFormXObjectEnd?: number;
  }
): VectorSymbol[] {
  const circles: { cx: number; cy: number; r: number; filled: boolean }[] = [];
  const segments: { a: [number, number]; b: [number, number]; len: number; ang: number }[] = [];

  // The path coordinates in the display list are in the page's own content space, not in device
  // space: an AutoCAD sheet draws its plan at a large scale and lets the page transform shrink it,
  // so the raw numbers run to tens of thousands on an A2 page. The canvas renderer applies the
  // matrix as it paints; we have to do the same, or every symbol lands in the wrong place.
  const mul = (a: number[], b: number[]) => [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
  let ctm: number[] = (viewport.transform && viewport.transform.length === 6
    ? viewport.transform.slice()
    : [1, 0, 0, 1, 0, 0]) as number[];
  const ctmStack: number[][] = [];
  const toDevice = (p: [number, number]): [number, number] => [
    ctm[0] * p[0] + ctm[2] * p[1] + ctm[4],
    ctm[1] * p[0] + ctm[3] * p[1] + ctm[5],
  ];

  for (let i = 0; i < operatorList.fnArray.length; i++) {
    const fn = operatorList.fnArray[i];
    if (ops.save !== undefined && fn === ops.save) {
      ctmStack.push(ctm.slice());
      continue;
    }
    if (ops.restore !== undefined && fn === ops.restore) {
      const prev = ctmStack.pop();
      if (prev) ctm = prev;
      continue;
    }
    if (ops.transform !== undefined && fn === ops.transform) {
      const m = operatorList.argsArray[i];
      if (m && m.length === 6) ctm = mul(ctm, m);
      continue;
    }
    if (ops.paintFormXObjectBegin !== undefined && fn === ops.paintFormXObjectBegin) {
      ctmStack.push(ctm.slice());
      const m = operatorList.argsArray[i]?.[0];
      if (m && m.length === 6) ctm = mul(ctm, m);
      continue;
    }
    if (ops.paintFormXObjectEnd !== undefined && fn === ops.paintFormXObjectEnd) {
      const prev = ctmStack.pop();
      if (prev) ctm = prev;
      continue;
    }
    if (fn !== ops.constructPath) continue;
    const args = operatorList.argsArray[i];
    if (!args) continue;
    const paintOp = args[0];
    const filled =
      paintOp === ops.fill || paintOp === ops.eoFill || paintOp === ops.fillStroke || paintOp === ops.eoFillStroke;
    const subPaths: number[][] = Array.isArray(args[1]) ? args[1] : [];
    for (const raw of subPaths) {
      const sub0 = parseSubPath(Array.from(raw as number[]));
      const sub = { ...sub0, pts: sub0.pts.map(p => toDevice(p as [number, number])) };
      const circle = asCircle(sub);
      if (circle) {
        circles.push({ ...circle, filled });
        continue;
      }
      for (let k = 1; k < sub.pts.length; k++) {
        const a = sub.pts[k - 1];
        const b = sub.pts[k];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len > 0.5) {
          segments.push({ a, b, len, ang: Math.atan2(b[1] - a[1], b[0] - a[0]) });
        }
      }
    }
  }

  const symbols: VectorSymbol[] = [];
  for (const circle of circles) {
    const near = segments.filter(segment => {
      const mx = (segment.a[0] + segment.b[0]) / 2;
      const my = (segment.a[1] + segment.b[1]) / 2;
      const distance = Math.hypot(mx - circle.cx, my - circle.cy);
      return (
        distance > circle.r * 0.9 &&
        distance < circle.r * 3.4 &&
        segment.len > circle.r * 0.45 &&
        segment.len < circle.r * 3
      );
    });

    // A switch glyph is a stem leaving the circle with a comb of short parallel ticks across its
    // outer end. Wall lines, dimension lines and hatching are parallel segments too, so a comb is
    // only counted against a stem: it must be perpendicular to it, sit at its outer end, and stay
    // in a narrow band either side of the stem axis. Counting "parallel segments near a circle"
    // found 35-56 ticks per symbol on a real AutoCAD sheet.
    let bestTicks = 0;
    let bestAngle: number | null = null;
    let bestStemEnd = 0;
    for (const stem of near) {
      const sx = (stem.a[0] + stem.b[0]) / 2;
      const sy = (stem.a[1] + stem.b[1]) / 2;
      const ang = Math.atan2(sy - circle.cy, sx - circle.cx);
      const cos = Math.cos(ang);
      const sin = Math.sin(ang);
      const along = (sx - circle.cx) * cos + (sy - circle.cy) * sin;
      if (along < circle.r * 1.1 || along > circle.r * 2.6) continue;
      // The stem has to start at the ring and stop shortly after it. A wall or dimension line that
      // merely passes nearby has its far end much further out, and must not count as a stem.
      const dA = Math.hypot(stem.a[0] - circle.cx, stem.a[1] - circle.cy);
      const dB = Math.hypot(stem.b[0] - circle.cx, stem.b[1] - circle.cy);
      const nearEnd = Math.min(dA, dB);
      const farEnd = Math.max(dA, dB);
      if (nearEnd > circle.r * 1.9 || farEnd > circle.r * 3.6 || farEnd < circle.r * 1.6) continue;

      let ticks = 0;
      for (const segment of near) {
        if (Math.abs(Math.sin(segment.ang - ang)) < 0.85) continue;
        const mx = (segment.a[0] + segment.b[0]) / 2;
        const my = (segment.a[1] + segment.b[1]) / 2;
        const t = (mx - circle.cx) * cos + (my - circle.cy) * sin;
        const lateral = -(mx - circle.cx) * sin + (my - circle.cy) * cos;
        if (t < circle.r * 1.5 || t > circle.r * 3.1) continue;
        if (Math.abs(lateral) > circle.r * 1.1) continue;
        if (segment.len < circle.r * 0.6 || segment.len > circle.r * 2.2) continue;
        // A tick crosses the stem: its two ends fall on opposite sides of the stem axis.
        const lA = -(segment.a[0] - circle.cx) * sin + (segment.a[1] - circle.cy) * cos;
        const lB = -(segment.b[0] - circle.cx) * sin + (segment.b[1] - circle.cy) * cos;
        if (lA * lB >= 0) continue;
        ticks += 1;
      }
      if (ticks > 4) continue;
      if (ticks > bestTicks || (ticks === bestTicks && bestAngle === null)) {
        bestTicks = ticks;
        bestAngle = ang;
        bestStemEnd = along;
      }
    }

    // A circle with no stem at all is not a switch: a door swing, a speaker or a camera ring.
    if (bestAngle === null) continue;

    symbols.push({
      x: (circle.cx / Math.max(1, viewport.width)) * 1000,
      y: (circle.cy / Math.max(1, viewport.height)) * 1000,
      radius: circle.r,
      // A bare stem is the one-gang glyph. It is the same shape as a circle that happens to sit
      // next to a wall line, so it is reported and flagged for review rather than trusted.
      ticks: bestTicks === 0 ? 1 : bestTicks,
      bareStem: bestTicks === 0,
      filled: circle.filled,
    });
  }
  return symbols;
}

/** Turns the geometry into detections: a circle with at least one tick is a switch. */
export function vectorSymbolsToDetections(
  symbols: VectorSymbol[],
  base: { projectId: string; drawingId: string; pageNumber: number; idPrefix?: string }
): Partial<DeviceDetection>[] {
  return symbols
    .filter(symbol => symbol.ticks >= 1 && symbol.ticks <= 4)
    .map((symbol, index) => ({
      id: `${base.idPrefix || 'det-vector'}-${Date.now()}-${index}`,
      projectId: base.projectId,
      drawingId: base.drawingId,
      pageNumber: base.pageNumber,
      category: 'light_switch',
      gangCount: symbol.ticks,
      strokeCount: symbol.ticks,
      way: symbol.filled ? 'twoWay' : 'oneWay',
      subType: `${symbol.ticks}-Gang ${symbol.filled ? 'Two Way ' : ''}Switch`,
      room: 'Unknown Room',
      x: symbol.x,
      y: symbol.y,
      status: 'approved',
      source: 'cad_vector',
      needsReview: symbol.bareStem === true,
      notes: symbol.bareStem
        ? 'Read from the PDF linework: a closed circle with a bare stem and no comb, which is the one-gang shape but also the shape of a circle beside a wall line. Check this one.'
        : `Read from the PDF linework: a closed circle with ${symbol.ticks} parallel tick(s), ${symbol.filled ? 'filled' : 'hollow'}.`,
      isZigbeeRouter: false,
    }));
}

/**
 * What a PDF page is actually made of.
 *
 * A CAD export is linework: hundreds or thousands of path operations and no bitmap. A drawing that
 * someone opened in Preview and re-saved as PDF is one photograph with a handful of clip paths
 * around it. The difference matters because only real linework can give an exact count, and the
 * app must not label a picture "PDF vector · offline".
 */
export interface PageLinework {
  /** constructPath operations: every stroke, fill and outline the page draws itself. */
  pathOps: number;
  /** Embedded bitmaps painted onto the page. */
  imageOps: number;
  /** True when the page is a picture wrapped in a PDF: a bitmap and almost no linework. */
  imageOnly: boolean;
}

/** A CAD sheet this size draws hundreds of paths; a wrapped screenshot draws a few clip rectangles. */
const VECTOR_PATH_FLOOR = 40;

export function inspectPageLinework(
  operatorList: { fnArray: number[] },
  ops: Record<string, number | undefined>
): PageLinework {
  let pathOps = 0;
  let imageOps = 0;
  const imageFns = [
    ops.paintImageXObject,
    ops.paintInlineImageXObject,
    ops.paintImageMaskXObject,
    ops.paintImageXObjectRepeat,
    ops.paintImageMaskXObjectRepeat,
    ops.paintSolidColorImageMask,
  ].filter((v): v is number => typeof v === 'number');

  for (const fn of operatorList.fnArray) {
    if (fn === ops.constructPath) pathOps += 1;
    else if (imageFns.includes(fn)) imageOps += 1;
  }

  return {
    pathOps,
    imageOps,
    imageOnly: imageOps >= 1 && pathOps < VECTOR_PATH_FLOOR,
  };
}
