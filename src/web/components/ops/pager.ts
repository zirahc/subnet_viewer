/**
 * Keyset paging over one or more GET /api/txs queries, merged newest first.
 *
 * Each source pages backwards with its own cursor. A row is released to the
 * feed only once no unfinished source can still return a newer row (every
 * such source has paged past it), so the released rows are always a complete,
 * gap-free range of the merged result. Pure.
 */
import type { TxPage, TxQuery, TxRecord } from '../../../shared/types';

export interface PagerSource {
  query: TxQuery;
  /** Cursor: the next page holds rows strictly older than this id; null = start at the newest. */
  before: string | null;
  done: boolean;
  /** Oldest row received so far. */
  floor: TxRecord | null;
  /** Rows received but not released yet, newest first. */
  buffer: readonly TxRecord[];
}

export interface Pager {
  sources: readonly PagerSource[];
}

/** How far the released rows reach: everything ('all'), nothing yet (null), or down to this row. */
export type Coverage = 'all' | TxRecord | null;

/** Newest first: block, then event index, then leg (same order as the server). */
export function compareTx(a: TxRecord, b: TxRecord): number {
  return b.block - a.block || b.eventIndex - a.eventIndex || b.leg - a.leg;
}

/** Sources start at the newest row, or strictly below `before` (to continue under rows already held). */
export function createPager(queries: readonly TxQuery[], before: string | null = null): Pager {
  return { sources: queries.map((query) => ({ query, before, done: false, floor: null, buffer: [] })) };
}

/** Rows per request, so one round across all sources stays near 500 rows. */
export function pageSize(sourceCount: number): number {
  return Math.min(500, Math.max(50, Math.round(500 / Math.max(1, sourceCount))));
}

/** Indexes of the sources that need a page before more rows can be released. */
export function sourcesToFetch(p: Pager): number[] {
  const out: number[] = [];
  p.sources.forEach((s, i) => {
    if (!s.done && s.buffer.length === 0) out.push(i);
  });
  return out;
}

export function pageRequest(p: Pager, index: number): TxQuery {
  const s = p.sources[index];
  const q: TxQuery = { ...s.query, limit: pageSize(p.sources.length) };
  if (s.before !== null) q.before = s.before;
  return q;
}

export function receivePage(p: Pager, index: number, page: TxPage): Pager {
  const s = p.sources[index];
  const rows = [...page.txs].sort(compareTx);
  const oldest = rows.length > 0 ? rows[rows.length - 1] : null;
  // A page without rows, without a cursor, or with the same cursor again ends the source.
  const done = oldest === null || page.next === null || page.next === s.before;
  const next: PagerSource = {
    ...s,
    before: page.next ?? s.before,
    done,
    floor: oldest !== null && (s.floor === null || compareTx(oldest, s.floor) > 0) ? oldest : s.floor,
    buffer: rows.length > 0 ? [...s.buffer, ...rows].sort(compareTx) : s.buffer,
  };
  return { sources: p.sources.map((src, i) => (i === index ? next : src)) };
}

/** Released rows reach down to the newest floor among unfinished sources. */
export function coverage(p: Pager): Coverage {
  let mark: TxRecord | null = null;
  for (const s of p.sources) {
    if (s.done) continue;
    if (s.floor === null) return null;
    if (mark === null || compareTx(s.floor, mark) < 0) mark = s.floor;
  }
  return mark ?? 'all';
}

/** Moves every row that is safe to show out of the buffers: newest first, unique by id. */
export function releaseRows(p: Pager): { pager: Pager; rows: TxRecord[] } {
  const cover = coverage(p);
  if (cover === null) return { pager: p, rows: [] };
  const released: TxRecord[] = [];
  const sources = p.sources.map((s) => {
    if (s.buffer.length === 0) return s;
    let cut = s.buffer.length;
    if (cover !== 'all') {
      cut = s.buffer.findIndex((r) => compareTx(r, cover) > 0);
      if (cut === -1) cut = s.buffer.length;
    }
    if (cut === 0) return s;
    released.push(...s.buffer.slice(0, cut));
    return { ...s, buffer: s.buffer.slice(cut) };
  });
  released.sort(compareTx);
  const rows: TxRecord[] = [];
  const seen = new Set<string>();
  for (const r of released) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    rows.push(r);
  }
  return { pager: { sources }, rows };
}

/** Every source has reached its end and every row has been released. */
export function isExhausted(p: Pager): boolean {
  return p.sources.every((s) => s.done && s.buffer.length === 0);
}

/**
 * Union of row lists, newest first and unique by id. Final rows of a block
 * supersede its pending rows; for the same id the first list wins otherwise.
 */
export function unionRows(...lists: ReadonlyArray<readonly TxRecord[]>): TxRecord[] {
  const finalBlocks = new Set<number>();
  for (const list of lists) for (const r of list) if (r.final) finalBlocks.add(r.block);
  const byId = new Map<string, TxRecord>();
  for (const list of lists) {
    for (const r of list) {
      if (!r.final && finalBlocks.has(r.block)) continue;
      const cur = byId.get(r.id);
      if (cur === undefined || (r.final && !cur.final)) byId.set(r.id, r);
    }
  }
  return [...byId.values()].sort(compareTx);
}
