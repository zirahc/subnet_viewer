import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { AppConfig } from '../../shared/types.js';
import { CONFIG_KEY, ConfigStore, FALLBACK_WATCHLIST, LIMITS, ValidationError, defaultConfig, normalizeConfig } from './configStore.js';

const ALICE = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const BOB = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty';

/** Expects normalizeConfig to reject `input` with a message containing `message`. */
function rejects(input: unknown, message: string): void {
  let error: unknown;
  try {
    normalizeConfig(input, 1);
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(ValidationError);
  expect((error as Error).message).toContain(message);
}

describe('defaultConfig', () => {
  it('seeds the watchlist and wallets from the environment', () => {
    const c = defaultConfig({ watchlist: [64, 4, 64], wallets: [{ label: 'me', address: ALICE }, { label: 'dup', address: ALICE }, { label: '', address: BOB }] }, 123);
    expect(c.watchlist).toEqual([
      { netuid: 64, note: '', largeTxTao: null },
      { netuid: 4, note: '', largeTxTao: null },
    ]);
    expect(c.wallets).toEqual([
      { address: ALICE, label: 'me', notify: true },
      { address: BOB, label: '', notify: true },
    ]);
    expect(c.updatedAt).toBe(123);
    expect(c.version).toBe(1);
  });

  it('falls back to the built-in watchlist and skips invalid wallet addresses', () => {
    const c = defaultConfig({ watchlist: [], wallets: [{ label: 'bad', address: 'not-an-address' }] });
    expect(c.watchlist.map((w) => w.netuid)).toEqual([...FALLBACK_WATCHLIST]);
    expect(c.wallets).toEqual([]);
  });

  it('has the documented alert defaults', () => {
    const { alerts } = defaultConfig({ watchlist: [], wallets: [] });
    expect(alerts).toEqual({
      largeTx: { enabled: true, scope: 'watchlist', minTao: 25, minPoolPct: 0.005, push: true },
      whaleTao: 50,
      owner: { enabled: true, scope: 'watchlist', minTao: 1, sellsOnly: false, push: true },
      wallets: { enabled: true, minTao: 0, push: true },
      priceMove: { enabled: true, scope: 'watchlist', pct: 5, window: '1h', push: false },
      liquidity: { enabled: true, scope: 'watchlist', pct: 10, push: true },
      emissionGate: { enabled: true, scope: 'watchlist', push: false },
      priceLevels: [],
      network: { enabled: true, push: false },
    });
  });

  it('returns independent copies of the defaults', () => {
    const a = defaultConfig({ watchlist: [], wallets: [] });
    a.alerts.largeTx.minTao = 1;
    expect(defaultConfig({ watchlist: [], wallets: [] }).alerts.largeTx.minTao).toBe(25);
  });
});

describe('normalizeConfig', () => {
  it('fills every absent field with its default', () => {
    const c = normalizeConfig({}, 42);
    const d = defaultConfig({ watchlist: [], wallets: [] });
    expect(c).toEqual({ version: 1, watchlist: [], wallets: [], alerts: d.alerts, updatedAt: 42 });
  });

  it('accepts a full config and keeps it unchanged', () => {
    const input: AppConfig = {
      version: 1,
      watchlist: [{ netuid: 64, note: 'core bag', largeTxTao: 100 }],
      wallets: [{ address: ALICE, label: 'fund', notify: false }],
      alerts: {
        largeTx: { enabled: false, scope: 'all', minTao: 10, minPoolPct: 0, push: false },
        whaleTao: 500,
        owner: { enabled: true, scope: 'all', minTao: 0, sellsOnly: true, push: false },
        wallets: { enabled: false, minTao: 3, push: false },
        priceMove: { enabled: true, scope: 'all', pct: 12.5, window: '24h', push: true },
        liquidity: { enabled: false, scope: 'all', pct: 25, push: false },
        emissionGate: { enabled: false, scope: 'all', push: true },
        priceLevels: [{ id: 'lvl-1', netuid: 64, direction: 'below', price: 0.05, once: true, enabled: true }],
        network: { enabled: false, push: true },
      },
      updatedAt: 1,
    };
    expect(normalizeConfig(input, 99)).toEqual({ ...input, updatedAt: 99 });
  });

  it('drops unknown keys', () => {
    const c = normalizeConfig({ extra: 1, watchlist: [{ netuid: 1, color: 'red' }], alerts: { foo: true, largeTx: { bar: 2 } } }, 1);
    expect(c).not.toHaveProperty('extra');
    expect(c.watchlist[0]).toEqual({ netuid: 1, note: '', largeTxTao: null });
    expect(c.alerts).not.toHaveProperty('foo');
    expect(c.alerts.largeTx).not.toHaveProperty('bar');
  });

  it('clamps numbers into range', () => {
    const c = normalizeConfig(
      {
        watchlist: [
          { netuid: 1, largeTxTao: 0 },
          { netuid: 2, largeTxTao: 1e12 },
        ],
        alerts: {
          largeTx: { minTao: -5, minPoolPct: 3 },
          whaleTao: 1e15,
          priceMove: { pct: 0 },
          liquidity: { pct: 500 },
          wallets: { minTao: -1 },
        },
      },
      1,
    );
    expect(c.watchlist.map((w) => w.largeTxTao)).toEqual([LIMITS.minOverrideTao, LIMITS.maxTao]);
    expect(c.alerts.largeTx.minTao).toBe(0);
    expect(c.alerts.largeTx.minPoolPct).toBe(1);
    expect(c.alerts.whaleTao).toBe(LIMITS.maxTao);
    expect(c.alerts.priceMove.pct).toBe(0.1);
    expect(c.alerts.liquidity.pct).toBe(100);
    expect(c.alerts.wallets.minTao).toBe(0);
  });

  it('de-duplicates the watchlist and wallets, first entry wins', () => {
    const c = normalizeConfig(
      {
        watchlist: [{ netuid: 8, note: 'first' }, { netuid: 8, note: 'second' }, { netuid: 3 }],
        wallets: [
          { address: ALICE, label: 'a' },
          { address: ` ${ALICE} `, label: 'b' },
        ],
      },
      1,
    );
    expect(c.watchlist.map((w) => [w.netuid, w.note])).toEqual([
      [8, 'first'],
      [3, ''],
    ]);
    expect(c.wallets).toEqual([{ address: ALICE, label: 'a', notify: true }]);
  });

  it('cleans and caps text', () => {
    const c = normalizeConfig({ watchlist: [{ netuid: 1, note: `  hi\u0007there${'x'.repeat(400)}` }], wallets: [{ address: ALICE, label: 'l'.repeat(100) }] }, 1);
    expect(c.watchlist[0].note.startsWith('hi there')).toBe(true);
    expect(c.watchlist[0].note).toHaveLength(LIMITS.noteChars);
    expect(c.wallets[0].label).toHaveLength(LIMITS.labelChars);
  });

  it('treats a null note or override as empty', () => {
    expect(normalizeConfig({ watchlist: [{ netuid: 1, note: null, largeTxTao: null }] }, 1).watchlist[0]).toEqual({ netuid: 1, note: '', largeTxTao: null });
  });

  it('rejects input that is not a config object', () => {
    rejects(null, 'config must be a JSON object');
    rejects([], 'config must be a JSON object');
    rejects('x', 'config must be a JSON object');
    rejects({ version: 2 }, 'version 2 is not supported');
  });

  it('names the offending field', () => {
    rejects({ watchlist: {} }, 'watchlist must be an array');
    rejects({ watchlist: [5] }, 'watchlist[0] must be an object');
    rejects({ watchlist: [{ netuid: 70_000 }] }, 'watchlist[0].netuid must be an integer from 0 to 65535');
    rejects({ watchlist: [{ netuid: 1.5 }] }, 'watchlist[0].netuid must be an integer');
    rejects({ watchlist: [{ netuid: 1, largeTxTao: '10' }] }, 'watchlist[0].largeTxTao must be a finite number');
    rejects({ watchlist: [{ netuid: 1, note: 5 }] }, 'watchlist[0].note must be a string');
    rejects({ wallets: [{ address: ALICE }, { address: '5Fake' }] }, 'wallets[1].address "5Fake" is not a valid SS58 address');
    rejects({ wallets: [{ label: 'x' }] }, 'wallets[0].address must be a string');
    rejects({ wallets: [{ address: ALICE, notify: 'yes' }] }, 'wallets[0].notify must be true or false');
    rejects({ alerts: [] }, 'alerts must be an object');
    rejects({ alerts: { largeTx: 5 } }, 'alerts.largeTx must be an object');
    rejects({ alerts: { largeTx: { enabled: 1 } } }, 'alerts.largeTx.enabled must be true or false');
    rejects({ alerts: { owner: { scope: 'mine' } } }, 'alerts.owner.scope must be one of "watchlist", "all"');
    rejects({ alerts: { priceMove: { window: '7d' } } }, 'alerts.priceMove.window must be one of "1h", "24h"');
    rejects({ alerts: { whaleTao: '50' } }, 'alerts.whaleTao must be a finite number');
  });

  it('rejects oversized lists', () => {
    const watchlist = Array.from({ length: LIMITS.watchlist + 1 }, (_, i) => ({ netuid: i }));
    rejects({ watchlist }, `watchlist has ${LIMITS.watchlist + 1} entries; at most ${LIMITS.watchlist} are allowed`);
    const priceLevels = Array.from({ length: LIMITS.priceLevels + 1 }, () => ({ netuid: 1, direction: 'above', price: 1 }));
    rejects({ alerts: { priceLevels } }, 'alerts.priceLevels has');
  });

  describe('price levels', () => {
    const level = (extra: Record<string, unknown>): unknown => ({ alerts: { priceLevels: [{ netuid: 64, direction: 'above', price: 0.1, ...extra }] } });

    it('defaults once and enabled and generates missing ids', () => {
      const [l] = normalizeConfig(level({}), 1).alerts.priceLevels;
      expect(l).toMatchObject({ netuid: 64, direction: 'above', price: 0.1, once: false, enabled: true });
      expect(l.id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('makes duplicate ids unique', () => {
      const c = normalizeConfig(
        {
          alerts: {
            priceLevels: [
              { id: 'a', netuid: 1, direction: 'above', price: 1 },
              { id: 'a', netuid: 2, direction: 'below', price: 2 },
            ],
          },
        },
        1,
      );
      const [first, second] = c.alerts.priceLevels;
      expect(first.id).toBe('a');
      expect(second.id).not.toBe('a');
    });

    it('validates direction, price and id', () => {
      rejects(level({ direction: undefined }), 'alerts.priceLevels[0].direction is required');
      rejects(level({ direction: 'up' }), 'alerts.priceLevels[0].direction must be one of "above", "below"');
      rejects(level({ price: 0 }), 'alerts.priceLevels[0].price must be greater than 0');
      rejects(level({ price: 2e6 }), 'alerts.priceLevels[0].price must be greater than 0 and at most 1000000');
      rejects(level({ price: '1' }), 'alerts.priceLevels[0].price must be a finite number');
      rejects(level({ id: 'has space' }), 'alerts.priceLevels[0].id must be 1-64 letters');
      rejects(level({ netuid: -1 }), 'alerts.priceLevels[0].netuid must be an integer from 0 to 65535');
    });
  });
});

class FakeSettings {
  readonly values = new Map<string, unknown>();
  writes = 0;

  getSetting(key: string): unknown {
    return this.values.has(key) ? structuredClone(this.values.get(key)) : null;
  }

  setSetting(key: string, value: unknown): void {
    this.writes++;
    this.values.set(key, structuredClone(value));
  }
}

function fakeBus(): { emit: Mock<(...args: unknown[]) => void> } {
  return { emit: vi.fn<(...args: unknown[]) => void>() };
}

const env = { defaultWatchlist: [1, 2], defaultWallets: [{ label: 'seed', address: BOB }] };

describe('ConfigStore', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('seeds and persists the defaults on an empty database', () => {
    const db = new FakeSettings();
    const store = new ConfigStore(db, fakeBus(), env);
    expect(store.get().watchlist.map((w) => w.netuid)).toEqual([1, 2]);
    expect(store.get().wallets).toEqual([{ address: BOB, label: 'seed', notify: true }]);
    expect(db.getSetting(CONFIG_KEY)).toEqual(store.get());
  });

  it('loads and normalizes a stored config', () => {
    const db = new FakeSettings();
    db.values.set(CONFIG_KEY, { version: 1, watchlist: [{ netuid: 9 }], wallets: [], alerts: { whaleTao: 70 }, updatedAt: 555 });
    const store = new ConfigStore(db, fakeBus(), env);
    expect(store.get().watchlist).toEqual([{ netuid: 9, note: '', largeTxTao: null }]);
    expect(store.get().alerts.whaleTao).toBe(70);
    expect(store.get().updatedAt).toBe(555);
    expect(db.writes).toBe(0);
  });

  it('falls back to the defaults without overwriting an invalid stored config', () => {
    const db = new FakeSettings();
    const broken = { watchlist: 'oops' };
    db.values.set(CONFIG_KEY, broken);
    const store = new ConfigStore(db, fakeBus(), env);
    expect(store.get().watchlist.map((w) => w.netuid)).toEqual([1, 2]);
    expect(db.writes).toBe(0);
    expect(db.getSetting(CONFIG_KEY)).toEqual(broken);
  });

  it('replaces, persists, broadcasts and freezes the config', () => {
    const db = new FakeSettings();
    const bus = fakeBus();
    const store = new ConfigStore(db, bus, env);
    const next = store.replace({ ...store.get(), watchlist: [{ netuid: 64 }] });
    expect(next.watchlist).toEqual([{ netuid: 64, note: '', largeTxTao: null }]);
    expect(store.get()).toBe(next);
    expect(db.getSetting(CONFIG_KEY)).toEqual(next);
    expect(bus.emit).toHaveBeenCalledWith('config', next);
    expect(Object.isFrozen(next)).toBe(true);
    expect(Object.isFrozen(next.alerts.largeTx)).toBe(true);
    expect(Object.isFrozen(next.watchlist[0])).toBe(true);
  });

  it('keeps updatedAt strictly increasing even when the clock does not move', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const store = new ConfigStore(new FakeSettings(), fakeBus(), env);
    const first = store.get().updatedAt;
    const a = store.replace(store.get());
    const b = store.replace(store.get());
    expect(a.updatedAt).toBeGreaterThan(first);
    expect(b.updatedAt).toBe(a.updatedAt + 1);
  });

  it('leaves everything unchanged when the new config is invalid', () => {
    const db = new FakeSettings();
    const bus = fakeBus();
    const store = new ConfigStore(db, bus, env);
    const before = store.get();
    const writes = db.writes;
    expect(() => store.replace({ watchlist: [{ netuid: 'x' }] })).toThrow(ValidationError);
    expect(store.get()).toBe(before);
    expect(db.writes).toBe(writes);
    expect(bus.emit).not.toHaveBeenCalled();
  });
});
