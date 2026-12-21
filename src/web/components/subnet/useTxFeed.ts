/**
 * A filtered transaction feed for one subnet: pages from GET /api/txs (keyset
 * paging with `before`) merged with the live ring of the store. A new filter
 * keeps the previous rows (dimmed) until its first page arrives; the first page
 * reloads after the stream reconnects.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TxRecord } from '../../../shared/types';
import { api, errorMessage, isAbortError } from '../../lib/api';
import { useSubnetTxs } from '../../lib/hooks';
import { useStore } from '../../lib/store';
import { absorbLive, filterQuery, mergeFeed } from './txFeed';
import type { FeedFilter } from './txFeed';

const PAGE_SIZE = 100;
const NO_ROWS: readonly TxRecord[] = Object.freeze([]);

export interface TxFeedView {
  /** Newest first. */
  rows: readonly TxRecord[];
  /** Nothing fetched yet (rows may already hold matching live rows). */
  loading: boolean;
  /** The filter changed: rows are the previous filter's until the new first page arrives. */
  refreshing: boolean;
  loadingMore: boolean;
  error: string | null;
  hasMore: boolean;
  loadMore: () => void;
  retry: () => void;
}

interface Loaded {
  key: string;
  filter: FeedFilter;
  pages: readonly TxRecord[];
  next: string | null;
}

export function useTxFeed(netuid: number, filter: FeedFilter, showPending: boolean): TxFeedView {
  const live = useSubnetTxs(netuid);
  const conn = useStore((s) => s.conn);
  const { side, group, minTao, ownerOnly, address } = filter;
  const key = JSON.stringify(filterQuery(netuid, filter));

  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<{ key: string; message: string } | null>(null);
  const [more, setMore] = useState<{ key: string; error: string | null } | null>(null);
  const [nonce, setNonce] = useState(0);
  const moreCtrl = useRef<AbortController | null>(null);

  useEffect(() => {
    const f: FeedFilter = { side, group, minTao, ownerOnly, address };
    const k = JSON.stringify(filterQuery(netuid, f));
    const ctrl = new AbortController();
    moreCtrl.current?.abort();
    setMore(null);
    setError((cur) => (cur !== null && cur.key === k ? null : cur));
    api.txs({ ...filterQuery(netuid, f), limit: PAGE_SIZE }, { signal: ctrl.signal }).then(
      (page) => {
        setLoaded({ key: k, filter: f, pages: page.txs, next: page.next });
        setError(null);
      },
      (e: unknown) => {
        if (!isAbortError(e)) setError({ key: k, message: errorMessage(e) });
      },
    );
    return () => ctrl.abort();
  }, [netuid, side, group, minTao, ownerOnly, address, nonce]);

  // After a reconnect the page may have missed rows: load it again.
  const wasLive = useRef(conn === 'live');
  useEffect(() => {
    if (conn === 'live' && !wasLive.current && loaded !== null) setNonce((n) => n + 1);
    wasLive.current = conn === 'live';
  }, [conn, loaded]);

  useEffect(() => () => moreCtrl.current?.abort(), []);

  // The live ring is bounded: keep its final rows in the pages so a long session loses none.
  useEffect(() => {
    setLoaded((cur) => {
      if (cur === null) return cur;
      const pages = absorbLive(cur.pages, live.txs, netuid, cur.filter, cur.next !== null);
      return pages === cur.pages ? cur : { ...cur, pages };
    });
  }, [live.txs, netuid]);

  const loadMore = useCallback(() => {
    if (loaded === null || loaded.next === null || (more !== null && more.error === null)) return;
    const ctrl = new AbortController();
    moreCtrl.current = ctrl;
    const { key: k, filter: f, next } = loaded;
    setMore({ key: k, error: null });
    api.txs({ ...filterQuery(netuid, f), before: next, limit: PAGE_SIZE }, { signal: ctrl.signal }).then(
      (page) => {
        setLoaded((cur) => (cur !== null && cur.key === k && cur.next === next ? { ...cur, pages: [...cur.pages, ...page.txs], next: page.next } : cur));
        setMore(null);
      },
      (e: unknown) => {
        if (!isAbortError(e)) setMore({ key: k, error: errorMessage(e) });
      },
    );
  }, [loaded, more, netuid]);

  const retry = useCallback(() => {
    if (more?.error) loadMore();
    else setNonce((n) => n + 1);
  }, [more, loadMore]);

  // After a failed first page for a new filter, show its live rows rather than the old filter's rows.
  const failed = error?.key === key;
  const usable = loaded !== null && !(failed && loaded.key !== key) ? loaded : null;
  const shown = usable?.filter ?? filter;
  const pages = usable?.pages ?? NO_ROWS;
  const hasMore = usable !== null && usable.next !== null;
  const rows = useMemo(
    () => mergeFeed(pages, live.txs, { netuid, filter: shown, hasMore, showPending }),
    [pages, live.txs, netuid, shown, hasMore, showPending],
  );

  const current = usable !== null && usable.key === key;
  return {
    rows,
    loading: usable === null && !failed,
    refreshing: usable !== null && !current,
    loadingMore: more !== null && more.error === null,
    error: failed ? (error?.message ?? null) : (more?.error ?? null),
    hasMore: current && hasMore,
    loadMore,
    retry,
  };
}
