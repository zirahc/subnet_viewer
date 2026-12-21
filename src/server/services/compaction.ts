import { META, type BucketCounters, type CandleRow, type Db } from '../db.js';

/**
 * Candle compaction: 5-minute rows are kept for COMPACT_AFTER_MS, then each subnet-hour
 * becomes one row, so 90 days of history stay small. A compacted row is what aggregating
 * the hour at 1h gives (services/market.ts aggregateCandles), stored at the time of the
 * hour's last bucket: hourly, 4h and daily charts, baselines and closes read it like any
 * other row. Pure helpers plus the batch runner; MarketService schedules it.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** 5-minute candles are kept this long, then merged into one row per subnet and hour. */
export const COMPACT_AFTER_MS = 8 * DAY;
/** Hours per batch: one transaction each (a few ms), with a turn of the event loop between batches. */
export const COMPACT_BATCH_HOURS = 2;

export interface TradeCounters {
  buyTao: number;
  sellTao: number;
  buys: number;
  sells: number;
}

export const NO_TRADES: Readonly<TradeCounters> = { buyTao: 0, sellTao: 0, buys: 0, sells: 0 };

export function hourStart(t: number): number {
  return Math.floor(t / HOUR) * HOUR;
}

/** Hour boundary before which candles are hourly at `now`. */
export function compactionCutoff(now: number): number {
  return hourStart(now - COMPACT_AFTER_MS);
}

export function addCounters(a: TradeCounters, b: TradeCounters): TradeCounters {
  return { buyTao: a.buyTao + b.buyTao, sellTao: a.sellTao + b.sellTao, buys: a.buys + b.buys, sells: a.sells + b.sells };
}

/**
 * The more complete of two counts of the same trades: more trades, then more turnover.
 * The transaction index has every trade while it keeps them (stored counters miss trades
 * made while no candle row existed); stored counters outlive the index.
 */
export function moreComplete(a: TradeCounters, b: TradeCounters): TradeCounters {
  const na = a.buys + a.sells;
  const nb = b.buys + b.sells;
  const p = nb > na || (nb === na && b.buyTao + b.sellTao > a.buyTao + a.sellTao) ? b : a;
  return { buyTao: p.buyTao, sellTao: p.sellTao, buys: p.buys, sells: p.sells };
}

/** Chain values a compacted row takes from the latest member that has them. */
const CARRIED = ['taoIn', 'alphaIn', 'alphaOut', 'cumVol', 'cumFlow', 'mcap'] as const satisfies ReadonlyArray<keyof CandleRow>;

/**
 * One row for the rows of one subnet-hour (oldest first), at the last member's time:
 * open of the first priced member, close of the last, highest high, lowest low; reserves,
 * market cap and the cumulative volume and flow counters as of the latest member that has
 * them (volume and flow differences across hours stay exact); buy/sell counters summed,
 * or `indexed` (the hour's counts from the transaction index) when those are more complete.
 */
export function compactCandleGroup(members: readonly CandleRow[], indexed?: TradeCounters): CandleRow {
  const last = members[members.length - 1];
  const out: CandleRow = { ...last, o: null, h: null, l: null, c: null, buyTao: 0, sellTao: 0, buys: 0, sells: 0 };
  for (const m of members) {
    if (m.o !== null && m.h !== null && m.l !== null && m.c !== null) {
      out.o ??= m.o;
      out.h = out.h === null ? m.h : Math.max(out.h, m.h);
      out.l = out.l === null ? m.l : Math.min(out.l, m.l);
      out.c = m.c;
    }
    for (const k of CARRIED) if (m[k] !== null) out[k] = m[k];
    out.buyTao += m.buyTao;
    out.sellTao += m.sellTao;
    out.buys += m.buys;
    out.sells += m.sells;
  }
  return indexed ? { ...out, ...moreComplete(out, indexed) } : out;
}

export interface CompactionPlan {
  /** Subnet-hours whose rows are deleted before their compacted row is written. */
  remove: Array<{ netuid: number; from: number; to: number }>;
  /** Compacted rows to write (also single rows whose counters change). */
  upsert: CandleRow[];
}

const sameCounters = (a: TradeCounters, b: TradeCounters): boolean =>
  a.buyTao === b.buyTao && a.sellTao === b.sellTao && a.buys === b.buys && a.sells === b.sells;

/**
 * Compaction of `rows` (any order) to one row per subnet and hour; `indexed` holds the
 * index counts per subnet and hour (t = hour start). An hour that already holds a single
 * row with the right counters is left alone, so compacting twice changes nothing.
 */
export function planCompaction(rows: readonly CandleRow[], indexed: readonly BucketCounters[]): CompactionPlan {
  const key = (netuid: number, hour: number): string => `${netuid}:${hour}`;
  const counts = new Map(indexed.map((c) => [key(c.netuid, c.t), c]));
  const groups = new Map<string, CandleRow[]>();
  for (const r of rows) {
    const k = key(r.netuid, hourStart(r.t));
    const g = groups.get(k);
    if (g) g.push(r);
    else groups.set(k, [r]);
  }
  const plan: CompactionPlan = { remove: [], upsert: [] };
  for (const [k, members] of groups) {
    members.sort((a, b) => a.t - b.t);
    const merged = compactCandleGroup(members, counts.get(k));
    if (members.length > 1) {
      const from = hourStart(merged.t);
      plan.remove.push({ netuid: merged.netuid, from, to: from + HOUR });
    } else if (sameCounters(members[0], merged)) continue;
    plan.upsert.push(merged);
  }
  return plan;
}

/** The compaction frontier (META.candlesCompactedTo); null before the first pass. */
export function compactedTo(db: Pick<Db, 'getMeta'>): number | null {
  const raw = db.getMeta(META.candlesCompactedTo);
  const v = raw === null ? Number.NaN : Number(raw);
  return Number.isFinite(v) ? v : null;
}

/**
 * Rows or trades were written at `t` behind the frontier (history bootstrap, a skipped
 * block indexed late): moves the frontier back to that hour so the next pass merges it
 * again and recounts its trades. Returns whether `t` is behind the frontier. Call it in
 * the transaction that writes.
 */
export function reopenCompactedHour(db: Pick<Db, 'getMeta' | 'setMeta'>, t: number): boolean {
  const frontier = compactedTo(db);
  if (frontier === null || t >= frontier) return false;
  db.setMeta(META.candlesCompactedTo, hourStart(t));
  return true;
}

export type CompactionDb = Pick<
  Db,
  'transaction' | 'getMeta' | 'setMeta' | 'firstCandleAt' | 'candlesBetween' | 'tradeCountersByBucket' | 'deleteCandles' | 'upsertCandles'
>;

export interface CompactionResult {
  batches: number;
  /** Rows read, deleted, and written back. */
  read: number;
  removed: number;
  written: number;
}

/**
 * Compacts every candle older than compactionCutoff(now), from the frontier on: batches of
 * `batchHours` hours, each read, merged, rewritten and the frontier advanced in one
 * transaction, with a turn of the event loop between batches. Empty stretches are skipped.
 * Stops early when `signal` aborts; the next run continues from the frontier.
 */
export async function compactCandles(
  db: CompactionDb,
  now: number,
  opts: { signal?: AbortSignal; batchHours?: number } = {},
): Promise<CompactionResult> {
  const cutoff = compactionCutoff(now);
  const batchMs = Math.max(1, Math.trunc(opts.batchHours ?? COMPACT_BATCH_HOURS)) * HOUR;
  const result: CompactionResult = { batches: 0, read: 0, removed: 0, written: 0 };
  while (!opts.signal?.aborted) {
    const more = db.transaction(() => {
      // read per batch: a write behind the frontier since the previous batch moved it back
      const frontier = compactedTo(db);
      if (frontier !== null && frontier >= cutoff) return false;
      const first = db.firstCandleAt(frontier ?? 0);
      if (first === null || first >= cutoff) {
        db.setMeta(META.candlesCompactedTo, cutoff);
        return false;
      }
      const from = hourStart(first);
      const to = Math.min(from + batchMs, cutoff);
      const rows = db.candlesBetween(from, to);
      const plan = planCompaction(rows, db.tradeCountersByBucket(from, to, HOUR));
      for (const r of plan.remove) result.removed += db.deleteCandles(r.netuid, r.from, r.to);
      db.upsertCandles(plan.upsert);
      db.setMeta(META.candlesCompactedTo, to);
      result.batches++;
      result.read += rows.length;
      result.written += plan.upsert.length;
      return true;
    });
    if (!more) break;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return result;
}
