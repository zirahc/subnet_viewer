import { describe, expect, it } from 'vitest';
import type { TxRecord } from '../../../shared/types';
import { absorbLive, DEFAULT_FILTER, filterQuery, isNarrowed, KIND_GROUPS, matchesFilter, mergeFeed } from './txFeed';
import type { FeedFilter } from './txFeed';

const ALICE = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const BOB = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty';

function tx(block: number, eventIndex: number, patch: Partial<TxRecord> = {}): TxRecord {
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
    netuid: 64,
    originNetuid: null,
    destNetuid: null,
    coldkey: ALICE,
    destColdkey: null,
    hotkey: null,
    destHotkey: null,
    tao: 10,
    alpha: 100,
    fee: null,
    feeUnit: null,
    price: 0.1,
    poolPct: null,
    call: null,
    signer: null,
    shielded: false,
    success: true,
    via: null,
    orderType: null,
    isOwner: false,
    final: true,
    ...patch,
  };
}

const f = (patch: Partial<FeedFilter>): FeedFilter => ({ ...DEFAULT_FILTER, ...patch });

describe('KIND_GROUPS', () => {
  it('puts every kind in exactly one group', () => {
    const all = Object.values(KIND_GROUPS).flatMap((g) => g.kinds);
    expect(new Set(all).size).toBe(all.length);
    expect(all).toHaveLength(19);
  });
});

describe('filterQuery', () => {
  it('omits defaults and maps every field', () => {
    expect(filterQuery(64, DEFAULT_FILTER)).toEqual({ netuid: 64 });
    expect(filterQuery(64, f({ side: 'sell', group: 'burns', minTao: 15, ownerOnly: true, address: BOB }))).toEqual({
      netuid: 64,
      address: BOB,
      kinds: ['buy_burn', 'burn', 'recycle'],
      side: 'sell',
      minTao: 15,
      ownerOnly: true,
    });
    expect(filterQuery(64, f({ minTao: 0 }))).toEqual({ netuid: 64 });
  });
});

describe('matchesFilter', () => {
  it('applies the server semantics to live rows', () => {
    expect(matchesFilter(tx(1, 0), 64, DEFAULT_FILTER)).toBe(true);
    expect(matchesFilter(tx(1, 0, { netuid: 4 }), 64, DEFAULT_FILTER)).toBe(false);
    expect(matchesFilter(tx(1, 0, { side: 'sell', kind: 'sell' }), 64, f({ side: 'buy' }))).toBe(false);
    expect(matchesFilter(tx(1, 0, { kind: 'move', side: 'neutral' }), 64, f({ group: 'moves' }))).toBe(true);
    expect(matchesFilter(tx(1, 0), 64, f({ group: 'moves' }))).toBe(false);
    expect(matchesFilter(tx(1, 0, { tao: 14.9 }), 64, f({ minTao: 15 }))).toBe(false);
    expect(matchesFilter(tx(1, 0, { tao: 15 }), 64, f({ minTao: 15 }))).toBe(true);
    expect(matchesFilter(tx(1, 0), 64, f({ ownerOnly: true }))).toBe(false);
    expect(matchesFilter(tx(1, 0, { isOwner: true }), 64, f({ ownerOnly: true }))).toBe(true);
  });

  it('matches the address on either end', () => {
    expect(matchesFilter(tx(1, 0), 64, f({ address: BOB }))).toBe(false);
    expect(matchesFilter(tx(1, 0, { destColdkey: BOB }), 64, f({ address: BOB }))).toBe(true);
    expect(matchesFilter(tx(1, 0, { coldkey: BOB }), 64, f({ address: BOB }))).toBe(true);
  });

  it('isNarrowed ignores the fixed address', () => {
    expect(isNarrowed(f({ address: BOB }))).toBe(false);
    expect(isNarrowed(f({ minTao: 40 }))).toBe(true);
  });
});

describe('absorbLive', () => {
  it('keeps final live rows that match, so they outlive the ring', () => {
    const pages = [tx(10, 1), tx(9, 0)];
    const live = [tx(13, 0, { final: false }), tx(12, 0, { tao: 50 }), tx(11, 0, { tao: 5 }), tx(10, 1)];
    expect(absorbLive(pages, live, 64, DEFAULT_FILTER, false).map((t) => t.id)).toEqual(['12-0-0', '11-0-0', '10-1-0', '9-0-0']);
    expect(absorbLive(pages, live, 64, f({ minTao: 15 }), false).map((t) => t.id)).toEqual(['12-0-0', '10-1-0', '9-0-0']);
    // Rows of another subnet never match.
    expect(absorbLive(pages, [tx(12, 0, { netuid: 4 })], 64, DEFAULT_FILTER, false)).toBe(pages);
  });

  it('returns the same pages when nothing is new, and leaves no gap above more pages', () => {
    const pages = [tx(20, 0), tx(15, 0)];
    expect(absorbLive(pages, [tx(20, 0)], 64, DEFAULT_FILTER, false)).toBe(pages);
    expect(absorbLive(pages, [tx(14, 0)], 64, DEFAULT_FILTER, true)).toBe(pages);
    expect(absorbLive(pages, [tx(21, 0), tx(14, 0)], 64, DEFAULT_FILTER, true).map((t) => t.block)).toEqual([21, 20, 15]);
  });

  it('holds a session longer than the ring: evicted rows stay', () => {
    let pages: readonly TxRecord[] = [tx(1, 0)];
    // Three rings' worth of blocks, a ring of 2 rows at a time.
    for (let b = 2; b <= 7; b++) pages = absorbLive(pages, [tx(b, 0), tx(b - 1, 0)], 64, DEFAULT_FILTER, true);
    expect(pages.map((t) => t.block)).toEqual([7, 6, 5, 4, 3, 2, 1]);
  });
});

describe('mergeFeed', () => {
  const opts = { netuid: 64, filter: DEFAULT_FILTER, hasMore: false, showPending: true };

  it('merges pages with live rows newest first, final rows winning', () => {
    const pages = [tx(10, 1), tx(9, 0)];
    const live = [tx(12, 0, { final: false }), tx(10, 1, { final: false }), tx(11, 3)];
    const out = mergeFeed(pages, live, opts);
    expect(out.map((t) => t.id)).toEqual(['12-0-0', '11-3-0', '10-1-0', '9-0-0']);
    expect(out[2].final).toBe(true);
  });

  it('drops pending rows of blocks that have final rows', () => {
    const out = mergeFeed([tx(10, 1)], [tx(10, 2, { final: false })], opts);
    expect(out.map((t) => t.id)).toEqual(['10-1-0']);
  });

  it('hides pending rows when asked', () => {
    const out = mergeFeed([tx(10, 1)], [tx(12, 0, { final: false })], { ...opts, showPending: false });
    expect(out.map((t) => t.id)).toEqual(['10-1-0']);
  });

  it('filters live rows', () => {
    const live = [tx(12, 0, { tao: 50 }), tx(11, 0, { tao: 5 })];
    const out = mergeFeed([], live, { ...opts, filter: f({ minTao: 15 }) });
    expect(out.map((t) => t.id)).toEqual(['12-0-0']);
  });

  it('keeps live rows older than the fetched pages out while more pages remain', () => {
    const pages = [tx(20, 0), tx(15, 0)];
    const live = [tx(21, 0), tx(14, 0)];
    expect(mergeFeed(pages, live, { ...opts, hasMore: true }).map((t) => t.block)).toEqual([21, 20, 15]);
    expect(mergeFeed(pages, live, opts).map((t) => t.block)).toEqual([21, 20, 15, 14]);
  });
});
