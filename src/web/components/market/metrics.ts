/**
 * Pure market math for the dashboard, watchlist and explorer: live re-basing
 * of snapshot values onto tick prices, buy/sell pressure, quick quotes,
 * watchlist aggregates and owner-action phrasing. No React, no DOM.
 */
import type { ImpactTable, SubnetSummary, TxKind, TxRecord, WatchItem, WindowStats } from '../../../shared/types';
import { BLOCK_TIME_MS, ROOT_NETUID } from '../../../shared/types';
import { fmtAlpha, fmtTao, isFiniteNum } from '../../lib/format';
import { isWhaleTrade, WHALE_POOL_PCT } from '../../lib/whale';

// ---------------------------------------------------------------------------
// Prices
// ---------------------------------------------------------------------------

/**
 * Rounds a price to the digits fmtPrice shows (4 significant digits by
 * default), so a change flash fires only when the visible number changes.
 * Chain buys nudge most prices every block by far less than that.
 */
export function shownPrice(v: number, sig = 4): number {
  if (!Number.isFinite(v) || v === 0) return v;
  const decimals = Math.max(0, Math.min(12, sig - 1 - Math.floor(Math.log10(Math.abs(v)))));
  const m = 10 ** decimals;
  return Math.round(v * m) / m;
}

/**
 * Re-bases a snapshot window change onto a newer price: the window's opening
 * price stays fixed and `live` becomes the close. Falls back to the snapshot
 * change when there is no live price.
 */
export function rebaseChange(live: number | null | undefined, snapshotPrice: number, change: number | null | undefined): number | null {
  if (!isFiniteNum(change) || change <= -1) return null;
  if (!isFiniteNum(live) || !(snapshotPrice > 0)) return change;
  const open = snapshotPrice / (1 + change);
  return open > 0 ? live / open - 1 : null;
}

/** Spot price relative to the slow EMA price (which drives emission share): price / ema − 1. */
export function momentumOf(price: number | null | undefined, emaPrice: number): number | null {
  if (!isFiniteNum(price) || !(emaPrice > 0)) return null;
  return price / emaPrice - 1;
}

/** Scales a price-proportional value (market caps) from the snapshot price to the live price. */
function scaleToLive(value: number | null, snapshotPrice: number, live: number): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  return snapshotPrice > 0 ? (value * live) / snapshotPrice : value;
}

export interface LiveView {
  /** Live tick price, else the snapshot price. */
  price: number;
  change1h: number | null;
  change24h: number | null;
  change7d: number | null;
  marketCap: number | null;
  circMarketCap: number | null;
  momentum: number | null;
}

/** Snapshot values brought up to the latest tick price (supply held at the snapshot). */
export function liveView(s: SubnetSummary, live: number | null | undefined): LiveView {
  const price = isFiniteNum(live) && live > 0 ? live : s.price;
  return {
    price,
    change1h: rebaseChange(price, s.price, s.windows['1h'].priceChange),
    change24h: rebaseChange(price, s.price, s.windows['24h'].priceChange),
    change7d: rebaseChange(price, s.price, s.windows['7d'].priceChange),
    marketCap: scaleToLive(s.marketCap, s.price, price),
    circMarketCap: scaleToLive(s.circMarketCap, s.price, price),
    momentum: s.netuid === ROOT_NETUID ? null : momentumOf(price, s.emaPrice),
  };
}

// ---------------------------------------------------------------------------
// Index coverage of a window
// ---------------------------------------------------------------------------

/** A chain position with its time: the latest snapshot (NetworkInfo) or the head. */
export interface BlockRef {
  block: number;
  ts: number;
}

/** Registration time of a subnet from its block (12 s blocks), as the server estimates it. */
export function bornAtOf(registeredAt: number, ref: BlockRef): number {
  return ref.ts - (ref.block - registeredAt) * BLOCK_TIME_MS;
}

/** An indexedFrom this close to the registration time means "since registration". */
const BORN_SLACK_MS = 10 * 60_000;

/**
 * Start of the index coverage when a window's index figures (buys, sells,
 * trade counts, largest trade) miss part of the window; null when they cover
 * all of it. For a subnet younger than the window the server reports its
 * registration time, which is complete (nothing traded before): not partial.
 * Without a reference block the window counts as partial.
 */
export function partialSince(w: Pick<WindowStats, 'indexedFrom'>, registeredAt: number, ref: BlockRef | null): number | null {
  const from = w.indexedFrom;
  if (from === null) return null;
  if (ref === null) return from;
  return Math.abs(from - bornAtOf(registeredAt, ref)) <= BORN_SLACK_MS ? null : from;
}

// ---------------------------------------------------------------------------
// Buy / sell pressure
// ---------------------------------------------------------------------------

export interface Pressure {
  buyTao: number;
  sellTao: number;
  buys: number | null;
  sells: number | null;
  /** buyTao / (buyTao + sellTao); null when nothing traded. */
  buyShare: number | null;
  /** buyTao − sellTao. */
  net: number;
  /** Index coverage start when the window is only partly indexed. */
  partialSince: number | null;
}

/**
 * Buy vs sell TAO of a window from the transaction index; null when the index
 * has nothing for it. `partial` is the window's partialSince (default: its
 * raw indexedFrom).
 */
export function pressureOf(w: WindowStats, partial: number | null = w.indexedFrom): Pressure | null {
  if (!isFiniteNum(w.buyTao) || !isFiniteNum(w.sellTao)) return null;
  const buy = Math.max(0, w.buyTao);
  const sell = Math.max(0, w.sellTao);
  const total = buy + sell;
  return {
    buyTao: buy,
    sellTao: sell,
    buys: isFiniteNum(w.buys) ? w.buys : null,
    sells: isFiniteNum(w.sells) ? w.sells : null,
    buyShare: total > 0 ? buy / total : null,
    net: buy - sell,
    partialSince: partial,
  };
}

// ---------------------------------------------------------------------------
// Quick quote
// ---------------------------------------------------------------------------

export const QUOTE_SIZES = [10, 100, 1000] as const;
export type QuoteSize = (typeof QUOTE_SIZES)[number];

const IMPACT_KEY: Record<QuoteSize, keyof ImpactTable> = { 10: 'buy10', 100: 'buy100', 1000: 'buy1000' };

export interface BuyQuote {
  tao: number;
  alphaOut: number;
  /** Signed percent vs spot (positive for buys). */
  impactPct: number;
  effPrice: number;
  /** 'impact': the server's impact table at the snapshot; 'offline': Balancer math on the snapshot reserves. */
  source: 'impact' | 'offline';
}

type QuotePool = Pick<SubnetSummary, 'netuid' | 'price' | 'taoIn' | 'alphaIn' | 'feePct' | 'impact'>;

/**
 * Alpha received for buying `tao` TAO at the snapshot. Uses the server's
 * impact table for the standard sizes, else the weighted-pool formula
 * (docs/research/A_market.md §3.3) with the quote weight implied by
 * spot = ((1 − q) / q) · taoIn / alphaIn. Root (1:1 stake) has no quote.
 */
export function quickBuyQuote(pool: QuotePool, tao: number): BuyQuote | null {
  if (pool.netuid === ROOT_NETUID || !(tao > 0) || !(pool.price > 0)) return null;
  const key = (QUOTE_SIZES as readonly number[]).includes(tao) ? IMPACT_KEY[tao as QuoteSize] : null;
  const impact = key && pool.impact ? pool.impact[key] : null;
  if (isFiniteNum(impact) && impact > -100) {
    const effPrice = pool.price * (1 + impact / 100);
    return { tao, alphaOut: tao / effPrice, impactPct: impact, effPrice, source: 'impact' };
  }
  if (!(pool.taoIn > 0) || !(pool.alphaIn > 0)) return null;
  // (1 − q) / q, from the spot price; the exponent q / (1 − q) is its inverse.
  const weightRatio = (pool.price * pool.alphaIn) / pool.taoIn;
  const dy = tao * (1 - Math.max(0, pool.feePct) / 100);
  const alphaOut = pool.alphaIn * (1 - Math.pow(pool.taoIn / (pool.taoIn + dy), 1 / weightRatio));
  if (!(alphaOut > 0) || !Number.isFinite(alphaOut)) return null;
  const effPrice = tao / alphaOut;
  return { tao, alphaOut, impactPct: (effPrice / pool.price - 1) * 100, effPrice, source: 'offline' };
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

export { isWhaleTrade, WHALE_POOL_PCT } from '../../lib/whale';
/** Pool share from which a trade is on the whale tape regardless of size (the whale rule's 1%). */
export const TAPE_POOL_PCT = WHALE_POOL_PCT;
/** Whale-tape trade: the same rule as the WHALE badge (lib/whale). */
export const isTapeTrade = isWhaleTrade;

const KIND_VERB: Partial<Record<TxKind, string>> = {
  fee_sell: 'sold fee',
  move: 'moved',
  swap: 'swapped',
  transfer: 'transferred',
  buy_burn: 'bought and burned',
  burn: 'burned',
  recycle: 'recycled',
  basket_swap: 'basket-swapped',
  gamma_mint: 'minted gamma with',
  short_open: 'shorted',
  short_close: 'covered',
  long_open: 'went long',
  long_close: 'closed a long of',
  limit_order: 'placed a limit order for',
  tao_transfer: 'transferred',
};

/** Where a cross-subnet leg went or came from, e.g. " to SN5". */
function legNote(tx: TxRecord): string {
  if (tx.kind !== 'move' && tx.kind !== 'swap' && tx.kind !== 'transfer' && tx.kind !== 'basket_swap') return '';
  if (tx.side === 'sell' && tx.destNetuid !== null && tx.destNetuid !== tx.netuid) return ` to SN${tx.destNetuid}`;
  if (tx.side === 'buy' && tx.originNetuid !== null && tx.originNetuid !== tx.netuid) return ` from SN${tx.originNetuid}`;
  return '';
}

/** One-line description of an owner's action: "sold 1.2K α (τ64.50)", "staked τ10.00". */
export function ownerActionText(tx: TxRecord, symbol: string): string {
  const root = tx.netuid === ROOT_NETUID;
  const directional = tx.kind === 'buy' || tx.kind === 'sell' || tx.kind === 'root_stake' || tx.kind === 'root_unstake';
  let verb: string;
  if (directional && tx.side === 'buy') verb = root ? 'staked' : 'bought';
  else if (directional && tx.side === 'sell') verb = root ? 'unstaked' : 'sold';
  else verb = KIND_VERB[tx.kind] ?? (tx.side === 'buy' ? 'bought' : tx.side === 'sell' ? 'sold' : 'moved');
  const amount =
    !root && isFiniteNum(tx.alpha)
      ? `${fmtAlpha(tx.alpha, symbol, { compact: true })} (${fmtTao(tx.tao, { compact: true })})`
      : fmtTao(tx.tao, { compact: true });
  return `${verb} ${amount}${legNote(tx)}`;
}

// ---------------------------------------------------------------------------
// Watchlist aggregates
// ---------------------------------------------------------------------------

export interface WatchTotals {
  /** Subnets on the watchlist that have a summary. */
  count: number;
  /** Σ live market cap of the watched alpha subnets (root has none). */
  marketCap: number | null;
  /** Cap-weighted 24h change: Σ cap now / Σ cap 24h ago (supply held constant) − 1. */
  change24h: number | null;
  /** Σ 24h net user flow (chain counters). */
  netFlow24h: number | null;
  /** Σ indexed 24h buys / sells. */
  buyTao24h: number | null;
  sellTao24h: number | null;
  /** Latest index coverage start among the watched 24h windows that are only partly indexed; null = all complete. */
  partialSince24h: number | null;
  emissionShare: number;
  taoPerDay: number;
  /** Hourly Σ price × supply over the last 24h, oldest first (for a sparkline). */
  spark: number[];
}

function addMaybe(acc: number | null, v: number | null | undefined): number | null {
  return isFiniteNum(v) ? (acc ?? 0) + v : acc;
}

export function watchlistTotals(
  subnets: ReadonlyMap<number, SubnetSummary>,
  watch: readonly WatchItem[],
  live: ReadonlyMap<number, number> | null,
  ref: BlockRef | null = null,
): WatchTotals {
  let partial: number | null = null;
  let count = 0;
  let cap: number | null = null;
  let capThen = 0;
  let withHistory = 0;
  let flow: number | null = null;
  let buys: number | null = null;
  let sells: number | null = null;
  let share = 0;
  let perDay = 0;
  const sparks: Array<{ values: readonly number[]; supply: number }> = [];

  for (const { netuid } of watch) {
    const s = subnets.get(netuid);
    if (!s) continue;
    count++;
    flow = addMaybe(flow, s.windows['24h'].netFlowTao);
    buys = addMaybe(buys, s.windows['24h'].buyTao);
    sells = addMaybe(sells, s.windows['24h'].sellTao);
    if (isFiniteNum(s.windows['24h'].buyTao)) {
      const since = partialSince(s.windows['24h'], s.registeredAt, ref);
      if (since !== null) partial = partial === null ? since : Math.max(partial, since);
    }
    share += s.emissionShare;
    perDay += s.taoEmissionPerDay;
    if (s.netuid === ROOT_NETUID || s.marketCap === null || !(s.price > 0)) continue;
    const view = liveView(s, live?.get(netuid));
    if (view.marketCap === null) continue;
    cap = (cap ?? 0) + view.marketCap;
    const ch = s.windows['24h'].priceChange;
    if (isFiniteNum(ch) && ch > -1) {
      // The cap 24h ago does not depend on the live price: snapshot cap / (1 + change).
      capThen += s.marketCap / (1 + ch);
      withHistory++;
    } else {
      // No history yet: counts as unchanged instead of skewing the total.
      capThen += view.marketCap;
    }
    if (s.spark24h.length >= 2) sparks.push({ values: s.spark24h, supply: s.marketCap / s.price });
  }

  return {
    count,
    marketCap: cap,
    change24h: cap !== null && withHistory > 0 && capThen > 0 ? cap / capThen - 1 : null,
    netFlow24h: flow,
    buyTao24h: buys,
    sellTao24h: sells,
    partialSince24h: partial,
    emissionShare: share,
    taoPerDay: perDay,
    spark: capWeightedSeries(sparks),
  };
}

/**
 * Σ value·supply per point, aligned at the newest point. A series shorter than
 * the longest is extended back with its first value, so a young subnet does
 * not show up as a step in the total.
 */
export function capWeightedSeries(series: ReadonlyArray<{ values: readonly number[]; supply: number }>): number[] {
  const len = series.reduce((m, s) => Math.max(m, s.values.length), 0);
  if (len < 2) return [];
  const out = new Array<number>(len).fill(0);
  for (const { values, supply } of series) {
    if (!Number.isFinite(supply) || !values.every(Number.isFinite)) continue;
    const offset = len - values.length;
    for (let k = 0; k < len; k++) out[k] += values[Math.max(0, k - offset)] * supply;
  }
  return out;
}
