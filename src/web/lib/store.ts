/**
 * App state: one immutable external store, read with useStore(selector).
 * Every update replaces only the slices that changed, so a selector that
 * returns a slice (or a value derived with an equality function) re-renders
 * only when that slice changes.
 *
 * Writers:
 * - stream.ts applies live messages through the apply* functions;
 * - actions (updateConfig, ensureSubnetTxs, markAlertsRead, …) call the API.
 */
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type {
  AlertRecord,
  AppConfig,
  BootstrapPayload,
  NetworkInfo,
  ServerStatus,
  StreamMessage,
  SubnetSummary,
  TrackedWallet,
  TxRecord,
  WatchItem,
} from '../../shared/types';
import { api, errorMessage } from './api';
import { toast } from './notify';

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
  /** Summaries by netuid, in netuid order. Refreshed after each 'snapshot'. */
  subnets: ReadonlyMap<number, SubnetSummary>;
  subnetsLoadedAt: number | null;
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
  /** Alerts seen this session (stream + recent fetch), newest first. */
  alerts: readonly AlertRecord[];
  alertsSeed: LoadState;
  unreadAlerts: number;
  /** serverTime − Date.now() at the last hello; add to Date.now() to compare with chain times. */
  serverOffsetMs: number;
}

export const NETUID_RING = 200;
export const GLOBAL_RING = 1000;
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
    alerts: [],
    alertsSeed: 'idle',
    unreadAlerts: 0,
    serverOffsetMs: 0,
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
}

/** Applies a 'txs' stream message to every existing per-subnet ring and to the global ring. */
export function applyTxsMessage(rings: TxRings, msg: { block: number; final: boolean; txs: readonly TxRecord[] }): TxRings {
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

export function applyBootstrap(p: BootstrapPayload): void {
  confirmedConfig = newerConfig(confirmedConfig, p.config);
  const busy = saving || saveQueue.length > 0;
  setState({
    boot: 'ready',
    bootError: null,
    status: p.status,
    network: p.network,
    config: busy ? state.config : confirmedConfig,
    subnets: toSubnetMap(p.subnets),
    subnetsLoadedAt: Date.now(),
    unreadAlerts: p.unreadAlerts,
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

export function applySnapshot(msg: Msg<'snapshot'>): void {
  setState({ network: msg.network });
  scheduleSubnetsRefresh();
}

export function applyTxs(msg: Msg<'txs'>): void {
  const next = applyTxsMessage({ byNetuid: state.txByNetuid, global: state.txGlobal }, msg);
  setState({ txByNetuid: next.byNetuid, txGlobal: next.global });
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
  }
  setState(patch);
}

export function applyAlert(alert: AlertRecord): void {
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
        setState({ subnets: toSubnetMap(list), subnetsLoadedAt: Date.now() });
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
  await runLimited(jobs, 4);
}

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------

let alertsInflight: Promise<void> | null = null;

/** Loads the latest alerts (for the bell menu) once; `force` reloads. */
export function loadRecentAlerts(force = false): Promise<void> {
  if (alertsInflight) return alertsInflight;
  if (!force && state.alertsSeed === 'ready') return Promise.resolve();
  setState({ alertsSeed: 'loading' });
  alertsInflight = api
    .alerts({ limit: 50 })
    .then(
      (list) => setState({ alerts: mergeAlerts(state.alerts, list), alertsSeed: 'ready' }),
      () => setState({ alertsSeed: 'error' }),
    )
    .finally(() => {
      alertsInflight = null;
    });
  return alertsInflight;
}

export async function markAlertsRead(ids: readonly number[] | 'all'): Promise<boolean> {
  try {
    const { unread } = await api.markAlertsRead(ids);
    const only = ids === 'all' ? null : new Set(ids);
    setState({
      unreadAlerts: unread,
      alerts: state.alerts.map((a) => (!a.read && (only === null || only.has(a.id)) ? { ...a, read: true } : a)),
    });
    return true;
  } catch (e) {
    toast({ tone: 'error', title: 'Could not mark alerts as read', body: errorMessage(e) });
    return false;
  }
}

export async function clearAlerts(): Promise<boolean> {
  try {
    await api.clearAlerts();
    setState({ alerts: [], unreadAlerts: 0 });
    return true;
  } catch (e) {
    toast({ tone: 'error', title: 'Could not clear alerts', body: errorMessage(e) });
    return false;
  }
}

// ---------------------------------------------------------------------------
// Config: optimistic saves
// ---------------------------------------------------------------------------

/** Last config the server confirmed (bootstrap, PUT response or 'config' message). */
let confirmedConfig: AppConfig | null = null;
/** Resolvers of edits not yet sent; edits made while a PUT runs are coalesced into the next PUT. */
let saveQueue: Array<(ok: boolean) => void> = [];
let saving = false;

function newerConfig(a: AppConfig | null, b: AppConfig): AppConfig {
  return a !== null && a.updatedAt > b.updatedAt ? a : b;
}

/** A config change from the server (another tab, or the echo of our own save). */
export function applyRemoteConfig(cfg: AppConfig): void {
  confirmedConfig = newerConfig(confirmedConfig, cfg);
  if (!saving && saveQueue.length === 0) setState({ config: confirmedConfig });
}

/**
 * Applies `mutate` to the current config immediately and saves the whole
 * config with PUT /api/config. On failure the config rolls back to the last
 * confirmed version and an error toast explains why. Resolves true once saved.
 */
export function updateConfig(mutate: (current: AppConfig) => AppConfig): Promise<boolean> {
  const current = state.config;
  if (current === null) return Promise.resolve(false);
  const next = mutate(current);
  if (next === current) return Promise.resolve(true);
  setState({ config: next, configSaving: true });
  return new Promise<boolean>((resolve) => {
    saveQueue.push(resolve);
    if (!saving) void flushConfig();
  });
}

async function flushConfig(): Promise<void> {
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
        confirmedConfig = saved;
        if (saveQueue.length === 0) setState({ config: saved });
        for (const r of batch) r(true);
      } catch (e) {
        // Later queued edits were built on top of the failed one: roll them back too.
        const dropped = saveQueue;
        saveQueue = [];
        setState({ config: confirmedConfig ?? body });
        toast({ tone: 'error', title: 'Settings not saved', body: errorMessage(e) });
        for (const r of [...batch, ...dropped]) r(false);
      }
    }
  } finally {
    saving = false;
    setState({ configSaving: false });
  }
}

/** Appends netuids to the watchlist (skips ones already watched). */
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
