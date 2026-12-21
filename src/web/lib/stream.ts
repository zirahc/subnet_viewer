/**
 * Live connection: GET /api/bootstrap plus an EventSource on /api/stream,
 * opened together so no message falls in between. Messages are applied to the
 * store as they arrive (the apply* functions tolerate either order).
 *
 * Reconnects with exponential backoff (1 s doubling to 30 s, ±25% jitter)
 * after a stream error, a failed bootstrap, or a silent stream (watchdog), and
 * immediately when the browser comes back online or the tab becomes visible
 * during a backoff. Every reconnect re-bootstraps and resyncs the tx rings.
 */
import type { StreamMessage, StreamMessageType } from '../../shared/types';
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
  document.addEventListener('visibilitychange', onVisibility);
  connect();
}

export function stopLive(): void {
  if (!started) return;
  started = false;
  generation++;
  window.removeEventListener('online', onOnline);
  window.removeEventListener('offline', onOffline);
  document.removeEventListener('visibilitychange', onVisibility);
  closeSource();
  clearTimers();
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
      notifyAlert(msg.alert);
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

function onOffline(): void {
  generation++;
  closeSource();
  clearTimers();
  store.setConn('offline');
}

function onVisibility(): void {
  if (document.visibilityState !== 'visible') return;
  const silent = Date.now() - lastMessageAt > WATCHDOG_MS;
  if (retryTimer !== null || (store.getState().conn === 'live' && silent)) reconnectNow();
}
