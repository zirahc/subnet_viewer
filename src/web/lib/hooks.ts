/**
 * React hooks shared by pages and components: store-backed data hooks,
 * timers, persistence, keyboard shortcuts, fetching with "keep previous data"
 * semantics, and small DOM helpers.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { RefObject } from 'react';
import type { AppConfig, SubnetSummary, TrackedWallet, TxRecord, WatchItem } from '../../shared/types';
import { ROOT_NETUID } from '../../shared/types';
import { isAbortError } from './api';
import { fmtValue } from './format';
import type { AmountOpts } from './format';
import { usePrefs } from './prefs';
import { overflowEdges, revealDelta } from './scroll';
import { ensureGlobalTxs, ensureSubnetTxs, ensureTapeTxs, selectTaoUsd, selectWallets, selectWatchlist, shallowEqual, useStore } from './store';
import type { AppState, LoadState } from './store';

const EMPTY_TXS: readonly TxRecord[] = Object.freeze([]);
const selectSubnets = (s: AppState): ReadonlyMap<number, SubnetSummary> => s.subnets;
const selectConfig = (s: AppState): AppConfig | null => s.config;

function validNetuid(n: number | null | undefined): number | null {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 65535 ? n : null;
}

// ---------------------------------------------------------------------------
// Store-backed data
// ---------------------------------------------------------------------------

export function useSubnet(netuid: number | null | undefined): SubnetSummary | undefined {
  const key = validNetuid(netuid);
  const select = useCallback((s: AppState) => (key === null ? undefined : s.subnets.get(key)), [key]);
  return useStore(select);
}

/** All summaries in netuid order. */
export function useSubnets(): readonly SubnetSummary[] {
  const map = useStore(selectSubnets);
  return useMemo(() => [...map.values()], [map]);
}

export function useWatchlist(): readonly WatchItem[] {
  return useStore(selectWatchlist);
}

export function useIsWatched(netuid: number | null | undefined): boolean {
  const select = useCallback((s: AppState) => selectWatchlist(s).some((w) => w.netuid === netuid), [netuid]);
  return useStore(select);
}

export function useTrackedWallets(): readonly TrackedWallet[] {
  return useStore(selectWallets);
}

/** The tracked-wallet entry for an address (its label may be empty). */
export function useTrackedWallet(address: string | null | undefined): TrackedWallet | undefined {
  const select = useCallback(
    (s: AppState) => (address ? selectWallets(s).find((w) => w.address === address) : undefined),
    [address],
  );
  return useStore(select);
}

/** Owner coldkey → netuids it owns (root excluded). */
export function useOwnerIndex(): ReadonlyMap<string, readonly number[]> {
  const subnets = useStore(selectSubnets);
  return useMemo(() => buildOwnerIndex(subnets), [subnets]);
}

function buildOwnerIndex(subnets: ReadonlyMap<number, SubnetSummary>): ReadonlyMap<string, readonly number[]> {
  const index = new Map<string, number[]>();
  for (const s of subnets.values()) {
    if (s.netuid === ROOT_NETUID || !s.ownerColdkey) continue;
    const list = index.get(s.ownerColdkey);
    if (list) list.push(s.netuid);
    else index.set(s.ownerColdkey, [s.netuid]);
  }
  return index;
}

export interface Connection {
  conn: AppState['conn'];
  connSince: number;
  retryAt: number | null;
  boot: LoadState;
  bootError: string | null;
}

export function useConnection(): Connection {
  return useStore(
    (s) => ({ conn: s.conn, connSince: s.connSince, retryAt: s.retryAt, boot: s.boot, bootError: s.bootError }),
    shallowEqual,
  );
}

export interface TxFeed {
  /** Newest first: fetched history merged with live rows (pending rows have final=false). */
  txs: readonly TxRecord[];
  state: LoadState;
  /** Reloads the latest page from the server. */
  reload: () => void;
}

/** Live transactions of one subnet; loads the latest 50 indexed rows on first use. */
export function useSubnetTxs(netuid: number | null | undefined): TxFeed {
  const key = validNetuid(netuid);
  const txs = useStore(useCallback((s: AppState) => (key === null ? EMPTY_TXS : (s.txByNetuid.get(key) ?? EMPTY_TXS)), [key]));
  const state = useStore(useCallback((s: AppState): LoadState => (key === null ? 'idle' : (s.txSeed.get(key) ?? 'idle')), [key]));
  useEffect(() => {
    if (key !== null && state === 'idle') void ensureSubnetTxs(key);
  }, [key, state]);
  const reload = useCallback(() => {
    if (key !== null) void ensureSubnetTxs(key, true);
  }, [key]);
  return useMemo(() => ({ txs, state, reload }), [txs, state, reload]);
}

const selectGlobalTxs = (s: AppState): readonly TxRecord[] => s.txGlobal;
const selectGlobalSeed = (s: AppState): LoadState => s.txGlobalSeed;
const reloadGlobal = (): void => {
  void ensureGlobalTxs(true);
};

/** Live transactions across all subnets (ring of 1,000); loads the latest 200 on first use. */
export function useGlobalTxs(): TxFeed {
  const txs = useStore(selectGlobalTxs);
  const state = useStore(selectGlobalSeed);
  useEffect(() => {
    if (state === 'idle') void ensureGlobalTxs();
  }, [state]);
  return useMemo(() => ({ txs, state, reload: reloadGlobal }), [txs, state]);
}

const selectTape = (s: AppState): readonly TxRecord[] => s.txTape;
const selectTapeSeed = (s: AppState): LoadState => s.txTapeSeed;
const selectTapeWhale = (s: AppState): number | null => s.txTapeWhaleTao;

/**
 * Whale trades across all subnets: the store's tape, which keeps live whale
 * rows apart from the global ring (unrelated rows cannot evict them). It is
 * seeded from the index on first use and again when the whale size changes.
 * The rows are as of the size they were collected at: filter with isWhaleTrade.
 */
export function useWhaleTape(whaleTao: number): TxFeed {
  const txs = useStore(selectTape);
  const state = useStore(selectTapeSeed);
  const seededFor = useStore(selectTapeWhale);
  useEffect(() => {
    if (state === 'idle') void ensureTapeTxs(whaleTao);
    else if (state === 'ready' && seededFor !== whaleTao) void ensureTapeTxs(whaleTao, true);
  }, [state, seededFor, whaleTao]);
  const reload = useCallback(() => {
    void ensureTapeTxs(whaleTao, true);
  }, [whaleTao]);
  return useMemo(() => ({ txs, state, reload }), [txs, state, reload]);
}

/** Formats a TAO amount in the display currency chosen in prefs. */
export function useMoney(): (tao: number | null | undefined, opts?: AmountOpts) => string {
  const { currency } = usePrefs();
  const taoUsd = useStore(selectTaoUsd);
  return useCallback((tao, opts) => fmtValue(tao, currency, taoUsd, opts), [currency, taoUsd]);
}

// ---------------------------------------------------------------------------
// Transaction context (thresholds, labels, owners) for TxList and friends
// ---------------------------------------------------------------------------

export interface TxContext {
  /** WHALE badge threshold (config.alerts.whaleTao). */
  whaleTao: number;
  /** Large-trade threshold for a subnet: the watchlist override, else the global rule. */
  largeTao: (netuid: number | null) => number;
  /** Large trade by pool share (config.alerts.largeTx.minPoolPct, fraction). */
  minPoolPct: number;
  /** Tracked wallet entry for an address. */
  wallet: (address: string | null) => TrackedWallet | undefined;
  /** Netuids owned by an address (root excluded). */
  ownerOf: (address: string | null) => readonly number[];
  /** Subnet token symbol (α when unknown). */
  symbol: (netuid: number | null) => string;
  name: (netuid: number | null) => string | null;
}

const NO_NETUIDS: readonly number[] = Object.freeze([]);
const DEFAULT_WHALE_TAO = 50;
const DEFAULT_LARGE_TAO = 25;
const DEFAULT_MIN_POOL_PCT = 0.005;

export function buildTxContext(config: AppConfig | null, subnets: ReadonlyMap<number, SubnetSummary>): TxContext {
  const owners = buildOwnerIndex(subnets);
  const wallets = new Map((config?.wallets ?? []).map((w) => [w.address, w]));
  const overrides = new Map<number, number>();
  for (const w of config?.watchlist ?? []) if (w.largeTxTao !== null) overrides.set(w.netuid, w.largeTxTao);
  const globalLarge = config?.alerts.largeTx.minTao ?? DEFAULT_LARGE_TAO;
  return {
    whaleTao: config?.alerts.whaleTao ?? DEFAULT_WHALE_TAO,
    largeTao: (netuid) => (netuid === null ? globalLarge : (overrides.get(netuid) ?? globalLarge)),
    minPoolPct: config?.alerts.largeTx.minPoolPct ?? DEFAULT_MIN_POOL_PCT,
    wallet: (address) => (address ? wallets.get(address) : undefined),
    ownerOf: (address) => (address ? (owners.get(address) ?? NO_NETUIDS) : NO_NETUIDS),
    symbol: (netuid) => (netuid === null ? 'τ' : subnets.get(netuid)?.symbol || 'α'),
    name: (netuid) => (netuid === null ? null : subnets.get(netuid)?.name || null),
  };
}

export function useTxContext(): TxContext {
  const config = useStore(selectConfig);
  const subnets = useStore(selectSubnets);
  return useMemo(() => buildTxContext(config, subnets), [config, subnets]);
}

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

interface Ticker {
  listeners: Set<() => void>;
  timer: ReturnType<typeof setInterval> | null;
}

const tickers = new Map<number, Ticker>();

/**
 * Time of the latest tick of any interval. All intervals read this one clock:
 * a caller that moves to a slower interval (<Age> once an age passes a minute)
 * must not see time step back to that timer's older tick, or it flips between
 * intervals while rendering.
 */
let clock = 0;

function advanceClock(): void {
  clock = Math.max(clock, Date.now());
}

function getTicker(ms: number): Ticker {
  let t = tickers.get(ms);
  if (!t) {
    t = { listeners: new Set(), timer: null };
    tickers.set(ms, t);
    advanceClock();
  }
  return t;
}

function subscribeTicker(ms: number, listener: () => void): () => void {
  const t = getTicker(ms);
  t.listeners.add(listener);
  if (t.timer === null) {
    advanceClock();
    t.timer = setInterval(() => {
      advanceClock();
      for (const l of t.listeners) l();
    }, ms);
  }
  return () => {
    t.listeners.delete(listener);
    if (t.listeners.size === 0 && t.timer !== null) {
      clearInterval(t.timer);
      t.timer = null;
    }
  };
}

/** Current time (ms), re-rendering every `intervalMs`. All callers with the same interval share one timer. */
export function useNow(intervalMs = 1000): number {
  const ms = Math.max(250, Math.round(intervalMs));
  const subscribe = useCallback((l: () => void) => subscribeTicker(ms, l), [ms]);
  const get = useCallback(() => {
    getTicker(ms);
    return clock;
  }, [ms]);
  return useSyncExternalStore(subscribe, get, get);
}

/** Like useNow, corrected by the server clock offset (for ages of chain timestamps). */
export function useChainNow(intervalMs = 1000): number {
  const now = useNow(intervalMs);
  const offset = useStore((s) => s.serverOffsetMs);
  return now + offset;
}

// ---------------------------------------------------------------------------
// Values over time
// ---------------------------------------------------------------------------

export interface Flash {
  dir: 'up' | 'down';
  /** Increments on every change so the CSS animation restarts. */
  n: number;
}

/**
 * Direction of the last change of a number, for the ~700ms wash on changed
 * values (see <Flash> in ui.tsx). null until the value first changes.
 */
export function useChangeFlash(value: number | null | undefined): Flash | null {
  const v = typeof value === 'number' && Number.isFinite(value) ? value : null;
  const [st, setSt] = useState<{ prev: number | null; flash: Flash | null }>({ prev: v, flash: null });
  if (st.prev !== v) {
    const flash: Flash | null = st.prev !== null && v !== null ? { dir: v > st.prev ? 'up' : 'down', n: (st.flash?.n ?? 0) + 1 } : st.flash;
    setSt({ prev: v, flash });
    return flash;
  }
  return st.flash;
}

export function useDebouncedValue<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

export interface FetchState<T> {
  data: T | undefined;
  error: Error | null;
  /** First load for this hook: nothing to show yet. */
  loading: boolean;
  /** Reloading (new key, reload() or polling) while the previous data stays visible: render it dimmed. */
  refreshing: boolean;
  reload: () => void;
}

/**
 * Fetches `fetcher` whenever `key` changes (null = idle), keeping the previous
 * data while the next request runs, aborting stale requests, and optionally
 * polling every `refreshMs` while the tab is visible.
 */
export function useFetch<T>(
  key: string | null,
  fetcher: (signal: AbortSignal) => Promise<T>,
  opts: { refreshMs?: number } = {},
): FetchState<T> {
  const fetcherRef = useRef(fetcher);
  useLayoutEffect(() => {
    fetcherRef.current = fetcher;
  });
  const [nonce, setNonce] = useState(0);
  const [st, setSt] = useState<{ data: T | undefined; error: Error | null; pending: boolean }>({
    data: undefined,
    error: null,
    pending: key !== null,
  });

  useEffect(() => {
    if (key === null) return;
    const ctrl = new AbortController();
    setSt((s) => (s.pending ? s : { ...s, pending: true }));
    fetcherRef.current(ctrl.signal).then(
      (data) => {
        if (!ctrl.signal.aborted) setSt({ data, error: null, pending: false });
      },
      (e: unknown) => {
        if (ctrl.signal.aborted || isAbortError(e)) return;
        setSt((s) => ({ ...s, error: e instanceof Error ? e : new Error(String(e)), pending: false }));
      },
    );
    return () => ctrl.abort();
  }, [key, nonce]);

  const refreshMs = opts.refreshMs ?? 0;
  useEffect(() => {
    if (key === null || refreshMs <= 0) return;
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') setNonce((n) => n + 1);
    }, refreshMs);
    return () => clearInterval(id);
  }, [key, refreshMs]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return {
    data: st.data,
    error: st.error,
    loading: st.pending && st.data === undefined,
    refreshing: st.pending && st.data !== undefined,
    reload,
  };
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

function readStorage<T>(key: string, fallback: T, parse?: (raw: unknown) => T | undefined): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    const value: unknown = JSON.parse(raw);
    return parse ? (parse(value) ?? fallback) : (value as T);
  } catch {
    return fallback;
  }
}

/**
 * State persisted in localStorage under `key` (JSON), synced across tabs.
 * Pass `parse` to validate what was stored (return undefined to use `initial`).
 * T must not be a function type.
 */
export function useLocalStorage<T>(
  key: string,
  initial: T,
  parse?: (raw: unknown) => T | undefined,
): [T, (next: T | ((prev: T) => T)) => void] {
  const fallback = useRef({ initial, parse });
  useLayoutEffect(() => {
    fallback.current = { initial, parse };
  });
  const [st, setSt] = useState(() => ({ key, value: readStorage(key, initial, parse) }));
  let value = st.value;
  if (st.key !== key) {
    value = readStorage(key, initial, parse);
    setSt({ key, value });
  }
  const latest = useRef(value);
  useLayoutEffect(() => {
    latest.current = value;
  });

  useEffect(() => {
    const onStorage = (e: StorageEvent): void => {
      if (e.key !== key) return;
      setSt({ key, value: readStorage(key, fallback.current.initial, fallback.current.parse) });
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [key]);

  const set = useCallback(
    (next: T | ((prev: T) => T)) => {
      const v = typeof next === 'function' ? (next as (prev: T) => T)(latest.current) : next;
      latest.current = v;
      try {
        localStorage.setItem(key, JSON.stringify(v));
      } catch {
        // Storage full or disabled: keep the value for this session.
      }
      setSt({ key, value: v });
    },
    [key],
  );
  return [value, set];
}

// ---------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------

interface Combo {
  key: string;
  mod: boolean;
  shift: boolean;
  alt: boolean;
}

function parseCombo(spec: string): Combo {
  const parts = spec.toLowerCase().split('+').map((p) => p.trim());
  const key = parts.pop() ?? '';
  return { key: key === '' ? '+' : key, mod: parts.includes('mod'), shift: parts.includes('shift'), alt: parts.includes('alt') };
}

function comboMatches(c: Combo, e: KeyboardEvent): boolean {
  if (e.key.toLowerCase() !== c.key) return false;
  if (c.mod !== (e.ctrlKey || e.metaKey)) return false;
  if (c.alt !== e.altKey) return false;
  return !c.shift || e.shiftKey;
}

export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT';
}

export const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent);
/** Label of the platform modifier: "⌘" on Apple devices, "Ctrl" elsewhere. */
export const MOD_LABEL = IS_MAC ? '⌘' : 'Ctrl';

/**
 * Global keyboard shortcut. Combos look like "mod+k" (Ctrl or ⌘), "/", "escape",
 * "shift+?"; pass several as an array. Ignored while typing unless allowInInputs,
 * and when an earlier handler already took the key (preventDefault).
 *
 * `page: true` is for a page's own use of a key the app shell also binds (the
 * Subnets filter's "/" over the command palette's): it listens in the capture
 * phase, which runs before every bubble listener whatever the mount order, so
 * the page wins as long as it is mounted. Its handler should preventDefault.
 */
export function useHotkey(
  combo: string | readonly string[],
  handler: (e: KeyboardEvent) => void,
  opts: { enabled?: boolean; allowInInputs?: boolean; page?: boolean } = {},
): void {
  const handlerRef = useRef(handler);
  useLayoutEffect(() => {
    handlerRef.current = handler;
  });
  const spec = typeof combo === 'string' ? combo : combo.join('|');
  const enabled = opts.enabled ?? true;
  const allowInInputs = opts.allowInInputs ?? false;
  const capture = opts.page ?? false;
  useEffect(() => {
    if (!enabled) return;
    const combos = spec.split('|').map(parseCombo);
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.isComposing) return;
      if (!allowInInputs && isTypingTarget(e.target)) return;
      if (combos.some((c) => comboMatches(c, e))) handlerRef.current(e);
    };
    window.addEventListener('keydown', onKey, { capture });
    return () => window.removeEventListener('keydown', onKey, { capture });
  }, [spec, enabled, allowInInputs, capture]);
}

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------

export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (cb: () => void) => {
      const m = window.matchMedia(query);
      m.addEventListener('change', cb);
      return () => m.removeEventListener('change', cb);
    },
    [query],
  );
  const get = useCallback(() => window.matchMedia(query).matches, [query]);
  return useSyncExternalStore(subscribe, get, () => false);
}

export function useReducedMotion(): boolean {
  return useMediaQuery('(prefers-reduced-motion: reduce)');
}

export interface Size {
  width: number;
  height: number;
}

/** Callback ref + the element's content-box size (ResizeObserver). */
export function useElementSize<T extends Element>(): [(el: T | null) => (() => void) | undefined, Size] {
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  const ref = useCallback((el: T | null) => {
    if (!el) return undefined;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (!r) return;
      setSize((s) => (s.width === r.width && s.height === r.height ? s : { width: r.width, height: r.height }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size];
}

/**
 * Marks an element that scrolls sideways with data-more-start / data-more-end
 * while content is hidden on that side (base.css fades that edge). Re-checks
 * on scroll, on resize of the element or its items, and when `key` changes.
 */
export function useOverflowEdges(ref: RefObject<HTMLElement | null>, key?: unknown): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = (): void => {
      const edges = overflowEdges(el.scrollLeft, el.scrollWidth, el.clientWidth);
      el.toggleAttribute('data-more-start', edges.start);
      el.toggleAttribute('data-more-end', edges.end);
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    for (const child of Array.from(el.children)) ro.observe(child);
    return () => {
      el.removeEventListener('scroll', update);
      ro.disconnect();
    };
  }, [ref, key]);
}

/**
 * Scrolls a sideways-scrolling row so its item matching `selector` (the
 * current tab or page) is fully visible, on mount and whenever `key` changes.
 * Items that grow later (a count badge, a web font) can push it out again, so
 * it re-checks when they resize, until the person scrolls or presses the row.
 * Only the row scrolls, never the page.
 */
export function useRevealActive(ref: RefObject<HTMLElement | null>, selector: string, key: unknown): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const reveal = (): void => {
      const item = el.querySelector<HTMLElement>(selector);
      if (!item || el.scrollWidth <= el.clientWidth) return;
      const view = el.getBoundingClientRect();
      const r = item.getBoundingClientRect();
      const delta = revealDelta({ left: r.left, right: r.right }, { left: view.left, right: view.right }, 24);
      if (delta !== 0) el.scrollLeft += delta;
    };
    reveal();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(reveal);
    for (const child of Array.from(el.children)) ro.observe(child);
    const stop = (): void => ro.disconnect();
    const intents = ['pointerdown', 'wheel', 'touchstart', 'keydown'] as const;
    for (const type of intents) el.addEventListener(type, stop, { passive: true });
    return () => {
      ro.disconnect();
      for (const type of intents) el.removeEventListener(type, stop);
    };
  }, [ref, selector, key]);
}

/** Calls onDismiss on a pointer press outside `ref` or on Escape, while enabled. */
export function useDismiss(ref: RefObject<HTMLElement | null>, onDismiss: () => void, enabled: boolean): void {
  const cb = useRef(onDismiss);
  useLayoutEffect(() => {
    cb.current = onDismiss;
  });
  useEffect(() => {
    if (!enabled) return;
    const onPointer = (e: PointerEvent): void => {
      const el = ref.current;
      if (el && e.target instanceof Node && !el.contains(e.target)) cb.current();
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') cb.current();
    };
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [ref, enabled]);
}

// ---------------------------------------------------------------------------
// Document title
// ---------------------------------------------------------------------------

let pageTitle = '';
const titleListeners = new Set<() => void>();

function subscribeTitle(listener: () => void): () => void {
  titleListeners.add(listener);
  return () => titleListeners.delete(listener);
}

const getPageTitle = (): string => pageTitle;

/** Sets this page's title; the layout adds the unread-alert count and the app name. */
export function useDocumentTitle(title: string): void {
  useEffect(() => {
    pageTitle = title;
    for (const l of titleListeners) l();
  }, [title]);
}

export function usePageTitle(): string {
  return useSyncExternalStore(subscribeTitle, getPageTitle, getPageTitle);
}
