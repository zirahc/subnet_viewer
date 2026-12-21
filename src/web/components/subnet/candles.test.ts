import { describe, expect, it } from 'vitest';
import type { Candle } from '../../../shared/types';
import {
  applyTick,
  bucketStart,
  changeOf,
  chartTimes,
  drawnCandle,
  flowValue,
  fmtAxisTick,
  fmtBucket,
  isSampled,
  nextChartTime,
  seriesStats,
  tickUpdateFrom,
  timeBasis,
  toChartTime,
  tzOffsetMs,
} from './candles';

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

describe('sampled buckets', () => {
  // A traded first bucket, two single-sample buckets (one moved, one did not), a traded one, the live one.
  const series = [
    candle(T0, 1.1, { o: 1, h: 1.2, l: 0.9 }),
    candle(T0 + H, 1.05),
    candle(T0 + 2 * H, 1.05),
    candle(T0 + 3 * H, 1.2, { o: 1.05, h: 1.25, l: 1.0 }),
    candle(T0 + 4 * H, 1.3),
  ];

  it('flags flat buckets that moved from the previous close', () => {
    expect(series.map((_, i) => isSampled(series, i))).toEqual([false, true, false, false, false]);
  });

  it('never flags the first or the newest (live) bucket', () => {
    const flat = [candle(T0, 1), candle(T0 + H, 2), candle(T0 + 2 * H, 3)];
    expect(isSampled(flat, 0)).toBe(false);
    expect(isSampled(flat, 1)).toBe(true);
    expect(isSampled(flat, 2)).toBe(false);
    expect(isSampled(flat, 3)).toBe(false);
  });

  it('draws a sampled bucket from the previous close, without wicks', () => {
    expect(drawnCandle(series, 1)).toEqual({ o: 1.1, h: 1.1, l: 1.05, c: 1.05, sampled: true });
    const up = [candle(T0, 1), candle(T0 + H, 1.5), candle(T0 + 2 * H, 1.4)];
    expect(drawnCandle(up, 1)).toEqual({ o: 1, h: 1.5, l: 1, c: 1.5, sampled: true });
  });

  it('draws every other bucket as it is', () => {
    expect(drawnCandle(series, 0)).toEqual({ o: 1, h: 1.2, l: 0.9, c: 1.1, sampled: false });
    expect(drawnCandle(series, 2)).toEqual({ o: 1.05, h: 1.05, l: 1.05, c: 1.05, sampled: false });
    expect(drawnCandle(series, 4)).toEqual({ o: 1.3, h: 1.3, l: 1.3, c: 1.3, sampled: false });
  });
});

describe('time zones and chart times', () => {
  const LA = 'America/Los_Angeles';

  it('measures a zone offset at an instant, daylight saving included', () => {
    expect(tzOffsetMs(T0, 'UTC')).toBe(0);
    expect(tzOffsetMs(T0, LA)).toBe(-8 * H);
    expect(tzOffsetMs(Date.UTC(2026, 6, 1, 12), LA)).toBe(-7 * H);
    expect(tzOffsetMs(T0, 'Asia/Kolkata')).toBe(5.5 * H);
    expect(tzOffsetMs(T0)).toBe(-new Date(T0).getTimezoneOffset() * 60_000);
  });

  it('shifts intraday buckets to local wall-clock time and keeps daily buckets on UTC', () => {
    expect(nextChartTime(null, T0, '1h', LA)).toBe(toChartTime(T0 - 8 * H));
    expect(nextChartTime(null, T0, '5m', 'UTC')).toBe(toChartTime(T0));
    const day = Date.UTC(2026, 11, 20);
    expect(nextChartTime(null, day, '1d', LA)).toBe(toChartTime(day));
    expect(chartTimes([candle(T0, 1), candle(T0 + H, 1)], '1h', LA)).toEqual([toChartTime(T0 - 8 * H), toChartTime(T0 - 7 * H)]);
  });

  it('stays strictly increasing when the clocks go back', () => {
    // Los Angeles, Nov 1 2026: 09:00 UTC is 02:00 PDT, which becomes 01:00 PST.
    const start = Date.UTC(2026, 10, 1, 8, 0);
    const fiveMin = 300_000;
    const series = Array.from({ length: 25 }, (_, k) => candle(start + k * fiveMin, 1));
    const times = chartTimes(series, '5m', LA);
    for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThan(times[i - 1]);
    // 01:00 PDT, and 02:00 PST after the repeated hour.
    expect(times[0]).toBe(toChartTime(Date.UTC(2026, 10, 1, 1, 0)));
    expect(times[24]).toBe(toChartTime(Date.UTC(2026, 10, 1, 2, 0)));
  });

  it('jumps ahead when the clocks go forward', () => {
    // Los Angeles, Mar 8 2026: 10:00 UTC is 02:00 PST, which becomes 03:00 PDT.
    const times = chartTimes([candle(Date.UTC(2026, 2, 8, 9, 55), 1), candle(Date.UTC(2026, 2, 8, 10, 0), 1)], '5m', LA);
    expect(times).toEqual([toChartTime(Date.UTC(2026, 2, 8, 1, 55)), toChartTime(Date.UTC(2026, 2, 8, 3, 0))]);
  });

  it('nudges a colliding time one second past the previous one', () => {
    expect(nextChartTime(toChartTime(T0), T0, '1h', 'UTC')).toBe(toChartTime(T0) + 1);
  });
});

describe('labels', () => {
  it('formats intraday buckets in the given zone and daily buckets as UTC days', () => {
    expect(fmtBucket(T0, '1h', 'UTC')).toBe('Dec 20, 18:00');
    expect(fmtBucket(T0, '1h', 'America/Los_Angeles')).toBe('Dec 20, 10:00');
    expect(fmtBucket(Date.UTC(2026, 11, 21, 2, 5), '5m', 'America/Los_Angeles')).toBe('Dec 20, 18:05');
    expect(fmtBucket(Date.UTC(2026, 11, 20), '1d', 'America/Los_Angeles')).toBe('Dec 20, 2026');
    expect(timeBasis('4h')).toBe('local time');
    expect(timeBasis('1d')).toBe('UTC days');
  });

  it('prints axis ticks from the chart time (already shifted to the shown zone)', () => {
    expect(fmtAxisTick(T0, 'time')).toBe('18:00');
    expect(fmtAxisTick(T0, 'day')).toBe('Dec 20');
    expect(fmtAxisTick(T0, 'month')).toBe('Dec');
    expect(fmtAxisTick(T0, 'year')).toBe('2026');
    expect(fmtAxisTick(nextChartTime(null, T0, '1h', 'America/Los_Angeles') * 1000, 'time')).toBe('10:00');
  });
});
