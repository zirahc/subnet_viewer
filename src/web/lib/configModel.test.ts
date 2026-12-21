import { describe, expect, it } from 'vitest';
import type { AppConfig, ConfigLimits, TrackedWallet, WatchItem } from '../../shared/types';
import { configExtras, countsText, hasExtras, isAppConfig, limitMessage, limitProblem, mergeExtras, overLimit, parseStoredConfig, roomLeft } from './configModel';

function config(watch: number[] = [64], wallets: string[] = []): AppConfig {
  return {
    version: 1,
    watchlist: watch.map((netuid) => ({ netuid, note: '', largeTxTao: null })),
    wallets: wallets.map((address) => ({ address, label: '', notify: true })),
    alerts: {
      largeTx: { enabled: true, scope: 'watchlist', minTao: 25, minPoolPct: 0.005, push: true },
      whaleTao: 50,
      owner: { enabled: true, scope: 'watchlist', minTao: 1, sellsOnly: false, push: true },
      wallets: { enabled: true, minTao: 0, push: true },
      priceMove: { enabled: true, scope: 'watchlist', pct: 5, window: '1h', push: false },
      liquidity: { enabled: true, scope: 'watchlist', pct: 10, push: true },
      emissionGate: { enabled: true, scope: 'watchlist', push: false },
      priceLevels: [],
      network: { enabled: true, push: false },
    },
    updatedAt: 1,
  };
}

const LIMITS: ConfigLimits = { watchlist: 3, wallets: 2, priceLevels: 1, notes: 2 };
const nets = (items: readonly WatchItem[]): number[] => items.map((w) => w.netuid);
const addrs = (items: readonly TrackedWallet[]): string[] => items.map((w) => w.address);

describe('isAppConfig', () => {
  it('accepts a complete config, with extra fields', () => {
    expect(isAppConfig(config([1, 2], ['5A']))).toBe(true);
    expect(isAppConfig({ ...config(), extra: true })).toBe(true);
    const level = { id: 'a', netuid: 1, direction: 'below', price: 0.1, once: true, enabled: false };
    expect(isAppConfig({ ...config(), alerts: { ...config().alerts, priceLevels: [level] } })).toBe(true);
  });

  it('rejects wrong versions, missing sections and wrongly typed fields', () => {
    const c = config();
    expect(isAppConfig(null)).toBe(false);
    expect(isAppConfig([])).toBe(false);
    expect(isAppConfig({ ...c, version: 2 })).toBe(false);
    expect(isAppConfig({ ...c, updatedAt: '1' })).toBe(false);
    expect(isAppConfig({ ...c, watchlist: [{ netuid: '64', note: '', largeTxTao: null }] })).toBe(false);
    expect(isAppConfig({ ...c, watchlist: [{ netuid: 70_000, note: '', largeTxTao: null }] })).toBe(false);
    expect(isAppConfig({ ...c, wallets: [{ address: '', label: '', notify: true }] })).toBe(false);
    expect(isAppConfig({ ...c, alerts: { ...c.alerts, owner: undefined } })).toBe(false);
    expect(isAppConfig({ ...c, alerts: { ...c.alerts, priceMove: { ...c.alerts.priceMove, window: '7d' } } })).toBe(false);
    expect(isAppConfig({ ...c, alerts: { ...c.alerts, largeTx: { ...c.alerts.largeTx, scope: 'some' } } })).toBe(false);
    expect(isAppConfig({ ...c, alerts: { ...c.alerts, priceLevels: [{ id: 'a' }] } })).toBe(false);
  });

  it('parses stored JSON, returning null for anything unusable', () => {
    expect(parseStoredConfig(null)).toBeNull();
    expect(parseStoredConfig('{oops')).toBeNull();
    expect(parseStoredConfig('{"version":1}')).toBeNull();
    expect(parseStoredConfig(JSON.stringify(config([4])))?.watchlist[0].netuid).toBe(4);
  });
});

describe('limits', () => {
  it('refuses only edits that grow a list past its limit', () => {
    const three = config([1, 2, 3]);
    expect(limitProblem(config([1, 2]), three, LIMITS)).toBeNull();
    expect(limitProblem(three, config([1, 2, 3, 4]), LIMITS)).toEqual({
      kind: 'watchlist',
      title: 'Watchlist is full',
      body: 'The watchlist holds up to 3 subnets. Remove one to add another.',
    });
    // Shrinking or editing a list that is already over the limit is allowed.
    expect(limitProblem(config([1, 2, 3, 4, 5]), config([1, 2, 3, 4]), LIMITS)).toBeNull();
    expect(limitProblem(config([1, 2, 3, 4]), config([4, 3, 2, 1]), LIMITS)).toBeNull();
    expect(limitProblem(three, config([1, 2, 3, 4]), null)).toBeNull();
    expect(limitProblem(config([], ['a', 'b']), config([], ['a', 'b', 'c']), LIMITS)?.kind).toBe('wallets');
  });

  it('says how much room is left', () => {
    expect(limitMessage('watchlist', 64, 62).body).toBe('The watchlist holds up to 64 subnets, so 2 more fit.');
    expect(limitMessage('wallets', 50, 49).body).toBe('You can track up to 50 wallets, so 1 more fits.');
    expect(limitMessage('priceLevels', 50, 50)).toEqual({
      kind: 'priceLevels',
      title: 'Price levels are full',
      body: 'You can have up to 50 price levels. Delete one to add another.',
    });
    expect(roomLeft(config([1]), LIMITS, 'watchlist')).toBe(2);
    expect(roomLeft(config([1, 2, 3, 4]), LIMITS, 'watchlist')).toBe(0);
    expect(roomLeft(config([1]), null, 'watchlist')).toBe(Infinity);
  });

  it('checks a whole config', () => {
    expect(overLimit(config([1, 2, 3]), LIMITS)).toBeNull();
    expect(overLimit(config([], ['a', 'b', 'c']), LIMITS)?.body).toBe('It has 3 wallets. You can track up to 2.');
  });
});

describe('guest config into an account', () => {
  it('lists what the account lacks, in guest order, once each', () => {
    const account = config([64, 4], ['5A']);
    const guest = config([1, 64, 8, 1], ['5B', '5A', '5B']);
    const extras = configExtras(account, guest);
    expect(nets(extras.subnets)).toEqual([1, 8]);
    expect(addrs(extras.wallets)).toEqual(['5B']);
    expect(hasExtras(extras)).toBe(true);
    expect(hasExtras(configExtras(guest, account))).toBe(true);
    expect(hasExtras(configExtras(account, config([4], ['5A'])))).toBe(false);
  });

  it('merges by union with the account order first, keeping notes and labels', () => {
    const account = config([64], ['5A']);
    const guest = config([1, 64]);
    guest.watchlist[0] = { netuid: 1, note: 'mine', largeTxTao: 10 };
    guest.wallets = [{ address: '5B', label: 'Fund', notify: false }];
    const r = mergeExtras(account, configExtras(account, guest), null);
    expect(nets(r.config.watchlist)).toEqual([64, 1]);
    expect(r.config.watchlist[1]).toEqual({ netuid: 1, note: 'mine', largeTxTao: 10 });
    expect(r.config.wallets).toEqual([{ address: '5A', label: '', notify: true }, { address: '5B', label: 'Fund', notify: false }]);
    expect(r.added).toEqual({ subnets: 1, wallets: 1, notes: 0 });
    expect(r.skipped).toEqual({ subnets: 0, wallets: 0, notes: 0 });
  });

  it('fills lists only up to their limits and skips what the account gained meanwhile', () => {
    const extras = configExtras(config([64]), config([1, 2, 3, 4], ['5A', '5B', '5C']));
    const now = config([64, 2], ['5Z']);
    const r = mergeExtras(now, extras, LIMITS);
    expect(nets(r.config.watchlist)).toEqual([64, 2, 1]);
    expect(addrs(r.config.wallets)).toEqual(['5Z', '5A']);
    expect(r.added).toEqual({ subnets: 1, wallets: 1, notes: 0 });
    expect(r.skipped).toEqual({ subnets: 2, wallets: 2, notes: 0 });
    const full = config([1, 2, 3]);
    expect(mergeExtras(full, configExtras(full, config([9])), LIMITS).config).toBe(full);
  });

  it('counts in words', () => {
    expect(countsText(3, 1)).toBe('3 subnets and 1 wallet');
    expect(countsText(1, 0)).toBe('1 subnet');
    expect(countsText(0, 2)).toBe('2 wallets');
    expect(countsText(0, 0)).toBe('');
  });
});
