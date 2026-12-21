/**
 * Client-only preferences (this browser), persisted in localStorage and synced
 * across tabs. Server-side settings (watchlist, wallets, alert rules) live in
 * AppConfig instead.
 */
import { useSyncExternalStore } from 'react';
import type { AlertSeverity } from '../../shared/types';

export type Currency = 'tao' | 'usd';
export type Density = 'comfortable' | 'compact';
export type TimeFormat = 'relative' | 'absolute';

export interface Prefs {
  /** Display currency for values (amounts stay in TAO where precision matters). */
  currency: Currency;
  density: Density;
  /** Short WebAudio beep for alerts at or above soundMinSeverity. */
  sound: boolean;
  soundMinSeverity: AlertSeverity;
  /** Desktop notifications while the tab is hidden (needs browser permission). */
  desktop: boolean;
  /** Lowest alert severity that shows a toast. */
  toastMinSeverity: AlertSeverity;
  /** Rows of live transactions on each dashboard card. */
  cardTxCount: number;
  /** Show the watchlist ticker tape under the top bar. */
  ticker: boolean;
  /** Ages as "5m" (relative) or as local clock times (absolute). */
  timeFormat: TimeFormat;
  /**
   * Load images from hosts that on-chain owners choose (each image request
   * shows that host the viewer's IP address and when they looked).
   * Subnet logos: on by default. Wallet identity images: off (initials instead).
   */
  subnetLogos: boolean;
  walletImages: boolean;
}

export const DEFAULT_PREFS: Readonly<Prefs> = Object.freeze({
  currency: 'tao',
  density: 'comfortable',
  sound: true,
  soundMinSeverity: 'warning',
  desktop: false,
  toastMinSeverity: 'info',
  cardTxCount: 8,
  ticker: true,
  timeFormat: 'relative',
  subnetLogos: true,
  walletImages: false,
});

export const CARD_TX_COUNT_RANGE = { min: 3, max: 20 } as const;

const KEY = 'sv.prefs';
const SEVERITIES: readonly AlertSeverity[] = ['info', 'warning', 'critical'];

let current: Prefs = { ...DEFAULT_PREFS };
const listeners = new Set<() => void>();
let initialized = false;

function pick<T extends string>(v: unknown, allowed: readonly T[], def: T): T {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : def;
}

function bool(v: unknown, def: boolean): boolean {
  return typeof v === 'boolean' ? v : def;
}

/** Validates stored or imported preferences; unknown fields are dropped. */
export function sanitizePrefs(input: unknown): Prefs {
  const o = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const count = typeof o.cardTxCount === 'number' && Number.isFinite(o.cardTxCount) ? Math.round(o.cardTxCount) : DEFAULT_PREFS.cardTxCount;
  return {
    currency: pick(o.currency, ['tao', 'usd'] as const, DEFAULT_PREFS.currency),
    density: pick(o.density, ['comfortable', 'compact'] as const, DEFAULT_PREFS.density),
    sound: bool(o.sound, DEFAULT_PREFS.sound),
    soundMinSeverity: pick(o.soundMinSeverity, SEVERITIES, DEFAULT_PREFS.soundMinSeverity),
    desktop: bool(o.desktop, DEFAULT_PREFS.desktop),
    toastMinSeverity: pick(o.toastMinSeverity, SEVERITIES, DEFAULT_PREFS.toastMinSeverity),
    cardTxCount: Math.min(CARD_TX_COUNT_RANGE.max, Math.max(CARD_TX_COUNT_RANGE.min, count)),
    ticker: bool(o.ticker, DEFAULT_PREFS.ticker),
    timeFormat: pick(o.timeFormat, ['relative', 'absolute'] as const, DEFAULT_PREFS.timeFormat),
    subnetLogos: bool(o.subnetLogos, DEFAULT_PREFS.subnetLogos),
    walletImages: bool(o.walletImages, DEFAULT_PREFS.walletImages),
  };
}

function read(): Prefs {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? sanitizePrefs(JSON.parse(raw)) : { ...DEFAULT_PREFS };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function apply(p: Prefs): void {
  const root = document.documentElement;
  if (p.density === 'compact') root.setAttribute('data-density', 'compact');
  else root.removeAttribute('data-density');
}

function emit(): void {
  for (const l of listeners) l();
}

/** Loads saved preferences and applies the ones that live on <html>. Call once before the first render. */
export function initPrefs(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;
  current = read();
  apply(current);
  window.addEventListener('storage', (e) => {
    if (e.key !== KEY) return;
    current = read();
    apply(current);
    emit();
  });
}

export function getPrefs(): Prefs {
  return current;
}

export function setPrefs(patch: Partial<Prefs>): void {
  const next = sanitizePrefs({ ...current, ...patch });
  if ((Object.keys(next) as (keyof Prefs)[]).every((k) => next[k] === current[k])) return;
  current = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Storage full or disabled: keep the in-memory value for this session.
  }
  if (typeof document !== 'undefined') apply(next);
  emit();
}

export function resetPrefs(): void {
  setPrefs({ ...DEFAULT_PREFS });
}

export function subscribePrefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePrefs(): Prefs {
  return useSyncExternalStore(subscribePrefs, getPrefs, getPrefs);
}

export function severityRank(s: AlertSeverity): number {
  return SEVERITIES.indexOf(s);
}
