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
  validators: '/validators',
  feed: '/feed',
  wallets: '/wallets',
  wallet: (address: string): string => `/wallet/${encodeURIComponent(address)}`,
  alerts: '/alerts',
  settings: '/settings',
  signIn: '/signin',
  signUp: '/signup',
} as const;

/**
 * The page to open after signing in: an app path ("/x", same origin) and never
 * the sign-in pages themselves; anything else (absent, "//host", "/\host",
 * "https://…", control characters) gives `fallback`.
 */
export function safeNextPath(raw: string | null | undefined, fallback = '/'): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//')) return fallback;
  // Browsers read "\" as "/" and drop tabs and newlines, so "/\host" or "/\t/host" would leave the origin.
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return fallback;
  const base = 'http://app.invalid';
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return fallback;
  }
  if (url.origin !== base || url.pathname === routes.signIn || url.pathname === routes.signUp) return fallback;
  return `${url.pathname}${url.search}${url.hash}`;
}

/** /signin or /signup, carrying the page to return to (left out when it is the dashboard). */
export function authHref(mode: 'signin' | 'signup', next?: string): string {
  const path = mode === 'signin' ? routes.signIn : routes.signUp;
  const back = safeNextPath(next, '');
  return back && back !== routes.dashboard ? `${path}?next=${encodeURIComponent(back)}` : path;
}
