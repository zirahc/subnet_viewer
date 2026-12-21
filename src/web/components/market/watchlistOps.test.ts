import { describe, expect, it } from 'vitest';
import type { WatchItem } from '../../../shared/types';
import { summary } from './fixtures';
import { dropIndex, MIN_THRESHOLD_TAO, moveItem, parseThreshold, patchItem, quickAddPicks, restoreItem, sortWatchItems } from './watchlistOps';

const item = (netuid: number, note = ''): WatchItem => ({ netuid, note, largeTxTao: null });

describe('moveItem / dropIndex', () => {
  const list = ['a', 'b', 'c', 'd'];

  it('moves an item to a new index', () => {
    expect(moveItem(list, 0, 2)).toEqual(['b', 'c', 'a', 'd']);
    expect(moveItem(list, 3, 0)).toEqual(['d', 'a', 'b', 'c']);
    expect(moveItem(list, 1, 99)).toEqual(['a', 'c', 'd', 'b']);
  });

  it('returns the same array for no-op moves', () => {
    expect(moveItem(list, 2, 2)).toBe(list);
    expect(moveItem(list, -1, 2)).toBe(list);
  });

  it('turns a drop before/after a row into the target index', () => {
    // Drag "a" (0) after "c" (2): remove a, then insert at 2 → b c a d.
    expect(moveItem(list, 0, dropIndex(0, 2, true))).toEqual(['b', 'c', 'a', 'd']);
    // Drag "d" (3) before "b" (1) → a d b c.
    expect(moveItem(list, 3, dropIndex(3, 1, false))).toEqual(['a', 'd', 'b', 'c']);
    // Dropping right after itself is a no-op.
    expect(dropIndex(1, 1, true)).toBe(1);
    expect(dropIndex(1, 2, false)).toBe(1);
  });
});

describe('restoreItem / patchItem', () => {
  const list = [item(1), item(4), item(8)];

  it('restores a removed item at its old position once', () => {
    const restored = restoreItem([item(1), item(8)], item(4, 'n'), 1);
    expect(restored.map((w) => w.netuid)).toEqual([1, 4, 8]);
    expect(restoreItem(list, item(4), 0)).toBe(list);
    expect(restoreItem([item(1)], item(9), 7).map((w) => w.netuid)).toEqual([1, 9]);
  });

  it('patches one item and keeps the array when nothing changes', () => {
    const next = patchItem(list, 4, { note: 'accumulate', largeTxTao: 40 });
    expect(next[1]).toEqual({ netuid: 4, note: 'accumulate', largeTxTao: 40 });
    expect(next[0]).toBe(list[0]);
    expect(patchItem(list, 4, { note: '' })).toBe(list);
    expect(patchItem(list, 99, { note: 'x' })).toBe(list);
  });
});

describe('parseThreshold', () => {
  it('accepts positive TAO amounts and empty for the default', () => {
    expect(parseThreshold('')).toEqual({ value: null });
    expect(parseThreshold(' 40 ')).toEqual({ value: 40 });
    expect(parseThreshold('τ1,250.5')).toEqual({ value: 1250.5 });
    expect(parseThreshold('τ 1 250.5')).toEqual({ value: 1250.5 });
    expect(parseThreshold('0.001')).toEqual({ value: MIN_THRESHOLD_TAO });
    expect(parseThreshold('1,000,000')).toEqual({ value: 1_000_000 });
  });
  it('rejects zero, negatives, junk and huge values', () => {
    expect(parseThreshold('0')).toHaveProperty('error');
    expect(parseThreshold('-5')).toHaveProperty('error');
    expect(parseThreshold('abc')).toHaveProperty('error');
    expect(parseThreshold('5000000')).toHaveProperty('error');
  });
  it('rejects amounts below the server minimum instead of letting the server raise them', () => {
    expect(parseThreshold('0.0001')).toEqual({ error: 'At least τ0.001.' });
  });
  it('reads plain decimals only', () => {
    for (const bad of ['0x10', '1e2', 'Infinity', '0,5', '12 5']) expect(parseThreshold(bad), bad).toHaveProperty('error');
  });
});

describe('quickAddPicks', () => {
  const subnets = [
    summary(0, { emissionShare: 0.5 }),
    summary(1, { emissionShare: 0.05, windows: { '24h': { priceChange: 0.3, volumeTao: 100 } } }),
    summary(2, { emissionShare: 0.02, windows: { '24h': { priceChange: 0.1, volumeTao: 900 } } }),
    summary(3, { emissionShare: 0.09, windows: { '24h': { priceChange: -0.1, volumeTao: 50 } } }),
    summary(4, { emissionShare: 0.07, windows: { '24h': { priceChange: 0.5, volumeTao: 10 } } }),
    summary(5, { startedAt: null, emissionShare: 0, windows: { '24h': { priceChange: 2 } } }),
  ];
  const watched = new Set([4]);

  it('picks unwatched, started alpha subnets by gain, volume or emission', () => {
    expect(quickAddPicks(subnets, watched, 'gainers').map((p) => p.netuid)).toEqual([1, 2]);
    expect(quickAddPicks(subnets, watched, 'volume').map((p) => p.netuid)).toEqual([2, 1, 3]);
    expect(quickAddPicks(subnets, watched, 'emission', 2).map((p) => p.netuid)).toEqual([3, 1]);
  });
});

describe('sortWatchItems', () => {
  const watch = [item(3), item(1), item(2), item(9)];
  const subnets = new Map([
    [1, summary(1, { marketCap: 500 })],
    [2, summary(2, { marketCap: 900 })],
    [3, summary(3, { marketCap: null })],
  ]);

  it('keeps the watchlist order by default', () => {
    expect(sortWatchItems(watch, subnets, 'watchlist')).toBe(watch);
  });

  it('sorts largest first with missing values last in watchlist order', () => {
    expect(sortWatchItems(watch, subnets, 'marketCap').map((w) => w.netuid)).toEqual([2, 1, 3, 9]);
  });
});
