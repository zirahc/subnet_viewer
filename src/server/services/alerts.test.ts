import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { AlertRecord, AppConfig, NetworkInfo, SubnetSummary, TxRecord } from '../../shared/types.js';
import { Bus, type BusEvents } from '../bus.js';
import type { MarketSnapshot } from '../chain/snapshot.js';
import type { CandleRow, NewAlert } from '../db.js';
import type { Notifier } from './notifier.js';
import { ALERT_STATE_KEY, AlertEngine } from './alerts.js';
import { ConfigStore } from './configStore.js';

const OWNER = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const TRADER = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty';
const MIN = 60_000;

class FakeDb {
  readonly settings = new Map<string, unknown>();
  readonly alerts: AlertRecord[] = [];

  insertAlert(a: NewAlert): AlertRecord {
    const record: AlertRecord = { ...a, id: this.alerts.length + 1, read: false };
    this.alerts.push(record);
    return record;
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

interface Harness {
  db: FakeDb;
  bus: Bus;
  config: ConfigStore;
  send: Mock<Notifier['send']>;
  summaries: SubnetSummary[];
  engine: AlertEngine;
}

const engines: AlertEngine[] = [];

function setup(edit: (c: AppConfig) => AppConfig = (c) => c, db = new FakeDb()): Harness {
  const bus = new Bus();
  const config = new ConfigStore(db, bus, { defaultWatchlist: [64], defaultWallets: [] });
  config.replace(edit(structuredClone(config.get())));
  const send = vi.fn<Notifier['send']>();
  const summaries: SubnetSummary[] = [summary(64, null)];
  const engine = new AlertEngine({
    db,
    bus,
    config,
    notifier: { send },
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
  return { db, bus, config, send, summaries, engine };
}

afterEach(() => {
  for (const e of engines.splice(0)) e.stop();
});

describe('AlertEngine: transactions', () => {
  it('alerts on a fast-feed trade once and stays quiet when it becomes final', () => {
    const h = setup();
    const onAlert = vi.fn();
    h.bus.on('alert', onAlert);
    h.bus.emit('txs', { block: 100, final: false, txs: [tx()] });
    h.bus.emit('txs', { block: 100, final: true, txs: [tx({ final: true })] });

    expect(h.db.alerts).toHaveLength(1);
    expect(h.db.alerts[0]).toMatchObject({ kind: 'large_tx', severity: 'warning', netuid: 64, address: TRADER, txId: '100-5-0', block: 100 });
    expect(h.db.alerts[0].title).toBe('SN64 Net64: LARGE SELL 600 α (30 τ)');
    expect(onAlert).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenCalledWith({ title: h.db.alerts[0].title, body: h.db.alerts[0].body, url: 'https://viewer.example/subnet/64', severity: 'warning' });
  });

  it('alerts again when a reorg changes the row', () => {
    const h = setup();
    h.bus.emit('txs', { block: 100, final: false, txs: [tx()] });
    h.bus.emit('txs', { block: 100, final: true, txs: [tx({ final: true, tao: 31 })] });
    expect(h.db.alerts).toHaveLength(2);
  });

  it('records but does not push trades from a backfill', () => {
    const h = setup();
    h.bus.emit('txs', { block: 100, final: true, txs: [tx({ final: true, ts: Date.now() - 60 * MIN })] });
    expect(h.db.alerts).toHaveLength(1);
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
    const T = 1_800_000_000_000;
    const h = setup((c) => ({ ...c, alerts: { ...c.alerts, priceMove: { ...c.alerts.priceMove, pct: 5, push: true } } }));
    h.summaries[0] = summary(64, 0.08);
    h.bus.emit('snapshot', snapshotEvent(10, T, [64]));
    h.bus.emit('snapshot', snapshotEvent(15, T + MIN, [64]));
    expect(h.db.alerts.map((a) => a.kind)).toEqual(['price_move']);
    expect(h.db.alerts[0].title).toBe('SN64 Net64: PRICE UP 8.0% IN 1H');
    expect(h.send).toHaveBeenCalledTimes(1);

    h.engine.stop();
    const state = h.db.getSetting(ALERT_STATE_KEY) as { cooldowns: Record<string, number> };
    expect(Object.keys(state.cooldowns)).toEqual(['pm:1h:64']);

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
    expect(h.db.alerts.map((a) => [a.kind, a.title])).toEqual([
      ['network', 'SN4 REGISTERED: Net4'],
      ['network', 'SN3 Net3: SUBNET REMOVED'],
    ]);
    // network alerts do not push by default
    expect(h.send).not.toHaveBeenCalled();
  });
});

describe('AlertEngine: price levels', () => {
  it('fires a one-time level once, pushes it and disables it', () => {
    const h = setup((c) => ({
      ...c,
      alerts: { ...c.alerts, priceLevels: [{ id: 'l1', netuid: 64, direction: 'above', price: 0.1, once: true, enabled: true }] },
    }));
    const ticks = (block: number, price: number): BusEvents['ticks'][0] => ({ block, ts: Date.now(), taoUsd: null, prices: new Map([[64, price]]) });
    h.bus.emit('ticks', ticks(1, 0.09));
    h.bus.emit('ticks', ticks(2, 0.11));
    h.bus.emit('ticks', ticks(3, 0.09));
    h.bus.emit('ticks', ticks(4, 0.12));

    expect(h.db.alerts.map((a) => a.kind)).toEqual(['price_level']);
    expect(h.db.alerts[0].title).toBe('SN64 Net64: PRICE ABOVE 0.1 τ');
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.config.get().alerts.priceLevels[0]).toMatchObject({ id: 'l1', enabled: false });
  });

  it('ignores prices older than ones already seen', () => {
    const h = setup((c) => ({
      ...c,
      alerts: { ...c.alerts, priceLevels: [{ id: 'l1', netuid: 64, direction: 'above', price: 0.1, once: false, enabled: true }] },
    }));
    const ticks = (block: number, price: number): BusEvents['ticks'][0] => ({ block, ts: Date.now(), taoUsd: null, prices: new Map([[64, price]]) });
    h.bus.emit('ticks', ticks(5, 0.09));
    h.bus.emit('ticks', ticks(6, 0.11));
    // a late snapshot of block 4 (below the level, armed again) must not re-arm the level
    h.bus.emit('ticks', ticks(4, 0.05));
    h.bus.emit('ticks', ticks(7, 0.12));
    expect(h.db.alerts).toHaveLength(1);
  });
});
