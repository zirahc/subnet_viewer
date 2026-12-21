/**
 * Live connection: GET /api/bootstrap plus an EventSource on /api/stream,
 * opened together so no message falls in between. Messages are applied to the
 * store as they arrive (the apply* functions tolerate either order).
 *
 * Reconnects with exponential backoff (1 s doubling to 30 s, ±25% jitter)
 * after a stream error, a failed bootstrap, or a silent stream (watchdog), and
 * immediately when the browser comes back online or the tab becomes visible
 * during a backoff. Every reconnect re-bootstraps and resyncs the tx rings.
 *
 * Bandwidth: a hidden tab keeps the stream but does not reload the subnet
 * summaries after each snapshot; it reloads them once when shown again.
 *
 * Sign-in state: the server reads the session cookie when the stream opens
 * ('alert' and 'config' go only to the owner's connections), so a change of
 * user reconnects: in this tab through reconnectNow(), in other tabs through
 * a 'storage' event on AUTH_EPOCH_KEY, and after a request found the session
 * gone (401).
 */
import type { AlertRecord, StreamMessage, StreamMessageType } from '../../shared/types';
import { api, errorMessage, STREAM_URL } from './api';
import { notifyAlert } from './notify';
import * as store from './store';

type MessageOf<T extends StreamMessageType> = Extract<StreamMessage, { type: T }>;

const TYPES: readonly StreamMessageType[] = ['hello', 'block', 'ticks', 'snapshot', 'txs', 'alert', 'config', 'status'];
const MIN_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;
/**
 * The server broadcasts 'status' every 10 s (and 'block' about every 12 s); three
 * missed broadcasts mean a stalled stream, e.g. a proxy that kept the socket open.
 */
const WATCHDOG_MS = 30_000;
/** Alerts older than this are history (found while catching up): listed, but never toasted, beeped or notified. */
export const LIVE_ALERT_MAX_AGE_MS = 10 * 60_000;
/** localStorage key written on every sign-in, sign-up, sign-out, password change and account deletion. */
export const AUTH_EPOCH_KEY = 'sv.authEpoch';

let started = false;
let source: EventSource | null = null;
/** Incremented per connection attempt; callbacks from older attempts are ignored. */
let generation = 0;
let attempt = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let watchdog: ReturnType<typeof setTimeout> | null = null;
let lastMessageAt = 0;
const extraListeners = new Map<StreamMessageType, Set<(msg: StreamMessage) => void>>();

/** Starts bootstrap + stream once (idempotent). */
export function startLive(): void {
  if (started || typeof window === 'undefined') return;
  started = true;
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);
  window.addEventListener('storage', onStorage);
  document.addEventListener('visibilitychange', onVisibility);
  store.setSessionLostHandler(onSessionLost);
  connect();
}

export function stopLive(): void {
  if (!started) return;
  started = false;
  generation++;
  window.removeEventListener('online', onOnline);
  window.removeEventListener('offline', onOffline);
  window.removeEventListener('storage', onStorage);
  document.removeEventListener('visibilitychange', onVisibility);
  store.setSessionLostHandler(null);
  closeSource();
  clearTimers();
}

/** Tells the other tabs of this browser that the signed-in user changed (they reconnect on the 'storage' event). */
export function announceAuthChange(): void {
  try {
    localStorage.setItem(AUTH_EPOCH_KEY, String(Date.now()));
  } catch {
    // Storage disabled: other tabs catch up at their next reconnect.
  }
}

/**
 * Whether an alert message deserves a toast, beep or desktop notification:
 * the server marks catch-up alerts live=false, and anything over 10 minutes
 * old (in server time) is history too.
 */
export function isLiveAlert(msg: { alert: Pick<AlertRecord, 'ts'>; live: boolean }, serverNow: number): boolean {
  return msg.live === true && serverNow - msg.alert.ts < LIVE_ALERT_MAX_AGE_MS;
}

/** Skips the backoff wait (for a "Retry now" button). */
export function reconnectNow(): void {
  if (!started) return;
  attempt = 0;
  connect();
}

/** Raw stream messages of one type, delivered after the store applied them. Returns an unsubscribe function. */
export function onStreamMessage<T extends StreamMessageType>(type: T, listener: (msg: MessageOf<T>) => void): () => void {
  let set = extraListeners.get(type);
  if (!set) {
    set = new Set();
    extraListeners.set(type, set);
  }
  const fn = listener as (msg: StreamMessage) => void;
  set.add(fn);
  return () => {
    set.delete(fn);
  };
}

function closeSource(): void {
  if (source) {
    source.close();
    source = null;
  }
}

function clearTimers(): void {
  if (retryTimer !== null) clearTimeout(retryTimer);
  if (watchdog !== null) clearTimeout(watchdog);
  retryTimer = null;
  watchdog = null;
}

function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function connect(): void {
  closeSource();
  clearTimers();
  const gen = ++generation;
  if (isOffline()) {
    store.setConn('offline');
    return;
  }
  const reconnecting = store.getState().boot === 'ready';
  store.setConn(reconnecting || attempt > 0 ? 'reconnecting' : 'connecting');
  store.setBootLoading();

  const es = new EventSource(STREAM_URL);
  source = es;
  for (const type of TYPES) es.addEventListener(type, (ev) => onEvent(gen, type, ev));
  es.onerror = () => scheduleReconnect(gen);
  armWatchdog(gen);
  void bootstrap(gen, reconnecting);
}

async function bootstrap(gen: number, reconnecting: boolean): Promise<void> {
  try {
    const payload = await api.bootstrap();
    if (gen !== generation) return;
    store.applyBootstrap(payload);
    if (reconnecting) void store.resyncTxs();
  } catch (e) {
    if (gen !== generation) return;
    store.setBootError(errorMessage(e));
    scheduleReconnect(gen);
  }
}

function scheduleReconnect(gen: number): void {
  if (gen !== generation || !started) return;
  generation++;
  closeSource();
  clearTimers();
  if (isOffline()) {
    store.setConn('offline');
    return;
  }
  attempt++;
  const base = Math.min(MAX_BACKOFF_MS, MIN_BACKOFF_MS * 2 ** (attempt - 1));
  const delay = Math.round(base * (0.75 + Math.random() * 0.5));
  store.setConn('reconnecting', Date.now() + delay);
  retryTimer = setTimeout(connect, delay);
}

function armWatchdog(gen: number): void {
  if (watchdog !== null) clearTimeout(watchdog);
  watchdog = setTimeout(() => scheduleReconnect(gen), WATCHDOG_MS);
}

function onEvent(gen: number, type: StreamMessageType, ev: Event): void {
  if (gen !== generation) return;
  lastMessageAt = Date.now();
  armWatchdog(gen);
  if (!(ev instanceof MessageEvent) || typeof ev.data !== 'string') return;
  let msg: StreamMessage;
  try {
    msg = JSON.parse(ev.data) as StreamMessage;
  } catch {
    return;
  }
  if (msg === null || typeof msg !== 'object' || msg.type !== type) return;
  if (msg.type === 'hello') {
    attempt = 0;
    store.setConn('live');
  }
  dispatch(msg);
}

function dispatch(msg: StreamMessage): void {
  switch (msg.type) {
    case 'hello':
      store.applyHello(msg);
      break;
    case 'block':
      store.applyBlock(msg);
      break;
    case 'ticks':
      store.applyTicks(msg);
      break;
    case 'snapshot':
      store.applySnapshot(msg);
      break;
    case 'txs':
      store.applyTxs(msg);
      break;
    case 'alert':
      store.applyAlert(msg.alert);
      if (isLiveAlert(msg, Date.now() + store.getState().serverOffsetMs)) notifyAlert(msg.alert, store.getState().finalizedBlock);
      break;
    case 'config':
      store.applyRemoteConfig(msg.config);
      break;
    case 'status':
      store.applyStatus(msg.status);
      break;
  }
  const listeners = extraListeners.get(msg.type);
  if (!listeners) return;
  for (const fn of listeners) {
    try {
      fn(msg);
    } catch (e) {
      // A page listener must not break the stream; surface it to the console instead.
      reportError(e);
    }
  }
}

function onOnline(): void {
  if (store.getState().conn !== 'live') reconnectNow();
}

/** Another tab signed in or out, or edited the guest config (storage events only reach the other tabs). */
function onStorage(e: StorageEvent): void {
  if (e.storageArea !== null && e.storageArea !== window.localStorage) return;
  if (e.key === AUTH_EPOCH_KEY) {
    reconnectNow();
  } else if (e.key === store.GUEST_CONFIG_KEY) {
    store.applyGuestConfigStorage(e.newValue);
  } else if (e.key === null) {
    // localStorage.clear() in another tab.
    store.applyGuestConfigStorage(null);
  }
}

/** A signed-in request answered 401: re-bootstrap here (it switches to guest mode) and tell the other tabs. */
function onSessionLost(): void {
  announceAuthChange();
  reconnectNow();
}

function onOffline(): void {
  generation++;
  closeSource();
  clearTimers();
  store.setConn('offline');
}

function onVisibility(): void {
  if (document.visibilityState !== 'visible') return;
  const silent = Date.now() - lastMessageAt > WATCHDOG_MS;
  if (retryTimer !== null || (store.getState().conn === 'live' && silent)) {
    // The reconnect re-bootstraps, which brings fresh summaries.
    reconnectNow();
    return;
  }
  // Hidden tabs skip the summary refresh after a snapshot: catch up once now.
  store.applyTabVisible();
}
