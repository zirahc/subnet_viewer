import { describe, expect, it } from 'vitest';
import { summary, txRecord } from './fixtures';
import {
  bornAtOf,
  capWeightedSeries,
  isTapeTrade,
  isWhaleTrade,
  liveView,
  momentumOf,
  ownerActionText,
  partialSince,
  pressureOf,
  quickBuyQuote,
  rebaseChange,
  shownPrice,
  watchlistTotals,
} from './metrics';

const NB = '\u00a0';

describe('shownPrice', () => {
  it('rounds to the significant digits fmtPrice shows', () => {
    expect(shownPrice(0.0523312)).toBe(0.05233);
    expect(shownPrice(0.0523349)).toBe(0.05233);
    expect(shownPrice(1)).toBe(1);
    expect(shownPrice(123.456)).toBe(123.5);
    expect(shownPrice(0)).toBe(0);
  });
});

describe('rebaseChange', () => {
  it('keeps the window open fixed and closes at the live price', () => {
    // open = 0.05 / 1.25 = 0.04; live 0.044 → +10%
    expect(rebaseChange(0.044, 0.05, 0.25)).toBeCloseTo(0.1, 10);
  });
  it('falls back to the snapshot change, and is null without history', () => {
    expect(rebaseChange(null, 0.05, 0.25)).toBe(0.25);
    expect(rebaseChange(0.04, 0.05, null)).toBeNull();
    expect(rebaseChange(0.04, 0.05, -1)).toBeNull();
  });
});

describe('momentumOf / liveView', () => {
  it('measures price against the slow EMA', () => {
    expect(momentumOf(0.055, 0.05)).toBeCloseTo(0.1, 10);
    expect(momentumOf(0.055, 0)).toBeNull();
  });

  it('scales market caps with the live price and leaves root without momentum', () => {
    const s = summary(64, { price: 0.05, marketCap: 1000, circMarketCap: 500, windows: { '24h': { priceChange: 0 } } });
    const v = liveView(s, 0.06);
    expect(v.price).toBe(0.06);
    expect(v.marketCap).toBeCloseTo(1200, 8);
    expect(v.circMarketCap).toBeCloseTo(600, 8);
    expect(v.change24h).toBeCloseTo(0.2, 10);
    expect(liveView(s, null).price).toBe(0.05);
    expect(liveView(summary(0, { price: 1, emaPrice: 1, marketCap: null }), 1).momentum).toBeNull();
  });
});

describe('pressureOf', () => {
  it('splits indexed buys and sells', () => {
    const p = pressureOf({
      priceChange: null,
      high: null,
      low: null,
      volumeTao: null,
      netFlowTao: null,
      buyTao: 300,
      sellTao: 100,
      buys: 12,
      sells: 4,
      largestTradeTao: null,
      indexedFrom: 1234,
    });
    expect(p).toEqual({ buyTao: 300, sellTao: 100, buys: 12, sells: 4, buyShare: 0.75, net: 200, partialSince: 1234 });
  });
  it('is null without index data and has no share when nothing traded', () => {
    expect(pressureOf(summary(1).windows['1h'])).toBeNull();
    expect(pressureOf({ ...summary(1).windows['1h'], buyTao: 0, sellTao: 0 })?.buyShare).toBeNull();
  });
});

describe('quickBuyQuote', () => {
  // SN120 at #9,768,146 (A_market.md §3.2): 100 TAO buys 2,384.83 α at +0.1864% impact.
  const sn120 = summary(120, { price: 0.041853682, taoIn: 73_507.8, alphaIn: 1_756_303.7, feePct: 0.05035 });

  it('uses the impact table for standard sizes', () => {
    const q = quickBuyQuote({ ...sn120, impact: { buy10: 0.06, buy100: 0.1864, buy1000: 1.41, sell10: 0, sell100: 0, sell1000: 0 } }, 100);
    expect(q?.source).toBe('impact');
    expect(q?.impactPct).toBe(0.1864);
    expect(q?.alphaOut).toBeCloseTo(2384.83, 1);
  });

  it('falls back to the weighted-pool formula on the snapshot reserves', () => {
    const q = quickBuyQuote(sn120, 100);
    expect(q?.source).toBe('offline');
    expect(q?.alphaOut).toBeCloseTo(2384.83, 0);
    expect(q?.impactPct).toBeCloseTo(0.1864, 2);
    // 1,000 TAO: 23,560.38 α at +1.4108%.
    const big = quickBuyQuote(sn120, 1000);
    expect(big?.alphaOut).toBeCloseTo(23_560.4, -1);
    expect(big?.impactPct).toBeCloseTo(1.41, 1);
  });

  it('has no quote for root or an empty pool', () => {
    expect(quickBuyQuote(summary(0, { price: 1 }), 100)).toBeNull();
    expect(quickBuyQuote({ ...sn120, taoIn: 0 }, 100)).toBeNull();
    expect(quickBuyQuote(sn120, 0)).toBeNull();
  });
});

describe('isWhaleTrade', () => {
  it('is the one rule behind the WHALE badge and the tape', () => {
    expect(isTapeTrade).toBe(isWhaleTrade);
    // A τ500 TAO transfer is big but not a pool trade: no WHALE badge.
    expect(isWhaleTrade(txRecord(1, 1, { tao: 500, side: 'neutral', kind: 'tao_transfer', netuid: null }), 50)).toBe(false);
    // A small trade that moves 1% of a pool is a whale trade.
    expect(isWhaleTrade(txRecord(1, 1, { tao: 3, poolPct: 0.0102 }), 50)).toBe(true);
  });
});

describe('isTapeTrade', () => {
  it('keeps whale-sized or pool-moving alpha trades only', () => {
    expect(isTapeTrade(txRecord(1, 1, { tao: 60 }), 50)).toBe(true);
    expect(isTapeTrade(txRecord(1, 1, { tao: 5, poolPct: 0.012 }), 50)).toBe(true);
    expect(isTapeTrade(txRecord(1, 1, { tao: 5, poolPct: 0.002 }), 50)).toBe(false);
    expect(isTapeTrade(txRecord(1, 1, { tao: 500, side: 'neutral', kind: 'transfer' }), 50)).toBe(false);
    expect(isTapeTrade(txRecord(1, 1, { tao: 500, netuid: 0, kind: 'root_stake' }), 50)).toBe(false);
    expect(isTapeTrade(txRecord(1, 1, { tao: 500, success: false }), 50)).toBe(false);
  });
});

describe('ownerActionText', () => {
  it('phrases owner trades with alpha and TAO', () => {
    expect(ownerActionText(txRecord(1, 1, { kind: 'sell', side: 'sell', alpha: 1200, tao: 64.5 }), 'β')).toBe(`sold 1,200${NB}β (τ64.50)`);
    expect(ownerActionText(txRecord(1, 1, { kind: 'buy', side: 'buy', alpha: 20, tao: 1 }), 'β')).toBe(`bought 20.00${NB}β (τ1.00)`);
  });
  it('names composite legs, root stakes and other kinds', () => {
    expect(
      ownerActionText(txRecord(1, 1, { kind: 'move', side: 'sell', netuid: 64, originNetuid: 64, destNetuid: 5, alpha: 10, tao: 0.5 }), 'α'),
    ).toBe(`moved 10.00${NB}α (τ0.50) to SN5`);
    expect(ownerActionText(txRecord(1, 1, { kind: 'root_stake', side: 'buy', netuid: 0, alpha: null, tao: 10 }), 'τ')).toBe('staked τ10.00');
    expect(ownerActionText(txRecord(1, 1, { kind: 'burn', side: 'neutral', alpha: 5, tao: 0.25 }), 'α')).toBe(`burned 5.00${NB}α (τ0.25)`);
  });
});

describe('partialSince', () => {
  const ref = { block: 1_000_000, ts: 1_800_000_000_000 };
  const HOUR = 3_600_000;

  it('is the coverage start when the index misses part of the window', () => {
    // Registered 30 days ago; the index starts 3 h ago.
    const indexStart = ref.ts - 3 * HOUR;
    expect(partialSince({ indexedFrom: indexStart }, ref.block - 30 * 7200, ref)).toBe(indexStart);
    expect(partialSince({ indexedFrom: null }, ref.block - 30 * 7200, ref)).toBeNull();
  });

  it('treats a subnet younger than the window as complete from its registration', () => {
    const registeredAt = ref.block - 600; // 2 h ago
    const born = bornAtOf(registeredAt, ref);
    expect(born).toBe(ref.ts - 2 * HOUR);
    expect(partialSince({ indexedFrom: born }, registeredAt, ref)).toBeNull();
    // The server's reference block may differ a little from ours.
    expect(partialSince({ indexedFrom: born + 60_000 }, registeredAt, ref)).toBeNull();
    // Indexed only from later than the registration: partial.
    expect(partialSince({ indexedFrom: born + HOUR }, registeredAt, ref)).toBe(born + HOUR);
  });

  it('counts as partial without a reference block', () => {
    expect(partialSince({ indexedFrom: 5 }, 1, null)).toBe(5);
  });
});

describe('watchlistTotals', () => {
  const a = summary(1, {
    price: 0.1,
    marketCap: 1000,
    emissionShare: 0.02,
    taoEmissionPerDay: 72,
    spark24h: [0.09, 0.1],
    windows: { '24h': { priceChange: 0.25, netFlowTao: 10, buyTao: 30, sellTao: 20 } },
  });
  const b = summary(2, {
    price: 0.05,
    marketCap: 500,
    emissionShare: 0.01,
    taoEmissionPerDay: 36,
    spark24h: [0.04, 0.045, 0.05],
    windows: { '24h': { priceChange: null, netFlowTao: -4 } },
  });
  const map = new Map([
    [1, a],
    [2, b],
  ]);
  const watch = [
    { netuid: 1, note: '', largeTxTao: null },
    { netuid: 2, note: '', largeTxTao: null },
    { netuid: 99, note: '', largeTxTao: null },
  ];

  it('sums caps, flows and emission over watched subnets with summaries', () => {
    const t = watchlistTotals(map, watch, null);
    expect(t.count).toBe(2);
    expect(t.marketCap).toBe(1500);
    expect(t.netFlow24h).toBe(6);
    expect(t.buyTao24h).toBe(30);
    expect(t.sellTao24h).toBe(20);
    expect(t.emissionShare).toBeCloseTo(0.03, 10);
    expect(t.taoPerDay).toBe(108);
    // a was 800 a day ago; b has no history and counts as unchanged: 1500 / 1300 − 1.
    expect(t.change24h).toBeCloseTo(1500 / 1300 - 1, 10);
  });

  it('marks indexed buys and sells as partial when a watched window is partly indexed', () => {
    expect(watchlistTotals(map, watch, null).partialSince24h).toBeNull();
    const ref = { block: 1_000_000, ts: 1_800_000_000_000 };
    const old = summary(3, { registeredAt: 1, windows: { '24h': { buyTao: 5, sellTao: 1, indexedFrom: ref.ts - 3_600_000 } } });
    const young = summary(4, { registeredAt: ref.block - 300, windows: { '24h': { buyTao: 5, sellTao: 1, indexedFrom: ref.ts - 3_600_000 } } });
    const w = [{ netuid: 3, note: '', largeTxTao: null }];
    expect(watchlistTotals(new Map([[3, old]]), w, null, ref).partialSince24h).toBe(ref.ts - 3_600_000);
    expect(watchlistTotals(new Map([[3, young]]), [{ netuid: 3, note: '', largeTxTao: null }], null, ref).partialSince24h).toBeNull();
  });

  it('uses live prices for the current cap', () => {
    const t = watchlistTotals(map, watch, new Map([[1, 0.12]]));
    expect(t.marketCap).toBeCloseTo(1700, 8);
  });

  it('builds a cap-weighted series aligned at the newest point', () => {
    const t = watchlistTotals(map, watch, null);
    // supplies: a 10,000, b 10,000; a is padded back with its first value.
    expect(t.spark).toHaveLength(3);
    expect(t.spark[0]).toBeCloseTo(0.09 * 10_000 + 0.04 * 10_000, 6);
    expect(t.spark[2]).toBeCloseTo(0.1 * 10_000 + 0.05 * 10_000, 6);
    expect(capWeightedSeries([{ values: [1], supply: 1 }])).toEqual([]);
  });
});
