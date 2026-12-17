/**
 * Reads a DXF's own geometry and hands it to the same counting rule the PDF linework uses.
 *
 * A DXF is the drawing itself, so it needs no rendering step: circles are circles, stems are
 * stems and combs are strokes. What it does need is the same normalisation the PDF path gets
 * from the page viewport, otherwise the rule's windows (all expressed against the page diagonal
 * and the glyph radius) would be measuring in the wrong units.
 *
 * Coordinates are flipped into a top-down space here, because that is the space the app's
 * detections and its canvas use.
 */

import { asCircle, SubPath, symbolsFromGeometry, VectorSymbol } from './vectorPdf';

export interface Box {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface Frame {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface Pt {
  x: number;
  y: number;
}

function vertexList(ent: any): Pt[] {
  const raw = Array.isArray(ent?.vertices) ? ent.vertices : [];
  return raw.filter((v: any) => Number.isFinite(v?.x) && Number.isFinite(v?.y));
}

function isClosed(ent: any, pts: Pt[]): boolean {
  if (ent?.shape === true || ent?.closed === true) return true;
  if (pts.length < 3) return false;
  const a = pts[0];
  const b = pts[pts.length - 1];
  return Math.hypot(a.x - b.x, a.y - b.y) < 0.05;
}

/**
 * Every circle, short stroke and legend box in the drawing, in the top-down space.
 */
export function dxfGeometry(entities: any[], box: Box): {
  circles: { cx: number; cy: number; r: number; filled: boolean }[];
  frames: Frame[];
  segments: { a: [number, number]; b: [number, number]; len: number; ang: number }[];
  viewport: { width: number; height: number };
} {
  const spanX = Math.max(box.maxX - box.minX, 1);
  const spanY = Math.max(box.maxY - box.minY, 1);
  const pageDiag = Math.hypot(spanX, spanY) || 1;
  const pageArea = Math.max(1, spanX * spanY);

  const fx = (x: number) => x - box.minX;
  const fy = (y: number) => box.maxY - y;

  const circles: { cx: number; cy: number; r: number; filled: boolean }[] = [];
  const frames: Frame[] = [];
  const segments: { a: [number, number]; b: [number, number]; len: number; ang: number }[] = [];

  const addSegment = (p: Pt, q: Pt) => {
    const a: [number, number] = [fx(p.x), fy(p.y)];
    const b: [number, number] = [fx(q.x), fy(q.y)];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len > 0) segments.push({ a, b, len, ang: Math.atan2(b[1] - a[1], b[0] - a[0]) });
  };

  for (const ent of entities) {
    const type = String(ent?.type || '').toUpperCase();

    if (type === 'CIRCLE' && ent.center && Number.isFinite(ent.radius)) {
      circles.push({ cx: fx(ent.center.x), cy: fy(ent.center.y), r: ent.radius, filled: false });
      continue;
    }

    const pts = vertexList(ent);
    if (pts.length < 2) continue;
    const closed = isClosed(ent, pts);

    // A closed ring of many vertices is a circle drawn as a polyline (a CAD export that flattened
    // its arcs). That ring is a symbol body, not a set of strokes.
    if (closed && pts.length >= 8) {
      const sub: SubPath = { pts: pts.map(p => [fx(p.x), fy(p.y)] as [number, number]), closed: true };
      const circle = asCircle(sub, 0);
      if (circle) {
        circles.push({ ...circle, filled: false });
        continue;
      }
    }

    // A legend or title-block cell: a small closed box. The samples drawn inside it are keys to
    // the legend, not devices on the plan.
    if (closed && pts.length >= 4 && pts.length <= 8) {
      const xs = pts.map(p => fx(p.x));
      const ys = pts.map(p => fy(p.y));
      const w = Math.max(...xs) - Math.min(...xs);
      const h = Math.max(...ys) - Math.min(...ys);
      if (w * h > pageArea * 0.002 && w * h < pageArea * 0.4) {
        frames.push({ x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) });
      }
    }

    // Walls, room outlines and circuit runs are long polylines made of short edges; without this
    // gate their edges would be read as ticks.
    const xs = pts.map(p => p.x);
    const ys = pts.map(p => p.y);
    const subDiag = Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
    if (subDiag > pageDiag * 0.013) continue;

    for (let i = 1; i < pts.length; i++) addSegment(pts[i - 1], pts[i]);
    if (closed && pts.length > 2) addSegment(pts[pts.length - 1], pts[0]);
  }

  return { circles, frames, segments, viewport: { width: spanX, height: spanY } };
}

/** The switch symbols a DXF holds, read with the same rule as the PDF linework. */
export function dxfSymbols(entities: any[], box: Box): VectorSymbol[] {
  const g = dxfGeometry(entities, box);
  return symbolsFromGeometry(g.circles, g.frames, g.segments, g.viewport);
}

/** True when the point sits inside one of the legend / title-block boxes. */
export function insideAnyFrame(frames: Frame[], x: number, y: number): boolean {
  return frames.some(f => x > f.x0 && x < f.x1 && y > f.y0 && y < f.y1);
}

/**
 * The drawing's walls: every long line in the file, as segments in the same top-down 0..1000 space
 * the detections live in. `dxfGeometry().segments` is built for glyph work and splits lines into
 * short strokes, so walls are read from the entities themselves here.
 */
export function wallSegmentsFromEntities(
  entities: any[],
  box: Box,
  options: { minLengthFraction?: number; maxSegments?: number } = {}
): { a: [number, number]; b: [number, number] }[] {
  const spanX = Math.max(box.maxX - box.minX, 1);
  const spanY = Math.max(box.maxY - box.minY, 1);
  const minLength = (options.minLengthFraction ?? 0.05) * Math.hypot(1000, (spanY / spanX) * 1000);
  const fx = (x: number) => ((x - box.minX) / spanX) * 1000;
  const fy = (y: number) => ((box.maxY - y) / spanY) * 1000;

  const walls: { a: [number, number]; b: [number, number]; len: number }[] = [];
  const push = (p: Pt, q: Pt, floor = minLength) => {
    if (!Number.isFinite(p.x) || !Number.isFinite(q.x)) return;
    if (Math.abs(p.x) > 1e6 || Math.abs(q.x) > 1e6) return;
    const a: [number, number] = [fx(p.x), fy(p.y)];
    const b: [number, number] = [fx(q.x), fy(q.y)];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len >= floor) walls.push({ a, b, len });
  };

  for (const ent of entities) {
    const type = String(ent?.type || '').toUpperCase();
    if (type === 'LINE') {
      const pts = vertexList(ent);
      if (pts.length >= 2) push(pts[0], pts[1]);
      else if (ent.start && ent.end) push(ent.start, ent.end);
      continue;
    }
    if (type === 'LWPOLYLINE' || type === 'POLYLINE') {
      const pts = vertexList(ent);
      // A room outline is usually one polyline whose vertices are only a few units apart. Judging
      // each edge on its own threw those away and left the plan without the walls of small rooms,
      // so the polyline is judged by its whole length and then every edge of it is kept.
      const edges: [Pt, Pt][] = [];
      for (let i = 1; i < pts.length; i++) edges.push([pts[i - 1], pts[i]]);
      if (ent.closed && pts.length > 2) edges.push([pts[pts.length - 1], pts[0]]);
      let total = 0;
      for (const [p, q] of edges) {
        const a = { x: fx(p.x), y: fy(p.y) };
        const b = { x: fx(q.x), y: fy(q.y) };
        total += Math.hypot(b.x - a.x, b.y - a.y);
      }
      if (total >= minLength) {
        for (const [p, q] of edges) push(p, q, minLength * 0.2);
      } else {
        for (const [p, q] of edges) push(p, q);
      }
    }
  }

  return walls
    .sort((a, b) => b.len - a.len)
    .slice(0, options.maxSegments ?? 1200)
    .map(wall => ({ a: wall.a, b: wall.b }));
}
