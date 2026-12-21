/**
 * What counts as a whale trade: one rule for the WHALE badge, the dashboard's
 * whale tape and (on the server) the whale alerts. Pure.
 */
import type { TxKind, TxRecord } from '../../shared/types';
import { ROOT_NETUID } from '../../shared/types';

/** Pool share from which a trade counts as a whale trade regardless of its size (1%). */
export const WHALE_POOL_PCT = 0.01;

/**
 * A successful alpha-pool buy or sell (root, TAO transfers and other rows
 * without a pool swap never count) of at least `whaleTao` or 1% of the pool.
 */
export function isWhaleTrade(
  tx: Pick<TxRecord, 'side' | 'success' | 'netuid' | 'tao' | 'poolPct'>,
  whaleTao: number,
  minPoolPct = WHALE_POOL_PCT,
): boolean {
  if (tx.side === 'neutral' || !tx.success || tx.netuid === null || tx.netuid === ROOT_NETUID) return false;
  return tx.tao >= whaleTao || (tx.poolPct !== null && tx.poolPct >= minPoolPct);
}

/**
 * Kinds that can be a pool buy or sell on an alpha subnet: a whale query
 * asks for these, so TAO transfers, burns and root stakes do not use up its rows.
 */
export const POOL_TRADE_KINDS: readonly TxKind[] = [
  'buy',
  'sell',
  'fee_sell',
  'move',
  'swap',
  'transfer',
  'buy_burn',
  'basket_swap',
  'gamma_mint',
  'short_open',
  'short_close',
  'long_open',
  'long_close',
  'limit_order',
];
