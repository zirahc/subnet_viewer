import { describe, expect, it } from 'vitest';
import { quoteOffline, spotPrice, swapFee, type PoolState } from './quote.js';

// Pools at #9,768,208 with the runtime simulator results at that block (A_market.md §7.3, a_snapshot_out.txt).
const SN64: PoolState = { netuid: 64, taoIn: 178_883.464764205, alphaIn: 3_418_315.290618653, quoteWeight: 0.4999999942345821, feeRate: 33 };
const SN9: PoolState = { netuid: 9, taoIn: 54_857.085968794, alphaIn: 2_235_655.147329258, quoteWeight: 0.49999999135755424, feeRate: 33 };
const SN141: PoolState = { netuid: 141, taoIn: 406.922512671, alphaIn: 16_452.659861666, quoteWeight: 0.4999999992972608, feeRate: 33 };

const RUNTIME: Array<{ pool: PoolState; price: number; tao: number; buyAlpha: number; sellTao: number }> = [
  { pool: SN64, price: 0.052330886, tao: 1, buyAlpha: 19.099445, sellTao: 0.999491 },
  { pool: SN64, price: 0.052330886, tao: 100, buyAlpha: 1908.888563, sellTao: 99.893831 },
  { pool: SN64, price: 0.052330886, tao: 1000, buyAlpha: 18993.427193, sellTao: 993.942885 },
  { pool: SN64, price: 0.052330886, tao: 10000, buyAlpha: 180888.518714, sellTao: 9466.056565 },
  { pool: SN9, price: 0.024537365, tao: 100, buyAlpha: 4065.956772, sellTao: 99.767871 },
  { pool: SN9, price: 0.024537365, tao: 10000, buyAlpha: 344558.005548, sellTao: 8454.54597 },
  { pool: SN141, price: 0.024732931, tao: 1, buyAlpha: 40.312547, sellTao: 0.997048 },
  { pool: SN141, price: 0.024732931, tao: 1000, buyAlpha: 11692.373005, sellTao: 289.186666 },
];

describe('swapFee', () => {
  it('rounds down in rao like the runtime (33/65535)', () => {
    expect(swapFee(1, 33)).toBe(0.000503547); // simSwapTaoForAlpha(120, 1 TAO).taoFee = 503547
    expect(swapFee(10, 33)).toBe(0.005035477); // StakeAdded fee for 10 TAO = 5035477
    expect(swapFee(0.25, 33)).toBe(0.000125886); // StakeAdded fee for 0.25 TAO = 125886
    expect(swapFee(1, 0)).toBe(0);
  });
});

describe('quoteOffline', () => {
  it.each(RUNTIME)('matches the runtime simulator: SN$pool.netuid $tao TAO', ({ pool, price, tao, buyAlpha, sellTao }) => {
    const buy = quoteOffline(pool, 'buy', tao);
    const sell = quoteOffline(pool, 'sell', tao / price);
    expect(Math.abs(buy.amountOut - buyAlpha)).toBeLessThan(1e-6 + buyAlpha * 1e-12);
    expect(Math.abs(sell.amountOut - sellTao)).toBeLessThan(1e-6 + sellTao * 1e-12);
  });

  it('returns a complete quote', () => {
    const q = quoteOffline(SN64, 'buy', 100);
    expect(q).toMatchObject({ netuid: 64, side: 'buy', amountIn: 100, source: 'offline' });
    expect(q.fee).toBe(swapFee(100, 33));
    expect(q.spot).toBeCloseTo(spotPrice(SN64), 15);
    expect(q.effPrice).toBeCloseTo(100 / q.amountOut, 15);
    expect(q.impactPct).toBeCloseTo(0.1062824563066389, 6); // snapshot impactPct.buy100
  });

  it('impact grows monotonically with size on both sides', () => {
    const sizes = [0.001, 1, 10, 100, 1_000, 10_000, 100_000];
    for (const pool of [SN64, SN9, SN141]) {
      const spot = spotPrice(pool);
      const buys = sizes.map((t) => quoteOffline(pool, 'buy', t).impactPct);
      const sells = sizes.map((t) => quoteOffline(pool, 'sell', t / spot).impactPct);
      for (let i = 1; i < sizes.length; i++) {
        expect(buys[i]).toBeGreaterThan(buys[i - 1]);
        expect(sells[i]).toBeLessThan(sells[i - 1]);
      }
      expect(sells.every((s) => s > -100)).toBe(true);
    }
  });

  it('buy and sell are symmetric at small size, where impact is about the fee', () => {
    const feePct = (33 / 65535) * 100;
    for (const pool of [SN64, SN9, SN141]) {
      const spot = spotPrice(pool);
      const tao = pool.taoIn * 1e-6; // small relative to the pool, so slippage is ~1e-4 %
      const buy = quoteOffline(pool, 'buy', tao).impactPct;
      const sell = quoteOffline(pool, 'sell', tao / spot).impactPct;
      expect(buy).toBeCloseTo(feePct, 3);
      expect(sell).toBeCloseTo(-feePct, 3);
      expect(Math.abs(buy + sell)).toBeLessThan(1e-3);
    }
  });

  it('reduces to the constant-product closed form in a 50/50 pool', () => {
    // q = b: buy impact = (1 + dy/y) / (1 - f) - 1, sell impact = (1 - f) / (1 + dx/x) - 1, f = fee / amount
    for (const pool of [SN64, SN9, SN141]) {
      const spot = spotPrice(pool);
      for (const tao of [0.01, 1, 100]) {
        const buy = quoteOffline(pool, 'buy', tao);
        const dy = tao - buy.fee;
        expect(buy.impactPct / 100).toBeCloseTo((1 + dy / pool.taoIn) / (1 - buy.fee / tao) - 1, 8);
        const alpha = tao / spot;
        const sell = quoteOffline(pool, 'sell', alpha);
        const dx = alpha - sell.fee;
        expect(sell.impactPct / 100).toBeCloseTo((1 - sell.fee / alpha) / (1 + dx / pool.alphaIn) - 1, 8);
      }
    }
  });

  it('moves the price in the trade direction', () => {
    const spot = spotPrice(SN64);
    const buy = quoteOffline(SN64, 'buy', 1_000);
    const sell = quoteOffline(SN64, 'sell', 1_000 / spot);
    expect(buy.priceAfter).toBeGreaterThan(buy.effPrice);
    expect(sell.priceAfter).toBeLessThan(sell.effPrice);
    expect(sell.priceAfter).toBeLessThan(spot);
    // in a 50/50 pool the marginal price moves about twice as far as the fee-free execution price
    const buyExFee = (buy.amountIn - buy.fee) / buy.amountOut;
    expect((buy.priceAfter / spot - 1) / (buyExFee / spot - 1)).toBeCloseTo(2, 1);
  });

  it('quotes root 1:1 without fee', () => {
    const q = quoteOffline({ netuid: 0, taoIn: 5_717_889, alphaIn: 1_182_065, quoteWeight: 0.5, feeRate: 33 }, 'sell', 50);
    expect(q).toMatchObject({ amountOut: 50, fee: 0, spot: 1, effPrice: 1, impactPct: 0, priceAfter: 1 });
  });

  it('returns zero output for an empty pool', () => {
    const q = quoteOffline({ netuid: 7, taoIn: 100, alphaIn: 0, quoteWeight: 0.5, feeRate: 33 }, 'buy', 10);
    expect(q).toMatchObject({ amountOut: 0, effPrice: 0, spot: 0 });
    expect(quoteOffline({ taoIn: 100, alphaIn: 100, quoteWeight: 0.5, feeRate: 33 }, 'buy', 1).netuid).toBe(-1);
  });

  it('rejects non-positive or non-finite amounts', () => {
    expect(() => quoteOffline(SN64, 'buy', 0)).toThrow(RangeError);
    expect(() => quoteOffline(SN64, 'sell', -1)).toThrow(RangeError);
    expect(() => quoteOffline(SN64, 'buy', Number.NaN)).toThrow(RangeError);
    expect(() => quoteOffline(SN64, 'buy', Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});
