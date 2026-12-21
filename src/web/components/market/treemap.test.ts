import { describe, expect, it } from 'vitest';
import { neighborIndex, squarify } from './treemap';
import type { Rect, TreemapCell } from './treemap';

const EPS = 1e-6;

const area = (r: Rect): number => r.w * r.h;

function overlap(a: Rect, b: Rect): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

function expectTiling<T>(cells: TreemapCell<T>[], rect: Rect): void {
  const total = cells.reduce((s, c) => s + c.value, 0);
  for (const c of cells) {
    expect(c.w).toBeGreaterThanOrEqual(-EPS);
    expect(c.h).toBeGreaterThanOrEqual(-EPS);
    expect(c.x).toBeGreaterThanOrEqual(rect.x - EPS);
    expect(c.y).toBeGreaterThanOrEqual(rect.y - EPS);
    expect(c.x + c.w).toBeLessThanOrEqual(rect.x + rect.w + EPS);
    expect(c.y + c.h).toBeLessThanOrEqual(rect.y + rect.h + EPS);
    // Area proportional to value.
    expect(area(c)).toBeCloseTo((c.value / total) * area(rect), 6);
  }
  for (let i = 0; i < cells.length; i++) {
    for (let j = i + 1; j < cells.length; j++) expect(overlap(cells[i], cells[j])).toBeLessThan(EPS);
  }
  expect(cells.reduce((s, c) => s + area(c), 0)).toBeCloseTo(area(rect), 6);
}

describe('squarify', () => {
  const rect: Rect = { x: 0, y: 0, w: 600, h: 400 };

  it('reproduces the classic example from the paper (6×4, values 6,6,4,3,2,2,1)', () => {
    const cells = squarify(
      [6, 6, 4, 3, 2, 2, 1].map((v, i) => ({ value: v, data: i })),
      { x: 0, y: 0, w: 6, h: 4 },
    );
    expectTiling(cells, { x: 0, y: 0, w: 6, h: 4 });
    // The first row is the two 6s stacked in a column of width 3.
    expect(cells[0]).toMatchObject({ x: 0, y: 0, w: 3, h: 2 });
    expect(cells[1]).toMatchObject({ x: 0, y: 2, w: 3, h: 2 });
    // Squarified rows keep every aspect ratio modest.
    for (const c of cells) expect(Math.max(c.w / c.h, c.h / c.w)).toBeLessThan(3);
  });

  it('tiles the rectangle exactly with areas proportional to values', () => {
    const values = [500, 320, 300, 120, 80, 64, 50, 33, 20, 12, 9, 5, 3, 2, 1, 1, 0.5];
    const cells = squarify(
      values.map((v, i) => ({ value: v, data: `sn${i}` })),
      rect,
    );
    expect(cells).toHaveLength(values.length);
    expectTiling(cells, rect);
  });

  it('honors a rectangle offset', () => {
    const r: Rect = { x: 10, y: 20, w: 100, h: 300 };
    const cells = squarify(
      [5, 4, 3, 2, 1].map((v) => ({ value: v, data: v })),
      r,
    );
    expectTiling(cells, r);
  });

  it('returns cells largest first and drops non-positive or non-finite values', () => {
    const cells = squarify(
      [
        { value: 1, data: 'a' },
        { value: 0, data: 'zero' },
        { value: -3, data: 'neg' },
        { value: Number.NaN, data: 'nan' },
        { value: 9, data: 'b' },
        { value: Number.POSITIVE_INFINITY, data: 'inf' },
      ],
      rect,
    );
    expect(cells.map((c) => c.data)).toEqual(['b', 'a']);
    expectTiling(cells, rect);
  });

  it('handles empty input, a single item and degenerate rectangles', () => {
    expect(squarify([], rect)).toEqual([]);
    expect(squarify([{ value: 1, data: 1 }], { x: 0, y: 0, w: 0, h: 10 })).toEqual([]);
    const one = squarify([{ value: 42, data: 'only' }], rect);
    expect(one).toEqual([{ x: 0, y: 0, w: 600, h: 400, value: 42, data: 'only' }]);
  });

  it('handles many equal values and extreme skew', () => {
    const equal = squarify(
      Array.from({ length: 140 }, (_, i) => ({ value: 1, data: i })),
      rect,
    );
    expectTiling(equal, rect);
    const skew = squarify(
      [1e6, ...Array.from({ length: 50 }, () => 1)].map((v, i) => ({ value: v, data: i })),
      rect,
    );
    expectTiling(skew, rect);
  });
});

describe('neighborIndex', () => {
  // 2×2 grid:  0 1
  //            2 3
  const grid: Rect[] = [
    { x: 0, y: 0, w: 10, h: 10 },
    { x: 10, y: 0, w: 10, h: 10 },
    { x: 0, y: 10, w: 10, h: 10 },
    { x: 10, y: 10, w: 10, h: 10 },
  ];

  it('moves to the adjacent cell in each direction', () => {
    expect(neighborIndex(grid, 0, 'right')).toBe(1);
    expect(neighborIndex(grid, 0, 'down')).toBe(2);
    expect(neighborIndex(grid, 3, 'left')).toBe(2);
    expect(neighborIndex(grid, 3, 'up')).toBe(1);
  });

  it('stays put at the edges', () => {
    expect(neighborIndex(grid, 0, 'left')).toBe(0);
    expect(neighborIndex(grid, 0, 'up')).toBe(0);
    expect(neighborIndex(grid, 3, 'right')).toBe(3);
  });

  it('prefers the cell level with the current one over a closer diagonal', () => {
    // A tall cell on the left; on the right a small cell at the top and one level with the centre.
    const cells: Rect[] = [
      { x: 0, y: 0, w: 10, h: 30 },
      { x: 10, y: 0, w: 10, h: 5 },
      { x: 10, y: 12, w: 10, h: 6 },
    ];
    expect(neighborIndex(cells, 0, 'right')).toBe(2);
  });
});
