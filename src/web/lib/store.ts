/**
 * App state: one immutable external store, read with useStore(selector).
 * Every update replaces only the slices that changed, so a selector that
 * returns a slice (or a value derived with an equality function) re-renders
 * only when that slice changes.
 *
 * Writers:
 * - stream.ts applies live messages through the apply* functions;
 * - actions (updateConfig, ensureSubnetTxs, markAlertsRead, …) call the API;
 * - auth.ts switches between a guest and a signed-in user.
 *
 * Config source: a signed-in user's config lives on the server (optimistic
 * PUT /api/config). A guest's lives in this browser (localStorage
 * GUEST_CONFIG_KEY): it starts from the server's guest default and is stored
 * from the first edit on; it stays when the guest signs in, for when they sign
 * out again.
 */
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type {
  AccountInfo,
  AlertRecord,
  AppConfig,
  BootstrapPayload,
  NetworkInfo,
  PublicUser,
  ServerStatus,
  StreamMessage,
  SubnetSummary,
  TrackedWallet,
  TxRecord,
  WatchItem,
} from '../../shared/types';
import { api, ApiError, errorMessage } from './api';
import { DEFAULT_LIMITS, isAppConfig, limitProblem, overLimit, parseStoredConfig, roomLeft } from './configModel';
import type { LimitKind } from './configModel';
import { routes } from './links';
import { toast } from './notify';
import { isWhaleTrade, POOL_TRADE_KINDS, WHALE_POOL_PCT } from './whale';

export type ConnState = 'connecting' | 'live' | 'reconnecting' | 'offline';
export type LoadState = 'idle' | 'loading' | 'ready' | 'error';

type Msg<T extends StreamMessage['type']> = Extract<StreamMessage, { type: T }>;

export interface LivePrices {
  block: number;
  ts: number;
  /** netuid → spot price (TAO per alpha) at `block`. */
  prices: ReadonlyMap<number, number>;
}

export interface AppState {
  /** GET /api/bootstrap progress; stays 'ready' after the first success. */
  boot: LoadState;
  /** Last bootstrap failure, cleared on success. */
  bootError: string | null;
  conn: ConnState;
  /** When `conn` last changed (ms). */
  connSince: number;
  /** When the next reconnect attempt is due (ms), while reconnecting. */
  retryAt: number | null;
  status: ServerStatus | null;
  network: NetworkInfo | null;
  /** Effective config: optimistic while a save is in flight. */
  config: AppConfig | null;
  configSaving: boolean;
  /** Summaries by netuid, in netuid order. Refreshed after each 'snapshot' (in a hidden tab, once it is shown again). */
  subnets: ReadonlyMap<number, SubnetSummary>;
  /** When the summaries were loaded, in server time (Date.now() + serverOffsetMs, like chain times). */
  subnetsLoadedAt: number | null;
  /** Time of the market snapshot the summaries come from (server time); a stalled server shows here as an old time. */
  subnetsSnapshotAt: number | null;
  subnetsRefreshing: boolean;
  /** Spot prices from the latest 'ticks' (every block; summaries lag up to a minute). */
  live: LivePrices | null;
  /** TAO/USD from the latest ticks (use selectTaoUsd, which falls back to the network value). */
  taoUsd: number | null;
  bestBlock: number | null;
  finalizedBlock: number | null;
  /** Chain timestamp of the latest block message (ms). */
  blockTs: number | null;
  /** Live transaction rings, newest first. A ring exists once something asked for that subnet. */
  txByNetuid: ReadonlyMap<number, readonly TxRecord[]>;
  txSeed: ReadonlyMap<number, LoadState>;
  /** All subnets, newest first. */
  txGlobal: readonly TxRecord[];
  txGlobalSeed: LoadState;
  /**
   * Whale trades (lib/whale) on every subnet, newest first: the dashboard's
   * tape. Kept apart from the global ring, so a burst of other rows cannot
   * push them out; seeded from the index once and again after each reconnect.
   */
  txTape: readonly TxRecord[];
  txTapeSeed: LoadState;
  /** The whale size the tape was seeded with. */
  txTapeWhaleTao: number | null;
  /** Alerts seen this session (stream + recent fetch), newest first. */
  alerts: readonly AlertRecord[];
  alertsSeed: LoadState;
  unreadAlerts: number;
  /** serverTime − Date.now() at the last hello; add to Date.now() to compare with chain times. */
  serverOffsetMs: number;
  /** Who is signed in (user null = guest), whether sign-up is open, and the list limits. null until the first bootstrap. */
  account: AccountInfo | null;
}

export const NETUID_RING = 200;
export const GLOBAL_RING = 1000;
export const TAPE_RING = 300;
const TAPE_SEED = 100;
/** Whale size before the config is known (the server default). */
const DEFAULT_WHALE_TAO = 50;
/** A snapshot's refresh waits 0.75 s plus up to 3 s at random, so open tabs do not all ask at once. */
const SUBNETS_REFRESH_DELAY_MS = 750;
const SUBNETS_REFRESH_JITTER_MS = 3000;
export const ALERT_RING = 200;
const SUBNET_TX_SEED = 50;
const GLOBAL_TX_SEED = 200;
/** Pending rows of blocks this far behind the indexer's last committed block are orphans (forks). */
const ORPHAN_MARGIN_BLOCKS = 2;

const EMPTY_TXS: readonly TxRecord[] = Object.freeze([]);
const EMPTY_WATCH: readonly WatchItem[] = Object.freeze([]);
const EMPTY_WALLETS: readonly TrackedWallet[] = Object.freeze([]);

function initialState(): AppState {
  return {
    boot: 'idle',
    bootError: null,
    conn: 'connecting',
    connSince: Date.now(),
    retryAt: null,
    status: null,
    network: null,
    config: null,
    configSaving: false,
    subnets: new Map(),
    subnetsLoadedAt: null,
    subnetsSnapshotAt: null,
    subnetsRefreshing: false,
    live: null,
    taoUsd: null,
    bestBlock: null,
    finalizedBlock: null,
    blockTs: null,
    txByNetuid: new Map(),
    txSeed: new Map(),
    txGlobal: EMPTY_TXS,
    txGlobalSeed: 'idle',
    txTape: EMPTY_TXS,
    txTapeSeed: 'idle',
    txTapeWhaleTao: null,
    alerts: [],
    alertsSeed: 'idle',
    unreadAlerts: 0,
    serverOffsetMs: 0,
    account: null,
  };
}

// ---------------------------------------------------------------------------
// Store core
// ---------------------------------------------------------------------------

let state: AppState = initialState();
const listeners = new Set<() => void>();

export function getState(): AppState {
  return state;
}

/** Shallow-merges `patch`; listeners run only when some slice actually changed. */
export function setState(patch: Partial<AppState>): void {
  let changed = false;
  for (const k of Object.keys(patch) as (keyof AppState)[]) {
    if (!Object.is(patch[k], state[k])) {
      changed = true;
      break;
    }
  }
  if (!changed) return;
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Restores the initial state (tests and full resets). */
export function resetStore(): void {
  state = initialState();
  confirmedConfig = null;
  saveQueue = [];
  saving = false;
  scopeUserId = undefined;
  userEpoch++;
  guestDefault = null;
  guestMemory = null;
  alertsInflight = null;
  subnetsStale = false;
  latestSnapshotAt = null;
  tapeInflight = null;
  tapeInflightWhale = null;
  for (const l of listeners) l();
}

export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => Object.is(v, b[i]));
  }
  const ka = Object.keys(a) as (keyof T)[];
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.is(a[k], b[k]));
}

/**
 * Subscribes to a derived value. Re-renders only when `isEqual` says the
 * selection changed, so selectors may build new arrays/objects when paired
 * with shallowEqual. Inline selectors are fine.
 */
export function useStore<T>(selector: (s: AppState) => T, isEqual: (a: T, b: T) => boolean = Object.is): T {
  const committed = useRef<{ value: T } | null>(null);
  const getSelection = useMemo(() => {
    let memo: { state: AppState; value: T } | null = null;
    return (): T => {
      const s = state;
      if (memo !== null && memo.state === s) return memo.value;
      const next = selector(s);
      const prev = memo ?? committed.current;
      const value = prev !== null && isEqual(prev.value, next) ? prev.value : next;
      memo = { state: s, value };
      return value;
    };
  }, [selector, isEqual]);
  const value = useSyncExternalStore(subscribe, getSelection, getSelection);
  useEffect(() => {
    committed.current = { value };
  }, [value]);
  return value;
}

// ---------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------

export const selectWatchlist = (s: AppState): readonly WatchItem[] => s.config?.watchlist ?? EMPTY_WATCH;
export const selectWallets = (s: AppState): readonly TrackedWallet[] => s.config?.wallets ?? EMPTY_WALLETS;
export const selectTaoUsd = (s: AppState): number | null => s.taoUsd ?? s.network?.taoUsd ?? null;
/** The signed-in user; null for a guest and before the first bootstrap. */
export const selectUser = (s: AppState): PublicUser | null => s.account?.user ?? null;
/** Known to be a guest (false before the first bootstrap, while that is not known yet). */
export const selectIsGuest = (s: AppState): boolean => s.account !== null && s.account.user === null;

/** Free places in a config list under the account limits (Infinity before they are known). */
export function selectRoom(s: AppState, kind: LimitKind): number {
  return roomLeft(s.config, s.account?.limits ?? null, kind);
}

/** Freshest spot price: the tick price unless the summary comes from a newer block. */
export function selectLivePrice(s: AppState, netuid: number | null | undefined): number | null {
  if (netuid === null || netuid === undefined) return null;
  const summary = s.subnets.get(netuid);
  const tick = s.live?.prices.get(netuid);
  if (tick !== undefined && (summary === undefined || (s.live?.block ?? 0) >= summary.updatedBlock)) return tick;
  return summary?.price ?? tick ?? null;
}

export function useLivePrice(netuid: number | null | undefined): number | null {
  const select = useMemo(() => (s: AppState) => selectLivePrice(s, netuid), [netuid]);
  return useStore(select);
}

export function useTaoUsd(): number | null {
  return useStore(selectTaoUsd);
}

// ---------------------------------------------------------------------------
// Transaction rings (pure, unit-tested)
// ---------------------------------------------------------------------------

/** Newest first: block, then event index, then leg. */
export function compareTx(a: TxRecord, b: TxRecord): number {
  return b.block - a.block || b.eventIndex - a.eventIndex || b.leg - a.leg;
}

/** Sorts newest first, keeps the first row per id (earlier rows win) and caps the length. */
function sortDedupeCap(rows: TxRecord[], cap: number): TxRecord[] {
  rows.sort(compareTx);
  const out: TxRecord[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(r);
    if (out.length >= cap) break;
  }
  return out;
}

/**
 * Applies one block's rows from the stream to a ring.
 * - Fast rows (final=false) replace earlier fast rows of the block, and are
 *   ignored once final rows for the block exist.
 * - Final rows replace every earlier row of the block. Pending rows of older
 *   blocks are dropped too: the indexer commits blocks in order, so a pending
 *   row that was not confirmed by now came from a fork.
 * Returns the same array when nothing changed.
 */
export function applyBlockTxs(
  ring: readonly TxRecord[],
  block: number,
  final: boolean,
  rows: readonly TxRecord[],
  cap: number,
): readonly TxRecord[] {
  if (!final && ring.some((t) => t.block === block && t.final)) return ring;
  const kept = final
    ? ring.filter((t) => t.block !== block && (t.final || t.block > block))
    : ring.filter((t) => t.block !== block);
  if (rows.length === 0 && kept.length === ring.length) return ring;
  return sortDedupeCap([...rows, ...kept], cap);
}

export interface TxRings {
  byNetuid: ReadonlyMap<number, readonly TxRecord[]>;
  global: readonly TxRecord[];
  /** Whale trades only (see AppState.txTape); left alone when absent. */
  tape?: readonly TxRecord[];
}

/**
 * Applies a 'txs' stream message to every existing per-subnet ring, to the
 * global ring and to the whale tape (rows that are whale trades at `whaleTao`).
 */
export function applyTxsMessage(
  rings: TxRings,
  msg: { block: number; final: boolean; txs: readonly TxRecord[] },
  whaleTao: number = DEFAULT_WHALE_TAO,
): TxRings {
  const groups = new Map<number, TxRecord[]>();
  for (const t of msg.txs) {
    if (t.netuid === null || !rings.byNetuid.has(t.netuid)) continue;
    const g = groups.get(t.netuid);
    if (g) g.push(t);
    else groups.set(t.netuid, [t]);
  }
  let byNetuid: Map<number, readonly TxRecord[]> | null = null;
  for (const [netuid, ring] of rings.byNetuid) {
    const next = applyBlockTxs(ring, msg.block, msg.final, groups.get(netuid) ?? EMPTY_TXS, NETUID_RING);
    if (next !== ring) {
      byNetuid ??= new Map(rings.byNetuid);
      byNetuid.set(netuid, next);
    }
  }
  return {
    byNetuid: byNetuid ?? rings.byNetuid,
    global: applyBlockTxs(rings.global, msg.block, msg.final, msg.txs, GLOBAL_RING),
    tape:
      rings.tape === undefined
        ? undefined
        : applyBlockTxs(
            rings.tape,
            msg.block,
            msg.final,
            msg.txs.filter((t) => isWhaleTrade(t, whaleTao)),
            TAPE_RING,
          ),
  };
}

/**
 * Merges a fetched page (final rows from the index) into a ring. Pending rows
 * of blocks present in the page are superseded; for equal ids a final row
 * beats a pending one, otherwise the page wins.
 */
export function mergeTxPage(ring: readonly TxRecord[], page: readonly TxRecord[], cap: number): readonly TxRecord[] {
  if (page.length === 0) return ring;
  const finalBlocks = new Set<number>();
  for (const t of page) if (t.final) finalBlocks.add(t.block);
  const byId = new Map<string, TxRecord>();
  for (const t of ring) if (t.final || !finalBlocks.has(t.block)) byId.set(t.id, t);
  for (const t of page) {
    const cur = byId.get(t.id);
    if (cur === undefined || t.final || !cur.final) byId.set(t.id, t);
  }
  return sortDedupeCap([...byId.values()], cap);
}

/** Drops pending rows at or below `upToBlock` (the index has committed past them without confirming them). */
export function dropOrphanPending(ring: readonly TxRecord[], upToBlock: number): readonly TxRecord[] {
  if (!ring.some((t) => !t.final && t.block <= upToBlock)) return ring;
  return ring.filter((t) => t.final || t.block > upToBlock);
}

/** Union by id, newest (highest id) first, capped. */
export function mergeAlerts(list: readonly AlertRecord[], incoming: readonly AlertRecord[], cap = ALERT_RING): readonly AlertRecord[] {
  if (incoming.length === 0) return list;
  const byId = new Map<number, AlertRecord>();
  for (const a of list) byId.set(a.id, a);
  for (const a of incoming) byId.set(a.id, a);
  return [...byId.values()].sort((a, b) => b.id - a.id).slice(0, cap);
}

function withEntry<K, V>(map: ReadonlyMap<K, V>, key: K, value: V): ReadonlyMap<K, V> {
  if (map.get(key) === value && map.has(key)) return map;
  const next = new Map(map);
  next.set(key, value);
  return next;
}

function toSubnetMap(list: readonly SubnetSummary[]): ReadonlyMap<number, SubnetSummary> {
  return new Map([...list].sort((a, b) => a.netuid - b.netuid).map((s) => [s.netuid, s]));
}

// ---------------------------------------------------------------------------
// Live messages (called by stream.ts)
// ---------------------------------------------------------------------------

export function setConn(conn: ConnState, retryAt: number | null = null): void {
  setState(conn === state.conn ? { retryAt } : { conn, connSince: Date.now(), retryAt });
}

export function setBootLoading(): void {
  if (state.boot !== 'ready') setState({ boot: 'loading' });
}

export function setBootError(message: string): void {
  setState({ boot: state.boot === 'ready' ? 'ready' : 'error', bootError: message });
}

/** Stands in for AccountInfo when the server sent none (the documented defaults). */
const FALLBACK_ACCOUNT: AccountInfo = Object.freeze({
  user: null,
  signupOpen: true,
  limits: DEFAULT_LIMITS,
  password: Object.freeze({ minLength: 8, maxLength: 128 }),
});

/**
 * Applies GET /api/bootstrap. The payload says who the session cookie belongs
 * to; when that differs from the user the state was built for (sign-in or
 * sign-out here or in another tab, an expired session, a password change on
 * another device), the user-scoped state is reset first.
 */
export function applyBootstrap(p: BootstrapPayload): void {
  // The payload brings fresh summaries: nothing missed while hidden is left to refresh.
  subnetsStale = false;
  // Tolerate a server without accounts: it is treated as a guest session.
  const account = p.account ?? FALLBACK_ACCOUNT;
  const userId = account.user?.id ?? null;
  const wasGuest = scopeUserId === null;
  const patch = enterUserScope(userId);
  let config: AppConfig | null;
  if (userId === null) {
    guestDefault = p.config;
    config = guestConfig();
    // A reconnect that finds the same guest config keeps the object, so config selectors stay quiet.
    if (wasGuest && config !== null && state.config !== null && JSON.stringify(config) === JSON.stringify(state.config)) config = state.config;
  } else {
    confirmedConfig = newerConfig(confirmedConfig, p.config);
    const busy = saving || saveQueue.length > 0;
    config = busy ? state.config : confirmedConfig;
  }
  setState({
    ...patch,
    boot: 'ready',
    bootError: null,
    status: p.status,
    network: p.network,
    account,
    config,
    subnets: toSubnetMap(p.subnets),
    subnetsLoadedAt: Date.now() + state.serverOffsetMs,
    subnetsSnapshotAt: p.status.market.lastSnapshotAt ?? state.subnetsSnapshotAt,
    unreadAlerts: userId === null ? 0 : p.unreadAlerts,
    bestBlock: state.bestBlock ?? p.status.chain.bestBlock,
    finalizedBlock: state.finalizedBlock ?? p.status.chain.finalizedBlock,
  });
}

export function applyHello(msg: Msg<'hello'>): void {
  setState({
    status: msg.status,
    network: msg.network ?? state.network,
    serverOffsetMs: msg.serverTime - Date.now(),
    bestBlock: state.bestBlock ?? msg.status.chain.bestBlock,
    finalizedBlock: state.finalizedBlock ?? msg.status.chain.finalizedBlock,
  });
}

export function applyBlock(msg: Msg<'block'>): void {
  setState({ bestBlock: msg.best, finalizedBlock: msg.finalized ?? state.finalizedBlock, blockTs: msg.ts });
}

export function applyTicks(msg: Msg<'ticks'>): void {
  setState({
    live: { block: msg.block, ts: msg.ts, prices: new Map(msg.ticks) },
    taoUsd: msg.taoUsd ?? state.taoUsd,
  });
}

/**
 * A new market snapshot: reload the summaries (GET /api/subnets, which the
 * browser revalidates with its ETag) after a short random delay. A hidden tab
 * only notes that it missed one and refreshes once when it is shown again.
 */
export function applySnapshot(msg: Msg<'snapshot'>): void {
  setState({ network: msg.network });
  latestSnapshotAt = Math.max(latestSnapshotAt ?? 0, msg.ts);
  if (isTabHidden()) {
    subnetsStale = true;
    return;
  }
  scheduleSubnetsRefresh(subnetsRefreshDelay());
}

/** The tab is visible again: one refresh if a snapshot arrived while it was hidden. */
export function applyTabVisible(): void {
  if (!subnetsStale) return;
  subnetsStale = false;
  scheduleSubnetsRefresh(subnetsRefreshDelay(Math.random, 0));
}

/** Delay before a snapshot's refresh: the debounce plus 0–3 s of jitter. */
export function subnetsRefreshDelay(random: () => number = Math.random, base = SUBNETS_REFRESH_DELAY_MS): number {
  return Math.round(base + random() * SUBNETS_REFRESH_JITTER_MS);
}

function isTabHidden(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

/** A snapshot arrived while the tab was hidden and the summaries were not reloaded for it. */
let subnetsStale = false;
/** Newest snapshot time announced on the stream (server ms). */
let latestSnapshotAt: number | null = null;

export function applyTxs(msg: Msg<'txs'>): void {
  const whaleTao = state.config?.alerts.whaleTao ?? DEFAULT_WHALE_TAO;
  const next = applyTxsMessage({ byNetuid: state.txByNetuid, global: state.txGlobal, tape: state.txTape }, msg, whaleTao);
  setState({ txByNetuid: next.byNetuid, txGlobal: next.global, txTape: next.tape ?? state.txTape });
}

export function applyStatus(status: ServerStatus): void {
  const patch: Partial<AppState> = { status };
  const last = status.indexer.lastBlock;
  if (last !== null) {
    const upTo = last - ORPHAN_MARGIN_BLOCKS;
    let byNetuid: Map<number, readonly TxRecord[]> | null = null;
    for (const [netuid, ring] of state.txByNetuid) {
      const next = dropOrphanPending(ring, upTo);
      if (next !== ring) {
        byNetuid ??= new Map(state.txByNetuid);
        byNetuid.set(netuid, next);
      }
    }
    if (byNetuid) patch.txByNetuid = byNetuid;
    patch.txGlobal = dropOrphanPending(state.txGlobal, upTo);
    patch.txTape = dropOrphanPending(state.txTape, upTo);
  }
  setState(patch);
}

export function applyAlert(alert: AlertRecord): void {
  // Alerts go only to their owner's connections; a guest never has any.
  if (selectIsGuest(state)) return;
  const known = state.alerts.some((a) => a.id === alert.id);
  setState({
    alerts: mergeAlerts(state.alerts, [alert]),
    unreadAlerts: state.unreadAlerts + (known || alert.read ? 0 : 1),
  });
}

// ---------------------------------------------------------------------------
// Subnet summaries
// ---------------------------------------------------------------------------

let subnetsInflight = false;
let subnetsAgain = false;
let subnetsTimer: ReturnType<typeof setTimeout> | null = null;

/** Reloads GET /api/subnets. A call during a load queues one more load afterwards. */
export async function refreshSubnets(): Promise<void> {
  if (subnetsInflight) {
    subnetsAgain = true;
    return;
  }
  subnetsInflight = true;
  setState({ subnetsRefreshing: true });
  try {
    do {
      subnetsAgain = false;
      try {
        const list = await api.subnets();
        const snapshotAt = Math.max(latestSnapshotAt ?? 0, state.status?.market.lastSnapshotAt ?? 0, state.subnetsSnapshotAt ?? 0);
        setState({
          subnets: toSubnetMap(list),
          subnetsLoadedAt: Date.now() + state.serverOffsetMs,
          subnetsSnapshotAt: snapshotAt > 0 ? snapshotAt : null,
        });
      } catch {
        // Keep the previous summaries; the next snapshot message retries.
        break;
      }
    } while (subnetsAgain);
  } finally {
    subnetsInflight = false;
    setState({ subnetsRefreshing: false });
  }
}

/** Debounced refresh after a snapshot (several may arrive close together after a reconnect). */
export function scheduleSubnetsRefresh(delayMs = 750): void {
  if (subnetsTimer !== null) clearTimeout(subnetsTimer);
  subnetsTimer = setTimeout(() => {
    subnetsTimer = null;
    void refreshSubnets();
  }, delayMs);
}

// ---------------------------------------------------------------------------
// Transactions: initial pages and resync
// ---------------------------------------------------------------------------

const txInflight = new Map<number, Promise<void>>();
let globalInflight: Promise<void> | null = null;

/**
 * Makes sure a live ring exists for `netuid` (stream rows accumulate from now
 * on) and merges the latest indexed rows into it once. `force` reloads.
 */
export function ensureSubnetTxs(netuid: number, force = false): Promise<void> {
  const running = txInflight.get(netuid);
  if (running) return running;
  const before = state.txSeed.get(netuid);
  if (!force && before === 'ready') return Promise.resolve();

  const patch: Partial<AppState> = { txSeed: withEntry(state.txSeed, netuid, 'loading') };
  if (!state.txByNetuid.has(netuid)) patch.txByNetuid = withEntry(state.txByNetuid, netuid, EMPTY_TXS);
  setState(patch);

  const p = api
    .txs({ netuid, limit: SUBNET_TX_SEED })
    .then(
      (page) => {
        const ring = state.txByNetuid.get(netuid) ?? EMPTY_TXS;
        setState({
          txByNetuid: withEntry(state.txByNetuid, netuid, mergeTxPage(ring, page.txs, NETUID_RING)),
          txSeed: withEntry(state.txSeed, netuid, 'ready'),
        });
      },
      () => {
        // A failed resync keeps showing what we have; a failed first load is an error.
        setState({ txSeed: withEntry(state.txSeed, netuid, before === 'ready' ? 'ready' : 'error') });
      },
    )
    .finally(() => {
      txInflight.delete(netuid);
    });
  txInflight.set(netuid, p);
  return p;
}

/** Loads the latest rows across all subnets into the global ring once. `force` reloads. */
export function ensureGlobalTxs(force = false): Promise<void> {
  if (globalInflight) return globalInflight;
  const before = state.txGlobalSeed;
  if (!force && before === 'ready') return Promise.resolve();
  setState({ txGlobalSeed: 'loading' });
  globalInflight = api
    .txs({ limit: GLOBAL_TX_SEED })
    .then(
      (page) => setState({ txGlobal: mergeTxPage(state.txGlobal, page.txs, GLOBAL_RING), txGlobalSeed: 'ready' }),
      () => setState({ txGlobalSeed: before === 'ready' ? 'ready' : 'error' }),
    )
    .finally(() => {
      globalInflight = null;
    });
  return globalInflight;
}

let tapeInflight: Promise<void> | null = null;
let tapeInflightWhale: number | null = null;

/**
 * Seeds the whale tape from the index: the latest pool trades of at least
 * `whaleTao` or 1% of their pool, merged into what the tape holds. `force` reloads, e.g. after a reconnect or
 * when the whale size changed.
 */
export function ensureTapeTxs(whaleTao: number, force = false): Promise<void> {
  if (tapeInflight) {
    // The size changed while a load for the old one runs: load again after it.
    return tapeInflightWhale === whaleTao ? tapeInflight : tapeInflight.then(() => ensureTapeTxs(whaleTao, force));
  }
  const before = state.txTapeSeed;
  if (!force && before === 'ready' && state.txTapeWhaleTao === whaleTao) return Promise.resolve();
  setState({ txTapeSeed: 'loading' });
  const p = api
    .txs({ minTao: whaleTao, minPoolPct: WHALE_POOL_PCT, kinds: [...POOL_TRADE_KINDS], limit: TAPE_SEED })
    .then(
      (page) => {
        const rows = page.txs.filter((t) => isWhaleTrade(t, whaleTao));
        setState({ txTape: mergeTxPage(state.txTape, rows, TAPE_RING), txTapeSeed: 'ready', txTapeWhaleTao: whaleTao });
      },
      () => setState({ txTapeSeed: before === 'ready' ? 'ready' : 'error' }),
    )
    .finally(() => {
      if (tapeInflight === p) {
        tapeInflight = null;
        tapeInflightWhale = null;
      }
    });
  tapeInflight = p;
  tapeInflightWhale = whaleTao;
  return p;
}

async function runLimited(jobs: ReadonlyArray<() => Promise<void>>, limit: number): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < jobs.length) {
      const job = jobs[next++];
      await job();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
}

/** After a reconnect: reload every ring that was seeded, to fill the gap in the stream. */
export async function resyncTxs(): Promise<void> {
  const jobs: Array<() => Promise<void>> = [];
  for (const [netuid, seed] of state.txSeed) {
    if (seed === 'ready' || seed === 'error') jobs.push(() => ensureSubnetTxs(netuid, true));
  }
  if (state.txGlobalSeed === 'ready' || state.txGlobalSeed === 'error') jobs.push(() => ensureGlobalTxs(true));
  const tapeWhale = state.txTapeWhaleTao ?? state.config?.alerts.whaleTao ?? null;
  if ((state.txTapeSeed === 'ready' || state.txTapeSeed === 'error') && tapeWhale !== null) jobs.push(() => ensureTapeTxs(tapeWhale, true));
  await runLimited(jobs, 4);
}

// ---------------------------------------------------------------------------
// User scope: who the alerts, pending saves and config belong to
// ---------------------------------------------------------------------------

/** The signed-in user id the user-scoped state belongs to (null = guest); undefined before the first bootstrap. */
let scopeUserId: number | null | undefined = undefined;
/** Bumped on every user switch: responses to requests made for the previous user are dropped. */
let userEpoch = 0;
let sessionLostHandler: (() => void) | null = null;

/**
 * Moves the store to `userId`. On a switch, the previous user's alerts, unread
 * count, pending saves and confirmed config are dropped (queued saves resolve
 * false and a save in flight is ignored when it returns). Returns the state
 * patch to apply together with the new user's data.
 */
function enterUserScope(userId: number | null): Partial<AppState> {
  const previous = scopeUserId;
  scopeUserId = userId;
  // The first bootstrap only learns who the session is: nothing to reset yet.
  if (previous === undefined || previous === userId) return {};
  userEpoch++;
  const queued = saveQueue;
  saveQueue = [];
  saving = false;
  confirmedConfig = null;
  alertsInflight = null;
  for (const resolve of queued) resolve(false);
  return { alerts: [], alertsSeed: 'idle', unreadAlerts: 0, configSaving: false };
}

/** Signed in or signed up in this tab: switch to the user now; the re-bootstrap that follows fills in the rest. */
export function applySignedIn(user: PublicUser, config: AppConfig): void {
  const patch = enterUserScope(user.id);
  confirmedConfig = config;
  setState({ ...patch, account: { ...(state.account ?? FALLBACK_ACCOUNT), user }, config });
}

/**
 * Signed out (or the account was deleted) in this tab: back to the guest's
 * browser config. Without one, the config stays empty until the re-bootstrap
 * brings the server's guest default.
 */
export function applySignedOut(): void {
  const patch = enterUserScope(null);
  setState({ ...patch, account: { ...(state.account ?? FALLBACK_ACCOUNT), user: null }, config: guestConfig() });
}

/** stream.ts registers what to do when a signed-in request answers 401: the session ended elsewhere. */
export function setSessionLostHandler(handler: (() => void) | null): void {
  sessionLostHandler = handler;
}

/** The server no longer knows this session ("sign in first"), as opposed to a wrong password. */
export function isSessionLost(e: unknown): boolean {
  return e instanceof ApiError && e.status === 401 && /sign in/i.test(e.message);
}

/** Call with any error of a signed-in request: a lost session re-bootstraps, which switches to guest mode. */
export function noteAuthError(e: unknown): void {
  if (isSessionLost(e)) sessionLostHandler?.();
}

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------

let alertsInflight: Promise<void> | null = null;

/** Loads the latest alerts (for the bell menu) once; `force` reloads. Guests have none. */
export function loadRecentAlerts(force = false): Promise<void> {
  if (selectIsGuest(state)) return Promise.resolve();
  if (alertsInflight) return alertsInflight;
  if (!force && state.alertsSeed === 'ready') return Promise.resolve();
  const epoch = userEpoch;
  setState({ alertsSeed: 'loading' });
  const p = api
    .alerts({ limit: 50 })
    .then(
      (list) => {
        if (epoch === userEpoch) setState({ alerts: mergeAlerts(state.alerts, list), alertsSeed: 'ready' });
      },
      (e: unknown) => {
        if (epoch !== userEpoch) return;
        setState({ alertsSeed: 'error' });
        noteAuthError(e);
      },
    )
    .finally(() => {
      if (alertsInflight === p) alertsInflight = null;
    });
  alertsInflight = p;
  return p;
}

export async function markAlertsRead(ids: readonly number[] | 'all'): Promise<boolean> {
  const epoch = userEpoch;
  try {
    const { unread } = await api.markAlertsRead(ids);
    if (epoch !== userEpoch) return false;
    const only = ids === 'all' ? null : new Set(ids);
    setState({
      unreadAlerts: unread,
      alerts: state.alerts.map((a) => (!a.read && (only === null || only.has(a.id)) ? { ...a, read: true } : a)),
    });
    return true;
  } catch (e) {
    if (epoch !== userEpoch) return false;
    toast({ tone: 'error', title: 'Could not mark alerts as read', body: errorMessage(e) });
    noteAuthError(e);
    return false;
  }
}

export async function clearAlerts(): Promise<boolean> {
  const epoch = userEpoch;
  try {
    await api.clearAlerts();
    if (epoch !== userEpoch) return false;
    setState({ alerts: [], unreadAlerts: 0 });
    return true;
  } catch (e) {
    if (epoch !== userEpoch) return false;
    toast({ tone: 'error', title: 'Could not clear alerts', body: errorMessage(e) });
    noteAuthError(e);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Guest config (this browser)
// ---------------------------------------------------------------------------

/** localStorage key of a guest's own config (an AppConfig as JSON). */
export const GUEST_CONFIG_KEY = 'sv.guestConfig';

/** The server's guest default from the last guest bootstrap: a guest's config until their first edit. */
let guestDefault: AppConfig | null = null;
/** A guest edit that could not be stored (storage full or disabled): kept for this page's lifetime. */
let guestMemory: AppConfig | null = null;
let storageWarned = false;

/** The guest's stored config, when present and shape-valid. */
export function readGuestConfig(): AppConfig | null {
  try {
    return parseStoredConfig(localStorage.getItem(GUEST_CONFIG_KEY));
  } catch {
    return null;
  }
}

/** What a guest sees: their stored copy, else an unsaved edit, else the server's guest default. */
function guestConfig(): AppConfig | null {
  return readGuestConfig() ?? guestMemory ?? guestDefault;
}

function saveGuestConfig(next: AppConfig): void {
  // Stamp the edit: the newest copy wins across tabs, like the server's updatedAt.
  const config = { ...next, updatedAt: Math.max(Date.now(), (state.config?.updatedAt ?? 0) + 1) };
  setState({ config });
  try {
    localStorage.setItem(GUEST_CONFIG_KEY, JSON.stringify(config));
    guestMemory = null;
  } catch {
    guestMemory = config;
    if (!storageWarned) {
      storageWarned = true;
      toast({
        tone: 'warning',
        title: 'This browser is not saving your changes',
        body: 'Its storage is full or turned off, so they last until you close the page. Create an account to keep them.',
      });
    }
  }
}

/** Another tab changed the guest config (a 'storage' event for GUEST_CONFIG_KEY; null = removed). */
export function applyGuestConfigStorage(raw: string | null): void {
  if (!selectIsGuest(state)) return;
  if (raw === null) {
    setState({ config: guestMemory ?? guestDefault ?? state.config });
    return;
  }
  const config = parseStoredConfig(raw);
  // A copy this tab cannot read is ignored rather than wiping what it shows.
  if (config !== null) setState({ config });
}

// ---------------------------------------------------------------------------
// Config: optimistic saves
// ---------------------------------------------------------------------------

/** Last config the server confirmed (bootstrap, PUT response or 'config' message). Signed-in users only. */
let confirmedConfig: AppConfig | null = null;
/** Resolvers of edits not yet sent; edits made while a PUT runs are coalesced into the next PUT. */
let saveQueue: Array<(ok: boolean) => void> = [];
let saving = false;

function newerConfig(a: AppConfig | null, b: AppConfig): AppConfig {
  return a !== null && a.updatedAt > b.updatedAt ? a : b;
}

/** A config change from the server (another tab or device, or the echo of our own save). Ignored for guests. */
export function applyRemoteConfig(cfg: AppConfig): void {
  if (selectIsGuest(state)) return;
  confirmedConfig = newerConfig(confirmedConfig, cfg);
  if (!saving && saveQueue.length === 0) setState({ config: confirmedConfig });
}

/**
 * Applies `mutate` to the current config immediately and saves it.
 * - An edit that grows a list past the account limits is refused with a
 *   warning toast (resolves false, nothing changes).
 * - Guest: the config is stored in this browser; resolves true.
 * - Signed in: the whole config is sent with PUT /api/config. On failure the
 *   config rolls back to the last confirmed version and an error toast says
 *   why. Resolves true once saved.
 */
export function updateConfig(mutate: (current: AppConfig) => AppConfig): Promise<boolean> {
  const current = state.config;
  if (current === null) return Promise.resolve(false);
  const next = mutate(current);
  if (next === current) return Promise.resolve(true);
  const problem = limitProblem(current, next, state.account?.limits ?? null);
  if (problem) {
    toast({ tone: 'warning', title: problem.title, body: problem.body });
    return Promise.resolve(false);
  }
  if (selectIsGuest(state)) {
    saveGuestConfig(next);
    return Promise.resolve(true);
  }
  setState({ config: next, configSaving: true });
  return new Promise<boolean>((resolve) => {
    saveQueue.push(resolve);
    if (!saving) void flushConfig();
  });
}

async function flushConfig(): Promise<void> {
  const epoch = userEpoch;
  saving = true;
  try {
    while (saveQueue.length > 0) {
      const batch = saveQueue;
      saveQueue = [];
      const body = state.config;
      if (body === null) {
        for (const r of batch) r(false);
        continue;
      }
      try {
        const saved = await api.putConfig(body);
        // The user changed while this was in flight: the result belongs to the previous one.
        if (epoch !== userEpoch) {
          for (const r of batch) r(false);
          return;
        }
        confirmedConfig = saved;
        if (saveQueue.length === 0) setState({ config: saved });
        for (const r of batch) r(true);
      } catch (e) {
        if (epoch !== userEpoch) {
          for (const r of batch) r(false);
          return;
        }
        // Later queued edits were built on top of the failed one: roll them back too.
        const dropped = saveQueue;
        saveQueue = [];
        setState({ config: confirmedConfig ?? body });
        if (isSessionLost(e)) {
          toast({
            tone: 'warning',
            title: 'You were signed out',
            body: 'The session ended (signed out or password changed elsewhere), so the change was not saved. Sign in again to save to your account.',
            href: routes.signIn,
          });
        } else {
          toast({ tone: 'error', title: 'Settings not saved', body: errorMessage(e) });
        }
        for (const r of [...batch, ...dropped]) r(false);
        noteAuthError(e);
      }
    }
  } finally {
    // After a user switch the new user's saves own these flags.
    if (epoch === userEpoch) {
      saving = false;
      setState({ configSaving: false });
    }
  }
}

/**
 * Replaces the whole config (restoring a backup). Signed in: PUT /api/config,
 * which validates and normalizes it. Guest: checked here (shape and limits)
 * and stored in this browser. Throws an Error with a message for the UI.
 */
export async function replaceConfig(next: AppConfig): Promise<AppConfig> {
  const problem = overLimit(next, state.account?.limits ?? null);
  if (problem) throw new Error(problem.body);
  if (selectIsGuest(state)) {
    if (!isAppConfig(next)) throw new Error('Some settings in this file have values this app cannot use.');
    // like the server: a file from before notes keeps the notes this browser has
    const notes = next.notes ?? state.config?.notes;
    saveGuestConfig(notes === undefined ? next : { ...next, notes });
    return state.config ?? next;
  }
  try {
    const saved = await api.putConfig(next);
    applyRemoteConfig(saved);
    return saved;
  } catch (e) {
    noteAuthError(e);
    throw e;
  }
}

/** Appends netuids to the watchlist (skips ones already watched). Refused with a toast when the watchlist would be over its limit. */
export function addToWatchlist(netuids: readonly number[]): Promise<boolean> {
  return updateConfig((c) => {
    const have = new Set(c.watchlist.map((w) => w.netuid));
    const add = [...new Set(netuids)].filter((n) => !have.has(n));
    if (add.length === 0) return c;
    return { ...c, watchlist: [...c.watchlist, ...add.map((netuid) => ({ netuid, note: '', largeTxTao: null }))] };
  });
}

export function removeFromWatchlist(netuid: number): Promise<boolean> {
  return updateConfig((c) =>
    c.watchlist.some((w) => w.netuid === netuid) ? { ...c, watchlist: c.watchlist.filter((w) => w.netuid !== netuid) } : c,
  );
}
