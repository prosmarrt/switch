/**
 * Numbered grid overlay.
 *
 * The model is bad at guessing pixel coordinates on a drawing, and a wrong coordinate puts a
 * mark on the wrong wall. So every image we send for counting gets a numbered grid drawn on a
 * copy of it, and the model answers with the cell it sees each symbol in. The cell is then
 * turned into a position by us, deterministically, and drawn back on the untouched drawing.
 *
 * Columns are lettered A..L left to right, rows are numbered 1..9 top to bottom, and every cell
 * carries its own label in its top-left corner so the model has a reference inside the cell too.
 */

export const GRID_COLS = 12;
export const GRID_ROWS = 9;

const COLUMN_LETTERS = 'ABCDEFGHIJKL';

export interface GridCell {
  id: string;
  col: number;
  row: number;
  /** Centre of the cell, as a percentage of the image. */
  xPercent: number;
  yPercent: number;
}

export function gridCellId(col: number, row: number): string {
  return `${COLUMN_LETTERS[col] ?? '?'}${row + 1}`;
}

export function gridCells(cols = GRID_COLS, rows = GRID_ROWS): GridCell[] {
  const cells: GridCell[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      cells.push({
        id: gridCellId(col, row),
        col,
        row,
        xPercent: ((col + 0.5) / cols) * 100,
        yPercent: ((row + 0.5) / rows) * 100,
      });
    }
  }
  return cells;
}

/** Parses "D4" (any case) into column and row indexes, or null when it is not a cell of this grid. */
export function parseGridCellId(
  raw: unknown,
  cols = GRID_COLS,
  rows = GRID_ROWS
): { col: number; row: number } | null {
  if (typeof raw !== 'string') return null;
  const match = raw.trim().toUpperCase().match(/^([A-L])\s*-?\s*(\d{1,2})$/);
  if (!match) return null;
  const col = COLUMN_LETTERS.indexOf(match[1]);
  const row = Number(match[2]) - 1;
  if (col < 0 || col >= cols || row < 0 || row >= rows) return null;
  return { col, row };
}

/**
 * Draws the numbered grid onto a copy of the drawing, sized for the model (long side clamped).
 * Returns the JPEG data URL to send and the cell table that goes with it.
 */
export function buildGriddedImage(
  img: HTMLImageElement,
  options: { maxLongestSide?: number; jpegQuality?: number; cols?: number; rows?: number } = {}
): { dataUrl: string; cells: GridCell[]; cols: number; rows: number; width: number; height: number } {
  const cols = options.cols ?? GRID_COLS;
  const rows = options.rows ?? GRID_ROWS;
  const maxSide = options.maxLongestSide ?? 2200;
  const quality = options.jpegQuality ?? 0.88;

  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  if (!srcW || !srcH) throw new Error('Drawing image could not be decoded for the grid overlay.');

  const scale = Math.max(srcW, srcH) > maxSide ? maxSide / Math.max(srcW, srcH) : 1;
  const width = Math.max(1, Math.round(srcW * scale));
  const height = Math.max(1, Math.round(srcH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas is not available to draw the grid overlay.');

  ctx.drawImage(img, 0, 0, width, height);

  const cellW = width / cols;
  const cellH = height / rows;
  const lineWidth = Math.max(1, Math.round(Math.min(width, height) / 900));
  const fontSize = Math.max(11, Math.round(Math.min(cellW, cellH) * 0.34));

  // A light wash keeps thin black drawing lines readable under the grid.
  ctx.strokeStyle = 'rgba(255, 0, 170, 0.75)';
  ctx.lineWidth = lineWidth;
  ctx.setLineDash([]);
  for (let col = 1; col < cols; col++) {
    const x = Math.round(col * cellW) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.stroke();
  }
  for (let row = 1; row < rows; row++) {
    const y = Math.round(row * cellH) + 0.5;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }

  // Cell labels: white halo so they survive on top of dense hatching and dark walls.
  ctx.font = `bold ${fontSize}px Arial, Helvetica, sans-serif`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const label = gridCellId(col, row);
      const x = col * cellW + Math.max(2, cellW * 0.04);
      const y = row * cellH + Math.max(2, cellH * 0.04);
      ctx.lineWidth = Math.max(2, fontSize * 0.35);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
      ctx.strokeText(label, x, y);
      ctx.fillStyle = 'rgba(200, 0, 140, 0.95)';
      ctx.fillText(label, x, y);
    }
  }

  return {
    dataUrl: canvas.toDataURL('image/jpeg', quality),
    cells: gridCells(cols, rows),
    cols,
    rows,
    width,
    height,
  };
}
