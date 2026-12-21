/**
 * Squarified treemap layout (Bruls, Huizing & van Wijk, 2000) and spatial
 * keyboard navigation between its cells. Pure functions.
 *
 * Items are laid out largest first in rows along the shorter side of the
 * remaining space; an item joins the current row while that does not worsen
 * the row's worst aspect ratio. Every cell's area is proportional to its value
 * and the cells tile the rectangle exactly.
 */

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TreemapItem<T> {
  value: number;
  data: T;
}

export interface TreemapCell<T> extends Rect {
  value: number;
  data: T;
}

/** Worst aspect ratio (≥ 1) of a row of areas laid along a side of length `side`. */
function worstRatio(sum: number, min: number, max: number, side: number): number {
  const s2 = sum * sum;
  const w2 = side * side;
  return Math.max((w2 * max) / s2, s2 / (w2 * min));
}

/** Places one row of areas along the shorter side of `free`; returns the space left. */
function placeRow<T>(row: ReadonlyArray<{ area: number; item: TreemapItem<T> }>, free: Rect, last: boolean, out: TreemapCell<T>[]): Rect {
  const rowArea = row.reduce((s, r) => s + r.area, 0);
  const vertical = free.w >= free.h; // a column at the left edge when the space is wide
  const thickness = last ? (vertical ? free.w : free.h) : rowArea / (vertical ? free.h : free.w);
  let offset = 0;
  row.forEach((r, i) => {
    const span = vertical ? free.h : free.w;
    // The last cell takes what is left of the side, so rounding never leaves a sliver.
    const length = i === row.length - 1 ? span - offset : (r.area / rowArea) * span;
    out.push(
      vertical
        ? { x: free.x, y: free.y + offset, w: thickness, h: length, value: r.item.value, data: r.item.data }
        : { x: free.x + offset, y: free.y, w: length, h: thickness, value: r.item.value, data: r.item.data },
    );
    offset += length;
  });
  return vertical
    ? { x: free.x + thickness, y: free.y, w: Math.max(0, free.w - thickness), h: free.h }
    : { x: free.x, y: free.y + thickness, w: free.w, h: Math.max(0, free.h - thickness) };
}

/**
 * Lays out `items` in `rect`. Items with a value that is not a positive
 * finite number are left out. Output is in descending value order.
 */
export function squarify<T>(items: ReadonlyArray<TreemapItem<T>>, rect: Rect): TreemapCell<T>[] {
  const data = items.filter((d) => Number.isFinite(d.value) && d.value > 0).sort((a, b) => b.value - a.value);
  if (data.length === 0 || !(rect.w > 0) || !(rect.h > 0)) return [];
  const total = data.reduce((s, d) => s + d.value, 0);
  const scale = (rect.w * rect.h) / total;
  const out: TreemapCell<T>[] = [];
  let free: Rect = { ...rect };
  let row: Array<{ area: number; item: TreemapItem<T> }> = [];
  let rowSum = 0;
  let rowMin = Infinity;
  let rowMax = 0;

  for (let i = 0; i < data.length; i++) {
    const area = data[i].value * scale;
    const side = Math.min(free.w, free.h);
    if (row.length > 0) {
      const current = worstRatio(rowSum, rowMin, rowMax, side);
      const next = worstRatio(rowSum + area, Math.min(rowMin, area), Math.max(rowMax, area), side);
      if (next > current) {
        free = placeRow(row, free, false, out);
        row = [];
        rowSum = 0;
        rowMin = Infinity;
        rowMax = 0;
      }
    }
    row.push({ area, item: data[i] });
    rowSum += area;
    rowMin = Math.min(rowMin, area);
    rowMax = Math.max(rowMax, area);
  }
  placeRow(row, free, true, out);
  return out;
}

export type Direction = 'left' | 'right' | 'up' | 'down';

/**
 * Index of the nearest cell in `dir` from cell `from` (for arrow-key focus),
 * or `from` when there is none. Candidates must lie beyond the current cell's
 * edge; the score favors small travel and penalizes sideways offset.
 */
export function neighborIndex(cells: readonly Rect[], from: number, dir: Direction): number {
  const c = cells[from];
  if (!c) return from;
  const cx = c.x + c.w / 2;
  const cy = c.y + c.h / 2;
  const eps = 0.5;
  let best = from;
  let bestScore = Infinity;
  cells.forEach((o, i) => {
    if (i === from) return;
    let along: number;
    let across: number;
    if (dir === 'right') {
      if (o.x < c.x + c.w - eps) return;
      along = o.x - (c.x + c.w);
      across = Math.max(0, o.y - cy, cy - (o.y + o.h));
    } else if (dir === 'left') {
      if (o.x + o.w > c.x + eps) return;
      along = c.x - (o.x + o.w);
      across = Math.max(0, o.y - cy, cy - (o.y + o.h));
    } else if (dir === 'down') {
      if (o.y < c.y + c.h - eps) return;
      along = o.y - (c.y + c.h);
      across = Math.max(0, o.x - cx, cx - (o.x + o.w));
    } else {
      if (o.y + o.h > c.y + eps) return;
      along = c.y - (o.y + o.h);
      across = Math.max(0, o.x - cx, cx - (o.x + o.w));
    }
    const score = Math.max(0, along) + 2 * across;
    if (score < bestScore) {
      bestScore = score;
      best = i;
    }
  });
  return best;
}
