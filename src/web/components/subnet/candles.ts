/**
 * Candle helpers for the price chart: timeframes, folding live ticks into the
 * last candle, flow values, UTC labels (the server buckets candles on the UTC
 * grid) and summaries. Pure: the chart library is imported for types only.
 */
import type { UTCTimestamp } from 'lightweight-charts';
import type { Candle, Timeframe } from '../../../shared/types';
import { isFiniteNum } from '../../lib/format';

export const TIMEFRAMES: readonly Timeframe[] = ['5m', '1h', '4h', '1d'];

export const TF_MS: Record<Timeframe, number> = {
  '5m': 300_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '1d': 86_400_000,
};

/** History the server returns by default for each timeframe. */
export const TF_SPAN: Record<Timeframe, string> = { '5m': '24h', '1h': '7d', '4h': '30d', '1d': '90d' };

/** Refetch cadence: picks up the volume and flow counters of buckets that closed meanwhile. */
export const TF_REFRESH_MS: Record<Timeframe, number> = { '5m': 60_000, '1h': 120_000, '4h': 300_000, '1d': 300_000 };

export function isTimeframe(v: unknown): v is Timeframe {
  return typeof v === 'string' && (TIMEFRAMES as readonly string[]).includes(v);
}

export function bucketStart(ts: number, tf: Timeframe): number {
  return Math.floor(ts / TF_MS[tf]) * TF_MS[tf];
}

/** Chart time: whole seconds since the epoch. */
export function toChartTime(ms: number): UTCTimestamp {
  return Math.floor(ms / 1000) as UTCTimestamp;
}

/**
 * Folds a live spot price into candles (oldest first): updates high, low and
 * close of the current bucket, or opens the next bucket at the tick price (as
 * the server builds its live candle). Ticks older than the last bucket are
 * ignored. Returns the same array when nothing changes.
 */
export function applyTick(candles: readonly Candle[], tf: Timeframe, ts: number, price: number): readonly Candle[] {
  if (candles.length === 0 || !(price > 0) || !Number.isFinite(ts)) return candles;
  const last = candles[candles.length - 1];
  const t = bucketStart(ts, tf);
  if (t < last.t) return candles;
  if (t === last.t) {
    if (price === last.c) return candles;
    const next = candles.slice();
    next[next.length - 1] = { ...last, h: Math.max(last.h, price), l: Math.min(last.l, price), c: price };
    return next;
  }
  return [
    ...candles,
    { t, o: price, h: price, l: price, c: price, volTao: null, netFlowTao: null, buyTao: 0, sellTao: 0, taoIn: null, marketCap: null },
  ];
}

/**
 * When `next` is `prev` with its last candle replaced and at most one candle
 * appended (what applyTick produces), the index from which the chart needs
 * incremental updates; null when the whole series must be set again.
 */
export function tickUpdateFrom(prev: readonly Candle[], next: readonly Candle[]): number | null {
  const n = prev.length;
  if (n === 0 || (next.length !== n && next.length !== n + 1)) return null;
  if (n >= 2 && next[n - 2] !== prev[n - 2]) return null;
  if (next.length === n + 1 && next[n - 1] !== prev[n - 1]) return null;
  if (n === 1 && next.length === 1 && next[0].t !== prev[0].t) return null;
  return n - 1;
}

/** Net user flow of a bucket: the chain counter when known, else indexed buys − sells. */
export function flowValue(c: Candle): number | null {
  if (isFiniteNum(c.netFlowTao)) return c.netFlowTao;
  return c.buyTao > 0 || c.sellTao > 0 ? c.buyTao - c.sellTao : null;
}

/** Fractional change between two values; null when unknown. */
export function changeOf(from: number | null | undefined, to: number | null | undefined): number | null {
  return isFiniteNum(from) && isFiniteNum(to) && from > 0 ? to / from - 1 : null;
}

export interface SeriesStats {
  first: number;
  last: number;
  change: number | null;
  high: number;
  low: number;
}

/** First, last, change, high and low of a series (finite values only). */
export function seriesStats(values: readonly (number | null)[]): SeriesStats | null {
  const v = values.filter(isFiniteNum);
  if (v.length === 0) return null;
  return {
    first: v[0],
    last: v[v.length - 1],
    change: changeOf(v[0], v[v.length - 1]),
    high: Math.max(...v),
    low: Math.min(...v),
  };
}

const utcDay = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
const utcDayYear = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' });
const utcClock = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const utcMonth = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short' });
const utcYear = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric' });

/** Bucket start for tooltips and tables: "Dec 20, 19:00 UTC"; daily buckets "Dec 20, 2026". */
export function fmtBucket(t: number, tf: Timeframe): string {
  return tf === '1d' ? utcDayYear.format(t) : `${utcDay.format(t)}, ${utcClock.format(t)} UTC`;
}

export type AxisTick = 'year' | 'month' | 'day' | 'time';

/** Time-axis label in UTC: "2026", "Dec", "Dec 20", "19:00". */
export function fmtAxisTick(t: number, kind: AxisTick): string {
  if (kind === 'year') return utcYear.format(t);
  if (kind === 'month') return utcMonth.format(t);
  if (kind === 'day') return utcDay.format(t);
  return utcClock.format(t);
}
