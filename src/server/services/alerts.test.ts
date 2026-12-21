import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { AlertRecord, AppConfig, NetworkInfo, SubnetSummary, TxRecord } from '../../shared/types.js';
import { Bus, type BusEvents } from '../bus.js';
import type { ChainNotice } from '../chain/parseBlock.js';
import type { MarketSnapshot } from '../chain/snapshot.js';
import type { CandleRow, NewAlert, StoredUserConfig } from '../db.js';
import type { Destination, Notifier } from './notifier.js';
import { ALERTS_PER_USER, ALERT_RETENTION_MS, ALERT_STATE_KEY, AlertEngine, PUSH_PER_MINUTE, RESTORE_DEDUPE_MS } from './alerts.js';
import { ConfigStore } from './configStore.js';

const OWNER = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const TRADER = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty';
const MIN = 60_000;
const HOUR = 60 * MIN;

/** The alerts, settings and user configs tables in memory. */
class FakeDb {
  readonly settings = new Map<string, unknown>();
  readonly alerts: Array<AlertRecord & { userId: number }> = [];
  readonly configs = new Map<number, { config: unknown; updatedAt: number }>();
  readonly prunes: Array<[number, number]> = [];
  /** Time of the newest indexed transaction (newestTxTs). */
  newestTx: number | null = null;

  insertAlert(userId: number, a: NewAlert): AlertRecord {
    const record: AlertRecord = { ...a, id: this.alerts.length + 1, read: false };
    this.alerts.push({ ...record, userId });
    return record;
  }

  pruneAlerts(beforeTs: number, maxPerUser: number): number {
    this.prunes.push([beforeTs, maxPerUser]);
    return 0;
  }

  getSetting(key: string): unknown {
    return this.settings.has(key) ? structuredClone(this.settings.get(key)) : null;
  }

  setSetting(key: string, value: unknown): void {
    this.settings.set(key, structuredClone(value));
  }

  candlesAtOrBefore(): Map<number, CandleRow> {
    return new Map();
  }

  recentTxAlerts(sinceTs: number): Array<{ userId: number; txId: string; kind: AlertRecord['kind'] }> {
    return this.alerts.filter((a) => a.ts > sinceTs && a.txId !== null).map((a) => ({ userId: a.userId, txId: a.txId ?? '', kind: a.kind }));
  }

  newestTxTs(): number | null {
    return this.newestTx;
  }

  listUserConfigs(): StoredUserConfig[] {
    return [...this.configs].map(([userId, r]) => ({ userId, config: structuredClone(r.config), updatedAt: r.updatedAt }));
  }

  setUserConfig(userId: number, config: unknown, updatedAt: number): void {
    this.configs.set(userId, { config: structuredClone(config), updatedAt });
  }

  deleteUserConfig(userId: number): void {
    this.configs.delete(userId);
  }
}

function summary(netuid: number, change1h: number | null, price = 0.05): SubnetSummary {
  const window = (priceChange: number | null) => ({
    priceChange,
    high: null,
    low: null,
    volumeTao: null,
    netFlowTao: null,
    buyTao: null,
    sellTao: null,
    buys: null,
    sells: null,
    largestTradeTao: null,
    indexedFrom: null,
  });
  const partial: Partial<SubnetSummary> = {
    netuid,
    name: `Net${netuid}`,
    price,
    taoIn: 1_000,
    registeredAt: 1,
    ownerColdkey: OWNER,
    identity: null,
    gate: null,
    windows: { '1h': window(change1h), '24h': window(null), '7d': window(null) },
  };
  return partial as SubnetSummary;
}

function tx(over: Partial<TxRecord> = {}): TxRecord {
  return {
    id: '100-5-0',
    block: 100,
    ts: Date.now(),
    extIndex: 2,
    extHash: null,
    eventIndex: 5,
    leg: 0,
    kind: 'sell',
    side: 'sell',
    netuid: 64,
    originNetuid: null,
    destNetuid: null,
    coldkey: TRADER,
    destColdkey: null,
    hotkey: null,
    destHotkey: null,
    tao: 30,
    alpha: 600,
    fee: null,
    feeUnit: null,
    price: 0.05,
    poolPct: 0.001,
    call: null,
    signer: null,
    shielded: false,
    success: true,
    via: null,
    orderType: null,
    isOwner: false,
    final: false,
    ...over,
  };
}

function snapshotEvent(block: number, ts: number, netuids: readonly number[]): BusEvents['snapshot'][0] {
  const subnets = netuids.map((netuid) => ({ netuid, name: `Net${netuid}`, ownerColdkey: OWNER, registeredAt: 1 }));
  return { snapshot: { block, ts, subnets } as unknown as MarketSnapshot, network: {} as NetworkInfo };
}

function ticks(block: number, price: number): BusEvents['ticks'][0] {
  return { block, ts: Date.now(), taoUsd: null, prices: new Map([[64, price]]) };
}

type Edit = (c: AppConfig) => AppConfig;

/** The Telegram chat of a test account. */
const tgOf = (userId: number): Destination => ({ channel: 'telegram', chatId: String(100 + userId) });

const withLevel =
  (once: boolean): Edit =>
  (c) => ({ ...c, alerts: { ...c.alerts, priceLevels: [{ id: 'l1', netuid: 64, direction: 'above', price: 0.1, once, enabled: true }] } });

const priceMovesPushed: Edit = (c) => ({ ...c, alerts: { ...c.alerts, priceMove: { ...c.alerts.priceMove, pct: 5, push: true } } });

function allOff(c: AppConfig): AppConfig {
  const a = c.alerts;
  return {
    ...c,
    alerts: {
      ...a,
      largeTx: { ...a.largeTx, enabled: false },
      owner: { ...a.owner, enabled: false },
      wallets: { ...a.wallets, enabled: false },
      priceMove: { ...a.priceMove, enabled: false },
      liquidity: { ...a.liquidity, enabled: false },
      emissionGate: { ...a.emissionGate, enabled: false },
      network: { ...a.network, enabled: false },
      priceLevels: [],
    },
  };
}

interface Harness {
  db: FakeDb;
  bus: Bus;
  config: ConfigStore;
  send: Mock<Notifier['send']>;
  /** Push destinations per account (default: one Telegram chat each). */
  dests: Map<number, Destination[]>;
  summaries: SubnetSummary[];
  engine: AlertEngine;
  /** Every 'alert' bus event. */
  events: Array<BusEvents['alert'][0]>;
}

const engines: AlertEngine[] = [];

/** Account 1 gets `edit` applied to its (stored or default) rules; `others` adds more accounts. */
function setup(edit: Edit = (c) => c, db = new FakeDb(), others: Record<number, Edit> = {}): Harness {
  const bus = new Bus();
  const config = new ConfigStore(db, bus, { defaultWatchlist: [64], defaultWallets: [] });
  const accounts = new Map<number, Edit>([[1, edit], ...Object.entries(others).map(([id, e]): [number, Edit] => [Number(id), e])]);
  for (const [id, e] of accounts) config.create(id, e(structuredClone(config.get(id))));
  const dests = new Map([...accounts.keys()].map((id) => [id, [tgOf(id)]]));
  const send = vi.fn<Notifier['send']>();
  const summaries: SubnetSummary[] = [summary(64, null)];
  const events: Array<BusEvents['alert'][0]> = [];
  bus.on('alert', (e) => events.push(e));
  const engine = new AlertEngine({
    db,
    bus,
    config,
    notifier: { send },
    destinations: (userId) => dests.get(userId) ?? [],
    market: {
      getSummaries: () => summaries,
      getSummary: (n) => summaries.find((s) => s.netuid === n) ?? null,
      ownerMap: () => new Map([[64, OWNER]]),
      pool: () => null,
    },
    publicUrl: 'https://viewer.example/',
  });
  engine.start();
  engines.push(engine);
  return { db, bus, config, send, dests, summaries, engine, events };
}

/** [userId, chat or webhook] of every push. */
function pushes(h: Harness): Array<[number, Destination]> {
  return h.send.mock.calls.map(([userId, dest]) => [userId, dest]);
}

afterEach(() => {
  for (const e of engines.splice(0)) e.stop();
  vi.useRealTimers();
});

describe('AlertEngine: transactions', () => {
  it('alerts on a fast-feed trade once and stays quiet when it becomes final', () => {
    const h = setup();
    h.bus.emit('txs', { block: 100, final: false, txs: [tx()] });
    h.bus.emit('txs', { block: 100, final: true, txs: [tx({ final: true })] });

    expect(h.db.alerts).toHaveLength(1);
    // a large trade below the whale size is info
    expect(h.db.alerts[0]).toMatchObject({ userId: 1, kind: 'large_tx', severity: 'info', netuid: 64, address: TRADER, txId: '100-5-0', block: 100 });
    expect(h.db.alerts[0].title).toBe('SN64 Net64: LARGE SELL 600 α (30 τ)');
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({ userId: 1, live: true, alert: { id: h.db.alerts[0].id, title: h.db.alerts[0].title } });
    expect(h.send).toHaveBeenCalledTimes(1);
    // the explorer link and the unconfirmed state go into the push only
    expect(h.db.alerts[0].body).not.toMatch(/https?:|unconfirmed/i);
    expect(h.send).toHaveBeenCalledWith(1, tgOf(1), {
      title: h.db.alerts[0].title,
      body: `${h.db.alerts[0].body}\nUnconfirmed: the block is not finalized yet.`,
      url: 'https://viewer.example/subnet/64',
      severity: 'info',
      links: [{ label: 'Transaction on Taostats', url: 'https://taostats.io/extrinsic/100-0002' }],
    });
  });

  it('stays quiet after a restart when the final feed re-processes a block the fast feed alerted on', () => {
    const h = setup();
    h.bus.emit('txs', { block: 100, final: false, txs: [tx()] });
    expect(h.db.alerts).toHaveLength(1);
    h.engine.stop();
    // a restart: same database, fresh engine
    const again = setup((c) => c, h.db);
    again.bus.emit('txs', { block: 100, final: true, txs: [tx({ final: true })] });
    expect(h.db.alerts).toHaveLength(1);
    expect(again.send).not.toHaveBeenCalled();
    // other rows alert as before
    again.bus.emit('txs', { block: 101, final: true, txs: [tx({ id: '101-5-0', block: 101, final: true })] });
    expect(h.db.alerts.map((a) => a.txId)).toEqual(['100-5-0', '101-5-0']);
  });

  it('remembers alerts older than 2 hours across a restart while the index is further behind', () => {
    const old = Date.now() - RESTORE_DEDUPE_MS - HOUR;
    const h = setup();
    h.bus.emit('txs', { block: 100, final: false, txs: [tx({ ts: old })] });
    h.engine.stop();
    const replay = (newestIndexed: number | null): number => {
      h.db.newestTx = newestIndexed;
      const again = setup((c) => c, h.db);
      again.bus.emit('txs', { block: 100, final: true, txs: [tx({ ts: old, final: true })] });
      again.engine.stop();
      return h.db.alerts.length;
    };
    // the index ended before that block: the final feed re-processes it
    expect(replay(old - MIN)).toBe(1);
    // the index got past it (no re-processing expected): only the last 2 hours are loaded
    expect(replay(old + MIN)).toBe(2);
  });

  it('alerts again when a reorg changes the row', () => {
    const h = setup();
    h.bus.emit('txs', { block: 100, final: false, txs: [tx()] });
    h.bus.emit('txs', { block: 100, final: true, txs: [tx({ final: true, tao: 31 })] });
    expect(h.db.alerts).toHaveLength(2);
  });

  it('records but neither pushes nor toasts trades from a backfill', () => {
    const h = setup();
    const ts = Date.now() - 60 * MIN;
    h.bus.emit('txs', { block: 100, final: true, txs: [tx({ final: true, ts })] });
    expect(h.db.alerts).toHaveLength(1);
    expect(h.db.alerts[0].ts).toBe(ts);
    expect(h.events.map((e) => [e.userId, e.live])).toEqual([[1, false]]);
    expect(h.send).not.toHaveBeenCalled();
  });

  it('does not push when the rule has push off', () => {
    const h = setup((c) => ({ ...c, alerts: { ...c.alerts, largeTx: { ...c.alerts.largeTx, push: false } } }));
    h.bus.emit('txs', { block: 100, final: false, txs: [tx()] });
    expect(h.db.alerts).toHaveLength(1);
    expect(h.send).not.toHaveBeenCalled();
  });

  it('reports an owner sell as critical', () => {
    const h = setup();
    h.bus.emit('txs', { block: 100, final: true, txs: [tx({ coldkey: OWNER, tao: 2, alpha: 40, final: true })] });
    expect(h.db.alerts[0]).toMatchObject({ kind: 'owner', severity: 'critical', address: OWNER });
    expect(h.db.alerts[0].title).toBe('SN64 Net64: OWNER SOLD 40 α (2 τ)');
  });

  it('stops listening after stop()', () => {
    const h = setup();
    h.engine.stop();
    h.bus.emit('txs', { block: 100, final: false, txs: [tx()] });
    expect(h.db.alerts).toHaveLength(0);
  });
});

describe('AlertEngine: snapshots', () => {
  it('reports a price move once per window and keeps the cooldown across restarts', () => {
    const T = Date.now();
    const h = setup(priceMovesPushed);
    h.summaries[0] = summary(64, 0.08);
    h.bus.emit('snapshot', snapshotEvent(10, T, [64]));
    h.bus.emit('snapshot', snapshotEvent(15, T + MIN, [64]));
    expect(h.db.alerts.map((a) => [a.kind, a.severity])).toEqual([['price_move', 'warning']]);
    expect(h.db.alerts[0].title).toBe('SN64 Net64: PRICE UP 8.0% IN 1H');
    expect(h.send).toHaveBeenCalledTimes(1);

    h.engine.stop();
    const state = h.db.getSetting(ALERT_STATE_KEY) as { v: number; cooldowns: Record<string, number> };
    expect(state.v).toBe(2);
    expect(Object.keys(state.cooldowns)).toEqual(['u1:pm:1h:64']);

    const again = setup((c) => c, h.db);
    again.summaries[0] = summary(64, 0.08);
    again.bus.emit('snapshot', snapshotEvent(20, T + 2 * MIN, [64]));
    expect(h.db.alerts).toHaveLength(1);
    again.bus.emit('snapshot', snapshotEvent(400, T + 61 * MIN, [64]));
    expect(h.db.alerts).toHaveLength(2);
  });

  it('reports registrations and removals after the first snapshot', () => {
    const T = 1_800_000_000_000;
    const h = setup();
    h.bus.emit('snapshot', snapshotEvent(10, T, [1, 2, 3]));
    expect(h.db.alerts).toHaveLength(0);
    h.bus.emit('snapshot', snapshotEvent(15, T + MIN, [1, 2, 4]));
    expect(h.db.alerts.map((a) => [a.kind, a.title, a.severity])).toEqual([
      ['network', 'SN4 REGISTERED: Net4', 'info'],
      ['network', 'SN3 Net3: SUBNET REMOVED', 'critical'],
    ]);
    // network alerts do not push by default
    expect(h.send).not.toHaveBeenCalled();
  });
});

describe('AlertEngine: price levels', () => {
  it('fires a one-time level once, pushes it and disables it', () => {
    const h = setup(withLevel(true));
    h.bus.emit('ticks', ticks(1, 0.09));
    h.bus.emit('ticks', ticks(2, 0.11));
    h.bus.emit('ticks', ticks(3, 0.09));
    h.bus.emit('ticks', ticks(4, 0.12));

    expect(h.db.alerts.map((a) => [a.kind, a.severity])).toEqual([['price_level', 'warning']]);
    expect(h.db.alerts[0].title).toBe('SN64 Net64: PRICE ABOVE 0.1 τ');
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.config.get(1).alerts.priceLevels[0]).toMatchObject({ id: 'l1', enabled: false });
  });

  it('ignores prices older than ones already seen', () => {
    const h = setup(withLevel(false));
    h.bus.emit('ticks', ticks(5, 0.09));
    h.bus.emit('ticks', ticks(6, 0.11));
    // a late snapshot of block 4 (below the level, armed again) must not re-arm the level
    h.bus.emit('ticks', ticks(4, 0.05));
    h.bus.emit('ticks', ticks(7, 0.12));
    expect(h.db.alerts).toHaveLength(1);
  });
});

describe('AlertEngine: accounts', () => {
  const elsewhere: Edit = (c) => ({ ...c, watchlist: [{ netuid: 3, note: '', largeTxTao: null }] });

  it("routes an alert to the account whose rule fired and no one else", () => {
    const h = setup((c) => c, new FakeDb(), { 2: elsewhere });
    h.bus.emit('txs', { block: 100, final: false, txs: [tx()] });
    expect(h.db.alerts.map((a) => a.userId)).toEqual([1]);
    expect(h.events.map((e) => e.userId)).toEqual([1]);
    expect(pushes(h)).toEqual([[1, tgOf(1)]]);
  });

  it('gives every matching account its own alert and push, and keeps each quiet on the final row', () => {
    const h = setup((c) => c, new FakeDb(), { 2: (c) => c });
    h.bus.emit('txs', { block: 100, final: false, txs: [tx()] });
    h.bus.emit('txs', { block: 100, final: true, txs: [tx({ final: true })] });
    expect(h.db.alerts.map((a) => a.userId)).toEqual([1, 2]);
    expect(h.events.map((e) => [e.userId, e.alert.id])).toEqual([
      [1, 1],
      [2, 2],
    ]);
    expect(pushes(h)).toEqual([
      [1, tgOf(1)],
      [2, tgOf(2)],
    ]);
  });

  it('skips accounts with every rule off', () => {
    const h = setup((c) => c, new FakeDb(), { 2: allOff });
    h.bus.emit('txs', { block: 100, final: false, txs: [tx()] });
    h.bus.emit('snapshot', snapshotEvent(10, Date.now(), [64, 3]));
    h.bus.emit('snapshot', snapshotEvent(15, Date.now(), [64]));
    expect(h.db.alerts.map((a) => [a.userId, a.kind])).toEqual([
      [1, 'large_tx'],
      [1, 'network'],
    ]);
  });

  it('pushes to every destination of the account and to none when it has none', () => {
    const discord: Destination = { channel: 'discord', webhookUrl: 'https://discord.com/api/webhooks/123456/abcdefghijklmnopqrstuvwxyz' };
    const h = setup((c) => c, new FakeDb(), { 2: (c) => c });
    h.dests.set(1, [tgOf(1), discord]);
    h.dests.set(2, []);
    h.bus.emit('txs', { block: 100, final: false, txs: [tx()] });
    expect(h.db.alerts.map((a) => a.userId)).toEqual([1, 2]);
    expect(pushes(h)).toEqual([
      [1, tgOf(1)],
      [1, discord],
    ]);
  });

  it(`pushes at most ${PUSH_PER_MINUTE} notifications per account per minute and records the rest`, () => {
    vi.useFakeTimers({ now: Date.now() });
    const h = setup((c) => c, new FakeDb(), { 2: (c) => c });
    const burst = (from: number, n: number) => {
      for (let b = from; b < from + n; b++) h.bus.emit('txs', { block: b, final: false, txs: [tx({ id: `${b}-5-0`, block: b, ts: Date.now() })] });
    };
    burst(100, PUSH_PER_MINUTE + 5);
    const count = (userId: number) => pushes(h).filter(([u]) => u === userId).length;
    expect(h.db.alerts.filter((a) => a.userId === 1)).toHaveLength(PUSH_PER_MINUTE + 5);
    expect(h.db.alerts.filter((a) => a.userId === 2)).toHaveLength(PUSH_PER_MINUTE + 5);
    expect(count(1)).toBe(PUSH_PER_MINUTE);
    expect(count(2)).toBe(PUSH_PER_MINUTE);
    // every alert is still listed and toasted
    expect(h.events.every((e) => e.live)).toBe(true);

    vi.advanceTimersByTime(MIN);
    burst(200, 1);
    expect(count(1)).toBe(PUSH_PER_MINUTE + 1);
  });

  it('marks notices of old blocks as not live and pushes only live ones', () => {
    const h = setup((c) => ({ ...c, alerts: { ...c.alerts, network: { enabled: true, push: true } } }));
    const notice = (block: number): ChainNotice => ({ block, kind: 'registration_queued', netuid: null, data: { name: 'Fresh', lockTao: 1_000 } });
    const old = Date.now() - HOUR;
    h.bus.emit('notices', { block: 90, ts: old, notices: [notice(90)] });
    h.bus.emit('notices', { block: 91, ts: Date.now(), notices: [notice(91)] });
    expect(h.events.map((e) => [e.userId, e.alert.title, e.live, e.alert.severity])).toEqual([
      [1, 'NEW SUBNET QUEUED: Fresh', false, 'info'],
      [1, 'NEW SUBNET QUEUED: Fresh', true, 'info'],
    ]);
    expect(h.db.alerts[0].ts).toBe(old);
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it("disables a fired one-time level only in its owner's config", () => {
    const h = setup(withLevel(true), new FakeDb(), { 2: withLevel(false) });
    const configs: number[] = [];
    h.bus.on('config', (e) => configs.push(e.userId));
    h.bus.emit('ticks', ticks(1, 0.09));
    h.bus.emit('ticks', ticks(2, 0.11));
    expect(h.db.alerts.map((a) => [a.userId, a.kind])).toEqual([
      [1, 'price_level'],
      [2, 'price_level'],
    ]);
    expect(configs).toEqual([1]);
    expect(h.config.get(1).alerts.priceLevels[0].enabled).toBe(false);
    expect(h.config.get(2).alerts.priceLevels[0].enabled).toBe(true);

    // account 2's level re-arms and fires again; account 1's stays off
    h.bus.emit('ticks', ticks(3, 0.09));
    h.bus.emit('ticks', ticks(4, 0.12));
    expect(h.db.alerts.map((a) => a.userId)).toEqual([1, 2, 2]);
  });

  it('keeps cooldowns per account and forgets deleted accounts', () => {
    const T = Date.now();
    const h = setup(priceMovesPushed, new FakeDb(), { 2: priceMovesPushed });
    h.summaries[0] = summary(64, 0.08);
    h.bus.emit('snapshot', snapshotEvent(10, T, [64]));
    expect(h.db.alerts.map((a) => a.userId)).toEqual([1, 2]);

    h.config.delete(2);
    h.engine.prune(T);
    expect(h.db.prunes).toEqual([[T - ALERT_RETENTION_MS, ALERTS_PER_USER]]);
    h.engine.stop();
    const state = h.db.getSetting(ALERT_STATE_KEY) as { cooldowns: Record<string, number> };
    expect(Object.keys(state.cooldowns)).toEqual(['u1:pm:1h:64']);
  });

  it('drops persisted state of the single-user version and of unknown accounts', () => {
    const db = new FakeDb();
    const until = Date.now() + HOUR;
    db.settings.set(ALERT_STATE_KEY, {
      cooldowns: { 'pm:1h:64': until, 'u1:pm:1h:64': until, 'u9:pm:1h:64': until },
      levels: { 'u9:l1|64|above|0.1': true },
      gate: {},
      subnets: {},
    });
    const h = setup(priceMovesPushed, db);
    h.summaries[0] = summary(64, 0.08);
    h.bus.emit('snapshot', snapshotEvent(10, Date.now(), [64]));
    // account 1 is still cooling down
    expect(h.db.alerts).toHaveLength(0);
    h.engine.stop();
    const state = db.getSetting(ALERT_STATE_KEY) as { cooldowns: Record<string, number>; levels: Record<string, boolean> };
    expect(Object.keys(state.cooldowns)).toEqual(['u1:pm:1h:64']);
    expect(state.levels).toEqual({});
  });
});
