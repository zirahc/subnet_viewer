/**
 * Signed-percent axis of the price-impact chart: a "nice" tick step for the
 * span, the ticks covering it, and the label precision. The precision comes
 * from the step itself, so every label is exactly its tick value: a 2.5 step
 * labels "+2.5%" / "+7.5%" (one decimal), never a rounded "+3%" / "+8%" on a
 * gridline that sits at 2.5%. Pure (unit-tested in impactAxis.test.ts).
 */
import { DASH, fmtPct } from '../../lib/format';

/** Tick step for `span` with at most about `maxTicks` intervals: 1, 2, 2.5 or 5 × 10^k. */
export function niceStep(span: number, maxTicks = 5): number {
  const raw = span / maxTicks;
  if (!(raw > 0) || !Number.isFinite(raw)) return 1;
  const pow = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 2.5, 5]) if (m * pow >= raw * (1 - 1e-12)) return m * pow;
  return 10 * pow;
}

/** Fraction digits that print every multiple of `step` exactly: 5 → 0, 2.5 → 1, 0.5 → 1, 0.25 → 2, 0.05 → 2. */
export function stepDecimals(step: number): number {
  if (!(step > 0) || !Number.isFinite(step)) return 0;
  for (let d = Math.max(0, -Math.floor(Math.log10(step))); d < 12; d++) {
    const scaled = step * 10 ** d;
    if (Math.abs(scaled - Math.round(scaled)) < 1e-9 * Math.max(1, scaled)) return d;
  }
  return 12;
}

export interface PctAxis {
  /** Axis bounds: multiples of `step` around [lo, hi]. */
  min: number;
  max: number;
  step: number;
  /** min..max in `step`s, low to high. */
  ticks: number[];
  /** Fraction digits for the tick labels (stepDecimals). */
  decimals: number;
}

/** Axis for values from `lo` to `hi` (percent numbers; the axis always includes 0 when the inputs do). */
export function pctAxis(lo: number, hi: number, maxTicks = 5): PctAxis {
  const step = niceStep(hi - lo || 1, maxTicks);
  const decimals = stepDecimals(step);
  const max = Math.ceil(hi / step - 1e-9) * step;
  const min = Math.floor(lo / step + 1e-9) * step;
  const ticks: number[] = [];
  const count = Math.round((max - min) / step);
  // Multiples of the step, rounded to the label precision so float noise never reaches a label.
  for (let k = 0; k <= count; k++) ticks.push(Number((min + k * step).toFixed(decimals)));
  return { min, max, step, ticks, decimals };
}

/** Signed percent from a percent number (the quote's unit): 1.41 → "+1.41%"; `decimals` fixes the precision. */
export function pctText(pct: number | null | undefined, decimals?: number): string {
  return typeof pct === 'number' && Number.isFinite(pct) ? fmtPct(pct / 100, { sign: true, decimals }) : DASH;
}
