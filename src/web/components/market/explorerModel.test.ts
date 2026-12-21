import { describe, expect, it } from 'vitest';
import { buildRow, DEFAULT_FILTER, matchesQuery, nextSort, parseFilter, parseSort, passesFilter, searchSubnets, sortRows } from './explorerModel';
import { summary } from './fixtures';

const rows = [
  buildRow(summary(1, { name: 'Apex', marketCap: 300, windows: { '24h': { priceChange: 0.1 } } }), null, false),
  buildRow(summary(2, { name: 'beta', marketCap: null, windows: { '24h': { priceChange: -0.2 } } }), null, true),
  buildRow(summary(3, { name: 'Cortex', marketCap: 300, windows: { '24h': { priceChange: null } } }), null, false),
  buildRow(summary(4, { name: 'delta', marketCap: 900 }), null, false),
  buildRow(summary(0, { name: '', price: 1, emaPrice: 1, marketCap: null, emissionShare: 0 }), null, false),
];

const order = (key: Parameters<typeof sortRows>[1]): number[] => sortRows(rows, key).map((r) => r.netuid);

describe('sortRows', () => {
  it('sorts numbers both ways with missing values last and ties by netuid', () => {
    expect(order({ key: 'marketCap', dir: 'desc' })).toEqual([4, 1, 3, 0, 2]);
    expect(order({ key: 'marketCap', dir: 'asc' })).toEqual([1, 3, 4, 0, 2]);
    expect(order({ key: 'change24h', dir: 'desc' })).toEqual([1, 2, 0, 3, 4]);
  });

  it('treats root market values as missing', () => {
    // Root's price of 1 would otherwise top every alpha price.
    expect(order({ key: 'price', dir: 'desc' })[4]).toBe(0);
  });

  it('sorts names case-insensitively and netuids numerically', () => {
    expect(order({ key: 'name', dir: 'asc' })).toEqual([1, 2, 3, 4, 0]);
    expect(order({ key: 'netuid', dir: 'desc' })).toEqual([4, 3, 2, 1, 0]);
  });
});

describe('sort state', () => {
  it('flips the same column and starts others in their natural direction', () => {
    expect(nextSort({ key: 'price', dir: 'desc' }, 'price')).toEqual({ key: 'price', dir: 'asc' });
    expect(nextSort({ key: 'price', dir: 'asc' }, 'name')).toEqual({ key: 'name', dir: 'asc' });
    expect(nextSort({ key: 'name', dir: 'asc' }, 'momentum')).toEqual({ key: 'momentum', dir: 'desc' });
  });
  it('validates stored state', () => {
    expect(parseSort({ key: 'stakerApr', dir: 'asc' })).toEqual({ key: 'stakerApr', dir: 'asc' });
    expect(parseSort({ key: 'bogus', dir: 'asc' })).toBeUndefined();
    expect(parseSort('x')).toBeUndefined();
    expect(parseFilter({ query: 'ch', hideRoot: false })).toEqual({ ...DEFAULT_FILTER, query: 'ch', hideRoot: false });
    expect(parseFilter(null)).toBeUndefined();
  });
});

describe('filters', () => {
  const s = summary(64, { name: 'Chutes', symbol: 'ש' });

  it('matches numbers exactly and text anywhere in name or symbol', () => {
    expect(matchesQuery(s, '64')).toBe(true);
    expect(matchesQuery(s, 'SN64')).toBe(true);
    expect(matchesQuery(s, '#64')).toBe(true);
    expect(matchesQuery(s, '6')).toBe(false);
    expect(matchesQuery(s, 'chu')).toBe(true);
    expect(matchesQuery(s, 'ש')).toBe(true);
    expect(matchesQuery(s, '')).toBe(true);
  });

  it('applies root, started and watched filters', () => {
    const root = summary(0);
    const fresh = summary(7, { startedAt: null });
    const watched = (n: number): boolean => n === 64;
    expect(passesFilter(root, DEFAULT_FILTER, watched)).toBe(false);
    expect(passesFilter(root, { ...DEFAULT_FILTER, hideRoot: false }, watched)).toBe(true);
    expect(passesFilter(fresh, { ...DEFAULT_FILTER, startedOnly: true }, watched)).toBe(false);
    expect(passesFilter(s, { ...DEFAULT_FILTER, watchedOnly: true }, watched)).toBe(true);
    expect(passesFilter(fresh, { ...DEFAULT_FILTER, watchedOnly: true }, watched)).toBe(false);
  });
});

describe('searchSubnets', () => {
  const list = [
    summary(5, { name: 'Open Kaito', marketCap: 100 }),
    summary(8, { name: 'Proprietary Trading Network', symbol: 'τaos', marketCap: 50 }),
    summary(9, { name: 'Kaitoshi', marketCap: 10 }),
    summary(11, { name: 'Dippy', marketCap: 900, identity: { subnetName: 'Dippy Roleplay', githubRepo: '', subnetContact: '', subnetUrl: '', discord: '', description: '', logoUrl: '', additional: '' } }),
    summary(12, { name: 'Mykaito', marketCap: 5000 }),
  ];
  const ids = (q: string): number[] => searchSubnets(list, q).map((s) => s.netuid);

  it('ranks prefix matches before word-start and substring matches', () => {
    expect(ids('kaito')).toEqual([9, 5, 12]);
    expect(ids('trad')).toEqual([8]);
    expect(ids('roleplay')).toEqual([11]);
  });

  it('matches symbols exactly, ignores case and blank queries', () => {
    expect(ids('ΤAOS')).toEqual([8]);
    expect(ids('  ')).toEqual([]);
  });

  it('limits the result', () => {
    expect(searchSubnets(list, 'i', 2)).toHaveLength(2);
  });
});
