import { setTimeout as delay } from 'node:timers/promises';
import type { ApiPromise } from '@polkadot/api';
import {
  BLOCK_TIME_MS,
  ROOT_NETUID,
  type Candle,
  type CompareSeries,
  type NetworkInfo,
  type Quote,
  type ServerStatus,
  type SubnetSummary,
  type Timeframe,
  type TxRecord,
  type WindowKey,
  type WindowStats,
} from '../../shared/types.js';
import type { Bus, BusEvents } from '../bus.js';
import type { AtBlock, ChainClient } from '../chain/client.js';
import { isPrunedStateError, isRateLimitError, rateLimitRetryMs } from '../chain/client.js';
import { quoteChain, quoteOffline, type PoolState, type QuoteSide } from '../chain/quote.js';
import {
  fetchLending,
  fetchPrices,
  fetchRegistrationCost,
  takeLightSnapshot,
  takeSnapshot,
  type LendingInfo,
  type LightSnapshot,
  type MarketSnapshot,
  type SubnetSnapshotRow,
} from '../chain/snapshot.js';
import type { ServerConfig } from '../config.js';
import { CANDLE_MS, META, isPoolTrade, type BucketCounters, type CandleRow, type Db, type TxStats } from '../db.js';
import { createLogger, errMsg } from '../log.js';
import {
  NO_TRADES,
  addCounters,
  compactCandles,
  compactedTo,
  compactionCutoff,
  moreComplete,
  reopenCompactedHour,
  type TradeCounters,
} from './compaction.js';
import { INDEX_GAPS_META, coveredSince, parseGaps, type IndexGap } from './indexGaps.js';

const log = createLogger('market');

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Full snapshot cadence: every N best heads, or when the last one is older than this. */
const SNAPSHOT_EVERY_HEADS = 5;
const SNAPSHOT_MAX_AGE_MS = 60_000;
const LENDING_EVERY_BLOCKS = 300;
const LENDING_RETRY_BLOCKS = 25;
const COINGECKO_URL = 'https://api.coingecko.com/api/v3/simple/price?ids=bittensor&vs_currencies=usd';
const COINGECKO_MIN_INTERVAL_MS = 5 * MIN;
const COINGECKO_TIMEOUT_MS = 10_000;
/** A fallback TAO/USD older than this is not shown. */
const FALLBACK_USD_MAX_AGE_MS = 30 * MIN;
const BOOTSTRAP_CONCURRENCY = 3;
const BOOTSTRAP_ATTEMPTS = 3;
const BOOTSTRAP_RETRY_MS = 10 * MIN;
const PRUNE_EVERY_MS = HOUR;
const COMPACT_EVERY_MS = HOUR;
const FIRST_COMPACT_MS = 2 * MIN;
const STOP_WAIT_MS = 5_000;
const WARN_EVERY_MS = 5 * MIN;

export const WINDOW_KEYS: readonly WindowKey[] = ['1h', '24h', '7d'];
export const WINDOW_MS: Record<WindowKey, number> = { '1h': HOUR, '24h': DAY, '7d': 7 * DAY };
/**
 * Oldest acceptable baseline candle before the window start. History bootstrap
 * samples are 15 minutes apart over the last 24 h and hourly before that.
 */
const BASE_TOLERANCE_MS: Record<WindowKey, number> = { '1h': 30 * MIN, '24h': 2 * HOUR, '7d': 6 * HOUR };
/**
 * Long windows reuse an aggregate of their body for this long and add a fresh
 * tail (rows committed since), so the end is exact and the start drifts by at
 * most this much (0.3% of the window). The 1h window is computed in full each time.
 */
const WINDOW_REFRESH_MS: Record<WindowKey, number> = { '1h': 0, '24h': 5 * MIN, '7d': 15 * MIN };
const SPARK_REFRESH_MS = 5 * MIN;

export const TIMEFRAME_MS: Record<Timeframe, number> = { '5m': CANDLE_MS, '1h': HOUR, '4h': 4 * HOUR, '1d': DAY };
const DEFAULT_SPAN_MS: Record<Timeframe, number> = { '5m': DAY, '1h': 7 * DAY, '4h': 30 * DAY, '1d': 90 * DAY };
const MAX_CANDLES = 1_500;

export type CompareRange = '24h' | '7d' | '30d';
const COMPARE: Record<CompareRange, { tf: Timeframe; span: number }> = {
  '24h': { tf: '5m', span: DAY },
  '7d': { tf: '1h', span: 7 * DAY },
  '30d': { tf: '4h', span: 30 * DAY },
};
const MAX_COMPARE = 8;

export interface HighLow {
  high: number;
  low: number;
}

// ---------------------------------------------------------------------------
// Pure market math (unit-tested)
// ---------------------------------------------------------------------------

export function bucketStart(ts: number, size = CANDLE_MS): number {
  return Math.floor(ts / size) * size;
}

/** Estimated block at `ts` from a reference block (12 s blocks). */
export function estimateBlock(ts: number, ref: { block: number; ts: number }): number {
  return ref.block - Math.round((ref.ts - ts) / BLOCK_TIME_MS);
}

/** Time a subnet was registered, from its registration block and a reference block. */
export function registrationTime(registeredAt: number, ref: { block: number; ts: number }): number {
  return ref.ts - (ref.block - registeredAt) * BLOCK_TIME_MS;
}

export function emptyWindow(): WindowStats {
  return {
    priceChange: null,
    high: null,
    low: null,
    volumeTao: null,
    netFlowTao: null,
    buyTao: null,
    sellTao: null,
    buys: null,
    sells: null,
    largestTradeTao: null,
    indexedFrom: null,
  };
}

export interface WindowInput {
  /** End of the window (snapshot time), ms. */
  now: number;
  windowMs: number;
  /** How far before the window start the baseline candle may lie. */
  maxBaseAgeMs: number;
  price: number;
  cumVol: number | null;
  cumFlow: number | null;
  /** Latest priced candle at or before the window start. */
  base: CandleRow | undefined;
  /** High/low of the candles inside the window. */
  range: HighLow | undefined;
  /** Index statistics over the indexed part of the window. */
  trades: TxStats | undefined;
  /** Start of contiguous index coverage, ms; null = no index (index fields stay null). */
  indexStart: number | null;
  /** Registration time of the subnet on this netuid; older history belongs to a previous subnet. */
  bornAt: number;
  /** false for root, which has no pool trades. */
  tradable: boolean;
}

/**
 * Trailing-window statistics. Chain-counter fields come from the difference to
 * the baseline candle and are null without one; index fields come from `trades`
 * and are null without index coverage.
 */
export function computeWindow(i: WindowInput): WindowStats {
  const out = emptyWindow();
  const start = i.now - i.windowMs;
  const base = i.base;
  if (base && base.c !== null && base.c > 0 && base.t <= start && base.t >= start - i.maxBaseAgeMs && base.t >= i.bornAt) {
    out.priceChange = i.price / base.c - 1;
    out.high = Math.max(i.price, base.c, i.range?.high ?? -Infinity);
    out.low = Math.min(i.price, base.c, i.range?.low ?? Infinity);
    if (i.cumVol !== null && base.cumVol !== null && i.cumVol >= base.cumVol) out.volumeTao = i.cumVol - base.cumVol;
    if (i.cumFlow !== null && base.cumFlow !== null) out.netFlowTao = i.cumFlow - base.cumFlow;
  }
  if (i.tradable && i.indexStart !== null) {
    const t = i.trades;
    out.buyTao = t?.buyTao ?? 0;
    out.sellTao = t?.sellTao ?? 0;
    out.buys = t?.buys ?? 0;
    out.sells = t?.sells ?? 0;
    out.largestTradeTao = t?.largestTradeTao ?? null;
    const from = Math.max(start, i.bornAt);
    if (i.indexStart > from) out.indexedFrom = i.indexStart;
    else if (from > start) out.indexedFrom = from;
  }
  return out;
}

export function mergeHighLow(a: ReadonlyMap<number, HighLow>, b: ReadonlyMap<number, HighLow>): Map<number, HighLow> {
  const out = new Map(a);
  for (const [netuid, x] of b) {
    const y = out.get(netuid);
    out.set(netuid, y ? { high: Math.max(x.high, y.high), low: Math.min(x.low, y.low) } : x);
  }
  return out;
}

const maxOrNull = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.max(a, b));

/** Combines statistics of two disjoint sets of rows. */
export function mergeTxStats(a: ReadonlyMap<number, TxStats>, b: ReadonlyMap<number, TxStats>): Map<number, TxStats> {
  const out = new Map(a);
  for (const [netuid, x] of b) {
    const y = out.get(netuid);
    out.set(
      netuid,
      y
        ? {
            buyTao: x.buyTao + y.buyTao,
            sellTao: x.sellTao + y.sellTao,
            buys: x.buys + y.buys,
            sells: x.sells + y.sells,
            largestTradeTao: maxOrNull(x.largestTradeTao, y.largestTradeTao),
            lastTradeAt: maxOrNull(x.lastTradeAt, y.lastTradeAt),
          }
        : x,
    );
  }
  return out;
}

/** Points of [from, to] keyed by `step` bucket, the latest point of each bucket winning; oldest first. */
function lastPerBucket(points: ReadonlyArray<{ t: number; c: number }>, step: number, from: number, to: number): Map<number, number> {
  const out = new Map<number, number>();
  const latest = new Map<number, number>();
  for (const p of points) {
    if (p.t < from || p.t > to) continue;
    const k = Math.floor(p.t / step);
    if ((latest.get(k) ?? -Infinity) <= p.t) {
      latest.set(k, p.t);
      out.set(k, p.c);
    }
  }
  return new Map([...out].sort((x, y) => x[0] - y[0]));
}

/**
 * Hourly closes of the last 24 h, oldest first (at most 25 points): the last
 * close of each past hour, then `price` for the current hour.
 */
export function buildSpark(points: ReadonlyArray<{ t: number; c: number }>, now: number, price: number, bornAt: number): number[] {
  const closes = lastPerBucket(points, HOUR, Math.max(now - DAY, bornAt), now);
  closes.set(Math.floor(now / HOUR), price);
  return [...closes.values()].slice(-25);
}

/** Bucket layout of a candle series. */
export interface CandleGrid {
  /** Start of the bucket holding `t`. */
  bucket(t: number): number;
  /** Length of the bucket that starts at `b`. */
  size(b: number): number;
  /** Bucket length the index counts are grouped by before they are rolled up into buckets. */
  step: number;
}

/**
 * `tfMs` buckets; for a timeframe shorter than an hour, hourly buckets before
 * `hourlyBefore` (an hour boundary: compacted history holds one row per hour).
 */
export function candleGrid(tfMs: number, hourlyBefore = Number.NEGATIVE_INFINITY): CandleGrid {
  if (tfMs >= HOUR || !Number.isFinite(hourlyBefore)) return { bucket: (t) => bucketStart(t, tfMs), size: () => tfMs, step: tfMs };
  return {
    bucket: (t) => bucketStart(t, t < hourlyBefore ? HOUR : tfMs),
    size: (b) => (b < hourlyBefore ? HOUR : tfMs),
    step: tfMs,
  };
}

/** Trade counts from the transaction index per grid bucket, for the rows at or after `from`. */
export interface IndexedCounters {
  from: number;
  byBucket: ReadonlyMap<number, TradeCounters>;
}

/**
 * Aggregates candle rows (oldest first) into the buckets of `tf` (a length or a grid).
 * Volume and net flow are counter differences between the closes of adjacent buckets
 * (null when the previous bucket is missing). Buy/sell are the rows' stored counters;
 * with `indexed`, the part of a bucket at or after `indexed.from` takes the index counts
 * instead when those are more complete (they include trades made while no candle row
 * existed, e.g. during downtime or backfill).
 */
export function aggregateCandles(rows: readonly CandleRow[], tf: number | CandleGrid, indexed?: IndexedCounters): Candle[] {
  const grid = typeof tf === 'number' ? candleGrid(tf) : tf;
  interface Bucket {
    candle: Candle;
    cumVol: number | null;
    cumFlow: number | null;
    /** Stored counters of the rows before / at or after indexed.from. */
    older: TradeCounters;
    recent: TradeCounters;
  }
  const buckets: Bucket[] = [];
  for (const r of rows) {
    if (r.o === null || r.h === null || r.l === null || r.c === null) continue;
    const t = grid.bucket(r.t);
    let b = buckets[buckets.length - 1];
    if (!b || b.candle.t !== t) {
      const candle: Candle = { t, o: r.o, h: r.h, l: r.l, c: r.c, volTao: null, netFlowTao: null, buyTao: 0, sellTao: 0, taoIn: null, marketCap: null };
      b = { candle, cumVol: null, cumFlow: null, older: { ...NO_TRADES }, recent: { ...NO_TRADES } };
      buckets.push(b);
    }
    const c = b.candle;
    c.h = Math.max(c.h, r.h);
    c.l = Math.min(c.l, r.l);
    c.c = r.c;
    if (indexed && r.t >= indexed.from) b.recent = addCounters(b.recent, r);
    else b.older = addCounters(b.older, r);
    if (r.taoIn !== null) c.taoIn = r.taoIn;
    if (r.mcap !== null) c.marketCap = r.mcap;
    if (r.cumVol !== null) b.cumVol = r.cumVol;
    if (r.cumFlow !== null) b.cumFlow = r.cumFlow;
  }
  for (const b of buckets) {
    const t = b.candle.t;
    const counted = indexed && t + grid.size(t) > indexed.from ? indexed.byBucket.get(t) : undefined;
    const recent = counted ? moreComplete(b.recent, counted) : b.recent;
    b.candle.buyTao = b.older.buyTao + recent.buyTao;
    b.candle.sellTao = b.older.sellTao + recent.sellTao;
  }
  for (let i = 1; i < buckets.length; i++) {
    const prev = buckets[i - 1];
    const cur = buckets[i];
    if (prev.candle.t + grid.size(prev.candle.t) !== cur.candle.t) continue;
    if (prev.cumVol !== null && cur.cumVol !== null && cur.cumVol >= prev.cumVol) cur.candle.volTao = cur.cumVol - prev.cumVol;
    if (prev.cumFlow !== null && cur.cumFlow !== null) cur.candle.netFlowTao = cur.cumFlow - prev.cumFlow;
  }
  return buckets.map((b) => b.candle);
}

/** Index counts (grouped by `grid.step`) rolled up into the grid's buckets. */
export function rollUpCounters(counts: readonly BucketCounters[], grid: CandleGrid): Map<number, TradeCounters> {
  const out = new Map<number, TradeCounters>();
  for (const c of counts) {
    const b = grid.bucket(c.t);
    out.set(b, addCounters(out.get(b) ?? NO_TRADES, c));
  }
  return out;
}

/** Series rebased to 100 at its first positive point. */
export function indexTo100(points: ReadonlyArray<{ t: number; v: number }>): Array<{ t: number; v: number }> {
  const i = points.findIndex((p) => p.v > 0);
  if (i < 0) return [];
  const base = points[i].v;
  return points.slice(i).map((p) => ({ t: p.t, v: (p.v / base) * 100 }));
}

/**
 * Candle bucket of a bootstrap sample taken at `s`: the chain state at time s closes
 * the 5-minute bucket that ends at s, so the sample is stored there, whichever side
 * of s the block it read landed on.
 */
export function sampleBucket(s: number): number {
  return bucketStart(s - 1);
}

/**
 * Sample times for the price-history bootstrap: every 15 minutes over the last
 * min(24, hours) hours, then hourly back to `hours` (plus one step, so the
 * longest window has a baseline). Samples whose bucket (sampleBucket) is in
 * `covered` are skipped. Newest first, the last 24 h before the rest.
 */
export function planHistorySamples(opts: { now: number; hours: number; covered: ReadonlySet<number> }): number[] {
  const { now, hours, covered } = opts;
  const out: number[] = [];
  const seen = new Set<number>();
  const add = (s: number): void => {
    const b = sampleBucket(s);
    if (covered.has(b) || seen.has(b)) return;
    seen.add(b);
    out.push(s);
  };
  const recent = Math.min(24, hours) * HOUR;
  const q = 15 * MIN;
  for (let s = bucketStart(now, q); s >= now - recent; s -= q) add(s);
  for (let s = bucketStart(now - recent, HOUR); s >= now - (hours + 1) * HOUR; s -= HOUR) add(s);
  return out;
}

/** Candle rows (o = h = l = c = price) of one light snapshot, in bucket `t` (default: the bucket of its block time). */
export function lightCandles(light: LightSnapshot, t = bucketStart(light.ts)): CandleRow[] {
  return light.rows.map((r) => ({
    netuid: r.netuid,
    t,
    o: r.price,
    h: r.price,
    l: r.price,
    c: r.price,
    taoIn: r.taoIn,
    alphaIn: r.alphaIn,
    alphaOut: r.alphaOut,
    cumVol: r.cumVolumeTao,
    cumFlow: r.cumNetUserFlowTao,
    mcap: r.netuid === ROOT_NETUID ? null : r.price * (r.alphaIn + r.alphaOut),
    buyTao: 0,
    sellTao: 0,
    buys: 0,
    sells: 0,
  }));
}

/** Chain values of a stored candle that a bootstrap sample can fill in when they are missing. */
const SAMPLE_FILLED = ['taoIn', 'alphaIn', 'alphaOut', 'cumVol', 'cumFlow', 'mcap'] as const satisfies ReadonlyArray<keyof CandleRow>;

/**
 * A bootstrap sample against the rows already stored in its bucket: rows for subnets
 * without one are inserted; an existing row (e.g. a live candle whose snapshot lacked
 * the flow counter) keeps its prices and counters and only gains the chain values it
 * is missing.
 */
export function mergeSampleRows(sample: readonly CandleRow[], existing: ReadonlyMap<number, CandleRow>): { insert: CandleRow[]; update: CandleRow[] } {
  const insert: CandleRow[] = [];
  const update: CandleRow[] = [];
  for (const r of sample) {
    const e = existing.get(r.netuid);
    if (!e) {
      insert.push(r);
      continue;
    }
    if (!SAMPLE_FILLED.some((k) => e[k] === null && r[k] !== null)) continue;
    const merged: CandleRow = { ...e };
    for (const k of SAMPLE_FILLED) merged[k] = e[k] ?? r[k];
    update.push(merged);
  }
  return { insert, update };
}

/**
 * Bucket times (from the root rows, which every sample and snapshot has) whose
 * candles carry the flow counter: buckets without it are sampled again.
 */
export function flowCoveredBuckets(rootRows: readonly CandleRow[]): Set<number> {
  return new Set(rootRows.filter((r) => r.cumFlow !== null).map((r) => r.t));
}

/**
 * Start of the index coverage a window's statistics are computed from: `indexStart`
 * while the window is fully indexed (stable, so cached window bodies stay valid),
 * else where its contiguous coverage begins (after the last gap reaching into it).
 */
export function windowIndexStart(indexStart: number | null, gaps: readonly IndexGap[], start: number, end: number): number | null {
  const from = coveredSince(indexStart, gaps, start, end);
  if (from === null) return null;
  return from > start ? from : indexStart;
}

export interface SummaryExtras {
  /** Effective USD per TAO (chain feed or fallback). */
  taoUsd: number | null;
  windows: Record<WindowKey, WindowStats>;
  spark24h: number[];
  lastTradeAt: number | null;
  lending: LendingInfo | undefined;
  block: number;
}

export function buildSummary(row: SubnetSnapshotRow, x: SummaryExtras): SubnetSummary {
  return {
    netuid: row.netuid,
    name: row.name,
    symbol: row.symbol,
    state: row.state,
    ownerColdkey: row.ownerColdkey,
    ownerHotkey: row.ownerHotkey,
    identity: row.identity,
    registeredAt: row.registeredAt,
    startedAt: row.startedAt,
    ageDays: row.ageDays,
    emissionEnabled: row.emissionEnabled,
    tempo: row.tempo,
    nextEpochBlock: row.nextEpochBlock,
    price: row.price,
    priceUsd: x.taoUsd !== null ? row.price * x.taoUsd : null,
    emaPrice: row.emaPrice,
    fastEmaPrice: row.fastEmaPrice,
    taoIn: row.taoIn,
    alphaIn: row.alphaIn,
    alphaOut: row.alphaOut,
    alphaStaked: row.alphaStaked,
    protocolAlpha: row.protocolAlpha,
    alphaBurned: row.alphaBurned,
    alphaCirculating: row.alphaCirculating,
    feePct: row.feePct,
    marketCap: row.marketCap,
    circMarketCap: row.circMarketCap,
    fdv: row.fdv,
    poolTvlTao: row.poolTvlTao,
    exitLiquidityTao: row.exitLiquidityTao,
    rootStakeTao: row.rootStakeTao,
    emissionShare: row.emissionShare,
    taoEmissionPerDay: row.taoEmissionPerDay,
    chainBuyTaoPerDay: row.chainBuyTaoPerDay,
    emittedAlphaValuePerDay: row.emittedAlphaValuePerDay,
    burnRate: row.burnRate,
    stakerApr: row.stakerApr,
    gate: row.gate
      ? {
          effectivePrice: row.gate.effectivePrice,
          maturityDiscount: row.gate.maturityDiscount,
          priceGateMult: row.gate.priceGateMult,
          flowRank: row.gate.flowRank,
          unmaturedTao: row.gate.unmaturedTao,
          gateDistance: row.gate.gateDistance,
        }
      : null,
    flow: row.flow
      ? {
          creditedFlowTao: row.flow.creditedFlowTao,
          decayingNetFlowTao: row.flow.decayingNetFlowTao,
          unmaturedTao: row.flow.unmaturedTao,
          rank: row.flow.rank,
        }
      : null,
    impact: row.impactPct,
    shortInterestAlpha: x.lending?.shortInterestAlpha ?? null,
    borrowRateBps: x.lending?.borrowRateBps ?? null,
    windows: x.windows,
    spark24h: x.spark24h,
    lastTradeAt: x.lastTradeAt,
    updatedBlock: x.block,
  };
}

export interface UsdPrice {
  value: number | null;
  source: NetworkInfo['taoUsdSource'];
}

export function buildNetwork(snap: MarketSnapshot, usd: UsdPrice, registrationCostTao: number | null): NetworkInfo {
  return {
    block: snap.block,
    ts: snap.ts,
    taoUsd: usd.value,
    taoUsdSource: usd.source,
    blockEmission: snap.blockEmission,
    dailyEmission: snap.dailyEmission,
    totalIssuance: snap.totalIssuance,
    subnetCount: snap.subnetCount,
    sumEmaPrices: snap.sumEmaPrices,
    rootSellActive: snap.rootSellActive,
    gateBarTheta: snap.emissionGate?.gateBarTheta ?? null,
    barRank: snap.emissionGate?.barRank ?? null,
    registrationCostTao,
  };
}

/** USD per TAO from a CoinGecko simple-price response; null when the shape is unexpected. */
export function parseCoinGeckoUsd(body: unknown): number | null {
  if (typeof body !== 'object' || body === null) return null;
  const entry = (body as Record<string, unknown>).bittensor;
  if (typeof entry !== 'object' || entry === null) return null;
  const usd = (entry as Record<string, unknown>).usd;
  return typeof usd === 'number' && Number.isFinite(usd) && usd > 0 ? usd : null;
}

// ---------------------------------------------------------------------------
// MarketService
// ---------------------------------------------------------------------------

export type MarketConfig = Pick<ServerConfig, 'historyBootstrap' | 'historyBootstrapHours' | 'candleRetentionDays'>;
type Chain = Pick<ChainClient, 'api' | 'ready' | 'withHistory' | 'archive' | 'atBlock' | 'archiveCooldownMs' | 'learnVersions'>;
type Head = BusEvents['head'][0];

/** Aggregates of a long window over rows up to `at` (candles) / `block` (transactions). */
interface WindowBody {
  at: number;
  block: number;
  indexStart: number | null;
  highLow: Map<number, HighLow>;
  trades: Map<number, TxStats> | null;
}

interface WindowData {
  bases: Map<number, CandleRow>;
  highLow: Map<number, HighLow>;
  trades: Map<number, TxStats> | null;
}

/**
 * Live market state: prices at every best head ('ticks'), a full snapshot every
 * 5 heads ('snapshot' with rebuilt SubnetSummary[] and NetworkInfo), 5-minute
 * candles in SQLite, the price-history bootstrap from the archive, lending and
 * registration cost every ~300 blocks. Never throws from its handlers: failures
 * are logged and retried on the next head.
 */
export class MarketService {
  readonly #chain: Chain;
  readonly #db: Db;
  readonly #bus: Bus;
  readonly #cfg: MarketConfig;
  readonly #ac = new AbortController();
  readonly #unsubs: Array<() => void> = [];
  readonly #timers: NodeJS.Timeout[] = [];
  readonly #inflight = new Set<Promise<void>>();
  #started = false;

  #snapshot: MarketSnapshot | null = null;
  #lastSnapshotAt: number | null = null;
  #rows = new Map<number, SubnetSnapshotRow>();
  #owners = new Map<number, string>();
  #poolTao = new Map<number, number>();
  #summaries = new Map<number, SubnetSummary>();
  #sorted: SubnetSummary[] = [];
  #network: NetworkInfo | null = null;
  #prices = new Map<number, number>();

  #tickBusy = false;
  #snapshotBusy = false;
  #headsSinceSnapshot = 0;
  #lendingBusy = false;
  #lendingBlock = Number.NEGATIVE_INFINITY;
  #lending = new Map<number, LendingInfo>();
  #registrationCost: number | null = null;
  #fallbackUsd: { value: number; at: number } | null = null;
  #fallbackUsdAttemptAt = 0;
  #fallbackUsdBusy = false;

  #liveBucket: number | null = null;
  #live = new Map<number, CandleRow>();
  readonly #bodies: Partial<Record<WindowKey, WindowBody>> = {};
  #sparkBody: { at: number; closes: Map<number, Array<{ t: number; c: number }>> } | null = null;

  #compactBusy = false;
  #bootRunning = false;
  #bootReady = false;
  #bootTotal = 0;
  #bootDone = 0;
  #bootRetry: NodeJS.Timeout | null = null;

  #warnedAt = new Map<string, number>();

  /** api.at with the runtime versions ChainClient knows. */
  readonly #at: AtBlock = (api, hash, n) => this.#chain.atBlock(hash, n, api);

  constructor(chain: Chain, db: Db, bus: Bus, cfg: MarketConfig) {
    this.#chain = chain;
    this.#db = db;
    this.#bus = bus;
    this.#cfg = cfg;
  }

  start(): void {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    this.#unsubs.push(
      this.#bus.on('head', (head) => this.#onHead(head)),
      this.#bus.on('txs', (e) => {
        if (e.final) this.#onFinalTxs(e.txs);
      }),
      // older blocks filled in by the indexer's history fill
      this.#bus.on('history', (e) => this.#onFinalTxs(e.txs)),
    );
    const prune = setInterval(() => this.#pruneCandles(), PRUNE_EVERY_MS);
    prune.unref();
    const firstPrune = setTimeout(() => this.#pruneCandles(), MIN);
    firstPrune.unref();
    const compact = setInterval(() => this.#track(this.#compact()), COMPACT_EVERY_MS);
    compact.unref();
    const firstCompact = setTimeout(() => this.#track(this.#compact()), FIRST_COMPACT_MS);
    firstCompact.unref();
    this.#timers.push(prune, firstPrune, compact, firstCompact);
  }

  /** Stops handlers and timers, waits briefly for running work, then persists the live candles. */
  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#ac.abort();
    for (const off of this.#unsubs.splice(0)) off();
    for (const t of this.#timers.splice(0)) clearTimeout(t);
    if (this.#bootRetry) clearTimeout(this.#bootRetry);
    const timeout = new AbortController();
    await Promise.race([Promise.allSettled([...this.#inflight]), delay(STOP_WAIT_MS, undefined, { signal: timeout.signal }).catch(() => undefined)]);
    timeout.abort();
    this.#persistLive();
  }

  get #stopped(): boolean {
    return this.#ac.signal.aborted;
  }

  /** Resolves true after `ms`, false at once when stopped. */
  #sleep(ms: number): Promise<boolean> {
    return delay(ms, true, { signal: this.#ac.signal }).catch(() => false);
  }

  // -------------------------------------------------------------------------
  // Getters
  // -------------------------------------------------------------------------

  /** Summaries of every subnet, sorted by netuid (rebuilt at each snapshot). */
  getSummaries(): SubnetSummary[] {
    return this.#sorted;
  }

  getSummary(netuid: number): SubnetSummary | null {
    return this.#summaries.get(netuid) ?? null;
  }

  getNetwork(): NetworkInfo | null {
    return this.#network;
  }

  getSnapshot(): MarketSnapshot | null {
    return this.#snapshot;
  }

  /** netuid -> owner coldkey of the latest snapshot (empty before the first one). Do not mutate. */
  ownerMap(): Map<number, string> {
    return this.#owners;
  }

  /** netuid -> pool TAO of the latest snapshot. Do not mutate. */
  poolTaoMap(): Map<number, number> {
    return this.#poolTao;
  }

  /** Latest spot price (best-head tick, else snapshot), TAO per alpha. */
  price(netuid: number): number | null {
    return this.#prices.get(netuid) ?? this.#rows.get(netuid)?.price ?? null;
  }

  pool(netuid: number): PoolState | null {
    const r = this.#rows.get(netuid);
    return r ? { netuid, taoIn: r.taoIn, alphaIn: r.alphaIn, quoteWeight: r.quoteWeight, feeRate: r.feeRate } : null;
  }

  get status(): ServerStatus['market'] {
    return {
      lastSnapshotBlock: this.#snapshot?.block ?? null,
      lastSnapshotAt: this.#lastSnapshotAt,
      subnetCount: this.#snapshot?.subnetCount ?? 0,
      historyReady: this.#bootReady || !this.#cfg.historyBootstrap,
      historyProgress: this.#bootReady || !this.#cfg.historyBootstrap ? 1 : this.#bootTotal > 0 ? this.#bootDone / this.#bootTotal : 0,
    };
  }

  // -------------------------------------------------------------------------
  // Charts and quotes
  // -------------------------------------------------------------------------

  /**
   * Candles of one subnet, oldest first. Defaults to the last day (5m), week (1h),
   * month (4h) or 90 days (1d); at most 1,500 candles; never older than the
   * subnet's registration (netuids are reused). History older than the compaction
   * cutoff (~8 days) is hourly, so 5m candles there are hourly ones. Buy/sell come
   * from the transaction index for the rows not compacted yet.
   */
  getCandles(netuid: number, tf: Timeframe, from?: number, to?: number): Candle[] {
    const tfMs = TIMEFRAME_MS[tf];
    const now = Date.now();
    const end = Math.min(to ?? now, now);
    let start = Math.max(from ?? end - DEFAULT_SPAN_MS[tf], end - MAX_CANDLES * tfMs);
    const born = this.#bornAt(netuid);
    if (born !== null) start = Math.max(start, born);
    if (!(start <= end)) return [];
    const grid = candleGrid(tfMs, compactionCutoff(now));
    const first = grid.bucket(start);
    // one extra bucket so the first candle's volume has a previous close
    const lookback = grid.bucket(first - 1);
    const rows = this.#db.candleRange(netuid, lookback, end).filter((r) => born === null || r.t >= born);
    const live = this.#live.get(netuid);
    if (live && live.t >= lookback && live.t <= end) {
      if (rows.length > 0 && rows[rows.length - 1].t === live.t) rows[rows.length - 1] = live;
      else if (rows.length === 0 || rows[rows.length - 1].t < live.t) rows.push(live);
    }
    const indexed = this.#indexedCounters(netuid, grid, Math.max(lookback, born ?? lookback), end);
    return aggregateCandles(rows, grid, indexed).filter((c) => c.t >= first);
  }

  /**
   * Index counts per grid bucket from `from` (or the compaction frontier, if later: the
   * compacted rows carry final counters) through the bucket holding `end`. One query on
   * the subnet's rows of that range.
   */
  #indexedCounters(netuid: number, grid: CandleGrid, from: number, end: number): IndexedCounters | undefined {
    try {
      const since = Math.max(from, compactedTo(this.#db) ?? from);
      const last = grid.bucket(end);
      const until = last + grid.size(last);
      if (!(since < until)) return undefined;
      return { from: since, byBucket: rollUpCounters(this.#db.tradeCounters(netuid, since, until, grid.step), grid) };
    } catch (e) {
      log.error(`trade counters of SN${netuid} unavailable: ${errMsg(e)}`);
      return undefined;
    }
  }

  /** Price series of up to 8 known subnets, each rebased to 100 at its first point. */
  compare(netuids: readonly number[], range: CompareRange): CompareSeries[] {
    const { tf, span } = COMPARE[range];
    const now = Date.now();
    const out: CompareSeries[] = [];
    for (const netuid of new Set(netuids)) {
      const summary = this.#summaries.get(netuid);
      if (!summary) continue;
      const points = this.getCandles(netuid, tf, now - span, now).map((c) => ({ t: c.t, v: c.c }));
      const live = this.price(netuid);
      if (live !== null) points.push({ t: now, v: live });
      out.push({ netuid, name: summary.name, points: indexTo100(points) });
      if (out.length >= MAX_COMPARE) break;
    }
    return out;
  }

  /** Runtime-simulated quote, else the offline Balancer formula; null for an unknown subnet. */
  async quote(netuid: number, side: QuoteSide, amount: number): Promise<Quote | null> {
    const pool = this.pool(netuid);
    if (!pool) return null;
    if (this.#chain.ready) {
      const q = await quoteChain(this.#chain.api, netuid, side, amount);
      if (q) return q;
    }
    return quoteOffline(pool, side, amount);
  }

  // -------------------------------------------------------------------------
  // Head cadence
  // -------------------------------------------------------------------------

  #track(p: Promise<void>): void {
    this.#inflight.add(p);
    void p.finally(() => this.#inflight.delete(p));
  }

  #onHead(head: Head): void {
    if (this.#stopped) return;
    this.#track(this.#tick(head));
    this.#headsSinceSnapshot++;
    const stale = this.#lastSnapshotAt === null || Date.now() - this.#lastSnapshotAt >= SNAPSHOT_MAX_AGE_MS;
    if (this.#headsSinceSnapshot >= SNAPSHOT_EVERY_HEADS || stale) this.#track(this.#takeSnapshot(head));
    if (this.#snapshot && head.number - this.#lendingBlock >= LENDING_EVERY_BLOCKS) this.#track(this.#refreshLending(head.number));
  }

  async #tick(head: Head): Promise<void> {
    if (this.#tickBusy || !this.#chain.ready) return;
    this.#tickBusy = true;
    try {
      const prices = await fetchPrices(this.#chain.api);
      if (this.#stopped) return;
      const ts = this.#blockTime(head.number);
      this.#prices = prices;
      this.#applyPrices(prices, ts);
      this.#bus.emit('ticks', { block: head.number, ts, taoUsd: this.#taoUsd().value, prices });
    } catch (e) {
      this.#warn('tick', `price tick at #${head.number} failed: ${errMsg(e)}`);
    } finally {
      this.#tickBusy = false;
    }
  }

  async #takeSnapshot(head: Head): Promise<void> {
    if (this.#snapshotBusy || !this.#chain.ready) return;
    this.#snapshotBusy = true;
    this.#headsSinceSnapshot = 0;
    try {
      // items that fail to load keep the last snapshot's values
      const snap = await takeSnapshot(this.#chain.api, head.hash, { at: this.#at, blockNumber: head.number, previous: this.#snapshot });
      if (this.#stopped || (this.#snapshot && snap.block <= this.#snapshot.block)) return;
      this.#onSnapshot(snap);
    } catch (e) {
      this.#headsSinceSnapshot = SNAPSHOT_EVERY_HEADS - 1; // retry on the next head
      this.#warn('snapshot', `snapshot at #${head.number} failed: ${errMsg(e)}`);
    } finally {
      this.#snapshotBusy = false;
    }
  }

  #onSnapshot(snap: MarketSnapshot): void {
    const first = this.#snapshot === null;
    this.#snapshot = snap;
    this.#lastSnapshotAt = Date.now();
    this.#rows = new Map(snap.subnets.map((r) => [r.netuid, r]));
    this.#owners = new Map(snap.subnets.map((r) => [r.netuid, r.ownerColdkey]));
    this.#poolTao = new Map(snap.subnets.map((r) => [r.netuid, r.taoIn]));
    if (this.#prices.size === 0) this.#prices = new Map(snap.subnets.map((r) => [r.netuid, r.price]));
    if (snap.taoUsd === null) this.#track(this.#refreshFallbackUsd());

    try {
      this.#applySnapshotCandles(snap);
    } catch (e) {
      log.error(`candle update at #${snap.block} failed: ${errMsg(e)}`);
    }
    const usd = this.#taoUsd();
    this.#rebuildSummaries(snap, usd);
    this.#network = buildNetwork(snap, usd, this.#registrationCost);
    this.#bus.emit('snapshot', { snapshot: snap, network: this.#network });
    if (first && this.#cfg.historyBootstrap) this.#track(this.#runBootstrap());
  }

  async #refreshLending(block: number): Promise<void> {
    if (this.#lendingBusy || !this.#snapshot || !this.#chain.ready) return;
    this.#lendingBusy = true;
    this.#lendingBlock = block;
    try {
      const api = this.#chain.api;
      const netuids = this.#snapshot.subnets.map((r) => r.netuid).filter((n) => n !== ROOT_NETUID);
      const lending = await fetchLending(api, netuids);
      const cost = await fetchRegistrationCost(api);
      if (this.#stopped) return;
      this.#lending = lending;
      if (cost !== null) this.#registrationCost = cost;
    } catch (e) {
      this.#lendingBlock = block - LENDING_EVERY_BLOCKS + LENDING_RETRY_BLOCKS;
      this.#warn('lending', `lending refresh failed: ${errMsg(e)}`);
    } finally {
      this.#lendingBusy = false;
    }
  }

  async #refreshFallbackUsd(): Promise<void> {
    if (this.#fallbackUsdBusy || Date.now() - this.#fallbackUsdAttemptAt < COINGECKO_MIN_INTERVAL_MS) return;
    this.#fallbackUsdBusy = true;
    this.#fallbackUsdAttemptAt = Date.now();
    try {
      const res = await fetch(COINGECKO_URL, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(COINGECKO_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const usd = parseCoinGeckoUsd(await res.json());
      if (usd === null) throw new Error('unexpected response shape');
      this.#fallbackUsd = { value: usd, at: Date.now() };
    } catch (e) {
      this.#warn('coingecko', `CoinGecko TAO/USD fallback failed: ${errMsg(e)}`);
    } finally {
      this.#fallbackUsdBusy = false;
    }
  }

  #taoUsd(): UsdPrice {
    const chain = this.#snapshot?.taoUsd ?? null;
    if (chain !== null && chain > 0) return { value: chain, source: 'chain' };
    if (this.#fallbackUsd && Date.now() - this.#fallbackUsd.at < FALLBACK_USD_MAX_AGE_MS) return { value: this.#fallbackUsd.value, source: 'coingecko' };
    return { value: null, source: null };
  }

  /** Chain time of block `n` extrapolated from the latest snapshot (12 s blocks); the wall clock before the first one. */
  #blockTime(n: number): number {
    const s = this.#snapshot;
    return s ? s.ts + (n - s.block) * BLOCK_TIME_MS : Date.now();
  }

  #bornAt(netuid: number): number | null {
    const r = this.#rows.get(netuid);
    return r && this.#snapshot ? registrationTime(r.registeredAt, this.#snapshot) : null;
  }

  // -------------------------------------------------------------------------
  // Live candles
  // -------------------------------------------------------------------------

  /** Moves the live bucket forward (persisting the previous one); false for a bucket older than the live one. */
  #rollTo(t: number): boolean {
    if (this.#liveBucket === t) return true;
    if (this.#liveBucket !== null && t < this.#liveBucket) return false;
    this.#persistLive();
    this.#liveBucket = t;
    this.#live = this.#db.candlesAtOrBefore(t, t); // rows stored by an earlier run in this bucket
    return true;
  }

  #liveRow(netuid: number, t: number): CandleRow {
    let row = this.#live.get(netuid);
    if (!row) {
      row = {
        netuid,
        t,
        o: null,
        h: null,
        l: null,
        c: null,
        taoIn: null,
        alphaIn: null,
        alphaOut: null,
        cumVol: null,
        cumFlow: null,
        mcap: null,
        buyTao: 0,
        sellTao: 0,
        buys: 0,
        sells: 0,
      };
      this.#live.set(netuid, row);
    }
    return row;
  }

  #applyPrice(row: CandleRow, price: number): void {
    if (!Number.isFinite(price) || price < 0) return;
    if (row.o === null || row.h === null || row.l === null) {
      row.o = row.h = row.l = row.c = price;
      return;
    }
    row.h = Math.max(row.h, price);
    row.l = Math.min(row.l, price);
    row.c = price;
  }

  #applyPrices(prices: ReadonlyMap<number, number>, ts: number): void {
    try {
      const t = bucketStart(ts);
      if (!this.#rollTo(t)) return;
      for (const [netuid, price] of prices) this.#applyPrice(this.#liveRow(netuid, t), price);
    } catch (e) {
      log.error(`live candle update failed: ${errMsg(e)}`);
    }
  }

  #applySnapshotCandles(snap: MarketSnapshot): void {
    const t = bucketStart(snap.ts);
    if (!this.#rollTo(t)) return;
    for (const r of snap.subnets) {
      const row = this.#liveRow(r.netuid, t);
      this.#applyPrice(row, r.price);
      row.taoIn = r.taoIn;
      row.alphaIn = r.alphaIn;
      row.alphaOut = r.alphaOut;
      row.cumVol = r.cumVolumeTao;
      row.cumFlow = r.cumNetUserFlowTao;
      row.mcap = r.marketCap;
    }
    this.#persistLive();
  }

  /** Sets the live candles' buy/sell counters from the index. */
  #setLiveCounters(): void {
    if (this.#liveBucket === null) return;
    const counters = new Map(this.#db.tradeCountersByBucket(this.#liveBucket, this.#liveBucket + CANDLE_MS).map((c) => [c.netuid, c]));
    for (const row of this.#live.values()) {
      const c = counters.get(row.netuid);
      row.buyTao = c?.buyTao ?? 0;
      row.sellTao = c?.sellTao ?? 0;
      row.buys = c?.buys ?? 0;
      row.sells = c?.sells ?? 0;
    }
  }

  #persistLive(): void {
    if (this.#live.size === 0) return;
    try {
      this.#setLiveCounters();
      this.#db.upsertCandles([...this.#live.values()].filter((r) => r.c !== null));
    } catch (e) {
      log.error(`persisting live candles failed: ${errMsg(e)}`);
    }
  }

  /** Final rows are already committed: refresh the counters of the buckets they fall in. */
  #onFinalTxs(txs: readonly TxRecord[]): void {
    if (this.#stopped) return;
    const buckets = new Set<number>();
    for (const tx of txs) if (isPoolTrade(tx)) buckets.add(bucketStart(tx.ts));
    if (buckets.size === 0) return;
    try {
      const frontier = compactedTo(this.#db);
      for (const b of buckets) {
        if (b === this.#liveBucket) this.#setLiveCounters();
        // a skipped block indexed late, in compacted history: the next pass recounts that hour
        // (refreshing the 5-minute bucket would overwrite a compacted row's hourly counters)
        else if (frontier !== null && b < frontier) reopenCompactedHour(this.#db, b);
        else this.#db.refreshCandleCounters(b, b + CANDLE_MS);
      }
    } catch (e) {
      log.error(`candle counter refresh failed: ${errMsg(e)}`);
    }
  }

  #pruneCandles(): void {
    try {
      const removed = this.#db.pruneCandles(Date.now() - this.#cfg.candleRetentionDays * DAY);
      if (removed > 0) log.info(`pruned ${removed} candles older than ${this.#cfg.candleRetentionDays} days`);
    } catch (e) {
      log.error(`candle pruning failed: ${errMsg(e)}`);
    }
  }

  /** Background pass: 5-minute candles older than the compaction cutoff become hourly rows. */
  async #compact(): Promise<void> {
    if (this.#compactBusy || this.#stopped) return;
    this.#compactBusy = true;
    try {
      const t0 = Date.now();
      const r = await compactCandles(this.#db, t0, { signal: this.#ac.signal });
      if (r.removed > 0) {
        const secs = ((Date.now() - t0) / 1000).toFixed(1);
        log.info(`compacted ${r.removed} candles older than 8 days into ${r.written} hourly rows (${r.batches} batches, ${secs} s)`);
      }
    } catch (e) {
      log.error(`candle compaction failed: ${errMsg(e)}`);
    } finally {
      this.#compactBusy = false;
    }
  }

  // -------------------------------------------------------------------------
  // Summaries
  // -------------------------------------------------------------------------

  #indexStart(): number | null {
    const v = Number(this.#db.getMeta(META.indexFromTs));
    return Number.isFinite(v) && v > 0 ? v : null;
  }

  #windowData(key: WindowKey, now: number, indexStart: number | null): WindowData {
    const start = now - WINDOW_MS[key];
    const bases = this.#db.candlesAtOrBefore(start, start - BASE_TOLERANCE_MS[key]);
    const tradesSince = (): Map<number, TxStats> | null =>
      indexStart === null ? null : this.#db.txStatsSince(Math.max(start, indexStart));
    const refresh = WINDOW_REFRESH_MS[key];
    if (refresh === 0) return { bases, highLow: this.#db.highLowSince(start), trades: tradesSince() };

    const body = this.#bodies[key];
    if (!body || now - body.at >= refresh || now < body.at || body.indexStart !== indexStart) {
      const fresh: WindowBody = {
        at: now,
        block: this.#db.maxTxBlock() ?? 0,
        indexStart,
        highLow: this.#db.highLowSince(start),
        trades: tradesSince(),
      };
      this.#bodies[key] = fresh;
      return { bases, highLow: fresh.highLow, trades: fresh.trades };
    }
    return {
      bases,
      highLow: mergeHighLow(body.highLow, this.#db.highLowSince(bucketStart(body.at))),
      trades: body.trades && mergeTxStats(body.trades, this.#db.txStatsAfterBlock(body.block)),
    };
  }

  /** Candles were inserted behind the cached bodies (history bootstrap): recompute them at the next snapshot. */
  #dropCachedBodies(): void {
    for (const key of WINDOW_KEYS) delete this.#bodies[key];
    this.#sparkBody = null;
  }

  #sparkCloses(now: number): Map<number, Array<{ t: number; c: number }>> {
    const body = this.#sparkBody;
    if (!body || now - body.at >= SPARK_REFRESH_MS || now < body.at) {
      const closes = this.#db.closesSince(now - DAY);
      this.#sparkBody = { at: now, closes };
      return closes;
    }
    const out = new Map(body.closes);
    for (const [netuid, tail] of this.#db.closesSince(bucketStart(body.at))) out.set(netuid, [...(out.get(netuid) ?? []), ...tail]);
    return out;
  }

  #rebuildSummaries(snap: MarketSnapshot, usd: UsdPrice): void {
    const now = snap.ts;
    const data = {} as Record<WindowKey, WindowData>;
    // per window: a window reaching into a gap of the index counts trades only since that gap
    const starts: Record<WindowKey, number | null> = { '1h': null, '24h': null, '7d': null };
    let closes = new Map<number, Array<{ t: number; c: number }>>();
    try {
      const indexStart = this.#indexStart();
      const gaps = parseGaps(this.#db.getMeta(INDEX_GAPS_META));
      for (const key of WINDOW_KEYS) {
        starts[key] = windowIndexStart(indexStart, gaps, now - WINDOW_MS[key], now);
        data[key] = this.#windowData(key, now, starts[key]);
      }
      closes = this.#sparkCloses(now);
    } catch (e) {
      log.error(`window statistics unavailable: ${errMsg(e)}`);
      for (const key of WINDOW_KEYS) {
        data[key] = { bases: new Map(), highLow: new Map(), trades: null };
        starts[key] = null;
      }
    }

    const summaries = new Map<number, SubnetSummary>();
    for (const row of snap.subnets) {
      const bornAt = registrationTime(row.registeredAt, snap);
      const tradable = row.netuid !== ROOT_NETUID;
      const windows = {} as Record<WindowKey, WindowStats>;
      let lastTradeAt: number | null = null;
      for (const key of WINDOW_KEYS) {
        const w = data[key];
        const trades = this.#tradesFor(row.netuid, w, now - WINDOW_MS[key], bornAt, starts[key], tradable);
        if (key === '7d') lastTradeAt = trades?.lastTradeAt ?? null;
        windows[key] = computeWindow({
          now,
          windowMs: WINDOW_MS[key],
          maxBaseAgeMs: BASE_TOLERANCE_MS[key],
          price: row.price,
          cumVol: row.cumVolumeTao,
          cumFlow: row.cumNetUserFlowTao,
          base: w.bases.get(row.netuid),
          range: w.highLow.get(row.netuid),
          trades,
          indexStart: starts[key],
          bornAt,
          tradable,
        });
      }
      summaries.set(
        row.netuid,
        buildSummary(row, {
          taoUsd: usd.value,
          windows,
          spark24h: buildSpark(closes.get(row.netuid) ?? [], now, row.price, bornAt),
          lastTradeAt,
          lending: this.#lending.get(row.netuid),
          block: snap.block,
        }),
      );
    }
    this.#summaries = summaries;
    this.#sorted = [...summaries.values()].sort((a, b) => a.netuid - b.netuid);
  }

  /** A subnet registered inside the window only counts trades since its registration (netuids are reused). */
  #tradesFor(netuid: number, w: WindowData, start: number, bornAt: number, indexStart: number | null, tradable: boolean): TxStats | undefined {
    if (!tradable || indexStart === null) return undefined;
    if (bornAt <= start) return w.trades?.get(netuid);
    try {
      return this.#db.txStatsSince(Math.max(bornAt, indexStart), netuid).get(netuid);
    } catch (e) {
      log.error(`trade statistics for SN${netuid} unavailable: ${errMsg(e)}`);
      return undefined;
    }
  }

  // -------------------------------------------------------------------------
  // History bootstrap
  // -------------------------------------------------------------------------

  async #runBootstrap(): Promise<void> {
    const snap = this.#snapshot;
    if (this.#bootRunning || this.#stopped || !snap) return;
    this.#bootRunning = true;
    let missing = 0;
    try {
      const ref = { block: snap.block, ts: snap.ts };
      const hours = Math.min(this.#cfg.historyBootstrapHours, this.#cfg.candleRetentionDays * 24);
      // a bucket counts as covered only with the flow counter (netFlow windows need it)
      const covered = flowCoveredBuckets(this.#db.candleRange(ROOT_NETUID, ref.ts - (hours + 2) * HOUR, ref.ts));
      const plan = planHistorySamples({ now: ref.ts, hours, covered });
      this.#bootTotal = plan.length;
      this.#bootDone = 0;
      if (plan.length === 0) {
        this.#bootReady = true;
        return;
      }
      log.info(`history bootstrap: ${plan.length} samples over the last ${hours} h`);
      const t0 = Date.now();
      // runtime versions of the sampled range first: each sample then needs no extra round trips for its metadata
      const blocks = plan.map((s) => Math.max(1, estimateBlock(s, ref)));
      await this.#chain.learnVersions(Math.min(...blocks), Math.max(...blocks), { background: true });
      let next = 0;
      let abort = false;
      const worker = async (): Promise<void> => {
        while (!this.#stopped && !abort && next < plan.length) {
          const result = await this.#bootstrapSample(plan[next++], ref);
          if (result === 'ok') this.#bootDone++;
          else if (result === 'no-history') abort = true; // the archive is down: retry the whole run later
        }
      };
      await Promise.all(Array.from({ length: Math.min(BOOTSTRAP_CONCURRENCY, plan.length) }, worker));
      if (this.#stopped) return;
      missing = plan.length - this.#bootDone;
      if (missing === 0) {
        this.#bootReady = true;
        log.info(`history bootstrap done: ${plan.length} samples in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
      }
    } catch (e) {
      missing = Math.max(missing, 1);
      log.error(`history bootstrap failed: ${errMsg(e)}`);
    } finally {
      this.#bootRunning = false;
    }
    if (missing > 0 && !this.#stopped) {
      log.warn(`history bootstrap incomplete (${missing} samples missing); retrying in ${BOOTSTRAP_RETRY_MS / MIN} min`);
      this.#bootRetry = setTimeout(() => this.#track(this.#runBootstrap()), BOOTSTRAP_RETRY_MS);
      this.#bootRetry.unref();
    }
  }

  /**
   * One light snapshot near `s`, stored as the candles of sampleBucket(s) (missing
   * rows inserted, missing chain values of existing rows filled in). 'no-history':
   * pruned state and no archive. Rate-limit answers are waited out and do not count
   * as attempts.
   */
  async #bootstrapSample(s: number, ref: { block: number; ts: number }): Promise<'ok' | 'failed' | 'no-history'> {
    let block = Math.max(1, estimateBlock(s, ref));
    for (let attempt = 1, limited = 0; attempt <= BOOTSTRAP_ATTEMPTS; ) {
      try {
        let light = await this.#lightSnapshotAt(block);
        const drift = light.ts - s;
        if (Math.abs(drift) > CANDLE_MS) {
          // the chain ran slower or faster than 12 s blocks since then: re-aim once
          block = Math.max(1, block - Math.round(drift / BLOCK_TIME_MS));
          light = await this.#lightSnapshotAt(block);
        }
        if (this.#stopped) return 'failed';
        const t = sampleBucket(s);
        const rows = lightCandles(light, t);
        const changed = this.#db.transaction(() => {
          const { insert, update } = mergeSampleRows(rows, this.#db.candlesAtOrBefore(t, t));
          const n = this.#db.insertMissingCandles(insert);
          this.#db.upsertCandles(update);
          const frontier = compactedTo(this.#db);
          // behind the compaction frontier the next pass merges the hour and counts its trades
          // (a refresh of this bucket would overwrite a compacted row's hourly counters)
          if (frontier === null || t >= frontier) this.#db.refreshCandleCounters(t, t + CANDLE_MS);
          else if (n + update.length > 0) reopenCompactedHour(this.#db, t);
          return n + update.length;
        });
        if (changed > 0) this.#dropCachedBodies();
        return 'ok';
      } catch (e) {
        if (this.#stopped) return 'failed';
        if (isRateLimitError(e)) {
          // the archive's budget: withHistory waits out its cooldown; never give the sample up for it
          limited++;
          const cooldown = this.#chain.archiveCooldownMs;
          if (!(await this.#sleep(cooldown > 0 ? Math.min(cooldown, rateLimitRetryMs(limited)) : rateLimitRetryMs(limited)))) return 'failed';
          continue;
        }
        limited = 0;
        if (isPrunedStateError(e) && !(await this.#chain.archive())) return 'no-history';
        this.#warn('bootstrap', `history sample #${block} (attempt ${attempt}) failed: ${errMsg(e)}`);
        if (attempt < BOOTSTRAP_ATTEMPTS && !(await this.#sleep(1_000 * 2 ** attempt))) return 'failed';
        attempt++;
      }
    }
    return 'failed';
  }

  /** Light snapshot of `block`; a background history read that yields the archive to the indexer. */
  #lightSnapshotAt(block: number): Promise<LightSnapshot> {
    return this.#chain.withHistory(
      async (api: ApiPromise) => {
        const hash = await api.rpc.chain.getBlockHash(block);
        if (hash.isEmpty) throw new Error(`block ${block} not found`);
        return takeLightSnapshot(api, hash.toHex(), { at: this.#at, blockNumber: block });
      },
      block,
      { background: true },
    );
  }

  #warn(key: string, msg: string): void {
    const now = Date.now();
    if (now - (this.#warnedAt.get(key) ?? 0) < WARN_EVERY_MS) {
      log.debug(msg);
      return;
    }
    this.#warnedAt.set(key, now);
    log.warn(msg);
  }
}
