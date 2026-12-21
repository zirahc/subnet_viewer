import { describe, expect, it } from 'vitest';
// The server's own CSV builder: the browser export must produce the same file.
import { txsToCsv } from '../../../server/http/csv';
import type { TxKind, TxPage, TxQuery, TxRecord } from '../../../shared/types';
import { TX_KIND_LABELS } from '../../lib/format';
import { csvCell, exportFileName, TX_CSV_HEADER, txCsv } from './csv';
import {
  ACTIVITY_KINDS,
  DEFAULT_FEED_FILTER,
  KIND_GROUPS,
  MAX_NETUID_FANOUT,
  MAX_WALLET_FANOUT,
  csvQuery,
  feedParams,
  formatNetuids,
  invalidNetuidTokens,
  isNarrowed,
  matchesFeed,
  matchesQuery,
  parseFeedParams,
  planFeed,
  planKey,
  WALLET_FEED_FILTER,
} from './feedFilter';
import type { FeedContext, FeedFilter, FeedScope, FeedSide, KindGroup } from './feedFilter';
import { FLOW_MINUTES, flowBuckets, flowDomain, isPoolTrade, niceCeil } from './flow';
import {
  compareTx,
  coverage,
  createPager,
  isExhausted,
  pageRequest,
  pageSize,
  receivePage,
  releaseRows,
  sourcesToFetch,
  unionRows,
} from './pager';
import type { Pager } from './pager';

const W1 = '5FRYKhbmfXPDoHdUUDMx27E3HuMvAzwjzFMMq3rNurUhAyS9';
const W2 = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const W3 = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty';

function tx(block: number, eventIndex: number, over: Partial<TxRecord> = {}): TxRecord {
  const leg = over.leg ?? 0;
  return {
    id: `${block}-${eventIndex}-${leg}`,
    block,
    ts: block * 12_000,
    extIndex: 1,
    extHash: null,
    eventIndex,
    leg,
    kind: 'buy',
    side: 'buy',
    netuid: 64,
    originNetuid: null,
    destNetuid: null,
    coldkey: W1,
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

function ctx(over: Partial<FeedContext> = {}): FeedContext {
  return { watchlist: new Set(), tracked: new Set(), address: null, ...over };
}

/** Every kind unless the test picks a group (the feed's own default leaves TAO transfers out). */
function filter(over: Partial<FeedFilter> = {}): FeedFilter {
  return { ...DEFAULT_FEED_FILTER, group: 'all', ...over };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALL_KINDS = Object.keys(TX_KIND_LABELS) as TxKind[];

function randomRows(rand: () => number, count: number): TxRecord[] {
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)];
  const rows: TxRecord[] = [];
  for (let i = 0; i < count; i++) {
    const kind = pick(ALL_KINDS);
    const side = pick(['buy', 'sell', 'neutral'] as const);
    rows.push(
      tx(1000 + Math.floor(rand() * 60), Math.floor(rand() * 40), {
        leg: Math.floor(rand() * 2),
        kind,
        side,
        netuid: kind === 'tao_transfer' ? null : pick([0, 1, 4, 8, 9, 12, 64, 120]),
        coldkey: pick([W1, W2, W3, null]),
        destColdkey: pick([W1, W2, W3, null, null]),
        tao: Math.round(rand() * 100 * 100) / 100,
        isOwner: rand() < 0.2,
      }),
    );
  }
  return unionRows(rows);
}

/** In-memory GET /api/txs. `trailingCursor` returns a cursor on a full last page, like a server that cannot know it is the end. */
function serve(data: readonly TxRecord[], q: TxQuery, trailingCursor = false): TxPage {
  const sorted = data.filter((r) => matchesQuery(r, q)).sort(compareTx);
  let start = 0;
  if (q.before !== undefined) {
    const [b, e, l] = q.before.split('-').map(Number);
    const cursor = tx(b, e, { leg: l });
    start = sorted.findIndex((r) => compareTx(r, cursor) > 0);
    if (start === -1) start = sorted.length;
  }
  const limit = q.limit ?? 100;
  const txs = sorted.slice(start, start + limit);
  const more = start + limit < sorted.length || (trailingCursor && txs.length === limit);
  return { txs, next: more && txs.length > 0 ? txs[txs.length - 1].id : null };
}

/** Runs fetch rounds until the pager is exhausted, checking every release. */
function drain(data: readonly TxRecord[], queries: readonly TxQuery[], trailingCursor = false): { released: TxRecord[]; rounds: number } {
  const expected = unionRows(data.filter((r) => queries.some((q) => matchesQuery(r, q))));
  let p: Pager = createPager(queries);
  const released: TxRecord[] = [];
  let rounds = 0;
  while (!isExhausted(p)) {
    rounds++;
    if (rounds > 500) throw new Error('pager does not terminate');
    for (const i of sourcesToFetch(p)) p = receivePage(p, i, serve(data, pageRequest(p, i), trailingCursor));
    const out = releaseRows(p);
    p = out.pager;
    released.push(...out.rows);
    // Released rows are always the newest part of the full result, without gaps.
    expect(released.map((r) => r.id)).toEqual(expected.slice(0, released.length).map((r) => r.id));
  }
  return { released, rounds };
}

describe('kind groups', () => {
  it('put every record kind in exactly one group', () => {
    const seen = new Map<TxKind, string>();
    for (const [group, { kinds }] of Object.entries(KIND_GROUPS)) {
      for (const k of kinds) {
        expect(seen.has(k), `${k} is in ${seen.get(k)} and ${group}`).toBe(false);
        seen.set(k, group);
      }
    }
    expect([...seen.keys()].sort()).toEqual([...ALL_KINDS].sort());
  });
});

describe('TAO transfers', () => {
  const transfer = tx(1, 1, { kind: 'tao_transfer', side: 'neutral', netuid: null, tao: 500 });

  it('are left out of the live feed by default but stay one pick away', () => {
    expect(ACTIVITY_KINDS).not.toContain('tao_transfer');
    expect([...ACTIVITY_KINDS, 'tao_transfer'].sort()).toEqual([...ALL_KINDS].sort());
    expect(matchesFeed(transfer, DEFAULT_FEED_FILTER, ctx())).toBe(false);
    expect(matchesFeed(tx(1, 2), DEFAULT_FEED_FILTER, ctx())).toBe(true);
    expect(matchesFeed(transfer, { ...DEFAULT_FEED_FILTER, group: 'all' }, ctx())).toBe(true);
    expect(matchesFeed(transfer, { ...DEFAULT_FEED_FILTER, group: 'transfers' }, ctx())).toBe(true);
    expect(planFeed(DEFAULT_FEED_FILTER, ctx())).toEqual({ queries: [{ kinds: [...ACTIVITY_KINDS] }], exact: true, empty: null });
  });

  it('keep the default out of the URL and offer a reset from "All kinds"', () => {
    expect(parseFeedParams(new URLSearchParams('')).group).toBe('activity');
    const all = parseFeedParams(new URLSearchParams('kind=all'));
    expect(all.group).toBe('all');
    expect(feedParams(all).toString()).toBe('kind=all');
    expect(isNarrowed(all)).toBe(true);
  });

  it('count on a wallet page, whose default is every kind', () => {
    expect(parseFeedParams(new URLSearchParams(''), WALLET_FEED_FILTER).group).toBe('all');
    expect(feedParams(WALLET_FEED_FILTER, WALLET_FEED_FILTER).toString()).toBe('');
    expect(feedParams({ ...WALLET_FEED_FILTER, group: 'activity' }, WALLET_FEED_FILTER).toString()).toBe('kind=activity');
    expect(isNarrowed(WALLET_FEED_FILTER, WALLET_FEED_FILTER)).toBe(false);
    expect(matchesFeed(transfer, WALLET_FEED_FILTER, ctx({ address: transfer.coldkey ?? '' }))).toBe(true);
  });
});

describe('feed URL params', () => {
  it('round-trips a full filter', () => {
    const f = parseFeedParams(new URLSearchParams('scope=owners&sn=12,4,8-11,64&kind=trades&side=sell&min=15&pending=0'));
    expect(f).toEqual({ scope: 'owners', netuids: [4, 8, 9, 10, 11, 12, 64], group: 'trades', side: 'sell', minTao: 15, pending: false });
    expect(feedParams(f).toString()).toBe('scope=owners&sn=4%2C8-12%2C64&kind=trades&side=sell&min=15&pending=0');
    expect(parseFeedParams(feedParams(f))).toEqual(f);
  });

  it('leaves defaults out and falls back on bad values', () => {
    expect(feedParams(DEFAULT_FEED_FILTER).toString()).toBe('');
    expect(parseFeedParams(new URLSearchParams(''))).toEqual(DEFAULT_FEED_FILTER);
    const bad = parseFeedParams(new URLSearchParams('scope=everyone&kind=nfts&side=neutral&min=-3&sn=abc'));
    expect(bad).toEqual(DEFAULT_FEED_FILTER);
    expect(parseFeedParams(new URLSearchParams('min=abc')).minTao).toBeNull();
    expect(parseFeedParams(new URLSearchParams('min=0')).minTao).toBeNull();
    expect(parseFeedParams(new URLSearchParams('min=2.5')).minTao).toBe(2.5);
  });

  it('formats subnet lists with ranges of three or more', () => {
    expect(formatNetuids([12, 4, 8, 9, 10, 11, 64, 4])).toBe('4, 8-12, 64');
    expect(formatNetuids([1, 2])).toBe('1, 2');
    expect(formatNetuids([0, 1, 2, 5])).toBe('0-2, 5');
    expect(formatNetuids([])).toBe('');
  });

  it('points out what is not a subnet', () => {
    expect(invalidNetuidTokens('4, 8-12;sn64  SN3-sn5')).toEqual([]);
    expect(invalidNetuidTokens('4, chutes, 8-, -3, 1.5')).toEqual(['chutes', '8-', '-3', '1.5']);
    expect(invalidNetuidTokens('')).toEqual([]);
  });

  it('knows when a filter narrows the feed', () => {
    expect(isNarrowed(DEFAULT_FEED_FILTER)).toBe(false);
    expect(isNarrowed({ ...DEFAULT_FEED_FILTER, pending: false })).toBe(false);
    expect(isNarrowed(filter({ minTao: 1 }))).toBe(true);
    expect(isNarrowed(filter({ scope: 'tracked' }))).toBe(true);
  });
});

describe('matchesFeed', () => {
  const c = ctx({ watchlist: new Set([4, 64]), tracked: new Set([W2]) });

  it('applies scopes', () => {
    expect(matchesFeed(tx(1, 1, { netuid: 64 }), filter({ scope: 'watchlist' }), c)).toBe(true);
    expect(matchesFeed(tx(1, 1, { netuid: 8 }), filter({ scope: 'watchlist' }), c)).toBe(false);
    expect(matchesFeed(tx(1, 1, { netuid: null, kind: 'tao_transfer' }), filter({ scope: 'watchlist' }), c)).toBe(false);
    expect(matchesFeed(tx(1, 1, { isOwner: true }), filter({ scope: 'owners' }), c)).toBe(true);
    expect(matchesFeed(tx(1, 1), filter({ scope: 'owners' }), c)).toBe(false);
    expect(matchesFeed(tx(1, 1, { coldkey: W2 }), filter({ scope: 'tracked' }), c)).toBe(true);
    expect(matchesFeed(tx(1, 1, { coldkey: W1, destColdkey: W2 }), filter({ scope: 'tracked' }), c)).toBe(true);
    expect(matchesFeed(tx(1, 1, { coldkey: W1 }), filter({ scope: 'tracked' }), c)).toBe(false);
  });

  it('applies subnet, kind, side, size and pending filters', () => {
    expect(matchesFeed(tx(1, 1, { netuid: 8 }), filter({ netuids: [8, 9] }), c)).toBe(true);
    expect(matchesFeed(tx(1, 1, { netuid: 4 }), filter({ netuids: [8, 9] }), c)).toBe(false);
    expect(matchesFeed(tx(1, 1, { netuid: null }), filter({ netuids: [8] }), c)).toBe(false);
    expect(matchesFeed(tx(1, 1, { kind: 'move' }), filter({ group: 'moves' }), c)).toBe(true);
    expect(matchesFeed(tx(1, 1, { kind: 'buy' }), filter({ group: 'moves' }), c)).toBe(false);
    expect(matchesFeed(tx(1, 1, { side: 'sell' }), filter({ side: 'sell' }), c)).toBe(true);
    expect(matchesFeed(tx(1, 1, { side: 'neutral' }), filter({ side: 'sell' }), c)).toBe(false);
    expect(matchesFeed(tx(1, 1, { tao: 15 }), filter({ minTao: 15 }), c)).toBe(true);
    expect(matchesFeed(tx(1, 1, { tao: 14.99 }), filter({ minTao: 15 }), c)).toBe(false);
    expect(matchesFeed(tx(1, 1, { final: false }), filter(), c)).toBe(true);
    expect(matchesFeed(tx(1, 1, { final: false }), filter({ pending: false }), c)).toBe(false);
  });

  it('limits a wallet feed to rows of that wallet', () => {
    const wallet = ctx({ address: W3 });
    expect(matchesFeed(tx(1, 1, { coldkey: W3 }), filter(), wallet)).toBe(true);
    expect(matchesFeed(tx(1, 1, { coldkey: W1, destColdkey: W3 }), filter(), wallet)).toBe(true);
    expect(matchesFeed(tx(1, 1, { coldkey: W1 }), filter(), wallet)).toBe(false);
  });
});

describe('planFeed', () => {
  it('maps the filter to one exact query when it can', () => {
    expect(planFeed(filter(), ctx())).toEqual({ queries: [{}], exact: true, empty: null });
    const plan = planFeed(filter({ scope: 'owners', netuids: [64], group: 'trades', side: 'buy', minTao: 40 }), ctx());
    expect(plan).toEqual({
      queries: [{ kinds: ['buy', 'sell'], side: 'buy', minTao: 40, ownerOnly: true, netuid: 64 }],
      exact: true,
      empty: null,
    });
    expect(csvQuery(plan)).toEqual(plan.queries[0]);
  });

  it('fans out over a few subnets and falls back to a broad query for many', () => {
    const few = planFeed(filter({ netuids: [8, 4] }), ctx());
    expect(few.queries).toEqual([{ netuid: 4 }, { netuid: 8 }]);
    expect(few.exact).toBe(true);
    expect(csvQuery(few)).toBeNull();
    const many = planFeed(filter({ netuids: Array.from({ length: MAX_NETUID_FANOUT + 1 }, (_, i) => i + 1) }), ctx());
    expect(many).toEqual({ queries: [{}], exact: false, empty: null });
  });

  it('uses the watchlist and explains empty results', () => {
    expect(planFeed(filter({ scope: 'watchlist' }), ctx()).empty).toBe('watchlist-empty');
    const c = ctx({ watchlist: new Set([64, 4]) });
    expect(planFeed(filter({ scope: 'watchlist' }), c).queries).toEqual([{ netuid: 4 }, { netuid: 64 }]);
    expect(planFeed(filter({ scope: 'watchlist', netuids: [4, 9] }), c).queries).toEqual([{ netuid: 4 }]);
    expect(planFeed(filter({ scope: 'watchlist', netuids: [9] }), c)).toEqual({ queries: [], exact: true, empty: 'watchlist-no-overlap' });
  });

  it('fans out over tracked wallets', () => {
    expect(planFeed(filter({ scope: 'tracked' }), ctx()).empty).toBe('no-tracked');
    const two = planFeed(filter({ scope: 'tracked', netuids: [64] }), ctx({ tracked: new Set([W2, W1]) }));
    expect(two.queries).toEqual([...[W1, W2].sort().map((address) => ({ netuid: 64, address }))]);
    expect(two.exact).toBe(true);
    const across = planFeed(filter({ scope: 'tracked', netuids: [4, 8] }), ctx({ tracked: new Set([W1, W2]) }));
    expect(across.exact).toBe(false);
    const many = new Set(Array.from({ length: MAX_WALLET_FANOUT + 1 }, (_, i) => `5Wallet${i}`));
    expect(planFeed(filter({ scope: 'tracked' }), ctx({ tracked: many }))).toEqual({ queries: [{}], exact: false, empty: null });
  });

  it('plans a wallet feed', () => {
    const wallet = ctx({ address: W3 });
    expect(planFeed(filter({ netuids: [8, 4], side: 'sell' }), wallet).queries).toEqual([
      { side: 'sell', address: W3, netuid: 4 },
      { side: 'sell', address: W3, netuid: 8 },
    ]);
    expect(planFeed(filter({ scope: 'tracked' }), wallet).empty).toBe('not-tracked');
    expect(planFeed(filter({ scope: 'tracked' }), ctx({ address: W3, tracked: new Set([W3]) })).queries).toEqual([{ address: W3 }]);
  });

  it('keys plans by their queries', () => {
    const a = planFeed(filter({ netuids: [4] }), ctx());
    expect(planKey(a)).toBe(planKey(planFeed(filter({ netuids: [4], pending: false }), ctx())));
    expect(planKey(a)).not.toBe(planKey(planFeed(filter({ netuids: [8] }), ctx())));
  });

  it('selects every matching row, and only those when exact (randomized)', () => {
    const rand = mulberry32(7);
    const rows = randomRows(rand, 400);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)];
    const netuidSets: number[][] = [[], [64], [4, 8], [0, 4, 9, 64], [1, 4, 8, 9, 12, 64, 120, 0, 3]];
    for (let i = 0; i < 300; i++) {
      const f = filter({
        scope: pick<FeedScope>(['all', 'watchlist', 'owners', 'tracked']),
        netuids: pick(netuidSets),
        group: pick<KindGroup>(['activity', 'all', 'trades', 'moves', 'root', 'lending', 'orders', 'protocol', 'transfers']),
        side: pick<FeedSide>(['all', 'buy', 'sell']),
        minTao: pick([null, 10, 50]),
      });
      const c = ctx({
        watchlist: new Set(pick([[], [64], [4, 8, 64]])),
        tracked: new Set(pick([[], [W1], [W1, W2]])),
        address: pick([null, null, W3]),
      });
      const plan = planFeed(f, c);
      for (const r of rows) {
        const want = matchesFeed(r, f, c);
        const got = plan.queries.some((q) => matchesQuery(r, q));
        if (want) expect(got, `${r.id} missing for ${JSON.stringify(f)}`).toBe(true);
        if (plan.exact && got) expect(want, `${r.id} extra for ${JSON.stringify(f)}`).toBe(true);
      }
    }
  });
});

describe('pager', () => {
  it('sizes pages to the number of sources', () => {
    expect(pageSize(1)).toBe(500);
    expect(pageSize(2)).toBe(250);
    expect(pageSize(8)).toBe(63);
    expect(pageSize(24)).toBe(50);
  });

  it('pages one source to the end', () => {
    const data = Array.from({ length: 1234 }, (_, i) => tx(1000 + Math.floor(i / 10), i % 10));
    const { released, rounds } = drain(data, [{}]);
    expect(released).toHaveLength(1234);
    expect(rounds).toBe(3);
  });

  it('merges several sources without gaps or duplicates (randomized)', () => {
    const rand = mulberry32(42);
    for (let run = 0; run < 25; run++) {
      const data = randomRows(rand, 200 + Math.floor(rand() * 2000));
      const queries: TxQuery[][] = [
        [{ netuid: 4 }, { netuid: 8 }, { netuid: 64 }],
        [{ address: W1 }, { address: W2 }],
        [{ minTao: 50 }, { netuid: 0 }],
      ];
      for (const qs of queries) {
        const { released } = drain(data, qs, run % 2 === 0);
        expect(released.length).toBe(new Set(released.map((r) => r.id)).size);
      }
    }
  });

  it('releases nothing until every source has answered', () => {
    const data = [tx(10, 1, { netuid: 4 }), tx(9, 1, { netuid: 8 })];
    let p = createPager([{ netuid: 4 }, { netuid: 8 }]);
    p = receivePage(p, 0, serve(data, pageRequest(p, 0)));
    expect(coverage(p)).toBeNull();
    expect(releaseRows(p).rows).toEqual([]);
    p = receivePage(p, 1, serve(data, pageRequest(p, 1)));
    expect(coverage(p)).toBe('all');
    expect(releaseRows(p).rows.map((r) => r.id)).toEqual(['10-1-0', '9-1-0']);
  });

  it('continues below a cursor', () => {
    const data = [tx(12, 0), tx(11, 0), tx(10, 0)];
    const p = createPager([{}], '11-0-0');
    expect(pageRequest(p, 0)).toEqual({ limit: 500, before: '11-0-0' });
    const out = releaseRows(receivePage(p, 0, serve(data, pageRequest(p, 0))));
    expect(out.rows.map((r) => r.id)).toEqual(['10-0-0']);
    expect(isExhausted(out.pager)).toBe(true);
  });

  it('stops a source that repeats its cursor', () => {
    let p = createPager([{}], '11-0-0');
    p = receivePage(p, 0, { txs: [tx(5, 0)], next: '11-0-0' });
    expect(p.sources[0].done).toBe(true);
  });
});

describe('unionRows', () => {
  it('lets final rows supersede pending rows of their block', () => {
    const pending = [tx(11, 3, { final: false }), tx(10, 2, { final: false }), tx(10, 1, { final: false })];
    const final = [tx(10, 1), tx(9, 4)];
    expect(unionRows(pending, final).map((r) => `${r.id}${r.final ? '' : '?'}`)).toEqual(['11-3-0?', '10-1-0', '9-4-0']);
  });

  it('keeps the first list on equal final rows', () => {
    const a = tx(10, 1, { tao: 1 });
    const b = tx(10, 1, { tao: 2 });
    expect(unionRows([a], [b])[0].tao).toBe(1);
  });
});

describe('flow buckets', () => {
  const minute = 60_000;
  const now = 1_000 * minute + 30_000;

  it('sums pool trades per minute and skips the rest', () => {
    const at = (m: number, over: Partial<TxRecord>): TxRecord => ({ ...tx(1, 1), ...over, ts: (1_000 - m) * minute + 5_000 });
    const rows = [
      at(0, { id: 'a', side: 'buy', tao: 10 }),
      at(0, { id: 'b', side: 'sell', tao: 4 }),
      at(1, { id: 'c', side: 'sell', tao: 6 }),
      at(1, { id: 'd', side: 'buy', tao: 100, netuid: 0, kind: 'root_stake' }),
      at(1, { id: 'e', side: 'sell', tao: 100, kind: 'fee_sell' }),
      at(2, { id: 'f', side: 'neutral', tao: 100, kind: 'burn' }),
      at(20, { id: 'g', side: 'buy', tao: 100 }),
    ];
    const flow = flowBuckets(rows, now, -Infinity);
    expect(flow.buckets).toHaveLength(FLOW_MINUTES);
    const last = flow.buckets[FLOW_MINUTES - 1];
    expect(last.start).toBe(1_000 * minute);
    expect([last.buyTao, last.sellTao, last.buys, last.sells]).toEqual([10, 4, 1, 1]);
    expect(flow.buckets[FLOW_MINUTES - 2].sellTao).toBe(6);
    expect([flow.buyTao, flow.sellTao, flow.buys, flow.sells]).toEqual([10, 10, 1, 2]);
    expect(flow.complete).toBe(true);
  });

  it('marks minutes that are not fully loaded', () => {
    const flow = flowBuckets([], now, 995 * minute + 1);
    const cov = flow.buckets.map((b) => b.coverage);
    expect(cov.slice(-5)).toEqual(['full', 'full', 'full', 'full', 'full']);
    expect(cov[FLOW_MINUTES - 6]).toBe('partial');
    expect(cov[0]).toBe('none');
    expect(flow.complete).toBe(false);
    expect(flowBuckets([], now, Infinity).buckets.every((b) => b.coverage === 'none')).toBe(true);
  });

  it('agrees with the server on pool trades', () => {
    expect(isPoolTrade({ netuid: 4, side: 'buy', kind: 'move' })).toBe(true);
    expect(isPoolTrade({ netuid: 0, side: 'buy', kind: 'root_stake' })).toBe(false);
    expect(isPoolTrade({ netuid: null, side: 'neutral', kind: 'tao_transfer' })).toBe(false);
    expect(isPoolTrade({ netuid: 4, side: 'sell', kind: 'fee_sell' })).toBe(false);
  });

  it('picks nice symmetric domains', () => {
    expect([0, 1, 1.2, 2.2, 3, 7, 0.03, 120, 250].map(niceCeil)).toEqual([1, 1, 2, 2.5, 5, 10, 0.05, 200, 250]);
    const flow = flowBuckets([{ ...tx(1, 1), ts: now, side: 'sell', tao: 37 }], now, -Infinity);
    expect(flowDomain(flow.buckets)).toBe(50);
  });
});

describe('csv', () => {
  it('escapes cells and defuses formulas', () => {
    expect(csvCell(null)).toBe('');
    expect(csvCell(1.5)).toBe('1.5');
    expect(csvCell(Number.NaN)).toBe('');
    expect(csvCell(true)).toBe('true');
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('-1')).toBe("'-1");
    expect(csvCell('@cmd')).toBe("'@cmd");
    // Edge spaces would be lost by some readers, so such cells are quoted.
    expect(csvCell(' padded')).toBe('" padded"');
    expect(csvCell('trailing ')).toBe('"trailing "');
  });

  it('writes the columns of the server export, one line per row', () => {
    const text = txCsv([tx(100, 2, { poolPct: 0.0125, extIndex: 7, extHash: '0xabc', orderType: 'limit' })]);
    const [header, line, end] = text.split('\r\n');
    expect(header).toBe(
      'id,time_utc,block,kind,side,netuid,origin_netuid,dest_netuid,coldkey,dest_coldkey,hotkey,dest_hotkey,tao,alpha,' +
        'price_tao_per_alpha,fee,fee_unit,pool_pct,is_owner,shielded,success,via,order_type,call,signer,extrinsic_index,extrinsic_hash',
    );
    expect(header.split(',')).toEqual(TX_CSV_HEADER);
    const values = line.split(',');
    const cell = (name: string): string => values[TX_CSV_HEADER.indexOf(name)];
    expect(values).toHaveLength(TX_CSV_HEADER.length);
    expect(cell('id')).toBe('100-2-0');
    expect(cell('time_utc')).toBe(new Date(100 * 12_000).toISOString());
    expect(cell('price_tao_per_alpha')).toBe('0.05');
    expect(cell('pool_pct')).toBe('1.25');
    expect(cell('extrinsic_index')).toBe('7');
    expect(cell('extrinsic_hash')).toBe('0xabc');
    expect(cell('order_type')).toBe('limit');
    expect(cell('coldkey')).toBe(W1);
    expect(cell('dest_coldkey')).toBe('');
    expect(end).toBe('');
  });

  it('builds the same file as the server export for the same rows', () => {
    const rows = [
      tx(100, 2, { poolPct: 0.0125, extIndex: 7, extHash: '0xabc', orderType: 'limit', isOwner: true }),
      tx(101, 0, { kind: 'transfer', side: 'neutral', poolPct: null, price: null, fee: null, feeUnit: null, extIndex: null }),
      tx(102, 1, { call: ' padded ', signer: '=cmd', via: 'a "b", c', hotkey: W2, destColdkey: W3, success: false, shielded: true }),
    ];
    expect(txCsv(rows)).toBe(txsToCsv(rows));
    expect(txCsv([])).toBe(txsToCsv([]));
  });

  it('names export files with a local timestamp', () => {
    expect(exportFileName('Feed: SN64 owners', 'csv', new Date(2026, 11, 20, 9, 5))).toBe('subnet-viewer-feed-sn64-owners-20261220-0905.csv');
    expect(exportFileName('***', 'json', new Date(2026, 0, 2, 23, 59))).toBe('subnet-viewer-export-20260102-2359.json');
  });
});
