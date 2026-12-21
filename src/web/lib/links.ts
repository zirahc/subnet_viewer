/**
 * Every URL the app builds lives here: in-app routes and explorer deep links.
 * Explorer formats are the ones verified in docs/research/D_web.md §2
 * (taostats.io as the main explorer, TaoMarketCap as the second opinion;
 * tao.app has shut down and forwards to TaoMarketCap).
 */
import type { TxRecord } from '../../shared/types';

export const EXPLORER_NAME = 'taostats';
const EXPLORER = 'https://taostats.io';

export const explorer = {
  subnet: (netuid: number): string => `${EXPLORER}/subnets/${netuid}`,
  /** Coldkeys and hotkeys share the account page. */
  account: (address: string): string => `${EXPLORER}/account/${encodeURIComponent(address)}`,
  validator: (hotkey: string): string => `${EXPLORER}/validators/${encodeURIComponent(hotkey)}`,
  block: (block: number): string => `${EXPLORER}/block/${block}/extrinsics`,
  /** Extrinsic id is "<block>-<index padded to 4>", e.g. 9768133-0012. */
  extrinsic: (block: number, index: number): string => `${EXPLORER}/extrinsic/${block}-${String(index).padStart(4, '0')}`,
};

export const SECOND_EXPLORER_NAME = 'TaoMarketCap';
const SECOND_EXPLORER = 'https://taomarketcap.com';

export const secondExplorer = {
  subnet: (netuid: number): string => `${SECOND_EXPLORER}/subnets/${netuid}`,
  coldkey: (address: string): string => `${SECOND_EXPLORER}/coldkey/${encodeURIComponent(address)}`,
  hotkey: (address: string): string => `${SECOND_EXPLORER}/hotkey/${encodeURIComponent(address)}`,
  validator: (hotkey: string): string => `${SECOND_EXPLORER}/validators/${encodeURIComponent(hotkey)}`,
  block: (block: number): string => `${SECOND_EXPLORER}/blocks/${block}`,
  extrinsic: (block: number, index: number): string => `${SECOND_EXPLORER}/extrinsics/${block}-${index}`,
};

/** Best explorer page for a transaction row: its extrinsic, else its block. */
export function txExplorerUrl(tx: Pick<TxRecord, 'block' | 'extIndex'>): string {
  return tx.extIndex !== null ? explorer.extrinsic(tx.block, tx.extIndex) : explorer.block(tx.block);
}

/** In-app routes (wouter paths). */
export const routes = {
  dashboard: '/',
  watchlist: '/watchlist',
  explorer: '/subnets',
  subnet: (netuid: number): string => `/subnet/${netuid}`,
  feed: '/feed',
  wallets: '/wallets',
  wallet: (address: string): string => `/wallet/${encodeURIComponent(address)}`,
  alerts: '/alerts',
  settings: '/settings',
} as const;
