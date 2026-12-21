/**
 * Candle helpers for the price chart: timeframes, folding live ticks into the
 * last candle, flow values, sampled history buckets, chart times and labels,
 * and summaries. Pure: the chart library is imported for types only.
 *
 * Time zones: the server buckets candles on the UTC grid. Intraday buckets
 * (5m, 1h, 4h) are labelled in the viewer's local time like the rest of the
 * app; daily buckets are UTC days and labelled as such. lightweight-charts
 * reads times as UTC, so intraday chart times are shifted by the zone offset
 * (chartTimes) and its tick labels format the shifted time's UTC fields.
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

// ---------------------------------------------------------------------------
// Sampled history buckets
// ---------------------------------------------------------------------------

/**
 * Whether candle `i` holds a single price sample: open = high = low = close,
 * at a price other than the previous close. The history bootstrap writes such
 * buckets (one sample per bucket for older history, docs/ARCHITECTURE.md), so
 * their intra-bucket range is unknown. Drawn as they are they are flat dashes
 * and the move from the previous close shows only as a gap. The first bucket
 * (nothing to open from) and the newest (the live bucket, which opens flat at
 * its first tick) never count.
 */
export function isSampled(candles: readonly Candle[], i: number): boolean {
  if (i <= 0 || i >= candles.length - 1) return false;
  const c = candles[i];
  return c.o === c.h && c.h === c.l && c.l === c.c && c.c !== candles[i - 1].c;
}

export interface DrawnCandle {
  o: number;
  h: number;
  l: number;
  c: number;
  /** Single-sample bucket (isSampled): its open is the previous close, and it has no wicks. */
  sampled: boolean;
}

/**
 * OHLC to draw for candle `i`. A sampled bucket opens at the previous close, so
 * its body shows the move into it (and its color the direction); high and low
 * span only that body, as nothing is known about the range inside the bucket.
 */
export function drawnCandle(candles: readonly Candle[], i: number): DrawnCandle {
  const c = candles[i];
  if (!isSampled(candles, i)) return { o: c.o, h: c.h, l: c.l, c: c.c, sampled: false };
  const o = candles[i - 1].c;
  return { o, h: Math.max(o, c.c), l: Math.min(o, c.c), c: c.c, sampled: true };
}

// ---------------------------------------------------------------------------
// Time zones and chart times
// ---------------------------------------------------------------------------

/** How bucket times are shown: local wall-clock time for intraday buckets, UTC days for daily ones. */
export function timeBasis(tf: Timeframe): 'local time' | 'UTC days' {
  return tf === '1d' ? 'UTC days' : 'local time';
}

interface ZoneFormats {
  day: Intl.DateTimeFormat;
  clock: Intl.DateTimeFormat;
  /** Numeric wall-clock fields, for tzOffsetMs. */
  parts: Intl.DateTimeFormat;
}

const zoneFormats = new Map<string, ZoneFormats>();

/** Formatters for a time zone (undefined = the browser's), created once per zone. */
function zone(timeZone: string | undefined): ZoneFormats {
  const key = timeZone ?? '';
  let f = zoneFormats.get(key);
  if (f === undefined) {
    f = {
      day: new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric' }),
      clock: new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
      parts: new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
        hourCycle: 'h23',
      }),
    };
    zoneFormats.set(key, f);
  }
  return f;
}

const utc = zone('UTC');
const utcDayYear = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' });
const utcMonth = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short' });
const utcYear = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric' });

/** Offset of a time zone from UTC at instant `ms` (ms; UTC−8 → −28,800,000). undefined = the browser's zone. */
export function tzOffsetMs(ms: number, timeZone?: string): number {
  if (timeZone === undefined) return -new Date(ms).getTimezoneOffset() * 60_000;
  const parts = zone(timeZone).parts.formatToParts(ms);
  const get = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const wall = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return wall - Math.floor(ms / 1000) * 1000;
}

/**
 * Chart time (whole seconds) of each candle: the bucket start shifted by the
 * zone offset for intraday timeframes, so the chart's UTC-based tick marks
 * fall on local hours and days; daily buckets stay on UTC. Strictly
 * increasing, as the chart requires: when the clocks go back, the repeated
 * local hour is nudged one second per bucket past the last time.
 */
export function chartTimes(candles: readonly Candle[], tf: Timeframe, timeZone?: string): number[] {
  const out: number[] = [];
  for (const c of candles) out.push(nextChartTime(out.length > 0 ? out[out.length - 1] : null, c.t, tf, timeZone));
  return out;
}

/** Chart time of a bucket after one at `prev` (see chartTimes). */
export function nextChartTime(prev: number | null, t: number, tf: Timeframe, timeZone?: string): number {
  const time = tf === '1d' ? toChartTime(t) : toChartTime(t + tzOffsetMs(t, timeZone));
  return prev !== null && time <= prev ? prev + 1 : time;
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

/**
 * Bucket start for tooltips and tables: intraday buckets in local time
 * ("Dec 20, 19:00"), daily buckets as their UTC day ("Dec 20, 2026").
 * `timeZone` overrides the browser's zone (tests).
 */
export function fmtBucket(t: number, tf: Timeframe, timeZone?: string): string {
  if (tf === '1d') return utcDayYear.format(t);
  const z = zone(timeZone);
  return `${z.day.format(t)}, ${z.clock.format(t)}`;
}

export type AxisTick = 'year' | 'month' | 'day' | 'time';

/**
 * Time-axis label of a chart time (ms): "2026", "Dec", "Dec 20", "19:00".
 * Chart times are already shifted to the shown zone (chartTimes), so their
 * UTC fields are the wall-clock time to print.
 */
export function fmtAxisTick(chartMs: number, kind: AxisTick): string {
  if (kind === 'year') return utcYear.format(chartMs);
  if (kind === 'month') return utcMonth.format(chartMs);
  if (kind === 'day') return utc.day.format(chartMs);
  return utc.clock.format(chartMs);
}
