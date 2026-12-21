import { describe, expect, it } from 'vitest';
import { overflowEdges, revealDelta } from './scroll';

describe('revealDelta', () => {
  const view = { left: 0, right: 390 };

  it('leaves a visible item alone', () => {
    expect(revealDelta({ left: 100, right: 180 }, view, 16)).toBe(0);
  });

  it('scrolls right to an item cut at the end, keeping the padding', () => {
    expect(revealDelta({ left: 348, right: 403 }, view, 16)).toBe(29);
  });

  it('scrolls left to an item cut at the start', () => {
    expect(revealDelta({ left: -40, right: 20 }, view, 16)).toBe(-56);
  });

  it('aligns an item wider than the view at its start', () => {
    expect(revealDelta({ left: 50, right: 600 }, view, 0)).toBe(50);
  });
});

describe('overflowEdges', () => {
  it('reports no edges when everything fits', () => {
    expect(overflowEdges(0, 390, 390)).toEqual({ start: false, end: false });
    expect(overflowEdges(0, 390.5, 390)).toEqual({ start: false, end: false });
  });

  it('reports the sides that hide content', () => {
    expect(overflowEdges(0, 600, 390)).toEqual({ start: false, end: true });
    expect(overflowEdges(100, 600, 390)).toEqual({ start: true, end: true });
    expect(overflowEdges(210, 600, 390)).toEqual({ start: true, end: false });
  });
});
