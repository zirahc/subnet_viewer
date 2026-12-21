/**
 * Filters and merging for the subnet transaction feed: the server query for a
 * filter, the same filter applied to live rows (same semantics as GET
 * /api/txs), and the merge of fetched pages with the live ring. Pure.
 */
import type { TxKind, TxQuery, TxRecord } from '../../../shared/types';
import { compareTx } from '../../lib/store';

export type SideFilter = 'all' | 'buy' | 'sell';
export type KindGroup = 'all' | 'trades' | 'moves' | 'burns' | 'lending' | 'orders' | 'other';

export const KIND_GROUPS: Record<Exclude<KindGroup, 'all'>, { label: string; kinds: readonly TxKind[] }> = {
  trades: { label: 'Trades', kinds: ['buy', 'sell', 'root_stake', 'root_unstake'] },
  moves: { label: 'Stake moves', kinds: ['move', 'swap', 'transfer', 'basket_swap'] },
  burns: { label: 'Burns and recycles', kinds: ['buy_burn', 'burn', 'recycle'] },
  lending: { label: 'Shorts and longs', kinds: ['short_open', 'short_close', 'long_open', 'long_close'] },
  orders: { label: 'Limit orders', kinds: ['limit_order'] },
  other: { label: 'Fees and mints', kinds: ['fee_sell', 'gamma_mint', 'tao_transfer'] },
};

export interface FeedFilter {
  side: SideFilter;
  group: KindGroup;
  /** Minimum TAO per row; null = any size. */
  minTao: number | null;
  ownerOnly: boolean;
  /** Coldkey on either end of the row (coldkey or destColdkey); null = anyone. */
  address: string | null;
}

export const DEFAULT_FILTER: Readonly<FeedFilter> = Object.freeze({ side: 'all', group: 'all', minTao: null, ownerOnly: false, address: null });

const minTaoOf = (f: FeedFilter): number | null => (f.minTao !== null && Number.isFinite(f.minTao) && f.minTao > 0 ? f.minTao : null);

/** The GET /api/txs query for a filter (without paging). */
export function filterQuery(netuid: number, f: FeedFilter): TxQuery {
  const q: TxQuery = { netuid };
  if (f.address) q.address = f.address;
  if (f.group !== 'all') q.kinds = [...KIND_GROUPS[f.group].kinds];
  if (f.side !== 'all') q.side = f.side;
  const minTao = minTaoOf(f);
  if (minTao !== null) q.minTao = minTao;
  if (f.ownerOnly) q.ownerOnly = true;
  return q;
}

export function matchesFilter(tx: TxRecord, netuid: number, f: FeedFilter): boolean {
  if (tx.netuid !== netuid) return false;
  if (f.address && tx.coldkey !== f.address && tx.destColdkey !== f.address) return false;
  if (f.group !== 'all' && !KIND_GROUPS[f.group].kinds.includes(tx.kind)) return false;
  if (f.side !== 'all' && tx.side !== f.side) return false;
  const minTao = minTaoOf(f);
  if (minTao !== null && tx.tao < minTao) return false;
  return !f.ownerOnly || tx.isOwner;
}

/** True when the filter narrows the feed beyond its fixed address. */
export function isNarrowed(f: FeedFilter): boolean {
  return f.side !== 'all' || f.group !== 'all' || minTaoOf(f) !== null || f.ownerOnly;
}

/**
 * Takes the final live rows that match the filter into the fetched pages, so
 * rows stay listed after they fall out of the bounded live ring. While older
 * pages remain, rows older than the oldest fetched row stay out (no gap above
 * "Load more"). Returns the same array when nothing new was taken.
 */
export function absorbLive(pages: readonly TxRecord[], live: readonly TxRecord[], netuid: number, filter: FeedFilter, hasMore: boolean): readonly TxRecord[] {
  let oldest: TxRecord | null = null;
  if (hasMore) for (const t of pages) if (oldest === null || compareTx(t, oldest) > 0) oldest = t;
  const ids = new Set(pages.map((t) => t.id));
  const fresh = live.filter(
    (t) => t.final && !ids.has(t.id) && (oldest === null || compareTx(t, oldest) <= 0) && matchesFilter(t, netuid, filter),
  );
  return fresh.length === 0 ? pages : [...fresh, ...pages].sort(compareTx);
}

export interface MergeOptions {
  netuid: number;
  filter: FeedFilter;
  /** Older pages remain on the server. */
  hasMore: boolean;
  showPending: boolean;
}

/**
 * Feed rows, newest first: the fetched pages plus the live rows that match the
 * filter. A final row beats a pending row with the same id, and pending rows of
 * a block with final rows are dropped (the final rows replace them). While
 * older pages remain, live rows older than the oldest fetched row stay out, so
 * the list never shows a gap above "Load more".
 */
export function mergeFeed(pages: readonly TxRecord[], live: readonly TxRecord[], o: MergeOptions): TxRecord[] {
  const byId = new Map<string, TxRecord>();
  const add = (t: TxRecord): void => {
    const cur = byId.get(t.id);
    if (cur === undefined || (t.final && !cur.final)) byId.set(t.id, t);
  };
  for (const t of pages) add(t);

  let oldest: TxRecord | null = null;
  if (o.hasMore) for (const t of pages) if (oldest === null || compareTx(t, oldest) > 0) oldest = t;
  for (const t of live) {
    if (oldest !== null && compareTx(t, oldest) > 0) continue;
    if (matchesFilter(t, o.netuid, o.filter)) add(t);
  }

  const finalBlocks = new Set<number>();
  for (const t of byId.values()) if (t.final) finalBlocks.add(t.block);
  return [...byId.values()].filter((t) => t.final || (o.showPending && !finalBlocks.has(t.block))).sort(compareTx);
}
