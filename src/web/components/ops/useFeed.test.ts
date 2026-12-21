import { describe, expect, it } from 'vitest';
import type { TxPage, TxQuery, TxRecord } from '../../../shared/types';
import { matchesQuery } from './feedFilter';
import { compareTx } from './pager';
import { FeedLoader } from './useFeed';
import type { LoadGoal } from './useFeed';

function tx(block: number, eventIndex: number, over: Partial<TxRecord> = {}): TxRecord {
  return {
    id: `${block}-${eventIndex}-0`,
    block,
    ts: block * 12_000,
    extIndex: 1,
    extHash: null,
    eventIndex,
    leg: 0,
    kind: 'buy',
    side: 'buy',
    netuid: 4,
    originNetuid: null,
    destNetuid: null,
    coldkey: '5Coldkey',
    destColdkey: null,
    hotkey: null,
    destHotkey: null,
    tao: 1,
    alpha: 20,
    fee: 0,
    feeUnit: 'tao',
    price: 0.05,
    poolPct: 0.0001,
    call: null,
    signer: null,
    shielded: false,
    success: true,
    via: null,
    orderType: null,
    isOwner: false,
    final: true,
    ...over,
  };
}

/** Fake GET /api/txs over `data`; requests wait until released when `manual` is set. */
function server(data: TxRecord[], manual = false) {
  const waiting: Array<() => void> = [];
  let calls = 0;
  let fail: string | null = null;
  const fetchPage = (q: TxQuery, signal: AbortSignal): Promise<TxPage> => {
    calls++;
    const answer = (): TxPage => {
      const sorted = data.filter((r) => matchesQuery(r, q)).sort(compareTx);
      let start = 0;
      if (q.before !== undefined) {
        const [b, e] = q.before.split('-').map(Number);
        start = sorted.findIndex((r) => r.block < b || (r.block === b && r.eventIndex < e));
        if (start === -1) start = sorted.length;
      }
      const txs = sorted.slice(start, start + (q.limit ?? 100));
      return { txs, next: start + txs.length < sorted.length ? txs[txs.length - 1].id : null };
    };
    return new Promise<TxPage>((resolve, reject) => {
      const go = (): void => {
        if (signal.aborted) reject(new DOMException('aborted', 'AbortError'));
        else if (fail !== null) reject(new Error(fail));
        else resolve(answer());
      };
      if (manual) waiting.push(go);
      else go();
    });
  };
  return {
    fetchPage,
    get calls() {
      return calls;
    },
    failWith(message: string | null) {
      fail = message;
    },
    flush() {
      for (const go of waiting.splice(0)) go();
    },
  };
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const once: LoadGoal = { maxRounds: 1, done: () => true };
const ids = (rows: readonly TxRecord[]): string[] => rows.map((r) => r.id);

describe('FeedLoader', () => {
  it('loads history, then keeps live final rows of the plan', async () => {
    const data = Array.from({ length: 30 }, (_, i) => tx(100 + i, 0, { netuid: i % 2 === 0 ? 4 : 8 }));
    const srv = server(data);
    const loader = new FeedLoader(srv.fetchPage);
    loader.reset('k', [{ netuid: 4 }], once);
    expect(loader.getSnapshot().stale).toBe(true);
    await settle();
    const s = loader.getSnapshot();
    expect(s.stale).toBe(false);
    expect(s.rows).toHaveLength(15);
    expect(s.cover).toBe('all');
    expect(s.exhausted).toBe(true);

    loader.setRing([tx(200, 1, { final: false }), tx(199, 1), tx(198, 1, { netuid: 8 })]);
    expect(ids(loader.getSnapshot().rows).slice(0, 2)).toEqual(['199-1-0', '128-0-0']);
  });

  it('pages older rows on demand and only absorbs rows inside the covered range', async () => {
    const data = Array.from({ length: 1200 }, (_, i) => tx(1000 + i, 0));
    const srv = server(data);
    const loader = new FeedLoader(srv.fetchPage);
    loader.reset('k', [{}], once);
    await settle();
    let s = loader.getSnapshot();
    expect(s.rows).toHaveLength(500);
    expect(s.cover).not.toBe('all');
    expect(s.exhausted).toBe(false);

    loader.setRing([tx(5000, 1), tx(10, 1)]);
    s = loader.getSnapshot();
    expect(s.rows[0].id).toBe('5000-1-0');
    expect(s.rows.some((r) => r.id === '10-1-0')).toBe(false);

    loader.loadOlder({ maxRounds: 5, done: () => false });
    expect(loader.getSnapshot().loadingMore).toBe(true);
    await settle();
    s = loader.getSnapshot();
    expect(s.loadingMore).toBe(false);
    expect(s.exhausted).toBe(true);
    // Everything is covered now, so the old live row joins too.
    expect(s.rows).toHaveLength(1202);
    expect(s.rows[s.rows.length - 1].id).toBe('10-1-0');
    expect(ids(s.rows)).toEqual(ids([...s.rows].sort(compareTx)));
  });

  it('keeps the previous rows while reloading and drops results of a superseded load', async () => {
    const data = Array.from({ length: 10 }, (_, i) => tx(100 + i, 0));
    const srv = server(data, true);
    const loader = new FeedLoader(srv.fetchPage);
    loader.reset('a', [{}], once);
    srv.flush();
    await settle();
    expect(loader.getSnapshot().rows).toHaveLength(10);

    loader.reset('a', [{}], once);
    let s = loader.getSnapshot();
    expect([s.stale, s.rows.length, s.cover === 'all']).toEqual([true, 10, true]);

    loader.reset('b', [{ netuid: 9 }], once);
    s = loader.getSnapshot();
    expect([s.stale, s.rows.length, s.cover]).toEqual([true, 10, null]);
    srv.flush();
    await settle();
    s = loader.getSnapshot();
    expect([s.key, s.stale, s.rows.length]).toEqual(['b', false, 0]);
  });

  it('reports failures and recovers on the next load', async () => {
    const srv = server([tx(100, 0)]);
    const loader = new FeedLoader(srv.fetchPage);
    srv.failWith('Cannot reach the server');
    loader.reset('k', [{}], once);
    await settle();
    expect(loader.getSnapshot()).toMatchObject({ stale: true, error: 'Cannot reach the server' });
    srv.failWith(null);
    loader.reset('k', [{}], once);
    await settle();
    expect(loader.getSnapshot()).toMatchObject({ stale: false, error: null });
    expect(loader.getSnapshot().rows).toHaveLength(1);
  });

  it('answers an empty plan without requests', () => {
    const srv = server([tx(100, 0)]);
    const loader = new FeedLoader(srv.fetchPage);
    loader.reset('empty', [], once);
    expect(loader.getSnapshot()).toMatchObject({ stale: false, exhausted: true, cover: 'all', rows: [] });
    expect(srv.calls).toBe(0);
  });
});
