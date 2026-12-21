import { describe, expect, it } from 'vitest';
import { niceStep, pctAxis, pctText, stepDecimals } from './impactAxis';

/** "−7.5%" / "+2.50%" / "0%" back to a number. */
function parseLabel(label: string): number {
  return Number(label.replace('\u2212', '-').replace('+', '').replace('%', ''));
}

describe('niceStep', () => {
  it('picks 1, 2, 2.5 or 5 × 10^k for about five intervals', () => {
    expect(niceStep(5)).toBe(1);
    expect(niceStep(9)).toBe(2);
    expect(niceStep(12.3)).toBe(2.5);
    expect(niceStep(16)).toBe(5);
    expect(niceStep(40)).toBe(10);
    expect(niceStep(1.2)).toBeCloseTo(0.25, 12);
    expect(niceStep(0.3)).toBeCloseTo(0.1, 12);
  });

  it('falls back to 1 for an empty or invalid span', () => {
    expect(niceStep(0)).toBe(1);
    expect(niceStep(Number.NaN)).toBe(1);
  });
});

describe('stepDecimals', () => {
  it('prints every multiple of the step exactly', () => {
    expect(stepDecimals(10)).toBe(0);
    expect(stepDecimals(5)).toBe(0);
    expect(stepDecimals(2.5)).toBe(1);
    expect(stepDecimals(2)).toBe(0);
    expect(stepDecimals(0.5)).toBe(1);
    expect(stepDecimals(0.25)).toBe(2);
    expect(stepDecimals(0.2)).toBe(1);
    expect(stepDecimals(0.05)).toBe(2);
    expect(stepDecimals(0.025)).toBe(3);
    expect(stepDecimals(0.1 * 3)).toBe(1);
  });
});

describe('pctAxis', () => {
  it('labels a 2.5% step with one decimal (the reported −8% … +8% axis)', () => {
    const axis = pctAxis(-6.2, 6.1);
    expect(axis.step).toBe(2.5);
    expect(axis.ticks).toEqual([-7.5, -5, -2.5, 0, 2.5, 5, 7.5]);
    expect(axis.ticks.map((t) => pctText(t, axis.decimals))).toEqual(['\u22127.5%', '\u22125.0%', '\u22122.5%', '0.0%', '+2.5%', '+5.0%', '+7.5%']);
  });

  it('labels a 0.25% step with two decimals', () => {
    const axis = pctAxis(-0.6, 0.55);
    expect(axis.step).toBe(0.25);
    expect(axis.decimals).toBe(2);
    expect(axis.ticks.map((t) => pctText(t, axis.decimals))).toEqual(['\u22120.75%', '\u22120.50%', '\u22120.25%', '0.00%', '+0.25%', '+0.50%', '+0.75%']);
  });

  it('keeps every label equal to its tick value, for spans of 10–20% and small spans', () => {
    const cases: Array<[number, number]> = [];
    for (let span = 10; span <= 20; span += 0.37) for (const f of [0.2, 0.5, 0.7]) cases.push([-span * f, span * (1 - f)]);
    for (let span = 0.01; span <= 2; span *= 1.37) for (const f of [0.3, 0.5]) cases.push([-span * f, span * (1 - f)]);
    cases.push([0, 0], [-0.004, 0], [0, 33.3], [-99.2, 41]);
    for (const [lo, hi] of cases) {
      const axis = pctAxis(lo, hi);
      expect(axis.min).toBeLessThanOrEqual(lo + 1e-9);
      expect(axis.max).toBeGreaterThanOrEqual(hi - 1e-9);
      expect(axis.ticks).toContain(0);
      axis.ticks.forEach((t, i) => {
        expect(Math.abs(parseLabel(pctText(t, axis.decimals)) - t)).toBeLessThan(1e-12);
        if (i > 0) expect(t - axis.ticks[i - 1]).toBeCloseTo(axis.step, 9);
      });
      const labels = axis.ticks.map((t) => pctText(t, axis.decimals));
      expect(new Set(labels).size).toBe(labels.length);
    }
  });
});

describe('pctText', () => {
  it('formats signed percent numbers, dash when unknown', () => {
    expect(pctText(1.41)).toBe('+1.41%');
    expect(pctText(-12.5, 1)).toBe('\u221212.5%');
    expect(pctText(null)).toBe('—');
    expect(pctText(Number.NaN)).toBe('—');
  });
});
