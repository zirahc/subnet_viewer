/**
 * Transaction feed filters (Live feed and wallet activity): the filter model,
 * its URL form, the predicate applied to rows, and the plan of server queries
 * (GET /api/txs) that returns the same rows. Pure.
 *
 * The server filters by one netuid and one address per query. Wider scopes
 * (several subnets, the watchlist, several tracked wallets) fan out into one
 * query per subnet or wallet when that stays small, else one broad query
 * filtered in the browser.
 */
import type { TxKind, TxQuery, TxRecord } from '../../../shared/types';
import { parseNetuidList } from '../../lib/format';

export type FeedScope = 'all' | 'watchlist' | 'owners' | 'tracked';
export type FeedSide = 'all' | 'buy' | 'sell';
/** 'activity' is every kind but plain TAO transfers; 'all' includes them. */
export type KindGroup = 'activity' | 'all' | 'trades' | 'moves' | 'root' | 'lending' | 'orders' | 'protocol' | 'transfers';
type NamedGroup = Exclude<KindGroup, 'activity' | 'all'>;

export const KIND_GROUPS: Record<NamedGroup, { label: string; kinds: readonly TxKind[] }> = {
  trades: { label: 'Pool trades', kinds: ['buy', 'sell'] },
  moves: { label: 'Stake moves', kinds: ['move', 'swap', 'transfer', 'basket_swap'] },
  root: { label: 'Root stake', kinds: ['root_stake', 'root_unstake'] },
  lending: { label: 'Shorts and longs', kinds: ['short_open', 'short_close', 'long_open', 'long_close'] },
  orders: { label: 'Limit orders', kinds: ['limit_order'] },
  protocol: { label: 'Burns, fees and mints', kinds: ['fee_sell', 'buy_burn', 'burn', 'recycle', 'gamma_mint'] },
  transfers: { label: 'TAO transfers', kinds: ['tao_transfer'] },
};

/**
 * Every kind but plain TAO transfers (wallet to wallet, no subnet): the live
 * feed's default, because transfers are frequent and say nothing about a pool.
 */
export const ACTIVITY_KINDS: readonly TxKind[] = Object.values(KIND_GROUPS)
  .flatMap((g) => g.kinds)
  .filter((k) => k !== 'tao_transfer');

/** The kinds a group selects; null = every kind. */
export function groupKinds(group: KindGroup): readonly TxKind[] | null {
  if (group === 'all') return null;
  if (group === 'activity') return ACTIVITY_KINDS;
  return KIND_GROUPS[group].kinds;
}

/** Labels for the kind picker, default first. */
export const KIND_GROUP_LABELS: Readonly<Record<KindGroup, string>> = {
  activity: 'All but TAO transfers',
  all: 'All kinds',
  trades: KIND_GROUPS.trades.label,
  moves: KIND_GROUPS.moves.label,
  root: KIND_GROUPS.root.label,
  lending: KIND_GROUPS.lending.label,
  orders: KIND_GROUPS.orders.label,
  protocol: KIND_GROUPS.protocol.label,
  transfers: KIND_GROUPS.transfers.label,
};

export interface FeedFilter {
  scope: FeedScope;
  /** Subnet filter; empty = every subnet. */
  netuids: readonly number[];
  group: KindGroup;
  side: FeedSide;
  /** Minimum TAO per row; null = any size. */
  minTao: number | null;
  /** Show unfinalized rows from the fast feed. */
  pending: boolean;
}

/** The live feed's default: everything but TAO transfers (still one pick away). */
export const DEFAULT_FEED_FILTER: Readonly<FeedFilter> = Object.freeze({
  scope: 'all',
  netuids: [],
  group: 'activity',
  side: 'all',
  minTao: null,
  pending: true,
});

/** A wallet's activity: its TAO transfers count too. */
export const WALLET_FEED_FILTER: Readonly<FeedFilter> = Object.freeze({ ...DEFAULT_FEED_FILTER, group: 'all' });

/** What the filter is evaluated against. */
export interface FeedContext {
  watchlist: ReadonlySet<number>;
  /** Tracked wallet addresses. */
  tracked: ReadonlySet<string>;
  /** Fixed account (wallet page): matches coldkey or destColdkey. */
  address: string | null;
}

/** Above these, a scope is one broad query filtered in the browser instead of one query per subnet / wallet. */
export const MAX_NETUID_FANOUT = 8;
export const MAX_WALLET_FANOUT = 24;

const SCOPES: readonly FeedScope[] = ['all', 'watchlist', 'owners', 'tracked'];
const SIDES: readonly FeedSide[] = ['all', 'buy', 'sell'];
const GROUPS: readonly KindGroup[] = Object.keys(KIND_GROUP_LABELS) as KindGroup[];

function oneOf<T extends string>(v: string | null, values: readonly T[], fallback: T): T {
  return v !== null && (values as readonly string[]).includes(v) ? (v as T) : fallback;
}

function positive(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

// ---------------------------------------------------------------------------
// Subnet lists ("4, 8-12")
// ---------------------------------------------------------------------------

const NETUID_TOKEN = /^(?:sn)?\d{1,5}(?:-(?:sn)?\d{1,5})?$/i;

/** Parts of a subnet list ("4, 8-12, sn64") that are neither a netuid nor a range. */
export function invalidNetuidTokens(spec: string): string[] {
  return spec.split(/[\s,;]+/).filter((t) => t !== '' && !NETUID_TOKEN.test(t));
}

/** Sorted unique netuids as "4, 8-12, 64". */
export function formatNetuids(netuids: readonly number[]): string {
  const sorted = [...new Set(netuids)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    parts.push(j - i >= 2 ? `${sorted[i]}-${sorted[j]}` : sorted.slice(i, j + 1).join(', '));
    i = j + 1;
  }
  return parts.join(', ');
}

// ---------------------------------------------------------------------------
// URL form: /feed?scope=owners&sn=4,8-12&kind=trades&side=sell&min=15&pending=0
// (`defaults` is the page's default filter: its values stay out of the URL)
// ---------------------------------------------------------------------------

export function parseFeedParams(params: URLSearchParams, defaults: Readonly<FeedFilter> = DEFAULT_FEED_FILTER): FeedFilter {
  const min = params.get('min');
  return {
    scope: oneOf(params.get('scope'), SCOPES, defaults.scope),
    netuids: parseNetuidList(params.get('sn') ?? '')
      .sort((a, b) => a - b)
      .slice(0, 256),
    group: oneOf(params.get('kind'), GROUPS, defaults.group),
    side: oneOf(params.get('side'), SIDES, defaults.side),
    minTao: positive(min === null || min.trim() === '' ? null : Number(min)),
    pending: params.get('pending') !== '0',
  };
}

/** Search params for a filter; defaults are left out so a plain /feed stays plain. */
export function feedParams(f: FeedFilter, defaults: Readonly<FeedFilter> = DEFAULT_FEED_FILTER): URLSearchParams {
  const p = new URLSearchParams();
  if (f.scope !== defaults.scope) p.set('scope', f.scope);
  if (f.netuids.length > 0) p.set('sn', formatNetuids(f.netuids).replace(/\s+/g, ''));
  if (f.group !== defaults.group) p.set('kind', f.group);
  if (f.side !== defaults.side) p.set('side', f.side);
  const min = positive(f.minTao);
  if (min !== null) p.set('min', String(min));
  if (!f.pending) p.set('pending', '0');
  return p;
}

/** True when the filter shows other rows than the page's default (beyond a fixed wallet): offer a reset. */
export function isNarrowed(f: FeedFilter, defaults: Readonly<FeedFilter> = DEFAULT_FEED_FILTER): boolean {
  return f.scope !== 'all' || f.netuids.length > 0 || f.group !== defaults.group || f.side !== 'all' || positive(f.minTao) !== null;
}

// ---------------------------------------------------------------------------
// Predicates
// ---------------------------------------------------------------------------

/** Same semantics as GET /api/txs for one query. */
export function matchesQuery(tx: TxRecord, q: TxQuery): boolean {
  if (q.netuid !== undefined && tx.netuid !== q.netuid) return false;
  if (q.address !== undefined && tx.coldkey !== q.address && tx.destColdkey !== q.address) return false;
  if (q.kinds !== undefined && q.kinds.length > 0 && !q.kinds.includes(tx.kind)) return false;
  if (q.side !== undefined && tx.side !== q.side) return false;
  if (q.minTao !== undefined && tx.tao < q.minTao) return false;
  return !q.ownerOnly || tx.isOwner;
}

/** The full filter, client side (including what the server cannot express). */
export function matchesFeed(tx: TxRecord, f: FeedFilter, ctx: FeedContext): boolean {
  if (!f.pending && !tx.final) return false;
  if (ctx.address !== null && tx.coldkey !== ctx.address && tx.destColdkey !== ctx.address) return false;
  if (f.netuids.length > 0 && (tx.netuid === null || !f.netuids.includes(tx.netuid))) return false;
  switch (f.scope) {
    case 'watchlist':
      if (tx.netuid === null || !ctx.watchlist.has(tx.netuid)) return false;
      break;
    case 'owners':
      if (!tx.isOwner) return false;
      break;
    case 'tracked':
      // A wallet feed is either all in (tracked wallet) or all out.
      if (ctx.address !== null) {
        if (!ctx.tracked.has(ctx.address)) return false;
      } else if (!(tx.coldkey !== null && ctx.tracked.has(tx.coldkey)) && !(tx.destColdkey !== null && ctx.tracked.has(tx.destColdkey))) {
        return false;
      }
      break;
    case 'all':
      break;
  }
  const kinds = groupKinds(f.group);
  if (kinds !== null && !kinds.includes(tx.kind)) return false;
  if (f.side !== 'all' && tx.side !== f.side) return false;
  const min = positive(f.minTao);
  return min === null || tx.tao >= min;
}

// ---------------------------------------------------------------------------
// Server plan
// ---------------------------------------------------------------------------

export type EmptyReason = 'watchlist-empty' | 'watchlist-no-overlap' | 'no-tracked' | 'not-tracked';

export interface FeedPlan {
  /** Queries whose merged results, filtered with matchesFeed, are the feed. Empty when nothing can match. */
  queries: TxQuery[];
  /** The queries select exactly the matching (final) rows: no browser-side filtering needed. */
  exact: boolean;
  empty: EmptyReason | null;
}

/** Stable identity of a plan: a new key means the server rows must be fetched again. */
export function planKey(plan: FeedPlan): string {
  return JSON.stringify(plan.queries);
}

export function planFeed(f: FeedFilter, ctx: FeedContext): FeedPlan {
  const base: TxQuery = {};
  const kinds = groupKinds(f.group);
  if (kinds !== null) base.kinds = [...kinds];
  if (f.side !== 'all') base.side = f.side;
  const min = positive(f.minTao);
  if (min !== null) base.minTao = min;
  if (f.scope === 'owners') base.ownerOnly = true;

  let netuids: number[] | null = f.netuids.length > 0 ? [...new Set(f.netuids)].sort((a, b) => a - b) : null;
  if (f.scope === 'watchlist') {
    if (ctx.watchlist.size === 0) return { queries: [], exact: true, empty: 'watchlist-empty' };
    netuids = netuids === null ? [...ctx.watchlist].sort((a, b) => a - b) : netuids.filter((n) => ctx.watchlist.has(n));
    if (netuids.length === 0) return { queries: [], exact: true, empty: 'watchlist-no-overlap' };
  }

  let addresses: string[] | null = ctx.address !== null ? [ctx.address] : null;
  if (f.scope === 'tracked') {
    if (ctx.address !== null) {
      if (!ctx.tracked.has(ctx.address)) return { queries: [], exact: true, empty: 'not-tracked' };
    } else {
      if (ctx.tracked.size === 0) return { queries: [], exact: true, empty: 'no-tracked' };
      addresses = [...ctx.tracked].sort();
    }
  }

  const single = netuids !== null && netuids.length === 1 ? { netuid: netuids[0] } : {};
  const netuidsExact = netuids === null || netuids.length === 1;

  if (addresses !== null && addresses.length > 1) {
    if (addresses.length <= MAX_WALLET_FANOUT) {
      return { queries: addresses.map((address) => ({ ...base, ...single, address })), exact: netuidsExact, empty: null };
    }
    return { queries: [{ ...base, ...single }], exact: false, empty: null };
  }
  if (addresses !== null) base.address = addresses[0];
  if (netuidsExact) return { queries: [{ ...base, ...single }], exact: true, empty: null };
  if (netuids !== null && netuids.length <= MAX_NETUID_FANOUT) {
    return { queries: netuids.map((netuid) => ({ ...base, netuid })), exact: true, empty: null };
  }
  return { queries: [base], exact: false, empty: null };
}

/** The single query for a server CSV export of exactly this feed, or null when the browser must build it. */
export function csvQuery(plan: FeedPlan): TxQuery | null {
  return plan.exact && plan.queries.length === 1 ? plan.queries[0] : null;
}
