import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { AppConfig } from '../../shared/types.js';
import type { StoredUserConfig } from '../db.js';
import { CONFIG_LIMITS, ConfigStore, FALLBACK_WATCHLIST, LIMITS, ValidationError, cleanNoteText, defaultConfig, normalizeConfig } from './configStore.js';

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
    expect(c).toEqual({ version: 1, watchlist: [], wallets: [], alerts: d.alerts, notes: [], updatedAt: 42 });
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
    expect(normalizeConfig(input, 99)).toEqual({ ...input, notes: [], updatedAt: 99 });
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

/** user_configs in memory. */
class FakeConfigDb {
  readonly rows = new Map<number, { config: unknown; updatedAt: number }>();
  writes = 0;

  listUserConfigs(): StoredUserConfig[] {
    return [...this.rows].map(([userId, r]) => ({ userId, config: structuredClone(r.config), updatedAt: r.updatedAt }));
  }

  setUserConfig(userId: number, config: unknown, updatedAt: number): void {
    this.writes++;
    this.rows.set(userId, { config: structuredClone(config), updatedAt });
  }

  deleteUserConfig(userId: number): void {
    this.writes++;
    this.rows.delete(userId);
  }
}

function fakeBus(): { emit: Mock<(...args: unknown[]) => void> } {
  return { emit: vi.fn<(...args: unknown[]) => void>() };
}

const env = { defaultWatchlist: [1, 2], defaultWallets: [{ label: 'seed', address: BOB }] };

describe('notes', () => {
  it('keeps line breaks, drops control characters, trims and caps the text', () => {
    expect(cleanNoteText('  a\r\nb\rc\td\u0007  ')).toBe('a\nb\nc d');
    expect(Array.from(cleanNoteText('😀'.repeat(1_200)))).toHaveLength(1_000);
  });

  it('validates notes, drops empty ones and makes ids unique', () => {
    const c = normalizeConfig(
      {
        notes: [
          { id: 'a1', netuid: 64, text: ' first\n', createdAt: 10, updatedAt: 5 },
          { id: 'a1', netuid: 3, text: 'dup id', createdAt: 20 },
          { netuid: 3, text: '   ', createdAt: 30 },
          { netuid: 4, text: 'no times' },
          { id: 'g1', netuid: null, text: 'general', createdAt: 40 },
        ],
      },
      99,
    );
    const notes = c.notes ?? [];
    expect(notes.map((n) => [n.netuid, n.text])).toEqual([
      [64, 'first'],
      [3, 'dup id'],
      [4, 'no times'],
      [null, 'general'],
    ]);
    expect(notes[0]).toMatchObject({ id: 'a1', createdAt: 10, updatedAt: 10 });
    expect(notes[1].id).not.toBe('a1');
    expect(notes[2]).toMatchObject({ createdAt: 99, updatedAt: 99 });
    expect(normalizeConfig({}, 1).notes).toEqual([]);
    rejects({ notes: [{ netuid: 70_000, text: 'x' }] }, 'notes[0].netuid');
    rejects({ notes: [{ netuid: '1', text: 'x' }] }, 'notes[0].netuid');
    rejects({ notes: [{ text: 'no subnet given' }] }, 'notes[0].netuid must be an integer from 0 to 65535, or null for a general note');
    rejects({ notes: [{ netuid: 1, text: 5 }] }, 'notes[0].text must be a string');
    rejects({ notes: [{ id: 'bad id!', netuid: 1, text: 'x' }] }, 'notes[0].id');
    rejects({ notes: Array.from({ length: LIMITS.notes + 1 }, () => ({ netuid: 1, text: 'x' })) }, `at most ${LIMITS.notes}`);
  });

  it('a saved config without notes keeps the stored ones', () => {
    const store = new ConfigStore(new FakeConfigDb(), fakeBus(), env);
    store.create(1, { notes: [{ id: 'n1', netuid: 8, text: 'keep me', createdAt: 1, updatedAt: 1 }] });
    const { notes: _drop, ...withoutNotes } = store.get(1);
    expect(store.replace(1, { ...withoutNotes, watchlist: [{ netuid: 9 }] }).notes?.map((n) => n.text)).toEqual(['keep me']);
    expect(store.replace(1, { ...store.get(1), notes: [] }).notes).toEqual([]);
  });
});

describe('ConfigStore', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('publishes the per-account list caps', () => {
    expect(CONFIG_LIMITS).toEqual({ watchlist: 64, wallets: 50, priceLevels: 50, notes: 200 });
    expect(Object.isFrozen(CONFIG_LIMITS)).toBe(true);
  });

  it('serves the env-seeded defaults to guests and to users without a stored config', () => {
    const db = new FakeConfigDb();
    const store = new ConfigStore(db, fakeBus(), env);
    const guest = store.guestDefault();
    expect(guest.watchlist.map((w) => w.netuid)).toEqual([1, 2]);
    expect(guest.wallets).toEqual([{ address: BOB, label: 'seed', notify: true }]);
    expect(Object.isFrozen(guest)).toBe(true);
    expect(store.get(7)).toBe(guest);
    expect(store.has(7)).toBe(false);
    expect(store.size).toBe(0);
    expect(db.writes).toBe(0);
  });

  it('loads and normalizes every stored config', () => {
    const db = new FakeConfigDb();
    db.rows.set(1, { config: { version: 1, watchlist: [{ netuid: 9 }], wallets: [], alerts: { whaleTao: 70 }, updatedAt: 555 }, updatedAt: 555 });
    db.rows.set(2, { config: { watchlist: [{ netuid: 4 }] }, updatedAt: 777 });
    const store = new ConfigStore(db, fakeBus(), env);
    expect(store.get(1).watchlist).toEqual([{ netuid: 9, note: '', largeTxTao: null }]);
    expect(store.get(1).alerts.whaleTao).toBe(70);
    expect(store.get(1).updatedAt).toBe(555);
    // without its own updatedAt the row's is used
    expect(store.get(2).updatedAt).toBe(777);
    expect([...store.entries()].map(([id]) => id)).toEqual([1, 2]);
    expect(db.writes).toBe(0);
  });

  it('falls back to the defaults without overwriting an invalid stored config', () => {
    const db = new FakeConfigDb();
    const broken = { watchlist: 'oops' };
    db.rows.set(3, { config: broken, updatedAt: 1 });
    db.rows.set(4, { config: null, updatedAt: 1 });
    const store = new ConfigStore(db, fakeBus(), env);
    expect(store.get(3).watchlist.map((w) => w.netuid)).toEqual([1, 2]);
    expect(store.get(4).watchlist.map((w) => w.netuid)).toEqual([1, 2]);
    expect(store.has(3)).toBe(true);
    expect(db.writes).toBe(0);
    expect(db.rows.get(3)?.config).toEqual(broken);
  });

  it('creates an account config from the defaults or an imported guest config, without broadcasting', () => {
    const db = new FakeConfigDb();
    const bus = fakeBus();
    const store = new ConfigStore(db, bus, env);
    const plain = store.create(1);
    expect(plain.watchlist.map((w) => w.netuid)).toEqual([1, 2]);
    const imported = store.create(2, { watchlist: [{ netuid: 64, note: ' mine ' }] });
    expect(imported.watchlist).toEqual([{ netuid: 64, note: 'mine', largeTxTao: null }]);
    expect(store.get(2)).toBe(imported);
    expect(db.rows.get(2)?.config).toEqual(imported);
    expect(Object.isFrozen(imported.watchlist[0])).toBe(true);
    expect(() => store.create(3, { watchlist: [{ netuid: -1 }] })).toThrow(ValidationError);
    expect(store.has(3)).toBe(false);
    expect(bus.emit).not.toHaveBeenCalled();
  });

  it('replaces, persists, broadcasts and freezes one user\'s config only', () => {
    const db = new FakeConfigDb();
    const bus = fakeBus();
    const store = new ConfigStore(db, bus, env);
    store.create(1);
    const other = store.create(2);
    const next = store.replace(1, { ...store.get(1), watchlist: [{ netuid: 64 }] });
    expect(next.watchlist).toEqual([{ netuid: 64, note: '', largeTxTao: null }]);
    expect(store.get(1)).toBe(next);
    expect(store.get(2)).toBe(other);
    expect(db.rows.get(1)?.config).toEqual(next);
    expect(db.rows.get(1)?.updatedAt).toBe(next.updatedAt);
    expect(bus.emit).toHaveBeenCalledExactlyOnceWith('config', { userId: 1, config: next });
    expect(Object.isFrozen(next)).toBe(true);
    expect(Object.isFrozen(next.alerts.largeTx)).toBe(true);
    expect(Object.isFrozen(next.watchlist[0])).toBe(true);
  });

  it('keeps updatedAt strictly increasing even when the clock does not move', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const store = new ConfigStore(new FakeConfigDb(), fakeBus(), env);
    const first = store.create(5).updatedAt;
    const a = store.replace(5, store.get(5));
    const b = store.replace(5, store.get(5));
    expect(a.updatedAt).toBeGreaterThan(first);
    expect(b.updatedAt).toBe(a.updatedAt + 1);
  });

  it('leaves everything unchanged when the new config is invalid', () => {
    const db = new FakeConfigDb();
    const bus = fakeBus();
    const store = new ConfigStore(db, bus, env);
    const before = store.create(1);
    const writes = db.writes;
    expect(() => store.replace(1, { watchlist: [{ netuid: 'x' }] })).toThrow(ValidationError);
    expect(() => store.validate({ watchlist: [{ netuid: 'x' }] })).toThrow(ValidationError);
    expect(store.validate({}).watchlist).toEqual([]);
    expect(store.get(1)).toBe(before);
    expect(db.writes).toBe(writes);
    expect(bus.emit).not.toHaveBeenCalled();
  });

  it('forgets a deleted account', () => {
    const db = new FakeConfigDb();
    const store = new ConfigStore(db, fakeBus(), env);
    store.create(1, { watchlist: [{ netuid: 64 }] });
    store.delete(1);
    expect(store.has(1)).toBe(false);
    expect(store.get(1)).toBe(store.guestDefault());
    expect(db.rows.has(1)).toBe(false);
  });

  it('round-trips through the real database', async () => {
    const { Db } = await import('../db.js');
    const db = new Db(':memory:');
    try {
      const id = db.insertUser({ username: 'a', usernameKey: 'a', passHash: 'h', createdAt: 1 });
      const store = new ConfigStore(db, fakeBus(), env);
      const saved = store.replace(id, { watchlist: [{ netuid: 33 }], alerts: { priceLevels: [{ id: 'x', netuid: 33, direction: 'below', price: 0.5 }] } });
      const reloaded = new ConfigStore(db, fakeBus(), env);
      expect(reloaded.get(id)).toEqual(saved);
    } finally {
      db.close();
    }
  });
});
