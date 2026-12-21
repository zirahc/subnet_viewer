import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LightSnapshot, MarketSnapshot, SubnetSnapshotRow } from '../chain/snapshot.js';
import { BLOCK_TIME_MS, type TxRecord } from '../../shared/types.js';
import { Bus } from '../bus.js';
import { CANDLE_MS, Db, type CandleRow, type TxStats } from '../db.js';
import { compactCandles, compactionCutoff } from './compaction.js';
import { addSkip, closeGaps } from './indexGaps.js';
import {
  MarketService,
  aggregateCandles,
  candleGrid,
  buildNetwork,
  buildSpark,
  buildSummary,
  bucketStart,
  computeWindow,
  emptyWindow,
  estimateBlock,
  flowCoveredBuckets,
  indexTo100,
  lightCandles,
  mergeHighLow,
  mergeSampleRows,
  mergeTxStats,
  parseCoinGeckoUsd,
  planHistorySamples,
  registrationTime,
  rollUpCounters,
  sampleBucket,
  windowIndexStart,
  type WindowInput,
} from './market.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 20, 12, 34, 56);

function candle(t: number, over: Partial<CandleRow> = {}): CandleRow {
  return {
    netuid: 64,
    t,
    o: 1,
    h: 1,
    l: 1,
    c: 1,
    taoIn: 100,
    alphaIn: 1_000,
    alphaOut: 2_000,
    cumVol: 0,
    cumFlow: 0,
    mcap: 3_000,
    buyTao: 0,
    sellTao: 0,
    buys: 0,
    sells: 0,
    ...over,
  };
}

const stats = (over: Partial<TxStats> = {}): TxStats => ({
  buyTao: 0,
  sellTao: 0,
  buys: 0,
  sells: 0,
  largestTradeTao: null,
  lastTradeAt: null,
  ...over,
});

function input(over: Partial<WindowInput> = {}): WindowInput {
  return {
    now: NOW,
    windowMs: HOUR,
    maxBaseAgeMs: 30 * MIN,
    price: 0.06,
    cumVol: 5_000,
    cumFlow: -20,
    base: undefined,
    range: undefined,
    trades: undefined,
    indexStart: null,
    bornAt: NOW - 100 * DAY,
    tradable: true,
    ...over,
  };
}

describe('computeWindow', () => {
  const base = candle(bucketStart(NOW - HOUR) - CANDLE_MS, { c: 0.05, cumVol: 4_000, cumFlow: 10 });

  it('is all null without history and without index coverage', () => {
    expect(computeWindow(input())).toEqual(emptyWindow());
  });

  it('derives price change, range, volume and net flow from the baseline candle', () => {
    const w = computeWindow(input({ base, range: { high: 0.07, low: 0.055 } }));
    expect(w.priceChange).toBeCloseTo(0.06 / 0.05 - 1, 12);
    expect(w.high).toBe(0.07);
    expect(w.low).toBe(0.05); // the baseline close is the window's opening price
    expect(w.volumeTao).toBe(1_000);
    expect(w.netFlowTao).toBe(-30);
    expect(w.buyTao).toBeNull();
    expect(w.indexedFrom).toBeNull();
  });

  it('includes the current price in the range', () => {
    const w = computeWindow(input({ base, price: 0.08, range: { high: 0.07, low: 0.055 } }));
    expect(w.high).toBe(0.08);
    expect(computeWindow(input({ base })).high).toBe(0.06);
  });

  it('rejects baselines that are too old, after the window start, or from a previous subnet on the netuid', () => {
    const tooOld = candle(NOW - HOUR - 31 * MIN, { c: 0.05 });
    expect(computeWindow(input({ base: tooOld })).priceChange).toBeNull();
    const inside = candle(NOW - HOUR + CANDLE_MS, { c: 0.05 });
    expect(computeWindow(input({ base: inside })).priceChange).toBeNull();
    const reused = computeWindow(input({ base, bornAt: NOW - 30 * MIN }));
    expect(reused.priceChange).toBeNull();
    expect(reused.high).toBeNull();
    expect(reused.volumeTao).toBeNull();
  });

  it('drops volume across a counter reset and tolerates missing counters', () => {
    expect(computeWindow(input({ base, cumVol: 3_000 })).volumeTao).toBeNull();
    expect(computeWindow(input({ base, cumFlow: null })).netFlowTao).toBeNull();
    expect(computeWindow(input({ base: { ...base, cumVol: null } })).volumeTao).toBeNull();
    expect(computeWindow(input({ base: { ...base, c: 0 } })).priceChange).toBeNull();
  });

  it('fills index fields when covered and reports partial coverage', () => {
    const trades = stats({ buyTao: 12, sellTao: 3, buys: 4, sells: 1, largestTradeTao: 9, lastTradeAt: NOW - MIN });
    const full = computeWindow(input({ trades, indexStart: NOW - 2 * HOUR }));
    expect(full).toMatchObject({ buyTao: 12, sellTao: 3, buys: 4, sells: 1, largestTradeTao: 9, indexedFrom: null });

    const partial = computeWindow(input({ trades, indexStart: NOW - 10 * MIN }));
    expect(partial.indexedFrom).toBe(NOW - 10 * MIN);

    const quiet = computeWindow(input({ indexStart: NOW - 2 * HOUR }));
    expect(quiet).toMatchObject({ buyTao: 0, sellTao: 0, buys: 0, sells: 0, largestTradeTao: null, indexedFrom: null });
  });

  it('reports a subnet younger than the window as covered from its registration', () => {
    const w = computeWindow(input({ windowMs: DAY, maxBaseAgeMs: 2 * HOUR, indexStart: NOW - 2 * DAY, bornAt: NOW - 3 * HOUR }));
    expect(w.indexedFrom).toBe(NOW - 3 * HOUR);
    expect(w.buyTao).toBe(0);
  });

  it('never fills index fields for root', () => {
    const w = computeWindow(input({ tradable: false, indexStart: NOW - DAY, trades: stats({ buyTao: 5 }) }));
    expect(w.buyTao).toBeNull();
    expect(w.indexedFrom).toBeNull();
  });
});

describe('merging cached window bodies with fresh tails', () => {
  it('merges high/low per subnet', () => {
    const a = new Map([
      [1, { high: 5, low: 2 }],
      [2, { high: 1, low: 1 }],
    ]);
    const b = new Map([
      [1, { high: 4, low: 1 }],
      [3, { high: 9, low: 8 }],
    ]);
    expect(mergeHighLow(a, b)).toEqual(
      new Map([
        [1, { high: 5, low: 1 }],
        [2, { high: 1, low: 1 }],
        [3, { high: 9, low: 8 }],
      ]),
    );
  });

  it('adds trade statistics of disjoint row sets', () => {
    const a = new Map([[1, stats({ buyTao: 1, buys: 1, largestTradeTao: 1, lastTradeAt: 10 })]]);
    const b = new Map([
      [1, stats({ buyTao: 2, sellTao: 5, buys: 1, sells: 2, largestTradeTao: 4, lastTradeAt: 20 })],
      [2, stats({ sellTao: 1, sells: 1, largestTradeTao: 1, lastTradeAt: 5 })],
    ]);
    const m = mergeTxStats(a, b);
    expect(m.get(1)).toEqual({ buyTao: 3, sellTao: 5, buys: 2, sells: 2, largestTradeTao: 4, lastTradeAt: 20 });
    expect(m.get(2)).toEqual(b.get(2));
    expect(mergeTxStats(new Map([[1, stats({ largestTradeTao: null })]]), new Map([[1, stats({ largestTradeTao: 3 })]])).get(1)?.largestTradeTao).toBe(3);
  });
});

describe('aggregateCandles', () => {
  const h0 = bucketStart(NOW, HOUR) - 3 * HOUR;
  const rows = [
    candle(h0, { o: 1, h: 1.2, l: 0.9, c: 1.1, cumVol: 100, cumFlow: 5, buyTao: 1, sellTao: 2, taoIn: 50, mcap: 500 }),
    candle(h0 + 30 * MIN, { o: 1.1, h: 1.5, l: 1, c: 1.4, cumVol: 130, cumFlow: 7, buyTao: 3, taoIn: 51, mcap: 510 }),
    candle(h0 + 55 * MIN, { o: null, h: null, l: null, c: null, buyTao: 100 }),
    candle(h0 + HOUR, { o: 1.4, h: 1.4, l: 0.8, c: 0.9, cumVol: 200, cumFlow: 1, sellTao: 4, taoIn: 49, mcap: null }),
    // no candle in hour 2: hour 3 has no adjacent previous close
    candle(h0 + 3 * HOUR, { o: 0.9, h: 1, l: 0.9, c: 1, cumVol: 400, cumFlow: 2 }),
  ];

  it('aggregates 5-minute rows into hourly candles', () => {
    expect(aggregateCandles(rows, HOUR)).toEqual([
      { t: h0, o: 1, h: 1.5, l: 0.9, c: 1.4, volTao: null, netFlowTao: null, buyTao: 4, sellTao: 2, taoIn: 51, marketCap: 510 },
      { t: h0 + HOUR, o: 1.4, h: 1.4, l: 0.8, c: 0.9, volTao: 70, netFlowTao: -6, buyTao: 0, sellTao: 4, taoIn: 49, marketCap: null },
      { t: h0 + 3 * HOUR, o: 0.9, h: 1, l: 0.9, c: 1, volTao: null, netFlowTao: null, buyTao: 0, sellTao: 0, taoIn: 100, marketCap: 3_000 },
    ]);
  });

  it('keeps 5-minute rows as they are, diffing adjacent buckets only', () => {
    const t0 = bucketStart(NOW) - 2 * CANDLE_MS;
    const out = aggregateCandles([candle(t0, { cumVol: 10 }), candle(t0 + CANDLE_MS, { cumVol: 15 }), candle(t0 + 2 * CANDLE_MS, { cumVol: 12 })], CANDLE_MS);
    expect(out.map((c) => c.volTao)).toEqual([null, 5, null]); // a decreasing counter is not volume
  });

  it('aligns 4h and 1d buckets to UTC', () => {
    const day = Date.UTC(2026, 11, 20);
    const out = aggregateCandles([candle(day + 3 * HOUR), candle(day + 5 * HOUR), candle(day + 23 * HOUR)], 4 * HOUR);
    expect(out.map((c) => c.t)).toEqual([day, day + 4 * HOUR, day + 20 * HOUR]);
    expect(aggregateCandles([candle(day + HOUR), candle(day + 23 * HOUR)], DAY).map((c) => c.t)).toEqual([day]);
    expect(aggregateCandles([], HOUR)).toEqual([]);
  });

  it('shows compacted history as hourly candles on a 5-minute grid, diffing across the switch', () => {
    const cut = bucketStart(NOW, HOUR) - 2 * HOUR;
    const grid = candleGrid(CANDLE_MS, cut);
    expect([grid.bucket(cut - 1), grid.size(cut - HOUR), grid.bucket(cut + 7 * MIN), grid.size(cut)]).toEqual([cut - HOUR, HOUR, cut + 5 * MIN, CANDLE_MS]);
    expect(candleGrid(HOUR, cut).bucket(cut + 61 * MIN)).toBe(cut + HOUR);
    const out = aggregateCandles(
      [
        candle(cut - 2 * HOUR + 55 * MIN, { cumVol: 10 }), // compacted rows sit at their hour's last bucket
        candle(cut - HOUR + 50 * MIN, { cumVol: 30 }),
        candle(cut, { cumVol: 31 }),
        candle(cut + CANDLE_MS, { cumVol: 33 }),
      ],
      grid,
    );
    expect(out.map((c) => [c.t, c.volTao])).toEqual([
      [cut - 2 * HOUR, null],
      [cut - HOUR, 20],
      [cut, 1],
      [cut + CANDLE_MS, 2],
    ]);
  });

  it('takes the index counts for the recent part of a bucket when they are more complete', () => {
    const h = bucketStart(NOW, HOUR) - 3 * HOUR;
    const rows = [
      candle(h + 55 * MIN, { buyTao: 7, buys: 2 }), // compacted: final counters
      candle(h + HOUR, { buyTao: 1, buys: 1 }),
      candle(h + HOUR + 30 * MIN, { sellTao: 2, sells: 1 }),
      candle(h + 2 * HOUR, { buyTao: 5, buys: 3 }),
    ];
    const indexed = {
      from: h + HOUR,
      byBucket: new Map([
        [h, { buyTao: 100, sellTao: 0, buys: 9, sells: 0 }], // before `from`: ignored
        [h + HOUR, { buyTao: 1.5, sellTao: 2, buys: 2, sells: 1 }], // a trade while no row existed
        [h + 2 * HOUR, { buyTao: 1, sellTao: 0, buys: 1, sells: 0 }], // pruned from the index: stored stays
      ]),
    };
    expect(aggregateCandles(rows, HOUR, indexed).map((c) => [c.buyTao, c.sellTao])).toEqual([
      [7, 0],
      [1.5, 2],
      [5, 0],
    ]);
    // a 4h bucket (08:00-12:00) mixing compacted and recent rows adds both parts
    const four = { from: h + HOUR, byBucket: new Map([[bucketStart(h, 4 * HOUR), { buyTao: 9, sellTao: 2, buys: 5, sells: 1 }]]) };
    expect(aggregateCandles(rows, 4 * HOUR, four).map((c) => [c.t, c.buyTao, c.sellTao])).toEqual([[bucketStart(h, 4 * HOUR), 7 + 9, 2]]);
  });

  it('rolls index counts up into grid buckets', () => {
    const cut = bucketStart(NOW, HOUR);
    const counts = [
      { netuid: 64, t: cut - HOUR + 5 * MIN, buyTao: 1, sellTao: 0, buys: 1, sells: 0 },
      { netuid: 64, t: cut - 10 * MIN, buyTao: 0, sellTao: 2, buys: 0, sells: 1 },
      { netuid: 64, t: cut + 5 * MIN, buyTao: 4, sellTao: 0, buys: 1, sells: 0 },
    ];
    expect([...rollUpCounters(counts, candleGrid(CANDLE_MS, cut))]).toEqual([
      [cut - HOUR, { buyTao: 1, sellTao: 2, buys: 1, sells: 1 }],
      [cut + 5 * MIN, { buyTao: 4, sellTao: 0, buys: 1, sells: 0 }],
    ]);
  });
});

describe('MarketService.getCandles', () => {
  const NOW_MS = Date.UTC(2026, 11, 20, 12, 2, 0);
  let db: Db;
  let market: MarketService;
  let seq = 0;
  const trade = (ts: number, side: 'buy' | 'sell', tao: number): TxRecord => {
    const block = 5_000_000 + Math.floor((ts - (NOW_MS - 30 * DAY)) / BLOCK_TIME_MS);
    return {
      id: `${block}-${++seq}-0`,
      block,
      ts,
      extIndex: 1,
      extHash: null,
      eventIndex: seq,
      leg: 0,
      kind: side,
      side,
      netuid: 64,
      originNetuid: null,
      destNetuid: null,
      coldkey: '5Alice',
      destColdkey: null,
      hotkey: null,
      destHotkey: null,
      tao,
      alpha: tao * 10,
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
    };
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    db = new Db(':memory:');
    market = new MarketService({} as never, db, new Bus(), { historyBootstrap: false, historyBootstrapHours: 168, candleRetentionDays: 90 });
  });
  afterEach(() => {
    db.close();
    vi.useRealTimers();
  });

  it('counts trades of buckets that have no candle row (downtime, backfill)', () => {
    const h = bucketStart(NOW_MS, HOUR) - 8 * HOUR;
    // history samples every 15 minutes, as the bootstrap leaves them: no counters
    db.upsertCandles([0, 15, 30, 45, 60].map((m) => candle(h + m * MIN - CANDLE_MS)));
    db.insertTxs([trade(h + 7 * MIN, 'buy', 0.0992), trade(h + 22 * MIN, 'sell', 0.2), trade(h + 41 * MIN, 'sell', 0.0499)]);
    db.refreshCandleCounters(h - HOUR, NOW_MS); // what the index did: none of the trades had a row
    const [c] = market.getCandles(64, '1h', h, h + HOUR - 1);
    expect(c.t).toBe(h);
    expect(c.buyTao).toBeCloseTo(0.0992, 10);
    expect(c.sellTao).toBeCloseTo(0.2499, 10);
    expect(market.getCandles(64, '5m', h, h + HOUR - 1).map((x) => [x.t - h, x.buyTao])).toEqual([
      [10 * MIN, 0],
      [25 * MIN, 0],
      [40 * MIN, 0],
      [55 * MIN, 0],
    ]);
  });

  it('serves the same hourly and daily candles after compaction, and hourly ones for 5m over compacted history', async () => {
    const cut = compactionCutoff(NOW_MS);
    const from = cut - 6 * HOUR;
    const rows: CandleRow[] = [];
    for (let t = from, i = 0; t < cut + 2 * HOUR; t += CANDLE_MS, i++) {
      const p = 1 + (i % 7) / 100;
      rows.push(candle(t, { o: p, h: p + 0.01, l: p - 0.01, c: p, cumVol: i * 3, cumFlow: i % 5 }));
    }
    db.upsertCandles(rows);
    db.insertTxs([trade(cut - 3 * HOUR + MIN, 'buy', 2), trade(cut + 3 * MIN, 'sell', 1)]);
    db.refreshCandleCounters(from, NOW_MS);
    const span = [cut - 7 * HOUR, cut + 2 * HOUR] as const;
    const hourly = market.getCandles(64, '1h', ...span);
    const daily = market.getCandles(64, '1d', ...span);
    const fine = market.getCandles(64, '5m', ...span);
    expect(fine.filter((c) => c.t < cut)).toHaveLength(6); // hourly before the cutoff
    expect(fine.filter((c) => c.t >= cut)).toHaveLength(24);
    expect(fine.find((c) => c.t === cut)?.volTao).toBe(3); // adjacent to the last hourly bucket
    await compactCandles(db, NOW_MS);
    expect(db.candleRange(64, from, cut - 1)).toHaveLength(6);
    expect(market.getCandles(64, '1h', ...span)).toEqual(hourly);
    expect(market.getCandles(64, '1d', ...span)).toEqual(daily);
    expect(market.getCandles(64, '5m', ...span)).toEqual(fine);
    expect(hourly.find((c) => c.t === cut - 3 * HOUR)?.buyTao).toBe(2);
    expect(fine.find((c) => c.t === cut)?.sellTao).toBe(1);
  });
});

describe('buildSpark', () => {
  it('returns the last close of each hour of the last day, then the live price', () => {
    const points = [
      { t: NOW - 30 * HOUR, c: 9 }, // older than 24 h
      { t: bucketStart(NOW - 5 * HOUR, HOUR) + 5 * MIN, c: 1 },
      { t: bucketStart(NOW - 5 * HOUR, HOUR) + 50 * MIN, c: 2 },
      { t: bucketStart(NOW - 2 * HOUR, HOUR) + 10 * MIN, c: 3 },
      { t: bucketStart(NOW, HOUR) + 5 * MIN, c: 4 }, // current hour: replaced by the live price
    ];
    expect(buildSpark(points, NOW, 5, 0)).toEqual([2, 3, 5]);
  });

  it('holds at most 25 points and nothing from before the registration', () => {
    const hourly = Array.from({ length: 48 }, (_, i) => ({ t: NOW - i * HOUR, c: i }));
    const spark = buildSpark(hourly, NOW, -1, 0);
    expect(spark).toHaveLength(25);
    expect(spark[spark.length - 1]).toBe(-1);
    expect(buildSpark(hourly, NOW, 7, NOW - 2.5 * HOUR)).toEqual([2, 1, 7]);
    expect(buildSpark([], NOW, 7, 0)).toEqual([7]);
  });
});

describe('indexTo100', () => {
  it('rebases at the first positive point', () => {
    expect(
      indexTo100([
        { t: 1, v: 0 },
        { t: 2, v: 2 },
        { t: 3, v: 3 },
        { t: 4, v: 1 },
      ]),
    ).toEqual([
      { t: 2, v: 100 },
      { t: 3, v: 150 },
      { t: 4, v: 50 },
    ]);
    expect(indexTo100([{ t: 1, v: 0 }])).toEqual([]);
  });
});

describe('history bootstrap planning', () => {
  it('samples every 15 minutes over the last day, then hourly, newest first', () => {
    const plan = planHistorySamples({ now: NOW, hours: 48, covered: new Set() });
    const quarter = plan.filter((s) => s > NOW - DAY);
    expect(quarter.length).toBe(96);
    expect(quarter[0]).toBe(bucketStart(NOW, 15 * MIN));
    expect(quarter.every((s, i) => i === 0 || quarter[i - 1] - s === 15 * MIN)).toBe(true);
    const hourly = plan.filter((s) => s <= NOW - DAY);
    expect(hourly.every((s) => s % HOUR === 0)).toBe(true);
    // one step beyond the range so the longest window has a baseline
    expect(Math.min(...plan)).toBeLessThanOrEqual(NOW - 48 * HOUR);
    expect(Math.min(...plan)).toBeGreaterThan(NOW - 49 * HOUR - HOUR);
    expect(new Set(plan.map(sampleBucket)).size).toBe(plan.length);
  });

  it('uses 15-minute samples only over shorter ranges and skips covered buckets (resumable)', () => {
    const plan = planHistorySamples({ now: NOW, hours: 6, covered: new Set() });
    expect(plan.filter((s) => s >= NOW - 6 * HOUR)).toHaveLength(24);
    expect(plan.every((s) => s >= NOW - 7 * HOUR)).toBe(true);
    const covered = new Set(plan.slice(0, 10).map(sampleBucket));
    const rest = planHistorySamples({ now: NOW, hours: 6, covered });
    expect(rest).toEqual(plan.slice(10));
    expect(planHistorySamples({ now: NOW, hours: 6, covered: new Set(plan.map(sampleBucket)) })).toEqual([]);
  });

  it('stores a sample in the bucket it closes, whichever side of the sample time its block landed on', () => {
    const s = bucketStart(NOW, 15 * MIN); // 12:30:00
    expect(sampleBucket(s)).toBe(s - CANDLE_MS); // the 12:25 bucket ends at 12:30
    // blocks 2 s before and 9 s after 12:30 land in different buckets by their own time, not by the sample's
    expect(bucketStart(s - 2_000)).not.toBe(bucketStart(s + 9_000));
    const light = (ts: number): LightSnapshot => ({ block: 1, hash: '0x01', ts, specVersion: 600, rows: [{ netuid: 0, price: 1, taoIn: 1, alphaIn: 0, alphaOut: 0, cumVolumeTao: 0, cumNetUserFlowTao: 0, registeredAt: 0 }] });
    expect(lightCandles(light(s - 2_000), sampleBucket(s))[0].t).toBe(s - CANDLE_MS);
    expect(lightCandles(light(s + 9_000), sampleBucket(s))[0].t).toBe(s - CANDLE_MS);
    // the planner and the store agree on the key, so a stored sample is not planned again
    const plan = planHistorySamples({ now: NOW, hours: 1, covered: new Set([sampleBucket(s)]) });
    expect(plan).not.toContain(s);
    expect(plan).toContain(s - 15 * MIN);
  });

  it('counts a bucket as covered only when its candles carry the flow counter', () => {
    const t = bucketStart(NOW) - 10 * CANDLE_MS;
    const rows = [candle(t, { netuid: 0, cumFlow: 5 }), candle(t + CANDLE_MS, { netuid: 0, cumFlow: null }), candle(t + 2 * CANDLE_MS, { netuid: 0, cumFlow: 0 })];
    expect([...flowCoveredBuckets(rows)]).toEqual([t, t + 2 * CANDLE_MS]);
  });

  it('merges a sample into the rows of its bucket without touching their prices or trade counters', () => {
    const t = bucketStart(NOW) - 3 * CANDLE_MS;
    const live = candle(t, { netuid: 64, o: 0.04, h: 0.06, l: 0.03, c: 0.05, cumFlow: null, cumVol: 70, buyTao: 12, buys: 3 });
    const full = candle(t, { netuid: 9, cumFlow: 4, cumVol: 8 });
    const sample = [
      candle(t, { netuid: 64, o: 0.051, h: 0.051, l: 0.051, c: 0.051, cumFlow: 123, cumVol: 71 }),
      candle(t, { netuid: 9, cumFlow: 5, cumVol: 9 }),
      candle(t, { netuid: 12, cumFlow: 1 }),
    ];
    const { insert, update } = mergeSampleRows(sample, new Map([[64, live], [9, full]]));
    expect(insert.map((r) => r.netuid)).toEqual([12]);
    // SN64 gains the flow counter it lacked; everything it had stays
    expect(update).toEqual([{ ...live, cumFlow: 123 }]);
  });

  it('estimates blocks and registration times from 12 s blocks', () => {
    const ref = { block: 9_768_208, ts: NOW };
    expect(estimateBlock(NOW - DAY, ref)).toBe(9_768_208 - 7_200);
    expect(estimateBlock(NOW - 18_000, ref)).toBe(9_768_208 - 2); // rounds to the nearest block
    expect(registrationTime(9_768_208 - 300, ref)).toBe(NOW - HOUR);
  });

  it('turns a light snapshot into flat candles', () => {
    const light: LightSnapshot = {
      block: 1,
      hash: '0x01',
      ts: NOW,
      specVersion: 600,
      rows: [
        { netuid: 0, price: 1, taoIn: 5e6, alphaIn: 0, alphaOut: 0, cumVolumeTao: 0, cumNetUserFlowTao: -1, registeredAt: 0 },
        { netuid: 64, price: 0.05, taoIn: 100, alphaIn: 2_000, alphaOut: 3_000, cumVolumeTao: 77, cumNetUserFlowTao: null, registeredAt: 10 },
      ],
    };
    const [root, sn64] = lightCandles(light);
    expect(root).toMatchObject({ netuid: 0, t: bucketStart(NOW), c: 1, mcap: null });
    expect(sn64).toEqual({
      netuid: 64,
      t: bucketStart(NOW),
      o: 0.05,
      h: 0.05,
      l: 0.05,
      c: 0.05,
      taoIn: 100,
      alphaIn: 2_000,
      alphaOut: 3_000,
      cumVol: 77,
      cumFlow: null,
      mcap: 250,
      buyTao: 0,
      sellTao: 0,
      buys: 0,
      sells: 0,
    });
  });
});

describe('window coverage with index gaps', () => {
  const tsOfBlock = (n: number): number => NOW - (10_000 - n) * BLOCK_TIME_MS;
  const skip = (n: number): ReturnType<typeof addSkip> => addSkip([], n, { afterTs: tsOfBlock(n - 1), reason: 'x', now: NOW });

  it('keeps the stable index start while a window is fully indexed', () => {
    expect(windowIndexStart(NOW - 3 * DAY, [], NOW - DAY, NOW)).toBe(NOW - 3 * DAY);
    expect(windowIndexStart(null, [], NOW - DAY, NOW)).toBeNull();
    // a gap before the window does not matter
    const old = closeGaps(skip(10_000 - 400), 10_000 - 399, tsOfBlock(10_000 - 399));
    expect(windowIndexStart(NOW - 3 * DAY, old, NOW - HOUR, NOW)).toBe(NOW - 3 * DAY);
  });

  it('starts a window that reaches into a gap after the gap, so it reads as partly indexed', () => {
    const gap = closeGaps(skip(10_000 - 100), 10_000 - 99, tsOfBlock(10_000 - 99)); // 20 minutes ago
    const from = windowIndexStart(NOW - 3 * DAY, gap, NOW - HOUR, NOW);
    expect(from).toBe(tsOfBlock(10_000 - 99));
    const w = computeWindow(input({ indexStart: from }));
    expect(w.indexedFrom).toBe(tsOfBlock(10_000 - 99));
  });
});

function snapshotRow(over: Partial<SubnetSnapshotRow> = {}): SubnetSnapshotRow {
  return {
    netuid: 64,
    name: 'Chutes',
    symbol: 'ש',
    state: 'Started',
    ownerColdkey: '5Owner',
    ownerHotkey: '5OwnerHot',
    identity: null,
    registeredAt: 1_000_000,
    startedAt: 1_000_100,
    ageDays: 120,
    emissionEnabled: true,
    tempo: 360,
    lastStep: 9_768_000,
    blocksSinceLastStep: 208,
    nextEpochBlock: 9_768_360,
    price: 0.05,
    priceUsd: 8.4,
    emaPrice: 0.049,
    fastEmaPrice: 0.051,
    taoIn: 178_883,
    alphaIn: 3_418_315,
    alphaOut: 3_561_549,
    alphaTotal: 6_979_864,
    alphaStaked: 2_602_569,
    protocolAlpha: 679_177,
    alphaBurned: 279_514,
    alphaCirculating: 2_602_858,
    quoteWeight: 0.5,
    feeRate: 33,
    feePct: 0.0503,
    marketCap: 348_993,
    marketCapUsd: 58_630_000,
    outMarketCap: 178_077,
    circMarketCap: 130_143,
    fdv: 1_050_000,
    poolTvlTao: 349_799,
    exitLiquidityTao: 91_266,
    rootStakeTao: null,
    emissionShare: 0.071,
    taoEmission: 0.0355,
    taoEmissionPerDay: 255.6,
    taoInjected: 0.0067,
    chainBuyTao: 0.0288,
    chainBuyTaoPerDay: 207.2,
    alphaEmission: 1,
    alphaInjected: 0.5,
    emittedAlphaValuePerDay: 360,
    pendingAlphaEmission: 10,
    burnRate: 0.41,
    stakerApr: 0.278,
    gate: {
      rawEmaPrice: 0.049,
      effectivePrice: 0.0489,
      maturityDiscount: 0.998,
      priceGateMult: 0.9986,
      flowRank: 126,
      unmaturedTao: 3,
      initialFundingTao: 0,
      stage1Share: 0.05,
      gateDistance: 4.2,
    },
    flow: { creditedFlowTao: -1_573, decayingNetFlowTao: -1_539, unmaturedTao: 34, rank: 126 },
    cumNetUserFlowTao: -80_511,
    cumVolumeTao: 1_234_567,
    impactPct: { buy10: 0.01, buy100: 0.1, buy1000: 0.6, sell10: -0.01, sell100: -0.1, sell1000: -0.6 },
    ...over,
  };
}

describe('buildSummary', () => {
  const nullWindows = { '1h': emptyWindow(), '24h': emptyWindow(), '7d': emptyWindow() };

  it('maps a snapshot row with null windows when no history exists', () => {
    const row = snapshotRow();
    const s = buildSummary(row, { taoUsd: null, windows: nullWindows, spark24h: [0.05], lastTradeAt: null, lending: undefined, block: 9_768_208 });
    expect(s).toMatchObject({
      netuid: 64,
      name: 'Chutes',
      price: 0.05,
      priceUsd: null,
      marketCap: 348_993,
      circMarketCap: 130_143,
      taoEmissionPerDay: 255.6,
      burnRate: 0.41,
      impact: row.impactPct,
      shortInterestAlpha: null,
      borrowRateBps: null,
      spark24h: [0.05],
      lastTradeAt: null,
      updatedBlock: 9_768_208,
    });
    expect(s.gate).toEqual({ effectivePrice: 0.0489, maturityDiscount: 0.998, priceGateMult: 0.9986, flowRank: 126, unmaturedTao: 3, gateDistance: 4.2 });
    expect(s.flow).toEqual(row.flow);
    for (const w of Object.values(s.windows)) expect(Object.values(w).every((v) => v === null)).toBe(true);
    // exactly the contract's keys: nothing internal leaks into the API
    expect(Object.keys(s).sort()).toEqual(
      [
        'netuid', 'name', 'symbol', 'state', 'ownerColdkey', 'ownerHotkey', 'identity', 'registeredAt', 'startedAt', 'ageDays',
        'emissionEnabled', 'tempo', 'nextEpochBlock', 'price', 'priceUsd', 'emaPrice', 'fastEmaPrice', 'taoIn', 'alphaIn', 'alphaOut',
        'alphaStaked', 'protocolAlpha', 'alphaBurned', 'alphaCirculating', 'feePct', 'marketCap', 'circMarketCap', 'fdv', 'poolTvlTao',
        'exitLiquidityTao', 'rootStakeTao', 'emissionShare', 'taoEmissionPerDay', 'chainBuyTaoPerDay', 'emittedAlphaValuePerDay',
        'burnRate', 'stakerApr', 'gate', 'flow', 'impact', 'shortInterestAlpha', 'borrowRateBps', 'windows', 'spark24h', 'lastTradeAt', 'updatedBlock',
      ].sort(),
    );
  });

  it('prices in USD with the effective rate and adds lending data', () => {
    const s = buildSummary(snapshotRow({ gate: null, flow: null }), {
      taoUsd: 200,
      windows: nullWindows,
      spark24h: [],
      lastTradeAt: 123,
      lending: { shortInterestAlpha: 8_000, borrowRateBps: 1_800, stakerYieldBps: 2_700 },
      block: 1,
    });
    expect(s.priceUsd).toBeCloseTo(10, 12);
    expect(s.shortInterestAlpha).toBe(8_000);
    expect(s.borrowRateBps).toBe(1_800);
    expect(s.gate).toBeNull();
    expect(s.flow).toBeNull();
    expect(s.lastTradeAt).toBe(123);
  });
});

describe('buildNetwork', () => {
  const snap = {
    block: 10,
    hash: '0x',
    ts: NOW,
    specVersion: 600,
    taoUsd: 168,
    taoUsdAccepted: 167,
    taoUsdFedAt: 5,
    blockEmission: 0.5,
    dailyEmission: 3_600,
    totalIssuance: 10_000_000,
    subnetCount: 129,
    sumSpotPrices: 1.12,
    sumEmaPrices: 1.07,
    rootSellActive: true,
    emissionGate: {
      priceGateEnabled: true,
      flowGateEnabled: false,
      maturityLambda: 1,
      gateBarTheta: 0.0042,
      gateExponent: 3,
      barRank: 48,
      flowDecayRateBlocks: 1,
      flowMaturityRateBlocks: 1,
    },
    subnets: [],
    missing: [],
  } satisfies MarketSnapshot;

  it('maps globals and the price source', () => {
    expect(buildNetwork(snap, { value: 168, source: 'chain' }, 1_234)).toEqual({
      block: 10,
      ts: NOW,
      taoUsd: 168,
      taoUsdSource: 'chain',
      blockEmission: 0.5,
      dailyEmission: 3_600,
      totalIssuance: 10_000_000,
      subnetCount: 129,
      sumEmaPrices: 1.07,
      rootSellActive: true,
      gateBarTheta: 0.0042,
      barRank: 48,
      registrationCostTao: 1_234,
    });
    const old = buildNetwork({ ...snap, emissionGate: null }, { value: null, source: null }, null);
    expect(old).toMatchObject({ gateBarTheta: null, barRank: null, taoUsd: null, taoUsdSource: null, registrationCostTao: null });
  });
});

describe('parseCoinGeckoUsd', () => {
  it('reads the simple-price shape and rejects anything else', () => {
    expect(parseCoinGeckoUsd({ bittensor: { usd: 168.75 } })).toBe(168.75);
    for (const bad of [null, 'x', {}, { bittensor: null }, { bittensor: { usd: '168' } }, { bittensor: { usd: 0 } }, { bittensor: { usd: Number.NaN } }]) {
      expect(parseCoinGeckoUsd(bad)).toBeNull();
    }
  });
});
