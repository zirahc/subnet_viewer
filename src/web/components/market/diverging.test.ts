import { describe, expect, it } from 'vitest';
import {
  bestInk,
  contrastRatio,
  divergingDomain,
  divergingFill,
  divergingPosition,
  fillRgb,
  legendTicks,
  mixOklab,
  parseRgb,
} from './diverging';
import type { Rgb } from './diverging';

const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];

describe('divergingDomain', () => {
  it('snaps the 90th percentile of |change| up to a nice step', () => {
    const values = [0.01, -0.02, 0.03, -0.04, 0.05, 0.06, -0.07, 0.08, 0.09, -0.4];
    // p90 = 0.4 (the 10th of 10 sorted values) → 0.5
    expect(divergingDomain(values)).toBe(0.5);
    expect(divergingDomain([0.004, -0.006, null, Number.NaN])).toBe(0.01);
    expect(divergingDomain([0.12, -0.11, 0.1, 0.09])).toBe(0.15);
  });
  it('has a sensible default without data', () => {
    expect(divergingDomain([])).toBe(0.1);
    expect(divergingDomain([null, undefined])).toBe(0.1);
  });
});

describe('divergingPosition / divergingFill', () => {
  it('maps change onto −1…1 and clamps beyond the domain', () => {
    expect(divergingPosition(0.05, 0.1)).toBe(0.5);
    expect(divergingPosition(-0.3, 0.1)).toBe(-1);
    expect(divergingPosition(null, 0.1)).toBeNull();
    expect(divergingPosition(0.1, 0)).toBeNull();
  });
  it('mixes the pole token into the neutral token', () => {
    expect(divergingFill(0.5)).toBe('color-mix(in oklab, var(--up-mark) 50%, var(--div-neutral))');
    expect(divergingFill(-1)).toBe('color-mix(in oklab, var(--down-mark) 100%, var(--div-neutral))');
    expect(divergingFill(0)).toBe('color-mix(in oklab, var(--up-mark) 0%, var(--div-neutral))');
    expect(divergingFill(null)).toBe('var(--surface-2)');
  });
  it('gives symmetric legend ticks', () => {
    expect(legendTicks(0.1)).toEqual([-0.1, -0.05, 0, 0.05, 0.1]);
  });
});

describe('color math', () => {
  it('parses rgb() and rgba() strings', () => {
    expect(parseRgb('rgb(10, 172, 35)')).toEqual([10, 172, 35]);
    expect(parseRgb('rgba(255, 0, 0, 0.5)')).toEqual([255, 0, 0]);
    expect(parseRgb('rgb(1 2 3)')).toEqual([1, 2, 3]);
    expect(parseRgb('nope')).toBeNull();
  });

  it('mixes in OKLab like color-mix', () => {
    const roundTrip = mixOklab([10, 172, 35], [0, 0, 0], 1).map(Math.round);
    expect(roundTrip).toEqual([10, 172, 35]);
    expect(mixOklab(WHITE, BLACK, 0).map(Math.round)).toEqual([0, 0, 0]);
    // OKLab L = 0.5 between black and white is a mid gray around sRGB 99.
    const mid = mixOklab(WHITE, BLACK, 0.5).map(Math.round);
    expect(mid[0]).toBe(mid[1]);
    expect(mid[0]).toBeGreaterThan(90);
    expect(mid[0]).toBeLessThan(110);
  });

  it('computes WCAG contrast and picks the readable ink', () => {
    expect(contrastRatio(WHITE, BLACK)).toBeCloseTo(21, 6);
    expect(contrastRatio([25, 25, 25], [25, 25, 25])).toBe(1);
    const inks: Rgb[] = [WHITE, [25, 25, 25]];
    // Near-black text on the light neutral, white text on the saturated red pole.
    expect(bestInk([239, 239, 239], inks)).toBe(1);
    expect(bestInk([220, 60, 61], inks)).toBe(0);
    // Saturated green (#0aac23) reads better with near-black.
    expect(bestInk([10, 172, 35], inks)).toBe(1);
  });

  it('computes the rendered fill from the scale colors', () => {
    const colors = { up: [10, 172, 35] as Rgb, down: [220, 60, 61] as Rgb, neutral: [239, 239, 239] as Rgb };
    expect(fillRgb(1, colors).map(Math.round)).toEqual([10, 172, 35]);
    expect(fillRgb(-1, colors).map(Math.round)).toEqual([220, 60, 61]);
    expect(fillRgb(0, colors).map(Math.round)).toEqual([239, 239, 239]);
  });
});
