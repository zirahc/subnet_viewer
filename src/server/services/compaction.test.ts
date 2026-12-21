import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TxRecord } from '../../shared/types.js';
import { CANDLE_MS, Db, META, type CandleRow } from '../db.js';
import {
  COMPACT_AFTER_MS,
  compactCandleGroup,
  compactCandles,
  compactedTo,
  compactionCutoff,
  moreComplete,
  planCompaction,
  reopenCompactedHour,
} from './compaction.js';
import { aggregateCandles } from './market.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 20, 12, 34, 56);
const CUTOFF = compactionCutoff(NOW);

function candle(netuid: number, t: number, over: Partial<CandleRow> = {}): CandleRow {
  return {
    netuid,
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

let txSeq = 0;
function trade(netuid: number, ts: number, side: 'buy' | 'sell', tao: number): TxRecord {
  const block = 1_000_000 + Math.floor((ts - (NOW - 30 * DAY)) / 12_000);
  return {
    id: `${block}-${++txSeq}-0`,
    block,
    ts,
    extIndex: 1,
    extHash: null,
    eventIndex: txSeq,
    leg: 0,
    kind: side,
    side,
    netuid,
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
}

/** Deterministic 5-minute rows of one subnet over [from, to), `skip` buckets left out. */
function series(netuid: number, from: number, to: number, skip: (t: number) => boolean = () => false): CandleRow[] {
  const out: CandleRow[] = [];
  let price = netuid / 10;
  let cumVol = 1_000;
  let cumFlow = 0;
  let i = 0;
  for (let t = from; t < to; t += CANDLE_MS, i++) {
    const o = price;
    price *= 1 + (((i * 7919) % 13) - 6) / 1_000;
    cumVol += (i * 31) % 17;
    cumFlow += ((i * 13) % 9) - 4;
    if (skip(t)) continue;
    out.push(
      candle(netuid, t, {
        o,
        h: Math.max(o, price) * 1.01,
        l: Math.min(o, price) * 0.99,
        c: price,
        taoIn: 100 + i,
        alphaIn: 1_000 + i,
        alphaOut: 2_000 + i,
        cumVol,
        cumFlow,
        mcap: price * (3_000 + 2 * i),
      }),
    );
  }
  return out;
}

const withoutCounters = <T extends { buyTao: number; sellTao: number }>(c: T): Omit<T, 'buyTao' | 'sellTao'> => {
  const { buyTao: _b, sellTao: _s, ...rest } = c;
  return rest;
};

describe('compaction helpers', () => {
  const h = CUTOFF - 3 * HOUR;

  it('puts the cutoff on the hour, COMPACT_AFTER_MS back', () => {
    expect(CUTOFF % HOUR).toBe(0);
    expect(NOW - CUTOFF).toBeGreaterThanOrEqual(COMPACT_AFTER_MS);
    expect(NOW - CUTOFF).toBeLessThan(COMPACT_AFTER_MS + HOUR);
  });

  it('prefers the count with more trades, then more turnover', () => {
    const a = { buyTao: 5, sellTao: 0, buys: 1, sells: 0 };
    const b = { buyTao: 1, sellTao: 1, buys: 1, sells: 1 };
    expect(moreComplete(a, b)).toEqual(b);
    expect(moreComplete(b, a)).toEqual(b);
    expect(moreComplete(a, { ...a, buyTao: 6 })).toEqual({ ...a, buyTao: 6 });
    expect(moreComplete(a, { buyTao: 0, sellTao: 0, buys: 0, sells: 0 })).toEqual(a);
  });

  it('merges one subnet-hour like an hourly aggregate, at the last member', () => {
    const members = [
      candle(64, h, { o: 2, h: 2.5, l: 1.9, c: 2.2, cumVol: 10, cumFlow: 1, buyTao: 1, buys: 1 }),
      candle(64, h + 10 * MIN, { o: null, h: null, l: null, c: null, sellTao: 3, sells: 2 }),
      candle(64, h + 20 * MIN, { o: 2.2, h: 3, l: 2, c: 2.8, taoIn: 7, cumVol: 20, cumFlow: -4 }),
      candle(64, h + 50 * MIN, { o: 2.8, h: 2.9, l: 1.5, c: 1.6, taoIn: null, alphaIn: 9, cumVol: null, cumFlow: 6, mcap: 42 }),
    ];
    expect(compactCandleGroup(members)).toEqual(
      candle(64, h + 50 * MIN, { o: 2, h: 3, l: 1.5, c: 1.6, taoIn: 7, alphaIn: 9, cumVol: 20, cumFlow: 6, mcap: 42, buyTao: 1, sellTao: 3, buys: 1, sells: 2 }),
    );
    // the index saw more trades than the rows' counters
    const indexed = { buyTao: 4, sellTao: 3, buys: 3, sells: 2 };
    expect(compactCandleGroup(members, indexed)).toMatchObject(indexed);
    // ... or fewer (its rows were pruned): the stored counters stay
    expect(compactCandleGroup(members, { buyTao: 1, sellTao: 0, buys: 1, sells: 0 })).toMatchObject({ buyTao: 1, sellTao: 3, buys: 1, sells: 2 });
    expect(compactCandleGroup([members[0]])).toEqual(members[0]);
  });

  it('plans one row per subnet and hour and nothing for hours already compacted', () => {
    const rows = [candle(64, h + 5 * MIN), candle(3, h), candle(64, h), candle(64, h + HOUR + 55 * MIN), candle(3, h + HOUR, { buys: 1, buyTao: 2 })];
    const plan = planCompaction(rows, [{ netuid: 3, t: h + HOUR, buyTao: 2, sellTao: 1, buys: 1, sells: 1 }]);
    expect(plan.remove).toEqual([{ netuid: 64, from: h, to: h + HOUR }]);
    expect(plan.upsert.map((r) => [r.netuid, r.t])).toEqual([
      [64, h + 5 * MIN],
      [3, h + HOUR], // a single row whose counters the index completes
    ]);
    expect(plan.upsert[1]).toMatchObject({ buyTao: 2, sellTao: 1, buys: 1, sells: 1 });
    const compacted = [plan.upsert[0], candle(3, h), candle(64, h + HOUR + 55 * MIN), plan.upsert[1]];
    expect(planCompaction(compacted, [{ netuid: 3, t: h + HOUR, buyTao: 2, sellTao: 1, buys: 1, sells: 1 }])).toEqual({ remove: [], upsert: [] });
  });
});

describe('compactCandles', () => {
  let db: Db;
  beforeEach(() => {
    db = new Db(':memory:');
  });
  afterEach(() => {
    db.close();
  });

  const start = CUTOFF - 30 * HOUR;
  const end = CUTOFF + 2 * HOUR;
  // downtime: no rows for half an hour, and a missing last bucket in another hour
  const gap = (t: number): boolean => (t >= CUTOFF - 20 * HOUR && t < CUTOFF - 20 * HOUR + 30 * MIN) || t === CUTOFF - 4 * HOUR - CANDLE_MS;

  function seed(): { rows: CandleRow[]; trades: TxRecord[] } {
    const rows = [...series(64, start, end, gap), ...series(3, start, end)];
    db.upsertCandles(rows);
    const trades = [
      trade(64, CUTOFF - 20 * HOUR + 7 * MIN, 'buy', 2.5), // during the downtime: no candle row
      trade(64, CUTOFF - 20 * HOUR + 40 * MIN, 'sell', 1.25),
      trade(64, CUTOFF - 3 * HOUR + 1_000, 'buy', 4),
      trade(3, CUTOFF - 3 * HOUR + 2_000, 'sell', 8),
      trade(64, CUTOFF + 10 * MIN, 'buy', 16), // after the cutoff: stays 5-minute
    ];
    db.insertTxs(trades);
    // what live operation leaves: counters only on buckets that had a row when the trades were indexed
    db.refreshCandleCounters(start, end);
    return { rows, trades };
  }

  it('merges each subnet-hour older than the cutoff into one row that aggregates like the 5-minute rows', async () => {
    const { rows } = seed();
    const before = { 64: db.candleRange(64, start, end), 3: db.candleRange(3, start, end) };
    const result = await compactCandles(db, NOW, { batchHours: 7 });
    expect(result.batches).toBe(5); // 30 hours in 7-hour batches
    expect(result.read).toBe(rows.filter((r) => r.t < CUTOFF).length);
    expect(compactedTo(db)).toBe(CUTOFF);

    for (const netuid of [64, 3] as const) {
      const after = db.candleRange(netuid, start, end);
      const old = after.filter((r) => r.t < CUTOFF);
      expect(old).toHaveLength(30);
      expect(new Set(old.map((r) => Math.floor(r.t / HOUR))).size).toBe(30);
      // the 5-minute rows after the cutoff are untouched
      expect(after.filter((r) => r.t >= CUTOFF)).toEqual(before[netuid].filter((r) => r.t >= CUTOFF));
      for (const tf of [HOUR, 4 * HOUR, DAY]) {
        expect(aggregateCandles(after, tf).map(withoutCounters)).toEqual(aggregateCandles(before[netuid], tf).map(withoutCounters));
      }
    }
    // the compacted row sits at its hour's last bucket and closes the hour like it
    const hour = CUTOFF - 5 * HOUR;
    const compacted = db.candleRange(64, hour, hour + HOUR - 1);
    expect(compacted).toHaveLength(1);
    expect(compacted[0].t).toBe(hour + HOUR - 2 * CANDLE_MS); // its last bucket was missing
    expect(compacted[0].c).toBe(before[64].filter((r) => r.t < hour + HOUR).at(-1)?.c);
  });

  it('counts every trade of the hour, including those made while no candle row existed', async () => {
    seed();
    const downtime = CUTOFF - 20 * HOUR;
    // the buy fell into the downtime, the sell into a bucket that had a row
    const stored = db.candleRange(64, downtime, downtime + HOUR - 1);
    expect(stored.reduce((s, r) => s + r.buyTao, 0)).toBe(0);
    expect(stored.reduce((s, r) => s + r.sellTao, 0)).toBe(1.25);
    await compactCandles(db, NOW);
    expect(db.candleRange(64, downtime, downtime + HOUR - 1)).toEqual([expect.objectContaining({ buyTao: 2.5, sellTao: 1.25, buys: 1, sells: 1 })]);
    expect(db.candleRange(64, CUTOFF - 3 * HOUR, CUTOFF - 2 * HOUR - 1)).toEqual([expect.objectContaining({ buyTao: 4, buys: 1 })]);
    expect(db.candleRange(3, CUTOFF - 3 * HOUR, CUTOFF - 2 * HOUR - 1)).toEqual([expect.objectContaining({ sellTao: 8, sells: 1 })]);
  });

  it('keeps baselines, closes and ranges of the readers', async () => {
    seed();
    const from = start + HOUR;
    const closes = db.closesSince(from).get(64);
    const highLow = db.highLowSince(from).get(64);
    const hourEnd = CUTOFF - 10 * HOUR;
    const base = db.candlesAtOrBefore(hourEnd - 1, hourEnd - HOUR).get(64);
    await compactCandles(db, NOW);
    expect(db.closesSince(from).get(64)).toEqual(closes);
    expect(db.highLowSince(from).get(64)).toEqual(highLow);
    // state at the end of the hour: the hour's close and counters as of its last bucket
    expect(withoutCounters(db.candlesAtOrBefore(hourEnd - 1, hourEnd - HOUR).get(64) ?? candle(0, 0))).toEqual({
      ...withoutCounters(base ?? candle(0, 0)),
      o: expect.any(Number),
      h: expect.any(Number),
      l: expect.any(Number),
      buys: expect.any(Number),
      sells: expect.any(Number),
    });
  });

  it('does nothing on a second run and skips empty stretches', async () => {
    seed();
    db.upsertCandles(series(64, CUTOFF - 40 * DAY, CUTOFF - 40 * DAY + 2 * HOUR));
    const first = await compactCandles(db, NOW, { batchHours: 2 });
    expect(first.batches).toBe(16); // 1 for the old 2 hours, 15 for the last 30 hours; the 38 empty days are skipped
    expect(await compactCandles(db, NOW)).toEqual({ batches: 0, read: 0, removed: 0, written: 0 });
    // an hour later the next hour is due
    const later = await compactCandles(db, NOW + HOUR);
    expect(later.batches).toBe(1);
    expect(compactedTo(db)).toBe(CUTOFF + HOUR);
  });

  it('merges rows written behind the frontier again', async () => {
    seed();
    await compactCandles(db, NOW);
    const hour = CUTOFF - 5 * HOUR;
    const [compacted] = db.candleRange(64, hour, hour + HOUR - 1);
    // a history sample fills the hour's missing last bucket; a skipped block indexed late adds a trade
    const late = hour + HOUR - CANDLE_MS;
    db.transaction(() => {
      db.insertMissingCandles([candle(64, late, { o: 9, h: 9, l: 9, c: 9, cumVol: 1e6 })]);
      expect(reopenCompactedHour(db, late)).toBe(true);
    });
    db.insertTxs([trade(64, hour + 1_000, 'sell', 0.5)]);
    expect(compactedTo(db)).toBe(hour);
    expect(reopenCompactedHour(db, CUTOFF)).toBe(false);
    const again = await compactCandles(db, NOW);
    expect(again.batches).toBe(3); // the reopened hour, then the rest up to the cutoff (2-hour batches)
    expect(db.candleRange(64, hour, hour + HOUR - 1)).toEqual([
      { ...compacted, t: late, h: 9, c: 9, taoIn: 100, alphaIn: 1_000, alphaOut: 2_000, cumVol: 1e6, cumFlow: 0, mcap: 3_000, sellTao: 0.5, sells: 1 },
    ]);
  });

  it('keeps stored counters once the index has pruned the trades', async () => {
    seed();
    await compactCandles(db, NOW);
    const downtime = CUTOFF - 20 * HOUR;
    db.pruneTxs(NOW);
    db.setMeta(META.candlesCompactedTo, start);
    await compactCandles(db, NOW);
    expect(db.candleRange(64, downtime, downtime + HOUR - 1)).toEqual([expect.objectContaining({ buyTao: 2.5, sellTao: 1.25 })]);
  });

  it('stops when aborted and resumes from the frontier', async () => {
    seed();
    const ac = new AbortController();
    ac.abort();
    expect((await compactCandles(db, NOW, { signal: ac.signal })).batches).toBe(0);
    expect(compactedTo(db)).toBeNull();
    expect(db.getMeta(META.candlesCompactedTo)).toBeNull();
    await compactCandles(db, NOW);
    expect(compactedTo(db)).toBe(CUTOFF);
  });

  it('moves the frontier to the cutoff on an empty database', async () => {
    expect(await compactCandles(db, NOW)).toEqual({ batches: 0, read: 0, removed: 0, written: 0 });
    expect(compactedTo(db)).toBe(CUTOFF);
  });
});
