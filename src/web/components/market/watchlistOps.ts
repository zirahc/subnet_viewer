/**
 * Watchlist edits as pure functions (reorder, restore, field updates) and the
 * quick-add suggestions. The page applies them through updateConfig.
 */
import type { SubnetSummary, WatchItem } from '../../../shared/types';
import { ROOT_NETUID } from '../../../shared/types';
import { parseDecimal } from '../ops/rules';

/** Moves the item at `from` to index `to` (indexes into the original list). Same array when nothing moves. */
export function moveItem<T>(list: readonly T[], from: number, to: number): readonly T[] {
  if (from < 0 || from >= list.length) return list;
  const target = Math.max(0, Math.min(list.length - 1, to));
  if (target === from) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(target, 0, item);
  return next;
}

/**
 * Target index for a drop "before" or "after" row `overIndex` while dragging
 * row `from` (the dragged row is removed first, which shifts later indexes).
 */
export function dropIndex(from: number, overIndex: number, after: boolean): number {
  const raw = after ? overIndex + 1 : overIndex;
  return raw > from ? raw - 1 : raw;
}

/** Re-inserts a removed item at its old position (or the end), unless it is back already. */
export function restoreItem(list: readonly WatchItem[], item: WatchItem, index: number): readonly WatchItem[] {
  if (list.some((w) => w.netuid === item.netuid)) return list;
  const next = [...list];
  next.splice(Math.max(0, Math.min(index, next.length)), 0, item);
  return next;
}

/** Replaces fields of one watch item; same array when nothing changes. */
export function patchItem(list: readonly WatchItem[], netuid: number, patch: Partial<Omit<WatchItem, 'netuid'>>): readonly WatchItem[] {
  const i = list.findIndex((w) => w.netuid === netuid);
  if (i < 0) return list;
  const cur = list[i];
  const next: WatchItem = { ...cur, ...patch };
  if (next.note === cur.note && next.largeTxTao === cur.largeTxTao) return list;
  const out = [...list];
  out[i] = next;
  return out;
}

/** Largest accepted per-subnet large-trade threshold (TAO). */
export const MAX_THRESHOLD_TAO = 1_000_000;
/** Smallest per-subnet threshold the server keeps (LIMITS.minOverrideTao); it would raise a smaller one. */
export const MIN_THRESHOLD_TAO = 0.001;

/**
 * Parses the threshold field: '' clears the override (null); otherwise a TAO
 * amount from MIN_THRESHOLD_TAO to MAX_THRESHOLD_TAO, written as a plain
 * decimal (grouping allowed; no hex or exponents). Returns an error message
 * when invalid.
 */
export function parseThreshold(text: string): { value: number | null } | { error: string } {
  const t = text.trim().replace(/^τ\s*/, '');
  if (t === '') return { value: null };
  const n = parseDecimal(t);
  if (n === null) return { error: 'Enter a TAO amount such as 40, or leave it empty.' };
  if (n <= 0) return { error: 'Must be above 0.' };
  if (n < MIN_THRESHOLD_TAO) return { error: `At least τ${MIN_THRESHOLD_TAO}.` };
  if (n > MAX_THRESHOLD_TAO) return { error: `At most τ${MAX_THRESHOLD_TAO.toLocaleString('en-US')}.` };
  return { value: Math.round(n * 1e6) / 1e6 };
}

// ---------------------------------------------------------------------------
// Quick add
// ---------------------------------------------------------------------------

export type QuickAddKind = 'gainers' | 'volume' | 'emission';

export interface QuickAddPick {
  netuid: number;
  value: number;
}

/** Top `n` started alpha subnets not on the watchlist, by 24h gain, 24h volume or emission share. */
export function quickAddPicks(subnets: Iterable<SubnetSummary>, watched: ReadonlySet<number>, kind: QuickAddKind, n = 6): QuickAddPick[] {
  const picks: QuickAddPick[] = [];
  for (const s of subnets) {
    if (s.netuid === ROOT_NETUID || watched.has(s.netuid) || s.startedAt === null) continue;
    const v = kind === 'gainers' ? s.windows['24h'].priceChange : kind === 'volume' ? s.windows['24h'].volumeTao : s.emissionShare;
    // Only real gainers, real volume and real emission make useful suggestions.
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) continue;
    picks.push({ netuid: s.netuid, value: v });
  }
  return picks.sort((a, b) => b.value - a.value || a.netuid - b.netuid).slice(0, n);
}

// ---------------------------------------------------------------------------
// Dashboard card order
// ---------------------------------------------------------------------------

export type CardSort = 'watchlist' | 'change24h' | 'marketCap' | 'volume24h' | 'netFlow24h';

export const CARD_SORTS: readonly CardSort[] = ['watchlist', 'change24h', 'marketCap', 'volume24h', 'netFlow24h'];

function cardSortValue(s: SubnetSummary | undefined, key: Exclude<CardSort, 'watchlist'>): number | null {
  if (!s) return null;
  const w = s.windows['24h'];
  const v = key === 'change24h' ? w.priceChange : key === 'marketCap' ? s.marketCap : key === 'volume24h' ? w.volumeTao : w.netFlowTao;
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Watch items by a 24h figure, largest first; missing values last, ties in watchlist order. */
export function sortWatchItems(
  watch: readonly WatchItem[],
  subnets: ReadonlyMap<number, SubnetSummary>,
  key: CardSort,
): readonly WatchItem[] {
  if (key === 'watchlist') return watch;
  const keyed = watch.map((item, i) => ({ item, i, v: cardSortValue(subnets.get(item.netuid), key) }));
  keyed.sort((a, b) => {
    if (a.v === null || b.v === null) return a.v === b.v ? a.i - b.i : a.v === null ? 1 : -1;
    return b.v - a.v || a.i - b.i;
  });
  return keyed.map((k) => k.item);
}
