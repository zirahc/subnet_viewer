/**
 * Per-minute pool flow (buys vs sells in TAO) of the rows in a feed. Pure.
 *
 * Pool trades follow the server's definition: a subnet row (root excluded)
 * with a direction, protocol fee sales excluded.
 */
import type { TxRecord } from '../../../shared/types';

export const FLOW_MINUTES = 15;
const MINUTE = 60_000;

export type BucketCoverage = 'full' | 'partial' | 'none';

export interface FlowBucket {
  /** Minute start (ms). The last bucket is the current, unfinished minute. */
  start: number;
  buyTao: number;
  sellTao: number;
  buys: number;
  sells: number;
  /** Whether the feed holds every matching row of this minute. */
  coverage: BucketCoverage;
}

export interface FlowSummary {
  buckets: FlowBucket[];
  buyTao: number;
  sellTao: number;
  buys: number;
  sells: number;
  /** Every bucket is fully loaded. */
  complete: boolean;
}

export function isPoolTrade(tx: Pick<TxRecord, 'netuid' | 'side' | 'kind'>): boolean {
  return tx.netuid !== null && tx.netuid !== 0 && tx.side !== 'neutral' && tx.kind !== 'fee_sell';
}

/**
 * Buckets the last `minutes` minutes up to `now`. `coveredFrom` is the time
 * from which the rows are complete (-Infinity when everything is loaded,
 * +Infinity when nothing is); older minutes report partial or no coverage
 * instead of a misleading zero.
 */
export function flowBuckets(
  rows: readonly TxRecord[],
  now: number,
  coveredFrom: number,
  minutes: number = FLOW_MINUTES,
): FlowSummary {
  const current = Math.floor(now / MINUTE) * MINUTE;
  const first = current - (minutes - 1) * MINUTE;
  const buckets: FlowBucket[] = [];
  for (let i = 0; i < minutes; i++) {
    const start = first + i * MINUTE;
    const end = start + MINUTE;
    const coverage: BucketCoverage = coveredFrom <= start ? 'full' : coveredFrom < end ? 'partial' : 'none';
    buckets.push({ start, buyTao: 0, sellTao: 0, buys: 0, sells: 0, coverage });
  }
  for (const tx of rows) {
    if (!isPoolTrade(tx) || tx.ts < first || tx.ts >= current + MINUTE) continue;
    const b = buckets[Math.floor((tx.ts - first) / MINUTE)];
    if (tx.side === 'buy') {
      b.buyTao += tx.tao;
      b.buys++;
    } else {
      b.sellTao += tx.tao;
      b.sells++;
    }
  }
  let buyTao = 0;
  let sellTao = 0;
  let buys = 0;
  let sells = 0;
  for (const b of buckets) {
    buyTao += b.buyTao;
    sellTao += b.sellTao;
    buys += b.buys;
    sells += b.sells;
  }
  return { buckets, buyTao, sellTao, buys, sells, complete: buckets.every((b) => b.coverage === 'full') };
}

/** Smallest "nice" number (1, 2, 2.5, 5 × 10^k) at or above v. */
export function niceCeil(v: number): number {
  if (!(v > 0) || !Number.isFinite(v)) return 1;
  const exp = Math.floor(Math.log10(v));
  const base = 10 ** exp;
  for (const m of [1, 2, 2.5, 5, 10]) {
    const candidate = m * base;
    if (candidate >= v * (1 - 1e-12)) return candidate;
  }
  return 10 * base;
}

/** Symmetric domain ±D for a diverging bar chart of the buckets. */
export function flowDomain(buckets: readonly FlowBucket[]): number {
  let max = 0;
  for (const b of buckets) max = Math.max(max, b.buyTao, b.sellTao);
  return niceCeil(max);
}
