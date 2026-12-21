/**
 * Explorer data model: one row per subnet with live-rebased values, the
 * filters shared by every explorer view, and a stable sort that always puts
 * missing values last. Pure functions.
 */
import type { SubnetState, SubnetSummary } from '../../../shared/types';
import { ROOT_NETUID } from '../../../shared/types';
import { liveView } from './metrics';
import type { LiveView } from './metrics';

export interface ExplorerRow extends LiveView {
  netuid: number;
  name: string;
  symbol: string;
  state: SubnetState | null;
  watched: boolean;
  liquidity: number;
  volume24h: number | null;
  netFlow24h: number | null;
  emissionShare: number;
  taoPerDay: number;
  burnRate: number | null;
  stakerApr: number | null;
  ageDays: number;
  summary: SubnetSummary;
}

export function buildRow(s: SubnetSummary, live: number | null | undefined, watched: boolean): ExplorerRow {
  return {
    ...liveView(s, live),
    netuid: s.netuid,
    name: s.name.trim() || (s.netuid === ROOT_NETUID ? 'root' : ''),
    symbol: s.symbol,
    state: s.state,
    watched,
    liquidity: s.taoIn,
    volume24h: s.windows['24h'].volumeTao,
    netFlow24h: s.windows['24h'].netFlowTao,
    emissionShare: s.emissionShare,
    taoPerDay: s.taoEmissionPerDay,
    burnRate: s.burnRate,
    stakerApr: s.stakerApr,
    ageDays: s.ageDays,
    summary: s,
  };
}

// ---------------------------------------------------------------------------
// Filters (shared by the table, the heatmap and the emission race)
// ---------------------------------------------------------------------------

export interface ExplorerFilter {
  query: string;
  startedOnly: boolean;
  hideRoot: boolean;
  watchedOnly: boolean;
}

export const DEFAULT_FILTER: ExplorerFilter = { query: '', startedOnly: false, hideRoot: true, watchedOnly: false };

export function parseFilter(raw: unknown): ExplorerFilter | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const bool = (v: unknown, d: boolean): boolean => (typeof v === 'boolean' ? v : d);
  return {
    query: typeof o.query === 'string' ? o.query.slice(0, 100) : DEFAULT_FILTER.query,
    startedOnly: bool(o.startedOnly, DEFAULT_FILTER.startedOnly),
    hideRoot: bool(o.hideRoot, DEFAULT_FILTER.hideRoot),
    watchedOnly: bool(o.watchedOnly, DEFAULT_FILTER.watchedOnly),
  };
}

/** Matches "64", "sn64", "#64" by number (exact) and any other text against name, symbol and identity name. */
export function matchesQuery(s: Pick<SubnetSummary, 'netuid' | 'name' | 'symbol' | 'identity'>, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q === '') return true;
  const num = /^(?:sn|#)?\s*(\d{1,5})$/.exec(q);
  if (num) return s.netuid === Number(num[1]);
  return [s.name, s.symbol, s.identity?.subnetName ?? ''].some((t) => t.toLowerCase().includes(q));
}

const WORD_SPLIT = /[^\p{L}\p{N}]+/u;

/** 0 exact, 1 prefix, 2 word prefix, 3 substring, null no match (name, identity name, symbol). */
function searchRank(s: Pick<SubnetSummary, 'name' | 'symbol' | 'identity'>, q: string): number | null {
  const texts = [s.name, s.identity?.subnetName ?? ''].map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (texts.includes(q) || s.symbol.toLowerCase() === q) return 0;
  if (texts.some((t) => t.startsWith(q))) return 1;
  if (texts.some((t) => t.split(WORD_SPLIT).some((w) => w.startsWith(q)))) return 2;
  if (texts.some((t) => t.includes(q))) return 3;
  return null;
}

/** Name lookup for typeaheads: best match first, then larger market cap, then netuid. */
export function searchSubnets(subnets: Iterable<SubnetSummary>, query: string, limit = 8): SubnetSummary[] {
  const q = query.trim().toLowerCase();
  if (q === '') return [];
  const hits: Array<{ s: SubnetSummary; rank: number }> = [];
  for (const s of subnets) {
    const rank = searchRank(s, q);
    if (rank !== null) hits.push({ s, rank });
  }
  hits.sort((a, b) => a.rank - b.rank || (b.s.marketCap ?? -1) - (a.s.marketCap ?? -1) || a.s.netuid - b.s.netuid);
  return hits.slice(0, limit).map((h) => h.s);
}

export function passesFilter(s: SubnetSummary, f: ExplorerFilter, watched: (netuid: number) => boolean): boolean {
  if (f.hideRoot && s.netuid === ROOT_NETUID) return false;
  if (f.startedOnly && s.startedAt === null) return false;
  if (f.watchedOnly && !watched(s.netuid)) return false;
  return matchesQuery(s, f.query);
}

// ---------------------------------------------------------------------------
// Sorting
// ---------------------------------------------------------------------------

export type SortKey =
  | 'netuid'
  | 'name'
  | 'price'
  | 'change1h'
  | 'change24h'
  | 'change7d'
  | 'marketCap'
  | 'circMarketCap'
  | 'liquidity'
  | 'volume24h'
  | 'netFlow24h'
  | 'emissionShare'
  | 'taoPerDay'
  | 'burnRate'
  | 'stakerApr'
  | 'momentum'
  | 'ageDays';

export type SortDir = 'asc' | 'desc';

export interface SortState {
  key: SortKey;
  dir: SortDir;
}

export const DEFAULT_SORT: SortState = { key: 'marketCap', dir: 'desc' };

const SORT_KEYS: readonly SortKey[] = [
  'netuid',
  'name',
  'price',
  'change1h',
  'change24h',
  'change7d',
  'marketCap',
  'circMarketCap',
  'liquidity',
  'volume24h',
  'netFlow24h',
  'emissionShare',
  'taoPerDay',
  'burnRate',
  'stakerApr',
  'momentum',
  'ageDays',
];

export function parseSort(raw: unknown): SortState | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const key = SORT_KEYS.find((k) => k === o.key);
  const dir = o.dir === 'asc' || o.dir === 'desc' ? o.dir : undefined;
  return key && dir ? { key, dir } : undefined;
}

/** Root has a price of 1 and no market: its market values sort as missing. */
function sortValue(r: ExplorerRow, key: SortKey): number | string | null {
  if (key === 'name') return r.name.toLowerCase() || null;
  if (r.netuid === ROOT_NETUID && key !== 'netuid' && key !== 'liquidity' && key !== 'ageDays' && key !== 'volume24h' && key !== 'netFlow24h') {
    return null;
  }
  const v = r[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** New array sorted by `sort`; missing values go last in both directions; ties by netuid. */
export function sortRows(rows: readonly ExplorerRow[], sort: SortState): ExplorerRow[] {
  const sign = sort.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = sortValue(a, sort.key);
    const vb = sortValue(b, sort.key);
    if (va === null || vb === null) {
      if (va === vb) return a.netuid - b.netuid;
      return va === null ? 1 : -1;
    }
    const cmp = typeof va === 'string' || typeof vb === 'string' ? String(va).localeCompare(String(vb)) : va - vb;
    return cmp !== 0 ? sign * cmp : a.netuid - b.netuid;
  });
}

/** Text columns start ascending; numbers start with the largest. */
export function firstDir(key: SortKey): SortDir {
  return key === 'name' || key === 'netuid' ? 'asc' : 'desc';
}

/** Clicking a header: same column flips, another column starts at its natural direction. */
export function nextSort(current: SortState, key: SortKey): SortState {
  if (current.key === key) return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' };
  return { key, dir: firstDir(key) };
}
