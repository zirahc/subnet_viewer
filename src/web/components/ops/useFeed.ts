/**
 * A transaction feed for a filter: indexed history (paged with ./pager) joined
 * with the store's live ring. The result is complete from the newest row down
 * to its coverage mark, with no gaps.
 *
 * History reloads when the server plan changes and after every (re)connect of
 * the live stream (rows may have been missed while it was down). The previous
 * rows stay on screen, dimmed, until the new ones arrive.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { TxPage, TxQuery, TxRecord } from '../../../shared/types';
import { api, errorMessage, isAbortError } from '../../lib/api';
import { useGlobalTxs } from '../../lib/hooks';
import { getState, useStore } from '../../lib/store';
import { matchesFeed, matchesQuery, planFeed, planKey } from './feedFilter';
import type { FeedContext, FeedFilter, FeedPlan } from './feedFilter';
import { compareTx, coverage, createPager, isExhausted, pageRequest, receivePage, releaseRows, sourcesToFetch, unionRows } from './pager';
import type { Coverage, Pager } from './pager';

/** Most rows held in memory; past it the oldest go (and can be paged in again). */
export const ROW_CAP = 10_000;
const CONCURRENCY = 4;
/** How long the first load waits for the live stream before going ahead without it. */
const STREAM_GRACE_MS = 2000;
const INITIAL_SPAN_MS = 15 * 60_000;
const INITIAL_ROWS = 100;
const OLDER_ROWS = 100;

type FetchPage = (q: TxQuery, signal: AbortSignal) => Promise<TxPage>;

export interface LoaderSnapshot {
  key: string;
  /** Final rows returned by the plan's queries (before browser-side filtering), newest first. */
  rows: readonly TxRecord[];
  /** `rows` hold every row of the plan newer than or equal to this ('all': all there is; null: unknown yet). */
  cover: Coverage;
  /** rows/cover come from an earlier load and stay visible until the current one lands. */
  stale: boolean;
  /** The latest load failed. */
  error: string | null;
  loadingMore: boolean;
  exhausted: boolean;
}

/** When a loading run may stop, checked after every round of requests. */
export interface LoadGoal {
  maxRounds: number;
  done: (rows: readonly TxRecord[], cover: Coverage) => boolean;
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (next < items.length && !failed) {
      const i = next++;
      try {
        out[i] = await fn(items[i]);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Older rows go after `rows`; falls back to a full union when the ranges overlap. */
function appendOlder(rows: readonly TxRecord[], older: readonly TxRecord[]): TxRecord[] {
  if (older.length === 0) return [...rows];
  if (rows.length === 0 || compareTx(rows[rows.length - 1], older[0]) < 0) return [...rows, ...older];
  return unionRows(rows, older);
}

/** Loading state machine behind useFeed (an external store for useSyncExternalStore). */
export class FeedLoader {
  private snap: LoaderSnapshot = { key: '', rows: [], cover: null, stale: true, error: null, loadingMore: false, exhausted: false };
  private queries: readonly TxQuery[] = [];
  private pager: Pager = createPager([]);
  private ids = new Set<string>();
  private ring: readonly TxRecord[] = [];
  private run: AbortController | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly fetchPage: FetchPage;

  constructor(fetchPage: FetchPage) {
    this.fetchPage = fetchPage;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): LoaderSnapshot => this.snap;

  /** Starts over (new plan, reconnect, retry); the current rows stay as a stale preview. */
  reset(key: string, queries: readonly TxQuery[], goal: LoadGoal): void {
    this.run?.abort();
    this.run = null;
    this.queries = queries;
    this.pager = createPager(queries);
    if (queries.length === 0) {
      this.ids = new Set();
      this.set({ key, rows: [], cover: 'all', stale: false, error: null, loadingMore: false, exhausted: true });
      return;
    }
    const prev = this.snap;
    this.set({ key, cover: prev.key === key ? prev.cover : null, stale: true, error: null, loadingMore: false, exhausted: false });
    void this.load(goal);
  }

  /** Pages further back until `goal` is met. */
  loadOlder(goal: LoadGoal): void {
    const s = this.snap;
    if (this.run !== null || s.stale || s.exhausted || s.rows.length >= ROW_CAP) return;
    this.set({ loadingMore: true, error: null });
    void this.load(goal);
  }

  /** Latest live ring of the store: its final rows of the plan inside the covered range are kept. */
  setRing(ring: readonly TxRecord[]): void {
    this.ring = ring;
    if (!this.snap.stale) this.absorb();
  }

  dispose(): void {
    this.run?.abort();
    this.run = null;
  }

  private set(patch: Partial<LoaderSnapshot>): void {
    this.snap = { ...this.snap, ...patch };
    for (const l of this.listeners) l();
  }

  private absorb(): void {
    const { cover, rows } = this.snap;
    if (cover === null) return;
    const fresh: TxRecord[] = [];
    for (const r of this.ring) {
      if (!r.final || this.ids.has(r.id)) continue;
      if (cover !== 'all' && compareTx(r, cover) > 0) continue;
      if (this.queries.some((q) => matchesQuery(r, q))) fresh.push(r);
    }
    if (fresh.length === 0) return;
    let next = unionRows(fresh, rows);
    let patch: Partial<LoaderSnapshot> = {};
    if (next.length > ROW_CAP && this.run === null) {
      // Drop the oldest rows and continue paging below the new oldest one.
      next = next.slice(0, ROW_CAP);
      const oldest = next[next.length - 1];
      this.pager = createPager(this.queries, oldest.id);
      patch = { cover: oldest, exhausted: false };
    }
    this.commit(next, patch);
  }

  private commit(rows: readonly TxRecord[], patch: Partial<LoaderSnapshot>): void {
    this.ids = new Set(rows.map((r) => r.id));
    this.set({ ...patch, rows });
  }

  private async load(goal: LoadGoal): Promise<void> {
    const ctrl = new AbortController();
    this.run = ctrl;
    try {
      for (let round = 0; round < goal.maxRounds; round++) {
        const todo = sourcesToFetch(this.pager);
        if (todo.length === 0) break;
        const base = this.pager;
        const pages = await mapLimit(todo, CONCURRENCY, (i) => this.fetchPage(pageRequest(base, i), ctrl.signal));
        if (ctrl.signal.aborted) return;
        let p = base;
        todo.forEach((i, k) => {
          p = receivePage(p, i, pages[k]);
        });
        const out = releaseRows(p);
        this.pager = out.pager;
        const stale = this.snap.stale;
        const rows = stale ? out.rows : appendOlder(this.snap.rows, out.rows);
        const cover = coverage(out.pager) ?? (stale ? null : this.snap.cover);
        this.commit(rows, { cover, stale: false, error: null, exhausted: isExhausted(out.pager) });
        this.absorb();
        const s = this.snap;
        if (s.exhausted || s.rows.length >= ROW_CAP || goal.done(s.rows, s.cover)) break;
      }
    } catch (e) {
      if (ctrl.signal.aborted || isAbortError(e)) return;
      this.set({ error: errorMessage(e) });
    } finally {
      if (this.run === ctrl) {
        this.run = null;
        if (this.snap.loadingMore) this.set({ loadingMore: false });
      }
    }
  }
}

function countMatching(rows: readonly TxRecord[], accept: (tx: TxRecord) => boolean): number {
  let n = 0;
  for (const r of rows) if (accept(r)) n++;
  return n;
}

/** connSince of the latest live period of the stream (0 before the first one). */
function useLiveEpoch(): number {
  const epoch = useStore((s) => (s.conn === 'live' ? s.connSince : 0));
  const [last, setLast] = useState(epoch);
  if (epoch !== 0 && epoch !== last) setLast(epoch);
  return epoch !== 0 ? epoch : last;
}

export interface FeedResult {
  plan: FeedPlan;
  /** Matching rows (pending ones too, if the filter shows them), newest first. */
  rows: readonly TxRecord[];
  /** A (re)load is running: `rows` is a preview from earlier data and the live ring. */
  stale: boolean;
  error: string | null;
  loadingMore: boolean;
  exhausted: boolean;
  /** ROW_CAP reached: older rows only through the CSV export. */
  capped: boolean;
  /** Rows are complete from this chain time on (ms): -Infinity when all history is loaded, Infinity when unknown. */
  coveredFrom: number;
  loadOlder: () => void;
  retry: () => void;
}

/**
 * The feed for `filter` in `ctx`. Keep both referentially stable (memoize them),
 * since every new identity re-filters the rows.
 */
export function useFeed(filter: FeedFilter, ctx: FeedContext): FeedResult {
  const plan = useMemo(() => planFeed(filter, ctx), [filter, ctx]);
  const key = `${plan.empty ?? ''}${planKey(plan)}`;
  const accept = useCallback((tx: TxRecord) => matchesFeed(tx, filter, ctx), [filter, ctx]);
  const latest = useRef({ plan, accept });
  useLayoutEffect(() => {
    latest.current = { plan, accept };
  });

  const [loader] = useState(() => new FeedLoader((q, signal) => api.txs(q, { signal })));
  const snap = useSyncExternalStore(loader.subscribe, loader.getSnapshot, loader.getSnapshot);
  const { txs: ring } = useGlobalTxs();
  const liveEpoch = useLiveEpoch();
  const [graceOver, setGraceOver] = useState(false);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    const t = setTimeout(() => setGraceOver(true), STREAM_GRACE_MS);
    return () => clearTimeout(t);
  }, []);

  const canLoad = liveEpoch !== 0 || graceOver;
  useEffect(() => {
    if (!canLoad) return;
    const { plan: current } = latest.current;
    loader.reset(key, current.queries, {
      maxRounds: 4,
      done: (rows, cover) => {
        if (cover === 'all') return true;
        if (cover === null) return false;
        const spanned = cover.ts <= Date.now() + getState().serverOffsetMs - INITIAL_SPAN_MS;
        return spanned && countMatching(rows, latest.current.accept) >= INITIAL_ROWS;
      },
    });
  }, [loader, key, canLoad, liveEpoch, nonce]);

  useEffect(() => {
    loader.setRing(ring);
  }, [loader, ring]);

  useEffect(() => () => loader.dispose(), [loader]);

  const loaded = useMemo(() => snap.rows.filter(accept), [snap.rows, accept]);
  const { cover, stale } = snap;
  const rows = useMemo(() => {
    const live = ring.filter((r) => accept(r) && (stale || cover === null || cover === 'all' || compareTx(r, cover) <= 0));
    return unionRows(live, loaded);
  }, [ring, loaded, accept, cover, stale]);

  const loadOlder = useCallback(() => {
    const start = countMatching(loader.getSnapshot().rows, latest.current.accept);
    loader.loadOlder({ maxRounds: 3, done: (all) => countMatching(all, latest.current.accept) - start >= OLDER_ROWS });
  }, [loader]);
  const retry = useCallback(() => {
    const s = loader.getSnapshot();
    if (s.stale) setNonce((n) => n + 1);
    else loadOlder();
  }, [loader, loadOlder]);

  return {
    plan,
    rows,
    stale,
    error: snap.error,
    loadingMore: snap.loadingMore,
    exhausted: snap.exhausted,
    capped: snap.rows.length >= ROW_CAP,
    coveredFrom: cover === 'all' ? -Infinity : cover === null ? Infinity : cover.ts,
    loadOlder,
    retry,
  };
}
