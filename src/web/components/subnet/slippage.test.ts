import { describe, expect, it } from 'vitest';
import {
  curveMaxTao,
  impactCurve,
  logSizes,
  maxTradeWithin,
  poolFromSummary,
  quoteBuy,
  quoteForTao,
  quoteSell,
  spotPrice,
  swapFee,
} from './slippage';
import type { Pool } from './slippage';

/** SN120 (Affine) at #9,768,146, docs/research/A_market.md §3.2. */
const SN120: Pool = { taoIn: 73_507.8, alphaIn: 1_756_303.7, quoteWeight: 0.5, feeRate: 33 };

describe('swapFee', () => {
  it('rounds the input fee down to the rao like the runtime', () => {
    // BUY 1 TAO on chain: taoFee 503,547 rao
    expect(swapFee(1, 33)).toBe(0.000503547);
    expect(swapFee(0, 33)).toBe(0);
    expect(swapFee(5, 0)).toBe(0);
  });
});

describe('offline quotes (A_market.md §3.2, SN120)', () => {
  it('spot is taoIn / alphaIn for equal weights', () => {
    expect(spotPrice(SN120)).toBeCloseTo(73_507.8 / 1_756_303.7, 12);
  });

  it('buying 1,000 TAO moves the effective price by about +1.41%', () => {
    const q = quoteBuy(SN120, 1000);
    expect(q).not.toBeNull();
    expect(q?.impactPct).toBeCloseTo(1.4108, 3);
    expect(q?.amountOut).toBeCloseTo(23_560.375, 0);
    expect(q?.fee).toBe(0.503547722);
  });

  it('matches the 10,000 TAO buy and the 1,000 TAO sell', () => {
    expect(quoteBuy(SN120, 10_000)?.impactPct).toBeCloseTo(13.6544, 2);
    expect(quoteBuy(SN120, 10_000)?.amountOut).toBeCloseTo(210_222.95, 0);
    const sell = quoteForTao(SN120, 'sell', 1000);
    expect(sell?.side).toBe('sell');
    expect(sell?.impactPct).toBeCloseTo(-1.3912, 3);
    expect(sell?.amountOut).toBeCloseTo(986.088, 1);
  });

  it('small trades cost about the fee', () => {
    expect(quoteBuy(SN120, 1)?.impactPct).toBeCloseTo(0.0517, 3);
    expect(quoteSell(SN120, 1 / spotPrice(SN120))?.impactPct).toBeCloseTo(-0.0517, 3);
  });

  it('reports the spot after the trade', () => {
    const q = quoteBuy(SN120, 1000);
    expect(q?.priceAfter).toBeGreaterThan(spotPrice(SN120));
    const s = quoteSell(SN120, 20_000);
    expect(s?.priceAfter).toBeLessThan(spotPrice(SN120));
  });

  it('rejects invalid sizes and empty pools', () => {
    expect(quoteBuy(SN120, 0)).toBeNull();
    expect(quoteBuy(SN120, Number.NaN)).toBeNull();
    expect(quoteSell(SN120, -5)).toBeNull();
    expect(quoteBuy({ ...SN120, taoIn: 0 }, 10)).toBeNull();
  });
});

describe('poolFromSummary', () => {
  const base = { netuid: 120, taoIn: 73_507.8, alphaIn: 1_756_303.7, price: 73_507.8 / 1_756_303.7, feePct: (33 / 65_535) * 100 };

  it('derives the weight from the spot price and the fee rate from feePct', () => {
    const p = poolFromSummary(base);
    expect(p?.quoteWeight).toBeCloseTo(0.5, 12);
    expect(p?.feeRate).toBe(33);
    expect(p && spotPrice(p)).toBeCloseTo(base.price, 12);
  });

  it('falls back to equal weights when price and reserves disagree', () => {
    expect(poolFromSummary({ ...base, price: base.price * 3 })?.quoteWeight).toBe(0.5);
  });

  it('has no pool for root or empty reserves', () => {
    expect(poolFromSummary({ ...base, netuid: 0 })).toBeNull();
    expect(poolFromSummary({ ...base, alphaIn: 0 })).toBeNull();
  });
});

describe('impact curve', () => {
  it('spaces sizes on a log scale and includes both ends', () => {
    const s = logSizes(1, 10_000, 5);
    expect(s).toHaveLength(5);
    expect(s[0]).toBeCloseTo(1, 12);
    expect(s[2]).toBeCloseTo(100, 9);
    expect(s[4]).toBe(10_000);
  });

  it('caps the range at 10,000 TAO or the pool depth (at least 100)', () => {
    expect(curveMaxTao(178_881)).toBe(10_000);
    expect(curveMaxTao(4_000)).toBe(4_000);
    expect(curveMaxTao(40)).toBe(100);
  });

  it('rises with size: buys up, sells down', () => {
    const c = impactCurve(SN120, 10_000, 40);
    expect(c).toHaveLength(40);
    for (let i = 1; i < c.length; i++) {
      expect(c[i].buyPct).toBeGreaterThan(c[i - 1].buyPct);
      expect(c[i].sellPct).toBeLessThan(c[i - 1].sellPct);
    }
    expect(c[c.length - 1].buyPct).toBeCloseTo(13.6544, 2);
  });
});

describe('maxTradeWithin', () => {
  it('finds the largest trade inside an impact limit', () => {
    const q = maxTradeWithin(SN120, 'buy', 1);
    expect(q).not.toBeNull();
    expect(q?.impactPct).toBeCloseTo(1, 4);
    expect(quoteBuy(SN120, (q?.amountIn ?? 0) * 1.01)?.impactPct).toBeGreaterThan(1);
    const s = maxTradeWithin(SN120, 'sell', 2);
    expect(Math.abs(s?.impactPct ?? 0)).toBeCloseTo(2, 4);
  });

  it('is null when the fee alone exceeds the limit', () => {
    expect(maxTradeWithin(SN120, 'buy', 0.01)).toBeNull();
    expect(maxTradeWithin(SN120, 'sell', 100)).toBeNull();
  });
});
