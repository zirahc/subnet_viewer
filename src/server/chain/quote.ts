import type { ApiPromise } from '@polkadot/api';
import type { Struct, u64 } from '@polkadot/types';
import type { INumber } from '@polkadot/types/types';
import type { Quote } from '../../shared/types.js';
import { createLogger, errMsg } from '../log.js';
import { plainAt, type AtBlock } from './client.js';
import { RAO, perquintill, rao } from './codec.js';

const log = createLogger('quote');

/**
 * Pool state needed for offline quotes. Subnet pools are weighted (Balancer)
 * pools: x = alphaIn (base), y = taoIn (quote), q = quote (TAO) weight, b = 1 - q,
 * spot = (b * y) / (q * x). The swap fee is charged on the input:
 * fee = floor(amount_rao * feeRate / 65535). Root (netuid 0) is a 1:1 ledger.
 */
export interface PoolState {
  taoIn: number;
  alphaIn: number;
  /** TAO weight q (Perquintill as a fraction, about 0.5). */
  quoteWeight: number;
  /** Fee numerator over 65535 (33 = 0.0504%). */
  feeRate: number;
  /** Copied into the quote; -1 when absent. netuid 0 quotes 1:1 without fee. */
  netuid?: number;
}

export type QuoteSide = Quote['side'];

const FEE_DENOMINATOR = 65_535n;
const U64_MAX = 2n ** 64n - 1n;

/** TAO per alpha implied by the reserves and weights; 0 when the pool is empty. */
export function spotPrice(pool: Pick<PoolState, 'taoIn' | 'alphaIn' | 'quoteWeight'>): number {
  const q = pool.quoteWeight;
  if (!(pool.alphaIn > 0) || !(pool.taoIn > 0) || !(q > 0 && q < 1)) return 0;
  return ((1 - q) * pool.taoIn) / (q * pool.alphaIn);
}

/** Swap fee in the input unit, exactly as the runtime rounds it (floor, in rao). */
export function swapFee(amount: number, feeRate: number): number {
  const amountRao = BigInt(Math.round(amount * RAO));
  return rao((amountRao * BigInt(Math.max(0, Math.trunc(feeRate)))) / FEE_DENOMINATOR);
}

function assertAmount(amount: number): void {
  if (!Number.isFinite(amount) || amount <= 0) throw new RangeError('amount must be a positive finite number');
}

/**
 * Offline Balancer quote (A_market.md §3.3); matches the runtime simulator to
 * about 1e-6. `1 - r^e` is evaluated as `-expm1(e * log1p(...))` so small trades
 * against deep pools keep full precision.
 *   buy : alphaOut = x * (1 - (y / (y + dy))^(q/b)),  dy = tao - fee
 *   sell: taoOut   = y * (1 - (x / (x + dx))^(b/q)),  dx = alpha - fee
 * `priceAfter` is the spot price of the reserves after the swap (fee excluded).
 * An empty or invalid pool yields amountOut 0 and effPrice 0.
 */
export function quoteOffline(pool: PoolState, side: QuoteSide, amount: number): Quote {
  assertAmount(amount);
  const netuid = pool.netuid ?? -1;
  if (netuid === 0) {
    return { netuid, side, amountIn: amount, amountOut: amount, fee: 0, spot: 1, effPrice: 1, impactPct: 0, priceAfter: 1, source: 'offline' };
  }
  const spot = spotPrice(pool);
  if (spot === 0) {
    return { netuid, side, amountIn: amount, amountOut: 0, fee: 0, spot: 0, effPrice: 0, impactPct: 0, priceAfter: 0, source: 'offline' };
  }
  const { taoIn: y, alphaIn: x, quoteWeight: q } = pool;
  const b = 1 - q;
  const fee = swapFee(amount, pool.feeRate);
  const net = amount - fee;
  let amountOut: number;
  let priceAfter: number;
  let effPrice: number;
  if (side === 'buy') {
    amountOut = x * -Math.expm1((q / b) * Math.log1p(-net / (y + net)));
    effPrice = amountOut > 0 ? amount / amountOut : 0;
    priceAfter = spotPrice({ taoIn: y + net, alphaIn: x - amountOut, quoteWeight: q });
  } else {
    amountOut = y * -Math.expm1((b / q) * Math.log1p(-net / (x + net)));
    effPrice = amountOut / amount;
    priceAfter = spotPrice({ taoIn: y - amountOut, alphaIn: x + net, quoteWeight: q });
  }
  const impactPct = effPrice > 0 ? (effPrice / spot - 1) * 100 : 0;
  return { netuid, side, amountIn: amount, amountOut, fee, spot, effPrice, impactPct, priceAfter, source: 'offline' };
}

interface SimSwapResult extends Struct {
  readonly taoAmount: u64;
  readonly alphaAmount: u64;
  readonly taoFee: u64;
  readonly alphaFee: u64;
  readonly taoSlippage: u64;
  readonly alphaSlippage: u64;
}

interface BalancerState extends Struct {
  readonly quote: INumber;
}

/**
 * Authoritative quote from the runtime simulator (`swapRuntimeApi.simSwap*`),
 * read at `blockHash` when given (else at the best block). Reserves are read in
 * the same round trip to derive `priceAfter`. Returns null when the runtime has
 * no simulator, the simulation yields 0 (unknown netuid, failed sim) or the call
 * fails, so callers can fall back to `quoteOffline`. With a `blockHash`, pass
 * ChainClient.at (and the block's height) as `opts` to reuse its runtime version.
 */
export async function quoteChain(
  api: ApiPromise,
  netuid: number,
  side: QuoteSide,
  amount: number,
  blockHash?: string,
  opts: { at?: AtBlock; blockNumber?: number } = {},
): Promise<Quote | null> {
  assertAmount(amount);
  const amountRao = BigInt(Math.round(amount * RAO));
  if (amountRao <= 0n || amountRao > U64_MAX) return null;
  try {
    const at = blockHash ? await (opts.at ?? plainAt)(api, blockHash, opts.blockNumber) : api;
    const swap = at.call.swapRuntimeApi;
    if (!swap?.simSwapTaoForAlpha || !swap.simSwapAlphaForTao || !swap.currentAlphaPrice) return null;
    const S = at.query.subtensorModule;
    const [sim, spotRao, taoInRao, alphaInRao, balancer] = await Promise.all([
      side === 'buy'
        ? swap.simSwapTaoForAlpha<SimSwapResult>(netuid, amountRao)
        : swap.simSwapAlphaForTao<SimSwapResult>(netuid, amountRao),
      swap.currentAlphaPrice<u64>(netuid),
      S?.subnetTAO ? S.subnetTAO<u64>(netuid) : null,
      S?.subnetAlphaIn ? S.subnetAlphaIn<u64>(netuid) : null,
      at.query.swap?.swapBalancer ? at.query.swap.swapBalancer<BalancerState>(netuid) : null,
    ]);
    const spot = rao(spotRao.toBigInt());
    const amountOut = rao((side === 'buy' ? sim.alphaAmount : sim.taoAmount).toBigInt());
    if (amountOut === 0 || spot === 0) return null;
    const fee = rao((side === 'buy' ? sim.taoFee : sim.alphaFee).toBigInt());
    const effPrice = side === 'buy' ? amount / amountOut : amountOut / amount;

    let priceAfter = spot;
    if (netuid !== 0 && taoInRao && alphaInRao) {
      const q = balancer ? perquintill(balancer.quote.toBigInt()) : 0.5;
      const taoIn = rao(taoInRao.toBigInt());
      const alphaIn = rao(alphaInRao.toBigInt());
      // sim amounts are what enters the pool (input net of fee) and what leaves it
      const after =
        side === 'buy'
          ? spotPrice({ taoIn: taoIn + rao(sim.taoAmount.toBigInt()), alphaIn: alphaIn - amountOut, quoteWeight: q })
          : spotPrice({ taoIn: taoIn - amountOut, alphaIn: alphaIn + rao(sim.alphaAmount.toBigInt()), quoteWeight: q });
      if (after > 0) priceAfter = after;
    }
    return {
      netuid,
      side,
      amountIn: amount,
      amountOut,
      fee,
      spot,
      effPrice,
      impactPct: (effPrice / spot - 1) * 100,
      priceAfter,
      source: 'chain',
    };
  } catch (e) {
    log.debug(`chain quote failed for SN${netuid} ${side} ${amount}: ${errMsg(e)}`);
    return null;
  }
}
