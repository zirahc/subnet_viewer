/**
 * Offline swap math for subnet pools (docs/research/A_market.md §3.3), used by
 * the slippage calculator's estimates and the impact curve. No React, no DOM.
 *
 * Subnet pools are weighted (Balancer) pools: x = alphaIn (base), y = taoIn
 * (quote), q = TAO weight, b = 1 − q, spot = (b · y) / (q · x). The swap fee is
 * charged on the input: fee = floor(amount_rao · feeRate / 65535).
 *   buy : alphaOut = x · (1 − (y / (y + dy))^(q/b)),  dy = tao − fee
 *   sell: taoOut   = y · (1 − (x / (x + dx))^(b/q)),  dx = alpha − fee
 * This matches the runtime simulator to about 1e-6. `1 − r^e` is evaluated as
 * −expm1(e · log1p(…)) so small trades against deep pools keep full precision.
 * Root (netuid 0) is a 1:1 stake ledger without a pool.
 */
import type { SubnetSummary } from '../../../shared/types';
import { ROOT_NETUID } from '../../../shared/types';

export interface Pool {
  taoIn: number;
  alphaIn: number;
  /** TAO weight q, about 0.5. */
  quoteWeight: number;
  /** Fee numerator over 65535 (33 = 0.0504%). */
  feeRate: number;
}

export type SwapSide = 'buy' | 'sell';

export interface SwapQuote {
  side: SwapSide;
  /** TAO for buys, alpha for sells. */
  amountIn: number;
  /** Alpha for buys, TAO for sells. */
  amountOut: number;
  /** Swap fee in the input unit. */
  fee: number;
  spot: number;
  /** TAO per alpha actually paid or received. */
  effPrice: number;
  /** Signed percent vs spot (buys positive, sells negative). */
  impactPct: number;
  /** Spot price of the reserves right after the swap. */
  priceAfter: number;
}

const RAO = 1e9;
export const FEE_DENOMINATOR = 65_535;
/** FeeRate of every subnet on finney (its storage default). */
export const DEFAULT_FEE_RATE = 33;
/**
 * Live quote weights stay within about 1e-6 of 0.5. A weight implied by the
 * snapshot price that is further off than this means the price and the
 * reserves do not belong together, so the equal-weight pool is used instead.
 */
const MAX_WEIGHT_DRIFT = 0.05;

/**
 * Pool parameters from a summary. The quote weight is the one implied by the
 * snapshot spot price (spot = ((1 − q) / q) · taoIn / alphaIn), so offline
 * quotes are priced against the same spot the page shows. Null for root and
 * for empty pools.
 */
export function poolFromSummary(s: Pick<SubnetSummary, 'netuid' | 'taoIn' | 'alphaIn' | 'price' | 'feePct'>): Pool | null {
  if (s.netuid === ROOT_NETUID || !(s.taoIn > 0) || !(s.alphaIn > 0)) return null;
  const implied = s.price > 0 ? s.taoIn / (s.taoIn + s.price * s.alphaIn) : 0.5;
  const quoteWeight = Math.abs(implied - 0.5) <= MAX_WEIGHT_DRIFT ? implied : 0.5;
  const feeRate = Number.isFinite(s.feePct) && s.feePct >= 0 ? Math.round((s.feePct / 100) * FEE_DENOMINATOR) : DEFAULT_FEE_RATE;
  return { taoIn: s.taoIn, alphaIn: s.alphaIn, quoteWeight, feeRate };
}

/** TAO per alpha implied by the reserves and weights. */
export function spotPrice(p: Pick<Pool, 'taoIn' | 'alphaIn' | 'quoteWeight'>): number {
  const q = p.quoteWeight;
  if (!(p.taoIn > 0) || !(p.alphaIn > 0) || !(q > 0 && q < 1)) return 0;
  return ((1 - q) * p.taoIn) / (q * p.alphaIn);
}

/** Swap fee in the input unit, rounded down to the rao like the runtime. */
export function swapFee(amount: number, feeRate: number): number {
  if (!(amount > 0) || !(feeRate > 0)) return 0;
  return Math.floor((amount * RAO * feeRate) / FEE_DENOMINATOR) / RAO;
}

/** Alpha received for `tao` TAO (fee included in `tao`); null for an invalid size or pool. */
export function quoteBuy(p: Pool, tao: number): SwapQuote | null {
  const spot = spotPrice(p);
  if (!(tao > 0) || !Number.isFinite(tao) || spot === 0) return null;
  const q = p.quoteWeight;
  const fee = swapFee(tao, p.feeRate);
  const dy = tao - fee;
  const alphaOut = p.alphaIn * -Math.expm1((q / (1 - q)) * Math.log1p(-dy / (p.taoIn + dy)));
  if (!(alphaOut > 0) || !Number.isFinite(alphaOut)) return null;
  const effPrice = tao / alphaOut;
  return {
    side: 'buy',
    amountIn: tao,
    amountOut: alphaOut,
    fee,
    spot,
    effPrice,
    impactPct: (effPrice / spot - 1) * 100,
    priceAfter: spotPrice({ taoIn: p.taoIn + dy, alphaIn: p.alphaIn - alphaOut, quoteWeight: q }),
  };
}

/** TAO received for selling `alpha` alpha (fee included in `alpha`); null for an invalid size or pool. */
export function quoteSell(p: Pool, alpha: number): SwapQuote | null {
  const spot = spotPrice(p);
  if (!(alpha > 0) || !Number.isFinite(alpha) || spot === 0) return null;
  const q = p.quoteWeight;
  const fee = swapFee(alpha, p.feeRate);
  const dx = alpha - fee;
  const taoOut = p.taoIn * -Math.expm1(((1 - q) / q) * Math.log1p(-dx / (p.alphaIn + dx)));
  if (!(taoOut > 0) || !Number.isFinite(taoOut)) return null;
  const effPrice = taoOut / alpha;
  return {
    side: 'sell',
    amountIn: alpha,
    amountOut: taoOut,
    fee,
    spot,
    effPrice,
    impactPct: (effPrice / spot - 1) * 100,
    priceAfter: spotPrice({ taoIn: p.taoIn - taoOut, alphaIn: p.alphaIn + dx, quoteWeight: q }),
  };
}

/** Quote for a trade sized in TAO: buys spend `tao`, sells sell the alpha worth `tao` at spot. */
export function quoteForTao(p: Pool, side: SwapSide, tao: number): SwapQuote | null {
  if (side === 'buy') return quoteBuy(p, tao);
  const spot = spotPrice(p);
  return spot > 0 ? quoteSell(p, tao / spot) : null;
}

export interface ImpactPoint {
  /** Trade size in TAO (sells: the alpha worth this much TAO at spot). */
  tao: number;
  /** Signed impact percent of a buy and a sell of this size. */
  buyPct: number;
  sellPct: number;
}

/** `count` sizes spaced evenly on a log scale from `min` to `max`, both included. */
export function logSizes(min: number, max: number, count: number): number[] {
  if (!(min > 0) || !(max > min) || count < 2) return min > 0 ? [min] : [];
  const a = Math.log10(min);
  const step = (Math.log10(max) - a) / (count - 1);
  return Array.from({ length: count }, (_, i) => (i === count - 1 ? max : 10 ** (a + step * i)));
}

/** Smallest and largest trade (TAO) the impact curve spans. */
export const CURVE_MIN_TAO = 1;
const CURVE_MAX_TAO = 10_000;
const CURVE_FLOOR_TAO = 100;

/** Upper end of the impact curve: 10,000 TAO, or the pool's own TAO depth when it is shallower (at least 100). */
export function curveMaxTao(taoIn: number): number {
  if (!(taoIn > 0)) return CURVE_FLOOR_TAO;
  return Math.min(CURVE_MAX_TAO, Math.max(CURVE_FLOOR_TAO, taoIn));
}

/** Buy and sell impact for log-spaced sizes from 1 TAO to `maxTao`. */
export function impactCurve(p: Pool, maxTao: number, count = 96): ImpactPoint[] {
  const out: ImpactPoint[] = [];
  for (const tao of logSizes(CURVE_MIN_TAO, maxTao, count)) {
    const buy = quoteForTao(p, 'buy', tao);
    const sell = quoteForTao(p, 'sell', tao);
    if (buy && sell) out.push({ tao, buyPct: buy.impactPct, sellPct: sell.impactPct });
  }
  return out;
}

/**
 * The largest trade (sized in TAO, like quoteForTao) whose impact stays within
 * `maxImpactPct` (absolute percent, below 100), found by bisection: impact
 * grows monotonically with size. Returns that trade's quote, or null when even
 * a tiny trade is over the limit (the fee alone is about 0.05%).
 */
export function maxTradeWithin(p: Pool, side: SwapSide, maxImpactPct: number): SwapQuote | null {
  if (!(maxImpactPct > 0 && maxImpactPct < 100) || spotPrice(p) === 0) return null;
  const over = (tao: number): boolean => {
    const quote = quoteForTao(p, side, tao);
    return quote === null || Math.abs(quote.impactPct) > maxImpactPct;
  };
  let lo = p.taoIn * 1e-9;
  if (over(lo)) return null;
  let hi = p.taoIn;
  for (let i = 0; i < 64 && !over(hi); i++) hi *= 2;
  if (!over(hi)) return null;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (over(mid)) hi = mid;
    else lo = mid;
  }
  return quoteForTao(p, side, lo);
}
