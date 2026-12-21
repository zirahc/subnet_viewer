import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TxRecord } from '../shared/types.js';
import { CANDLE_MS, Db, META, SCHEMA_VERSION, isPoolTrade, parseTxId, type CandleRow } from './db.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-db-test-'));
let seq = 0;
const freshFile = (): string => path.join(tmpRoot, `nested-${++seq}`, 'test.db');

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const ALICE = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const BOB = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty';
const OWNER = '5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y';

const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);

function tx(block: number, eventIndex: number, leg: number, over: Partial<TxRecord> = {}): TxRecord {
  return {
    id: `${block}-${eventIndex}-${leg}`,
    block,
    ts: T0 + (block - 1000) * 12_000,
    extIndex: 3,
    extHash: '0xabc',
    eventIndex,
    leg,
    kind: 'buy',
    side: 'buy',
    netuid: 64,
    originNetuid: null,
    destNetuid: null,
    coldkey: ALICE,
    destColdkey: null,
    hotkey: BOB,
    destHotkey: null,
    tao: 10,
    alpha: 190,
    fee: 0.005,
    feeUnit: 'tao',
    price: 0.0526,
    poolPct: 0.0001,
    call: 'subtensorModule.addStake',
    signer: ALICE,
    shielded: false,
    success: true,
    via: null,
    orderType: null,
    isOwner: false,
    final: true,
    ...over,
  };
}

function candle(netuid: number, t: number, over: Partial<CandleRow> = {}): CandleRow {
  return {
    netuid,
    t,
    o: 1,
    h: 1,
    l: 1,
    c: 1,
    taoIn: 100,
    alphaIn: 100,
    alphaOut: 50,
    cumVol: 1_000,
    cumFlow: 10,
    mcap: 150,
    buyTao: 0,
    sellTao: 0,
    buys: 0,
    sells: 0,
    ...over,
  };
}

describe('Db lifecycle', () => {
  it('creates the data directory, enables WAL and records the schema version', () => {
    const file = freshFile();
    const db = new Db(file);
    expect(fs.existsSync(file)).toBe(true);
    expect(db.getMeta(META.schemaVersion)).toBe(String(SCHEMA_VERSION));
    db.close();
    expect(fs.existsSync(`${file}-wal`) || fs.existsSync(file)).toBe(true);
    // reopening keeps data and does not re-run migrations
    const again = new Db(file);
    again.setMeta('k', 'v');
    again.close();
    const third = new Db(file);
    expect(third.getMeta('k')).toBe('v');
    expect(third.getMeta(META.schemaVersion)).toBe(String(SCHEMA_VERSION));
    third.close();
    third.close(); // idempotent
  });

  it('refuses a database written by a newer build', () => {
    const file = freshFile();
    const db = new Db(file);
    db.setMeta(META.schemaVersion, SCHEMA_VERSION + 1);
    db.close();
    expect(() => new Db(file)).toThrow(/newer than this build/);
  });
});

describe('Db', () => {
  let db: Db;
  beforeEach(() => {
    db = new Db(freshFile());
  });
  afterEach(() => {
    db.close();
  });

  describe('meta and transactions', () => {
    it('stores meta values as strings', () => {
      expect(db.getMeta('missing')).toBeNull();
      db.setMeta(META.lastBlock, 123);
      expect(db.getMeta(META.lastBlock)).toBe('123');
    });

    it('rolls back a failed transaction and a failed nested savepoint only', () => {
      expect(() =>
        db.transaction(() => {
          db.setMeta('a', 1);
          throw new Error('boom');
        }),
      ).toThrow('boom');
      expect(db.getMeta('a')).toBeNull();

      db.transaction(() => {
        db.setMeta('outer', 1);
        expect(() =>
          db.transaction(() => {
            db.setMeta('inner', 1);
            throw new Error('inner boom');
          }),
        ).toThrow('inner boom');
      });
      expect(db.getMeta('outer')).toBe('1');
      expect(db.getMeta('inner')).toBeNull();
    });

    it('rejects asynchronous transaction callbacks', () => {
      expect(() => db.transaction(() => Promise.resolve(db.setMeta('async', 1)))).toThrow(/synchronous/);
      expect(db.getMeta('async')).toBeNull();
    });
  });

  describe('transactions table', () => {
    it('round-trips every TxRecord field (booleans as 0/1, nulls kept)', () => {
      const full = tx(1000, 5, 1, {
        kind: 'swap',
        side: 'buy',
        originNetuid: 3,
        destNetuid: 64,
        destColdkey: BOB,
        destHotkey: ALICE,
        feeUnit: 'tao',
        shielded: true,
        success: true,
        via: 'limitOrder',
        orderType: 'TakeProfit',
        isOwner: true,
      });
      const sparse = tx(1000, 7, 0, {
        kind: 'tao_transfer',
        side: 'neutral',
        netuid: null,
        extIndex: null,
        extHash: null,
        coldkey: null,
        hotkey: null,
        alpha: null,
        fee: null,
        feeUnit: null,
        price: null,
        poolPct: null,
        call: null,
        signer: null,
        success: false,
      });
      db.insertTxs([full, sparse]);
      const { txs } = db.queryTxs({});
      expect(txs).toEqual([sparse, full]);
    });

    it('sanitises non-finite numbers', () => {
      db.insertTxs([tx(1000, 1, 0, { tao: Number.NaN, price: Number.POSITIVE_INFINITY })]);
      const [row] = db.queryTxs({}).txs;
      expect(row.tao).toBe(0);
      expect(row.price).toBeNull();
    });

    it('orders newest first and pages with a keyset cursor', () => {
      const rows = [
        tx(1000, 1, 0),
        tx(1000, 2, 0),
        tx(1000, 2, 1),
        tx(1001, 0, 0),
        tx(1001, 9, 0),
        tx(1002, 3, 0),
        tx(1002, 3, 1),
      ];
      db.insertTxs(rows);
      const expected = ['1002-3-1', '1002-3-0', '1001-9-0', '1001-0-0', '1000-2-1', '1000-2-0', '1000-1-0'];
      expect(db.queryTxs({}).txs.map((t) => t.id)).toEqual(expected);

      const seen: string[] = [];
      let before: string | undefined;
      for (let page = 0; page < 10; page++) {
        const res = db.queryTxs({ limit: 2, before });
        seen.push(...res.txs.map((t) => t.id));
        if (res.next === null) break;
        expect(res.txs).toHaveLength(2);
        before = res.next;
      }
      expect(seen).toEqual(expected);
      // the last full page reports no next page when nothing older exists
      expect(db.queryTxs({ limit: 7 }).next).toBeNull();
      expect(db.queryTxs({ limit: 6 }).next).toBe('1000-2-0');
      // a cursor for a row that does not exist still pages correctly
      expect(db.queryTxs({ before: '1001-5-0' }).txs.map((t) => t.id)).toEqual(['1001-0-0', '1000-2-1', '1000-2-0', '1000-1-0']);
    });

    it('rejects malformed cursors and clamps limits', () => {
      db.insertTxs([tx(1000, 1, 0), tx(1000, 2, 0)]);
      expect(() => db.queryTxs({ before: 'abc' })).toThrow(RangeError);
      expect(() => db.queryTxs({ before: '1-2' })).toThrow(RangeError);
      expect(db.queryTxs({ limit: 0 }).txs).toHaveLength(1);
      expect(db.queryTxs({ limit: Number.NaN }).txs).toHaveLength(2);
    });

    it('filters by netuid, address, kinds, side, minTao and ownerOnly', () => {
      db.insertTxs([
        tx(1000, 1, 0, { netuid: 64, kind: 'buy', side: 'buy', tao: 5 }),
        tx(1000, 2, 0, { netuid: 64, kind: 'sell', side: 'sell', tao: 50, coldkey: BOB, isOwner: true }),
        tx(1000, 3, 0, { netuid: 3, kind: 'transfer', side: 'neutral', tao: 20, destColdkey: BOB }),
        tx(1001, 1, 0, { netuid: 3, kind: 'move', side: 'sell', tao: 7, originNetuid: 3, destNetuid: 64 }),
        tx(1001, 1, 1, { netuid: 64, kind: 'move', side: 'buy', tao: 7, originNetuid: 3, destNetuid: 64 }),
      ]);
      const ids = (q: Parameters<Db['queryTxs']>[0]): string[] => db.queryTxs(q).txs.map((t) => t.id);
      expect(ids({ netuid: 64 })).toEqual(['1001-1-1', '1000-2-0', '1000-1-0']);
      expect(ids({ address: BOB })).toEqual(['1000-3-0', '1000-2-0']);
      expect(ids({ kinds: ['sell', 'transfer'] })).toEqual(['1000-3-0', '1000-2-0']);
      expect(ids({ kinds: [] })).toHaveLength(5);
      expect(ids({ side: 'sell' })).toEqual(['1001-1-0', '1000-2-0']);
      expect(ids({ minTao: 20 })).toEqual(['1000-3-0', '1000-2-0']);
      expect(ids({ ownerOnly: true })).toEqual(['1000-2-0']);
      expect(ids({ netuid: 64, side: 'buy', minTao: 6 })).toEqual(['1001-1-1']);
      expect(ids({ netuid: 64, before: '1001-1-1', limit: 1 })).toEqual(['1000-2-0']);
    });

    it('replaces the rows of a re-indexed block', () => {
      db.insertTxs([tx(1000, 1, 0), tx(1000, 2, 0), tx(1001, 1, 0)]);
      db.replaceBlockTxs(1000, [tx(1000, 1, 0, { tao: 99 })]);
      const rows = db.queryTxs({}).txs;
      expect(rows.map((t) => t.id)).toEqual(['1001-1-0', '1000-1-0']);
      expect(rows[1].tao).toBe(99);
      db.replaceBlockTxs(1001, []);
      expect(db.queryTxs({}).txs.map((t) => t.id)).toEqual(['1000-1-0']);
    });

    it('computes pool-trade statistics per subnet (root, neutral and fee_sell excluded)', () => {
      db.insertTxs([
        tx(1000, 1, 0, { netuid: 64, side: 'buy', tao: 10 }),
        tx(1001, 1, 0, { netuid: 64, side: 'buy', tao: 30 }),
        tx(1002, 1, 0, { netuid: 64, kind: 'sell', side: 'sell', tao: 5 }),
        tx(1002, 2, 0, { netuid: 64, kind: 'fee_sell', side: 'sell', tao: 500 }),
        tx(1002, 3, 0, { netuid: 64, kind: 'move', side: 'neutral', tao: 900 }),
        tx(1002, 4, 0, { netuid: 0, kind: 'root_stake', side: 'buy', tao: 1_000 }),
        tx(1003, 1, 0, { netuid: 3, kind: 'sell', side: 'sell', tao: 2 }),
        tx(1003, 2, 0, { netuid: null, kind: 'tao_transfer', side: 'neutral', tao: 77 }),
      ]);
      const all = db.txStatsSince(0);
      expect([...all.keys()].sort((a, b) => a - b)).toEqual([3, 64]);
      expect(all.get(64)).toEqual({
        buyTao: 40,
        sellTao: 5,
        buys: 2,
        sells: 1,
        largestTradeTao: 30,
        lastTradeAt: T0 + 2 * 12_000,
      });
      expect(all.get(3)).toEqual({ buyTao: 0, sellTao: 2, buys: 0, sells: 1, largestTradeTao: 2, lastTradeAt: T0 + 3 * 12_000 });
      // window start excludes older rows
      expect(db.txStatsSince(T0 + 12_000).get(64)).toMatchObject({ buyTao: 30, buys: 1, sells: 1 });
      // single-subnet variant
      expect([...db.txStatsSince(0, 3).keys()]).toEqual([3]);
      // the tail after a block: rows of later blocks only
      const tail = db.txStatsAfterBlock(1001);
      expect([...tail.keys()].sort((a, b) => a - b)).toEqual([3, 64]);
      expect(tail.get(64)).toMatchObject({ buyTao: 0, sellTao: 5, buys: 0, sells: 1, largestTradeTao: 5 });
      expect(db.txStatsAfterBlock(1003).size).toBe(0);
      expect(db.txStatsSince(T0 + 10 * 12_000).size).toBe(0);
    });

    it('keeps isPoolTrade in step with the SQL filter', () => {
      expect(isPoolTrade(tx(1, 1, 0))).toBe(true);
      expect(isPoolTrade(tx(1, 1, 0, { netuid: 0 }))).toBe(false);
      expect(isPoolTrade(tx(1, 1, 0, { netuid: null }))).toBe(false);
      expect(isPoolTrade(tx(1, 1, 0, { side: 'neutral' }))).toBe(false);
      expect(isPoolTrade(tx(1, 1, 0, { kind: 'fee_sell', side: 'sell' }))).toBe(false);
    });

    it('computes address and owner statistics', () => {
      db.insertTxs([
        tx(1000, 1, 0, { coldkey: OWNER, netuid: 64, side: 'buy', tao: 4 }),
        tx(1001, 1, 0, { coldkey: OWNER, netuid: 64, kind: 'sell', side: 'sell', tao: 12 }),
        tx(1001, 2, 0, { coldkey: OWNER, netuid: 64, kind: 'fee_sell', side: 'sell', tao: 1 }),
        tx(1002, 1, 0, { coldkey: OWNER, netuid: 64, kind: 'transfer', side: 'neutral', tao: 3, destColdkey: BOB }),
        tx(1002, 2, 0, { coldkey: OWNER, netuid: 64, kind: 'transfer', side: 'neutral', tao: 3, destColdkey: OWNER }),
        tx(1003, 1, 0, { coldkey: OWNER, netuid: 51, kind: 'transfer', side: 'sell', tao: 8, destColdkey: BOB, originNetuid: 51, destNetuid: 64 }),
        tx(1003, 1, 1, { coldkey: OWNER, netuid: 64, kind: 'transfer', side: 'buy', tao: 8, destColdkey: BOB, originNetuid: 51, destNetuid: 64 }),
        tx(1004, 1, 0, { coldkey: ALICE, netuid: 64, kind: 'transfer', side: 'neutral', tao: 2, destColdkey: OWNER }),
      ]);
      expect(db.ownerStats(64, OWNER, 0)).toEqual({ buyTao: 4 + 8, sellTao: 12, transfersOut: 1, lastActionAt: T0 + 3 * 12_000 });
      expect(db.ownerStats(51, OWNER, 0)).toEqual({ buyTao: 0, sellTao: 8, transfersOut: 1, lastActionAt: T0 + 3 * 12_000 });
      expect(db.ownerStats(64, OWNER, T0 + 10 * 12_000)).toEqual({ buyTao: 0, sellTao: 0, transfersOut: 0, lastActionAt: null });

      expect(db.addressStats(OWNER, 0)).toEqual({ buyTao: 12, sellTao: 20, buys: 2, sells: 2, lastSeen: T0 + 4 * 12_000 });
      expect(db.addressStats(BOB, 0)).toEqual({ buyTao: 0, sellTao: 0, buys: 0, sells: 0, lastSeen: T0 + 3 * 12_000 });
      expect(db.addressStats('5Unknown', 0)).toEqual({ buyTao: 0, sellTao: 0, buys: 0, sells: 0, lastSeen: null });
    });

    it('reports coverage and prunes by timestamp', () => {
      expect(db.txCoverage()).toEqual({ oldestBlock: null, oldestTs: null, count: 0 });
      expect(db.maxTxBlock()).toBeNull();
      db.insertTxs([tx(1000, 1, 0), tx(1001, 1, 0), tx(1002, 1, 0), tx(1002, 2, 0)]);
      expect(db.txCoverage()).toEqual({ oldestBlock: 1000, oldestTs: T0, count: 4 });
      expect(db.maxTxBlock()).toBe(1002);
      expect(db.pruneTxs(T0 + 2 * 12_000)).toBe(2);
      expect(db.txCoverage()).toEqual({ oldestBlock: 1002, oldestTs: T0 + 2 * 12_000, count: 2 });
    });
  });

  describe('candles', () => {
    const B = Math.floor(T0 / CANDLE_MS) * CANDLE_MS;

    it('upserts (full replace) and keeps existing rows on insertMissingCandles', () => {
      db.upsertCandles([candle(64, B, { c: 1 }), candle(64, B + CANDLE_MS, { c: 2 })]);
      db.upsertCandles([candle(64, B, { c: 3, h: 3, cumVol: null })]);
      expect(db.candleRange(64, B, B + CANDLE_MS)).toEqual([
        candle(64, B, { c: 3, h: 3, cumVol: null }),
        candle(64, B + CANDLE_MS, { c: 2 }),
      ]);
      expect(db.insertMissingCandles([candle(64, B, { c: 9 }), candle(64, B + 2 * CANDLE_MS, { c: 4 })])).toBe(1);
      expect(db.candleRange(64, B, B + 10 * CANDLE_MS).map((r) => r.c)).toEqual([3, 2, 4]);
      expect(db.candleRange(64, B + CANDLE_MS, B + CANDLE_MS)).toHaveLength(1);
      expect(db.candleRange(3, B, B + 10 * CANDLE_MS)).toEqual([]);
    });

    it('finds the latest priced row per subnet at or before a time', () => {
      db.upsertCandles([
        candle(64, B, { c: 1 }),
        candle(64, B + CANDLE_MS, { c: 2 }),
        candle(64, B + 2 * CANDLE_MS, { o: null, h: null, l: null, c: null }),
        candle(3, B, { c: 7 }),
        candle(3, B + 5 * CANDLE_MS, { c: 8 }),
      ]);
      const at = db.candlesAtOrBefore(B + 3 * CANDLE_MS);
      expect(at.get(64)).toEqual(candle(64, B + CANDLE_MS, { c: 2 }));
      expect(at.get(3)?.c).toBe(7);
      // lower bound excludes rows that are too old
      const bounded = db.candlesAtOrBefore(B + 3 * CANDLE_MS, B + CANDLE_MS);
      expect(bounded.get(64)?.c).toBe(2);
      expect(bounded.has(3)).toBe(false);
      expect(db.candlesAtOrBefore(B - 1).size).toBe(0);
    });

    it('computes high/low, hourly closes and coverage', () => {
      const H = 3_600_000;
      const h0 = Math.floor(T0 / H) * H;
      db.upsertCandles([
        candle(64, h0, { h: 5, l: 1, c: 2 }),
        candle(64, h0 + 55 * 60_000, { h: 6, l: 2, c: 3 }),
        candle(64, h0 + H, { h: 4, l: 0.5, c: 4 }),
        candle(64, h0 + H + 10 * 60_000, { h: null, l: null, o: null, c: null }),
        candle(3, h0 + H, { h: 9, l: 8, c: 8.5 }),
      ]);
      expect(db.highLowSince(h0).get(64)).toEqual({ high: 6, low: 0.5 });
      expect(db.highLowSince(h0 + H).get(64)).toEqual({ high: 4, low: 0.5 });
      expect(db.highLowSince(h0 + 2 * H).size).toBe(0);
      expect(db.closesSince(h0).get(64)).toEqual([
        { t: h0 + 55 * 60_000, c: 3 },
        { t: h0 + H, c: 4 },
      ]);
      expect(db.closesSince(h0, CANDLE_MS).get(64)).toHaveLength(3);
      expect(db.closesSince(h0).get(3)).toEqual([{ t: h0 + H, c: 8.5 }]);
      expect([...db.bucketsSince(h0)].sort((a, b) => a - b)).toEqual([h0, h0 + 55 * 60_000, h0 + H, h0 + H + 10 * 60_000]);
      expect([...db.bucketsSince(h0 + H)].sort((a, b) => a - b)).toEqual([h0 + H, h0 + H + 10 * 60_000]);
      expect(db.candleCoverage()).toEqual({ oldestT: h0, newestT: h0 + H + 10 * 60_000, rows: 5, buckets: 4 });
      expect(db.pruneCandles(h0 + H)).toBe(2);
      expect(db.candleCoverage().rows).toBe(3);
    });

    it('derives buy/sell counters from the transaction index', () => {
      const at = (offsetMs: number): number => B + offsetMs;
      db.insertTxs([
        tx(1000, 1, 0, { ts: at(10_000), netuid: 64, side: 'buy', tao: 3 }),
        tx(1000, 2, 0, { ts: at(20_000), netuid: 64, kind: 'sell', side: 'sell', tao: 2 }),
        tx(1000, 3, 0, { ts: at(30_000), netuid: 64, kind: 'fee_sell', side: 'sell', tao: 100 }),
        tx(1001, 1, 0, { ts: at(CANDLE_MS + 1), netuid: 64, side: 'buy', tao: 4 }),
        tx(1001, 2, 0, { ts: at(40_000), netuid: 3, side: 'buy', tao: 1 }),
        tx(1001, 3, 0, { ts: at(40_000), netuid: 0, kind: 'root_stake', side: 'buy', tao: 50 }),
      ]);
      expect(db.tradeCountersByBucket(B, B + 2 * CANDLE_MS).sort((a, b) => a.t - b.t || a.netuid - b.netuid)).toEqual([
        { netuid: 3, t: B, buyTao: 1, sellTao: 0, buys: 1, sells: 0 },
        { netuid: 64, t: B, buyTao: 3, sellTao: 2, buys: 1, sells: 1 },
        { netuid: 64, t: B + CANDLE_MS, buyTao: 4, sellTao: 0, buys: 1, sells: 0 },
      ]);
      db.upsertCandles([candle(64, B), candle(64, B + CANDLE_MS), candle(64, B + 2 * CANDLE_MS, { buyTao: 9, buys: 9 })]);
      // only existing rows inside [from, to) are touched; SN3 has no candle and stays absent
      expect(db.refreshCandleCounters(B, B + CANDLE_MS)).toBe(1);
      const rows = db.candleRange(64, B, B + 2 * CANDLE_MS);
      expect(rows.map((r) => [r.buyTao, r.sellTao, r.buys, r.sells])).toEqual([
        [3, 2, 1, 1],
        [0, 0, 0, 0],
        [9, 0, 9, 0],
      ]);
      expect(db.refreshCandleCounters(B, B + 3 * CANDLE_MS)).toBe(2);
      expect(db.candleRange(64, B + CANDLE_MS, B + CANDLE_MS)[0]).toMatchObject({ buyTao: 4, buys: 1 });
      expect(db.candleRange(3, B, B + 3 * CANDLE_MS)).toEqual([]);
    });
  });

  describe('settings', () => {
    it('stores JSON values', () => {
      expect(db.getSetting('config')).toBeNull();
      const value = { version: 1, watchlist: [{ netuid: 64, note: 'x', largeTxTao: null }] };
      db.setSetting('config', value);
      expect(db.getSetting('config')).toEqual(value);
      db.setSetting('config', 'plain');
      expect(db.getSetting('config')).toBe('plain');
      expect(() => db.setSetting('bad', undefined)).toThrow(TypeError);
    });
  });

  describe('alerts', () => {
    const alert = (i: number) => ({
      ts: T0 + i,
      block: 1000 + i,
      kind: 'large_tx' as const,
      severity: 'warning' as const,
      netuid: 64,
      address: ALICE,
      title: `alert ${i}`,
      body: 'body',
      txId: `${1000 + i}-1-0`,
    });

    it('inserts, lists newest first, pages, marks read and clears', () => {
      const created = [1, 2, 3, 4].map((i) => db.insertAlert(alert(i)));
      expect(created[0]).toEqual({ ...alert(1), id: created[0].id, read: false });
      expect(db.unreadCount()).toBe(4);
      expect(db.listAlerts(2).map((a) => a.title)).toEqual(['alert 4', 'alert 3']);
      expect(db.listAlerts(10, created[2].id).map((a) => a.title)).toEqual(['alert 2', 'alert 1']);
      expect(db.listAlerts(0)).toHaveLength(1);

      expect(db.markAlertsRead([created[0].id, created[0].id, created[1].id, 999])).toBe(2);
      expect(db.unreadCount()).toBe(2);
      expect(db.listAlerts(10).map((a) => a.read)).toEqual([false, false, true, true]);
      expect(db.markAlertsRead('all')).toBe(2);
      expect(db.unreadCount()).toBe(0);

      db.clearAlerts();
      expect(db.listAlerts(10)).toEqual([]);
      expect(db.insertAlert({ ...alert(5), block: null, netuid: null, address: null, txId: null })).toMatchObject({
        block: null,
        netuid: null,
        address: null,
        txId: null,
      });
    });
  });
});

describe('parseTxId', () => {
  it('parses ids and rejects anything else', () => {
    expect(parseTxId('9768208-412-1')).toEqual({ block: 9768208, eventIndex: 412, leg: 1 });
    for (const bad of ['', '1-2', '1-2-3-4', 'a-b-c', '-1-2-3', '1.5-2-3', ' 1-2-3']) expect(parseTxId(bad)).toBeNull();
  });
});
