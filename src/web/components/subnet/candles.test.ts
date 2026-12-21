import { describe, expect, it } from 'vitest';
import type { Candle } from '../../../shared/types';
import { applyTick, bucketStart, changeOf, flowValue, fmtAxisTick, fmtBucket, seriesStats, tickUpdateFrom, toChartTime } from './candles';

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 20, 18, 0, 0);

function candle(t: number, c: number, extra: Partial<Candle> = {}): Candle {
  return { t, o: c, h: c, l: c, c, volTao: 10, netFlowTao: 2, buyTao: 3, sellTao: 1, taoIn: 1000, marketCap: 5000, ...extra };
}

describe('bucketStart / toChartTime', () => {
  it('aligns to the UTC grid of the timeframe', () => {
    expect(bucketStart(T0 + 59 * 60_000, '1h')).toBe(T0);
    expect(bucketStart(T0 + 7 * 60_000, '5m')).toBe(T0 + 5 * 60_000);
    expect(bucketStart(T0, '4h')).toBe(Date.UTC(2026, 11, 20, 16));
    expect(bucketStart(T0, '1d')).toBe(Date.UTC(2026, 11, 20));
  });

  it('converts milliseconds to whole seconds', () => {
    expect(toChartTime(1_700_000_000_999)).toBe(1_700_000_000);
  });
});

describe('applyTick', () => {
  const base = [candle(T0 - H, 0.05), candle(T0, 0.052)];

  it('updates high, low and close of the current bucket', () => {
    const up = applyTick(base, '1h', T0 + 10 * 60_000, 0.055);
    expect(up).not.toBe(base);
    expect(up[1]).toMatchObject({ o: 0.052, h: 0.055, l: 0.052, c: 0.055 });
    const down = applyTick(up, '1h', T0 + 20 * 60_000, 0.049);
    expect(down[1]).toMatchObject({ h: 0.055, l: 0.049, c: 0.049 });
    expect(down[0]).toBe(base[0]);
  });

  it('opens the next bucket at the tick price', () => {
    const next = applyTick(base, '1h', T0 + H + 1000, 0.06);
    expect(next).toHaveLength(3);
    expect(next[2]).toMatchObject({ t: T0 + H, o: 0.06, h: 0.06, l: 0.06, c: 0.06, volTao: null, netFlowTao: null, buyTao: 0, sellTao: 0 });
  });

  it('returns the same array for stale or unchanged ticks and invalid input', () => {
    expect(applyTick(base, '1h', T0 - 2 * H, 0.06)).toBe(base);
    expect(applyTick(base, '1h', T0 + 1000, 0.052)).toBe(base);
    expect(applyTick(base, '1h', T0 + 1000, 0)).toBe(base);
    expect(applyTick(base, '1h', Number.NaN, 0.06)).toBe(base);
    expect(applyTick([], '1h', T0, 0.06)).toEqual([]);
  });
});

describe('tickUpdateFrom', () => {
  const base = [candle(T0 - H, 0.05), candle(T0, 0.052)];

  it('detects a replaced last candle and an appended one', () => {
    expect(tickUpdateFrom(base, applyTick(base, '1h', T0 + 1000, 0.06))).toBe(1);
    expect(tickUpdateFrom(base, applyTick(base, '1h', T0 + H, 0.06))).toBe(1);
    const single = [candle(T0, 0.05)];
    expect(tickUpdateFrom(single, applyTick(single, '1h', T0 + H, 0.06))).toBe(0);
  });

  it('asks for a full reset after a refetch or a different series', () => {
    expect(tickUpdateFrom(base, base.map((c) => ({ ...c })))).toBeNull();
    expect(tickUpdateFrom(base, [...base.map((c) => ({ ...c })), candle(T0 + H, 0.06)])).toBeNull();
    expect(tickUpdateFrom(base, base.slice(0, 1))).toBeNull();
    expect(tickUpdateFrom([], base)).toBeNull();
    expect(tickUpdateFrom([candle(T0, 0.05)], [candle(T0 + H, 0.05)])).toBeNull();
  });
});

describe('flowValue', () => {
  it('prefers the chain counter, then indexed buys minus sells', () => {
    expect(flowValue(candle(T0, 1, { netFlowTao: -4 }))).toBe(-4);
    expect(flowValue(candle(T0, 1, { netFlowTao: null, buyTao: 5, sellTao: 8 }))).toBe(-3);
    expect(flowValue(candle(T0, 1, { netFlowTao: null, buyTao: 0, sellTao: 0 }))).toBeNull();
  });
});

describe('seriesStats / changeOf', () => {
  it('summarizes finite values', () => {
    expect(seriesStats([null, 2, 4, 1, 3])).toEqual({ first: 2, last: 3, change: 0.5, high: 4, low: 1 });
    expect(seriesStats([null])).toBeNull();
  });

  it('computes fractional change only from a positive base', () => {
    expect(changeOf(2, 3)).toBe(0.5);
    expect(changeOf(0, 3)).toBeNull();
    expect(changeOf(null, 3)).toBeNull();
  });
});

describe('UTC labels', () => {
  it('formats buckets and axis ticks on the UTC grid', () => {
    expect(fmtBucket(T0, '1h')).toBe('Dec 20, 18:00 UTC');
    expect(fmtBucket(Date.UTC(2026, 11, 20), '1d')).toBe('Dec 20, 2026');
    expect(fmtAxisTick(T0, 'time')).toBe('18:00');
    expect(fmtAxisTick(T0, 'day')).toBe('Dec 20');
    expect(fmtAxisTick(T0, 'month')).toBe('Dec');
    expect(fmtAxisTick(T0, 'year')).toBe('2026');
  });
});
