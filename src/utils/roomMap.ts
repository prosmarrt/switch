/**
 * Which room is a device in?
 *
 * A device placed by hand belongs to the room it sits in, and when it is dragged into another
 * room the assignment has to follow it. The drawing already knows its rooms twice: the room
 * names printed on the sheet, and the walls that separate them. This turns those two into a
 * lookup: rasterise the walls on a 200 x 200 grid in the same 0..1000 space the pins use, close
 * the doorways along each axis, flood fill the enclosed spaces, and give every space the name of
 * the label inside it.
 *
 * A point that lands in a space with no label (a shaft, a niche, the terrace) falls back to the
 * nearest label, counting walls between: a name behind a wall is worth 400 units of distance, so
 * a device in the corridor takes the corridor's name even when a bedroom label is nearer.
 */

export interface RoomLabel {
  text: string;
  x: number;
  y: number;
}

export interface WallSegment {
  a: [number, number];
  b: [number, number];
}

export interface RoomMap {
  /** Room name at a normalised point, or null when the drawing names no rooms. */
  roomAt(x: number, y: number): string | null;
  /** Every room name the drawing carries, in the order they were read. */
  names: string[];
}

const GRID = 200;
const CELL = 1000 / GRID;
/** A doorway is a gap in a wall run; gaps up to this many cells are closed. */
const DOORWAY_CELLS = 12;

const norm = (text: string) =>
  String(text || '')
    .replace(/\\P/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();

export function buildRoomMap(
  wallSegments: WallSegment[] | undefined,
  roomLabels: RoomLabel[] | undefined
): RoomMap | null {
  const labels = (roomLabels || [])
    .map(l => ({ text: norm(l.text), x: l.x, y: l.y }))
    .filter(l => l.text.length > 0 && l.text.length <= 40);
  if (labels.length === 0) return null;

  const names = [...new Set(labels.map(l => l.text))];
  const grid = new Uint8Array(GRID * GRID); // 1 = wall

  const toCell = (v: number) => Math.max(0, Math.min(GRID - 1, Math.round(v / CELL)));
  const setCell = (cx: number, cy: number) => {
    if (cx < 0 || cy < 0 || cx >= GRID || cy >= GRID) return;
    grid[cy * GRID + cx] = 1;
  };

  // Walls first, sampled densely enough that a diagonal line leaves no holes.
  for (const seg of wallSegments || []) {
    const [ax, ay] = seg.a;
    const [bx, by] = seg.b;
    const steps = Math.max(2, Math.ceil(Math.hypot(bx - ax, by - ay) / (CELL * 0.5)));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      setCell(toCell(ax + (bx - ax) * t), toCell(ay + (by - ay) * t));
    }
  }

  // Close the doorways: a gap in a wall run is an opening, not a way for a room to leak into its
  // neighbour. Gaps are closed along the row and the column, so a 1 m door stops being a hole
  // while a 1.5 m corridor keeps its width.
  const closeGaps = (get: (i: number, j: number) => number, set: (i: number, j: number) => void) => {
    for (let j = 0; j < GRID; j++) {
      let last = -1;
      for (let i = 0; i < GRID; i++) {
        if (!get(i, j)) continue;
        if (last >= 0 && i - last > 1 && i - last <= DOORWAY_CELLS + 1) {
          for (let k = last + 1; k < i; k++) set(k, j);
        }
        last = i;
      }
    }
  };
  const at = (i: number, j: number) => grid[j * GRID + i];
  closeGaps(at, (i, j) => setCell(i, j));
  // Transposed pass for vertical gaps.
  const atT = (i: number, j: number) => grid[i * GRID + j];
  closeGaps(atT, (i, j) => setCell(j, i));

  // Flood fill the free space into regions.
  const region = new Int16Array(GRID * GRID).fill(-1);
  let regionCount = 0;
  const queue = new Int32Array(GRID * GRID);
  for (let start = 0; start < GRID * GRID; start++) {
    if (grid[start] || region[start] >= 0) continue;
    const id = regionCount++;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    region[start] = id;
    while (head < tail) {
      const cur = queue[head++];
      const cx = cur % GRID;
      const cy = (cur - cx) / GRID;
      const push = (nx: number, ny: number) => {
        if (nx < 0 || ny < 0 || nx >= GRID || ny >= GRID) return;
        const idx = ny * GRID + nx;
        if (grid[idx] || region[idx] >= 0) return;
        region[idx] = id;
        queue[tail++] = idx;
      };
      push(cx + 1, cy);
      push(cx - 1, cy);
      push(cx, cy + 1);
      push(cx, cy - 1);
    }
  }

  // One name per region: the label inside it, or the label nearest its centre.
  const regionName: (string | null)[] = new Array(regionCount).fill(null);
  const regionCells: number[] = new Array(regionCount).fill(0);
  for (let i = 0; i < region.length; i++) {
    if (region[i] >= 0) regionCells[region[i]]++;
  }
  const labelsInRegion = new Map<number, RoomLabel[]>();
  for (const label of labels) {
    const idx = toCell(label.y) * GRID + toCell(label.x);
    let id = region[idx];
    if (id < 0) {
      // The label itself sits on a wall or a doorway; take the space just beside it.
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
        const nx = toCell(label.x) + dx;
        const ny = toCell(label.y) + dy;
        if (nx < 0 || ny < 0 || nx >= GRID || ny >= GRID) continue;
        if (region[ny * GRID + nx] >= 0) {
          id = region[ny * GRID + nx];
          break;
        }
      }
    }
    if (id < 0) continue;
    const list = labelsInRegion.get(id) || [];
    list.push(label);
    labelsInRegion.set(id, list);
  }
  for (const [id, list] of labelsInRegion) {
    // A space that carries exactly one name is that room, and the answer is certain. When two
    // names share one space (an open plan living and dining, or two rooms joined by a door wide
    // enough that the gap could not be closed) the region cannot answer, so the point falls
    // through to the wall-counting rule below instead of taking whichever label came first.
    if (list.length === 1) regionName[id] = list[0].text;
  }
  // A small pocket with no label of its own (a shaft, a niche) takes the name of the nearest
  // label rather than becoming "Unknown". A large unlabelled space is left to the wall-counting
  // rule, which can see the walls the pocket sits behind.
  for (let id = 0; id < regionCount; id++) {
    if (regionName[id] || regionCells[id] < 6 || regionCells[id] > 4000) continue;
    let best: string | null = null;
    let bestD = Infinity;
    for (let i = 0; i < region.length; i++) {
      if (region[i] !== id) continue;
      const cx = (i % GRID) * CELL;
      const cy = Math.floor(i / GRID) * CELL;
      for (const label of labels) {
        const d = Math.hypot(label.x - cx, label.y - cy);
        if (d < bestD) {
          bestD = d;
          best = label.text;
        }
      }
    }
    regionName[id] = best;
  }

  const wallsCrossed = (x1: number, y1: number, x2: number, y2: number): number => {
    const segs = wallSegments || [];
    if (segs.length === 0) return 0;
    let count = 0;
    for (const seg of segs) {
      const [ax, ay] = seg.a;
      const [bx, by] = seg.b;
      const d1 = (bx - ax) * (y1 - ay) - (by - ay) * (x1 - ax);
      const d2 = (bx - ax) * (y2 - ay) - (by - ay) * (x2 - ax);
      const d3 = (x2 - x1) * (ay - y1) - (y2 - y1) * (ax - x1);
      const d4 = (x2 - x1) * (by - y1) - (y2 - y1) * (bx - x1);
      if (((d1 > 0) !== (d2 > 0)) && ((d3 > 0) !== (d4 > 0))) count++;
    }
    return count;
  };

  const nearestByName = (x: number, y: number): string | null => {
    let best: string | null = null;
    let bestScore = Infinity;
    for (const label of labels) {
      const score = Math.hypot(label.x - x, label.y - y) + 400 * wallsCrossed(x, y, label.x, label.y);
      if (score < bestScore) {
        bestScore = score;
        best = label.text;
      }
    }
    return best;
  };

  return {
    names,
    roomAt(x: number, y: number): string | null {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      const cx = toCell(x);
      const cy = toCell(y);
      const id = region[cy * GRID + cx];
      if (id >= 0 && regionName[id]) return regionName[id];
      return nearestByName(x, y);
    },
  };
}

/** Title-cased room name for display: "BEDROOM 1" reads better as "Bedroom 1". */
export function prettyRoomName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b([a-z])/g, m => m.toUpperCase())
    .replace(/\bWc\b/g, 'WC');
}
