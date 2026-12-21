import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TxRecord } from '../shared/types.js';
import { CANDLE_MS, Db, META, SCHEMA_VERSION, isPoolTrade, parseTxId, txQuerySql, type CandleRow } from './db.js';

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
      db.insertTxs([tx(1002, 1, 0, { tao: 2, poolPct: 0.02 }), tx(1002, 2, 0, { tao: 2, poolPct: null })]);
      expect(ids({ minPoolPct: 0.01 })).toEqual(['1002-1-0']);
      expect(ids({ minTao: 20, minPoolPct: 0.01 })).toEqual(['1002-1-0', '1000-3-0', '1000-2-0']);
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
      expect(db.newestTxTs()).toBeNull();
      db.insertTxs([tx(1000, 1, 0), tx(1001, 1, 0), tx(1002, 1, 0), tx(1002, 2, 0)]);
      expect(db.txCoverage()).toEqual({ oldestBlock: 1000, oldestTs: T0, count: 4 });
      expect(db.maxTxBlock()).toBe(1002);
      expect(db.newestTxTs()).toBe(T0 + 2 * 12_000);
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

    it('counts the trades of one subnet per bucket of any length, candle rows or not', () => {
      const H = 3_600_000;
      const h0 = Math.floor(T0 / H) * H;
      const at = (ms: number, block: number, over: Partial<TxRecord>): TxRecord => tx(block, 1, 0, { ts: h0 + ms, ...over });
      db.insertTxs([
        at(-1, 999, { netuid: 64, tao: 50 }), // before the range
        at(0, 1000, { netuid: 64, tao: 1 }),
        at(4 * 60_000, 1001, { netuid: 64, kind: 'sell', side: 'sell', tao: 2 }),
        at(4 * 60_000, 1001, { id: '1001-2-0', eventIndex: 2, netuid: 3, tao: 7 }),
        at(4 * 60_000, 1001, { id: '1001-3-0', eventIndex: 3, netuid: 64, kind: 'fee_sell', side: 'sell', tao: 9 }),
        at(H + 1, 1300, { netuid: 64, tao: 3 }),
        at(2 * H, 1600, { netuid: 64, tao: 100 }), // at the end of the range: excluded
      ]);
      expect(db.tradeCounters(64, h0, h0 + 2 * H, CANDLE_MS)).toEqual([
        { netuid: 64, t: h0, buyTao: 1, sellTao: 2, buys: 1, sells: 1 },
        { netuid: 64, t: h0 + H, buyTao: 3, sellTao: 0, buys: 1, sells: 0 },
      ]);
      expect(db.tradeCounters(64, h0, h0 + 2 * H, H).map((c) => [c.t, c.buys + c.sells])).toEqual([
        [h0, 2],
        [h0 + H, 1],
      ]);
      expect(db.tradeCounters(64, h0 + 3 * H, h0 + 4 * H, H)).toEqual([]);
      expect(db.tradeCounters(5, h0, h0 + 2 * H, H)).toEqual([]);
      expect(db.tradeCountersByBucket(h0, h0 + 2 * H, H).sort((a, b) => a.t - b.t || a.netuid - b.netuid)).toEqual([
        { netuid: 3, t: h0, buyTao: 7, sellTao: 0, buys: 1, sells: 0 },
        { netuid: 64, t: h0, buyTao: 1, sellTao: 2, buys: 1, sells: 1 },
        { netuid: 64, t: h0 + H, buyTao: 3, sellTao: 0, buys: 1, sells: 0 },
      ]);
      expect(() => db.tradeCounters(64, h0, h0 + H, 1.5)).toThrow(RangeError);
      expect(() => db.tradeCountersByBucket(h0, h0 + H, 0)).toThrow(RangeError);
    });

    it('reads, finds and deletes candle ranges for compaction', () => {
      db.upsertCandles([candle(64, B), candle(64, B + CANDLE_MS), candle(3, B + CANDLE_MS), candle(64, B + 3 * CANDLE_MS)]);
      expect(db.firstCandleAt(0)).toBe(B);
      expect(db.firstCandleAt(B + 1)).toBe(B + CANDLE_MS);
      expect(db.firstCandleAt(B + 3 * CANDLE_MS + 1)).toBeNull();
      expect(db.candlesBetween(B, B + 3 * CANDLE_MS).map((r) => [r.netuid, r.t])).toEqual([
        [3, B + CANDLE_MS],
        [64, B],
        [64, B + CANDLE_MS],
      ]);
      expect(db.deleteCandles(64, B, B + 2 * CANDLE_MS)).toBe(2);
      expect(db.candlesBetween(0, B + 10 * CANDLE_MS).map((r) => [r.netuid, r.t])).toEqual([
        [3, B + CANDLE_MS],
        [64, B + 3 * CANDLE_MS],
      ]);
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
    let u1: number;
    let u2: number;
    beforeEach(() => {
      u1 = db.insertUser({ username: 'alice', usernameKey: 'alice', passHash: 'h', createdAt: T0 });
      u2 = db.insertUser({ username: 'bob', usernameKey: 'bob', passHash: 'h', createdAt: T0 });
    });

    it('inserts, lists newest first, pages, marks read and clears, per user', () => {
      const created = [1, 2, 3, 4].map((i) => db.insertAlert(u1, alert(i)));
      const other = db.insertAlert(u2, alert(9));
      expect(created[0]).toEqual({ ...alert(1), id: created[0].id, read: false });
      expect(db.unreadCount(u1)).toBe(4);
      expect(db.unreadCount(u2)).toBe(1);
      expect(db.listAlerts(u1, 2).map((a) => a.title)).toEqual(['alert 4', 'alert 3']);
      expect(db.listAlerts(u1, 10, created[2].id).map((a) => a.title)).toEqual(['alert 2', 'alert 1']);
      expect(db.listAlerts(u1, 0)).toHaveLength(1);
      expect(db.listAlerts(u2, 10).map((a) => a.title)).toEqual(['alert 9']);

      // another user's ids are ignored
      expect(db.markAlertsRead(u1, [created[0].id, created[0].id, created[1].id, other.id, 999])).toBe(2);
      expect(db.unreadCount(u1)).toBe(2);
      expect(db.unreadCount(u2)).toBe(1);
      expect(db.listAlerts(u1, 10).map((a) => a.read)).toEqual([false, false, true, true]);
      expect(db.markAlertsRead(u1, 'all')).toBe(2);
      expect(db.unreadCount(u1)).toBe(0);
      expect(db.unreadCount(u2)).toBe(1);

      db.clearAlerts(u1);
      expect(db.listAlerts(u1, 10)).toEqual([]);
      expect(db.listAlerts(u2, 10)).toHaveLength(1);
      expect(db.insertAlert(u1, { ...alert(5), block: null, netuid: null, address: null, txId: null })).toMatchObject({
        block: null,
        netuid: null,
        address: null,
        txId: null,
      });
    });

    it('lists the transaction alerts stored since a time, per user', () => {
      db.insertAlert(u1, alert(1));
      db.insertAlert(u1, alert(2));
      db.insertAlert(u2, alert(2));
      db.insertAlert(u1, { ...alert(3), txId: null });
      expect(db.recentTxAlerts(T0 + 1).sort((a, b) => a.userId - b.userId)).toEqual([
        { userId: u1, txId: '1002-1-0', kind: 'large_tx' },
        { userId: u2, txId: '1002-1-0', kind: 'large_tx' },
      ]);
      expect(db.recentTxAlerts(T0 + 3)).toEqual([]);
    });

    it('prunes by age and caps each user', () => {
      for (let i = 1; i <= 5; i++) db.insertAlert(u1, alert(i));
      for (let i = 1; i <= 2; i++) db.insertAlert(u2, alert(i));
      // older than T0 + 2: alert 1 of both users
      expect(db.pruneAlerts(T0 + 2, 100)).toBe(2);
      expect(db.listAlerts(u1, 10).map((a) => a.title)).toEqual(['alert 5', 'alert 4', 'alert 3', 'alert 2']);
      // keep the newest 3 per user
      expect(db.pruneAlerts(0, 3)).toBe(1);
      expect(db.listAlerts(u1, 10).map((a) => a.title)).toEqual(['alert 5', 'alert 4', 'alert 3']);
      expect(db.listAlerts(u2, 10).map((a) => a.title)).toEqual(['alert 2']);
      expect(db.pruneAlerts(0, 3)).toBe(0);
    });
  });

  describe('users and sessions', () => {
    const session = (tokenHash: string, userId: number, createdAt: number) => ({ tokenHash, userId, createdAt, expiresAt: createdAt + 1_000, lastSeenAt: createdAt });

    it('stores accounts with a case-insensitive unique key', () => {
      expect(db.countUsers()).toBe(0);
      const id = db.insertUser({ username: 'Alice', usernameKey: 'alice', passHash: 'scrypt$x', createdAt: T0 });
      expect(db.getUserById(id)).toEqual({
        id,
        username: 'Alice',
        usernameKey: 'alice',
        passHash: 'scrypt$x',
        createdAt: T0,
        lastLoginAt: null,
        telegramChatId: null,
        discordWebhook: null,
      });
      expect(db.getUserByKey('alice')?.id).toBe(id);
      expect(db.getUserByKey('Alice')).toBeNull();
      expect(() => db.insertUser({ username: 'ALICE', usernameKey: 'alice', passHash: 'h', createdAt: T0 })).toThrow(/UNIQUE/);
      db.setUserPassHash(id, 'scrypt$y');
      db.setUserLastLogin(id, T0 + 5);
      db.setUserTelegramChat(id, '-100123');
      db.setUserDiscordWebhook(id, 'https://discord.com/api/webhooks/1/x');
      expect(db.getUserById(id)).toMatchObject({ passHash: 'scrypt$y', lastLoginAt: T0 + 5, telegramChatId: '-100123', discordWebhook: 'https://discord.com/api/webhooks/1/x' });
      expect(db.countUsers()).toBe(1);
    });

    it('never reuses the id of a deleted account', () => {
      const a = db.insertUser({ username: 'a', usernameKey: 'a', passHash: 'h', createdAt: T0 });
      db.deleteUser(a);
      const b = db.insertUser({ username: 'a', usernameKey: 'a', passHash: 'h', createdAt: T0 });
      expect(b).toBeGreaterThan(a);
    });

    it('stores, renews, trims and prunes sessions', () => {
      const u = db.insertUser({ username: 'a', usernameKey: 'a', passHash: 'h', createdAt: T0 });
      const v = db.insertUser({ username: 'b', usernameKey: 'b', passHash: 'h', createdAt: T0 });
      db.insertSession(session('s1', u, T0));
      db.insertSession(session('s2', u, T0 + 1));
      db.insertSession(session('s3', u, T0 + 2));
      db.insertSession(session('v1', v, T0));
      expect(db.getSession('s1')).toEqual(session('s1', u, T0));
      db.touchSession('s1', T0 + 9_999, T0 + 50);
      expect(db.getSession('s1')).toMatchObject({ expiresAt: T0 + 9_999, lastSeenAt: T0 + 50 });
      // a session for an unknown user violates the foreign key
      expect(() => db.insertSession(session('x', 999, T0))).toThrow(/FOREIGN KEY/);

      expect(db.trimSessions(u, 2)).toEqual(['s1']);
      expect(db.getSession('s1')).toBeNull();
      expect(db.deleteOtherSessions(u, 's3')).toEqual(['s2']);
      expect(db.deleteSession('s3')).toBe(true);
      expect(db.deleteSession('s3')).toBe(false);
      // v1 expires at T0 + 1000
      expect(db.pruneSessions(T0 + 999)).toEqual([]);
      expect(db.pruneSessions(T0 + 1_000)).toEqual(['v1']);
    });

    it('deletes an account with its alerts, sessions and config', () => {
      const u = db.insertUser({ username: 'a', usernameKey: 'a', passHash: 'h', createdAt: T0 });
      const v = db.insertUser({ username: 'b', usernameKey: 'b', passHash: 'h', createdAt: T0 });
      db.insertSession(session('s1', u, T0));
      db.insertSession(session('v1', v, T0));
      db.setUserConfig(u, { version: 1 }, T0);
      db.setUserConfig(v, { version: 1 }, T0);
      db.insertAlert(u, { ts: T0, block: null, kind: 'system', severity: 'info', netuid: null, address: null, title: 't', body: 'b', txId: null });
      expect(db.deleteUser(u)).toEqual(['s1']);
      expect(db.getUserById(u)).toBeNull();
      expect(db.getSession('s1')).toBeNull();
      expect(db.listAlerts(u, 10)).toEqual([]);
      expect(db.listUserConfigs().map((c) => c.userId)).toEqual([v]);
      expect(db.getSession('v1')).not.toBeNull();
    });

    it('stores user configs as JSON', () => {
      const u = db.insertUser({ username: 'a', usernameKey: 'a', passHash: 'h', createdAt: T0 });
      db.setUserConfig(u, { version: 1, watchlist: [] }, T0);
      db.setUserConfig(u, { version: 1, watchlist: [{ netuid: 3 }] }, T0 + 1);
      expect(db.listUserConfigs()).toEqual([{ userId: u, config: { version: 1, watchlist: [{ netuid: 3 }] }, updatedAt: T0 + 1 }]);
      expect(() => db.setUserConfig(u, undefined, T0)).toThrow(TypeError);
      db.deleteUserConfig(u);
      expect(db.listUserConfigs()).toEqual([]);
    });
  });
});

describe('schema v2 migration', () => {
  it('adds accounts to a v1 database and deletes the alerts nobody owns', () => {
    const file = freshFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // a database as the single-user version left it
    const v1 = new DatabaseSync(file);
    v1.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('schema_version', '1');
      CREATE TABLE txs (id TEXT PRIMARY KEY, block INTEGER NOT NULL, ts INTEGER NOT NULL, ext_index INTEGER, ext_hash TEXT,
        event_index INTEGER NOT NULL, leg INTEGER NOT NULL, kind TEXT NOT NULL, side TEXT NOT NULL, netuid INTEGER, origin_netuid INTEGER,
        dest_netuid INTEGER, coldkey TEXT, dest_coldkey TEXT, hotkey TEXT, dest_hotkey TEXT, tao REAL NOT NULL, alpha REAL, fee REAL,
        fee_unit TEXT, price REAL, pool_pct REAL, call TEXT, signer TEXT, shielded INTEGER NOT NULL, success INTEGER NOT NULL, via TEXT,
        order_type TEXT, is_owner INTEGER NOT NULL);
      CREATE INDEX txs_netuid_block ON txs (netuid, block DESC, event_index DESC);
      CREATE INDEX txs_coldkey_block ON txs (coldkey, block DESC);
      CREATE INDEX txs_dest_coldkey_block ON txs (dest_coldkey, block DESC);
      CREATE INDEX txs_ts ON txs (ts);
      CREATE INDEX txs_block ON txs (block);
      CREATE TABLE candles (netuid INTEGER, t INTEGER, o REAL, h REAL, l REAL, c REAL, tao_in REAL, alpha_in REAL, alpha_out REAL,
        cum_vol REAL, cum_flow REAL, mcap REAL, buy_tao REAL DEFAULT 0, sell_tao REAL DEFAULT 0, buys INTEGER DEFAULT 0,
        sells INTEGER DEFAULT 0, PRIMARY KEY (netuid, t)) WITHOUT ROWID;
      CREATE INDEX candles_t ON candles (t);
      CREATE TABLE alerts (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, block INTEGER, kind TEXT NOT NULL,
        severity TEXT NOT NULL, netuid INTEGER, address TEXT, title TEXT NOT NULL, body TEXT NOT NULL, tx_id TEXT, read INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO alerts (ts, kind, severity, title, body) VALUES (1, 'large_tx', 'info', 'old', 'old');
      INSERT INTO settings VALUES ('config', '{"version":1}');
    `);
    v1.close();

    const db = new Db(file);
    try {
      expect(db.getMeta(META.schemaVersion)).toBe(String(SCHEMA_VERSION));
      expect(SCHEMA_VERSION).toBe(4);
      // the legacy config stays (unused); the legacy alert is gone
      expect(db.getSetting('config')).toEqual({ version: 1 });
      const u = db.insertUser({ username: 'a', usernameKey: 'a', passHash: 'h', createdAt: T0 });
      expect(db.listAlerts(u, 10)).toEqual([]);
      const a = db.insertAlert(u, { ts: T0, block: null, kind: 'system', severity: 'info', netuid: null, address: null, title: 'new', body: 'b', txId: null });
      expect(a.id).toBeGreaterThan(1);
      expect(db.listAlerts(u, 10).map((x) => x.title)).toEqual(['new']);
    } finally {
      db.close();
    }
  });
});

describe('schema v3: owner index', () => {
  it('serves the ownerOnly feed queries from the partial owner index', () => {
    const file = freshFile();
    const db = new Db(file);
    const raw = new DatabaseSync(file);
    try {
      db.insertTxs([tx(1000, 1, 0, { isOwner: true }), tx(1001, 1, 0), tx(1002, 1, 0, { isOwner: true, side: 'sell', kind: 'sell' })]);
      expect(raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'txs_owner_block'").get()?.sql).toMatch(/WHERE is_owner = 1/);
      const plan = (q: Parameters<typeof txQuerySql>[0]): string => {
        const { sql, params } = txQuerySql(q);
        return raw
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...params)
          .map((r) => String(r.detail))
          .join(' | ');
      };
      // the dashboard's owner activity and the feed's owner scope (filters, next pages)
      expect(plan({ ownerOnly: true, limit: 500 })).toMatch(/USING INDEX txs_owner_block/);
      expect(plan({ ownerOnly: true, kinds: ['sell', 'transfer'], side: 'sell', minTao: 1, limit: 100 })).toMatch(/USING INDEX txs_owner_block/);
      expect(plan({ ownerOnly: true, before: '1002-1-0', limit: 100 })).toMatch(/USING INDEX txs_owner_block/);
      expect(plan({ ownerOnly: true, limit: 500 })).not.toMatch(/TEMP B-TREE/);
      expect(db.queryTxs({ ownerOnly: true }).txs.map((t) => t.id)).toEqual(['1002-1-0', '1000-1-0']);
    } finally {
      raw.close();
      db.close();
    }
  });
});

describe('schema v4: validator registry', () => {
  it('keeps first_seen and baseline from the first sighting and updates the rest', () => {
    const db = new Db(':memory:');
    try {
      db.recordValidators([{ hotkey: 'A', coldkey: 'cA', data: { v: 1 } }], 1_000, 10, true);
      db.recordValidators(
        [
          { hotkey: 'A', coldkey: 'cA2', data: { v: 2 } },
          { hotkey: 'B', coldkey: 'cB', data: { v: 3 } },
        ],
        2_000,
        20,
        false,
      );
      expect(db.validatorsSeenSince(0)).toEqual([
        { hotkey: 'A', coldkey: 'cA2', firstSeen: 1_000, baseline: true, lastSeen: 2_000, lastBlock: 20, data: { v: 2 } },
        { hotkey: 'B', coldkey: 'cB', firstSeen: 2_000, baseline: false, lastSeen: 2_000, lastBlock: 20, data: { v: 3 } },
      ]);
      db.recordValidators([{ hotkey: 'B', coldkey: 'cB', data: { v: 4 } }], 3_000, 30, true);
      expect(db.validatorsSeenSince(2_500)).toEqual([
        { hotkey: 'B', coldkey: 'cB', firstSeen: 2_000, baseline: false, lastSeen: 3_000, lastBlock: 30, data: { v: 4 } },
      ]);
      expect(db.pruneValidators(2_500)).toBe(1);
      expect(db.validatorsSeenSince(0).map((v) => v.hotkey)).toEqual(['B']);
    } finally {
      db.close();
    }
  });
});

describe('parseTxId', () => {
  it('parses ids and rejects anything else', () => {
    expect(parseTxId('9768208-412-1')).toEqual({ block: 9768208, eventIndex: 412, leg: 1 });
    for (const bad of ['', '1-2', '1-2-3-4', 'a-b-c', '-1-2-3', '1.5-2-3', ' 1-2-3']) expect(parseTxId(bad)).toBeNull();
  });
});
