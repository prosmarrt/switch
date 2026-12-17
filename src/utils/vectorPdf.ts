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
  /** Total ticks across every comb: the gang count of the symbol. */
  ticks: number;
  /** Ticks on each comb, one entry per comb. A comb is one physical switch. */
  ticksPerComb: number[];
  /** Number of combs: the number of physical switches drawn at this position. */
  combs: number;
  /** True when a comb is a bare stem with no ticks: the one-gang shape, flagged for review. */
  bareStem?: boolean;
  filled: boolean;
}

export type SubPath = { pts: [number, number][]; closed: boolean };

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

export function asCircle(sub: SubPath, minRadius = 2): { cx: number; cy: number; r: number } | null {
  if (!sub.closed || sub.pts.length < 8) return null;
  const n = sub.pts.length;
  const cx = sub.pts.reduce((sum, p) => sum + p[0], 0) / n;
  const cy = sub.pts.reduce((sum, p) => sum + p[1], 0) / n;
  const radii = sub.pts.map(p => Math.hypot(p[0] - cx, p[1] - cy));
  const r = radii.reduce((a, b) => a + b, 0) / n;
  if (r < minRadius) return null;
  const deviation = radii.reduce((a, b) => a + Math.abs(b - r), 0) / n / r;
  if (deviation > 0.12) return null;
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
  const frames: { x0: number; y0: number; x1: number; y1: number }[] = [];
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
      // A legend or title table is a big closed rectangle. The samples drawn inside it are keys to
      // the symbols, not symbols on the plan, so they must not be counted.
      if (sub.closed && sub.pts.length >= 4 && sub.pts.length <= 8) {
        const xs = sub.pts.map(p => p[0]);
        const ys = sub.pts.map(p => p[1]);
        const w = Math.max(...xs) - Math.min(...xs);
        const h = Math.max(...ys) - Math.min(...ys);
        const pageArea = Math.max(1, viewport.width * viewport.height);
        if (w * h > pageArea * 0.02 && w * h < pageArea * 0.4) {
          frames.push({ x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) });
        }
      }
      // A symbol is built from short strokes. A wall is a long polyline, and a long polyline is
      // made of many short segments that would otherwise be counted as ticks, so the whole subpath
      // is skipped once its own extent is bigger than a symbol.
      const xs = sub.pts.map(q => q[0]);
      const ys = sub.pts.map(q => q[1]);
      const subDiag = Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
      const pageDiag = Math.hypot(viewport.width, viewport.height) || 1;
      if (subDiag > pageDiag * 0.013) continue;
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
  return symbolsFromGeometry(circles, frames, segments, viewport);
}

/**
 * The counting rule itself, shared by every geometry source.
 *
 * The PDF path feeds it device-space circles and strokes from pdf.js; the DXF path feeds it the
 * same circles and strokes read from the drawing's own entities. Both must produce the same
 * numbers for the same symbol, so the rule lives in one place.
 */
export function symbolsFromGeometry(
  circles: { cx: number; cy: number; r: number; filled: boolean }[],
  frames: { x0: number; y0: number; x1: number; y1: number }[],
  segments: { a: [number, number]; b: [number, number]; len: number; ang: number }[],
  viewport: { width: number; height: number }
): VectorSymbol[] {
  // Everything below is measured in multiples of the circle's own radius, so it holds at any
  // viewport scale. Only the two absolute length gates are expressed against the page diagonal.
  const diagonal = Math.hypot(viewport.width, viewport.height) || 1;
  const minStroke = diagonal * 0.001;
  const maxStroke = diagonal * 0.0113;
  const strokes = segments.filter(seg => seg.len >= minStroke && seg.len <= maxStroke);

  const symbols: VectorSymbol[] = [];
  for (const circle of circles) {
    const r = circle.r;
    if (r < diagonal * 0.001 || r > diagonal * 0.004) continue;
    if (frames.some(f => circle.cx > f.x0 && circle.cx < f.x1 && circle.cy > f.y0 && circle.cy < f.y1)) continue;
    // On this sheet the switch glyph is an empty ring. A hatched disc (the socket outlet symbol)
    // carries short strokes inside the ring, and the filled discs are cameras and speakers.
    if (circle.filled) continue;
    const inside = strokes.filter(t => {
      const mx = (t.a[0] + t.b[0]) / 2;
      const my = (t.a[1] + t.b[1]) / 2;
      return Math.hypot(mx - circle.cx, my - circle.cy) < r * 0.85;
    });
    if (inside.length >= 2) continue;

    // A switch glyph is a circle with one or more stems, and each stem carries a comb of short
    // parallel ticks across its outer end. Per the drawing's own rule: each comb is one physical
    // switch, and the ticks on that comb are its gangs. A symbol with two combs is two switches,
    // not one two-way switch.
    const found: { ang: number; ticks: number }[] = [];
    for (const stem of strokes) {
      // A stem points straight out of the circle, so its own line passes through the centre.
      const vx = stem.b[0] - stem.a[0];
      const vy = stem.b[1] - stem.a[1];
      const vlen = Math.hypot(vx, vy) || 1;
      const perpendicular = Math.abs((circle.cx - stem.a[0]) * vy - (circle.cy - stem.a[1]) * vx) / vlen;
      if (perpendicular > r * 0.5) continue;
      const dA = Math.hypot(stem.a[0] - circle.cx, stem.a[1] - circle.cy);
      const dB = Math.hypot(stem.b[0] - circle.cx, stem.b[1] - circle.cy);
      const nearEnd = Math.min(dA, dB);
      const farEnd = Math.max(dA, dB);
      if (nearEnd > r * 2.4 || farEnd > r * 9 || farEnd < r * 3) continue;

      const ang = Math.atan2((stem.a[1] + stem.b[1]) / 2 - circle.cy, (stem.a[0] + stem.b[0]) / 2 - circle.cx);
      const cos = Math.cos(ang);
      const sin = Math.sin(ang);

      // A comb is a set of ticks that are short, perpendicular to the stem, and sit together at the
      // stem's far end. Counting them where they cluster is what keeps a dashed ceiling line or a
      // piece of furniture detail from being read as a comb.
      // Collect the perpendicular strokes at the stem's far end, then keep only those that are
      // evenly spaced with their neighbours: a real comb is a regular series, while a wall or a
      // dash line that happens to cross the stem is not part of the series.
      const cands: { along: number; len: number }[] = [];
      for (const t of strokes) {
        if (t === stem) continue;
        if (Math.abs(Math.sin(t.ang - ang)) < 0.85) continue;
        const mx = (t.a[0] + t.b[0]) / 2;
        const my = (t.a[1] + t.b[1]) / 2;
        const along = (mx - circle.cx) * cos + (my - circle.cy) * sin;
        const lateral = -(mx - circle.cx) * sin + (my - circle.cy) * cos;
        if (along < farEnd - r * 3 || along > farEnd + r * 1.5) continue;
        if (Math.abs(lateral) > r * 1.6) continue;
        if (t.len < r * 0.8 || t.len > r * 3.2) continue;
        cands.push({ along, len: t.len });
      }
      // A comb is a regular series: every stroke the same length, every gap the same, measured
      // against the glyph radius (this drawing: length 1.66-1.7 r, gap 0.67-0.7 r). Hatched
      // strokes inside a socket, doubled wall lines and arc fragments fall outside those windows.
      const series = cands.filter(c => c.len >= r * 1.6 && c.len <= r * 1.85);
      series.sort((a, b) => a.along - b.along);
      let ticks = 0;
      let run = series.length > 0 ? 1 : 0;
      let best = run;
      for (let i = 1; i < series.length; i++) {
        const gap = series[i].along - series[i - 1].along;
        if (gap >= r * 0.55 && gap <= r * 0.85) {
          run += 1;
          best = Math.max(best, run);
        } else {
          run = 1;
        }
      }
      ticks = best;
      if (ticks < 2) continue;                                  // a comb needs at least two ticks
      if (found.some(f => Math.abs(Math.sin(f.ang - ang)) < 0.42)) continue;
      found.push({ ang, ticks: Math.min(ticks, 4) });
    }

    if (found.length === 0) continue;                           // no comb: not a switch
    const ticksPerComb = found.map(f => f.ticks);
    symbols.push({
      x: (circle.cx / Math.max(1, viewport.width)) * 1000,
      y: (circle.cy / Math.max(1, viewport.height)) * 1000,
      radius: r,
      ticks: ticksPerComb.reduce((a, b) => a + b, 0),
      ticksPerComb,
      combs: ticksPerComb.length,
      bareStem: false,
      filled: circle.filled,
    });
  }
  return symbols;
}

/**
 * Turns the geometry into detections.
 *
 * The drawing's rule, in the user's words: each comb is one switch, and the ticks on that comb are
 * its gang count. A symbol drawn with two combs is two physical switches, each of its own gang, not
 * one switch with two ways. So one detection is emitted per comb.
 */
export function vectorSymbolsToDetections(
  symbols: VectorSymbol[],
  base: { projectId: string; drawingId: string; pageNumber: number; idPrefix?: string }
): Partial<DeviceDetection>[] {
  const out: Partial<DeviceDetection>[] = [];
  let index = 0;
  for (const symbol of symbols) {
    const combs = symbol.ticksPerComb && symbol.ticksPerComb.length > 0 ? symbol.ticksPerComb : [symbol.ticks];
    for (const ticks of combs) {
      const gang = Math.min(4, Math.max(1, ticks));
      out.push({
        id: `${base.idPrefix || 'det-vector'}-${Date.now()}-${index++}`,
        projectId: base.projectId,
        drawingId: base.drawingId,
        pageNumber: base.pageNumber,
        category: 'light_switch',
        gangCount: gang,
        strokeCount: gang,
        // A filled circle is the two-way drawing convention; the number of combs says nothing
        // about one-way versus two-way.
        way: symbol.filled ? 'twoWay' : 'oneWay',
        subType: `${gang}-Gang ${symbol.filled ? 'Two Way ' : ''}Switch`,
        room: 'Unknown Room',
        x: symbol.x,
        y: symbol.y,
        status: 'approved',
        source: 'cad_vector',
        needsReview: symbol.bareStem === true,
        notes: symbol.bareStem
          ? 'Read from the PDF linework: a comb with no ticks, which is the one-gang shape but also the shape of a circle beside a wall line. Check this one.'
          : `Read from the PDF linework: one comb with ${gang} tick(s), ${symbol.filled ? 'filled' : 'hollow'} circle.` +
            (combs.length > 1 ? ` This symbol has ${combs.length} combs, so it is ${combs.length} physical switches.` : ''),
        isZigbeeRouter: false,
      });
    }
  }
  return out;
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
