import { ApiPromise, WsProvider } from '@polkadot/api';
import type { Header } from '@polkadot/types/interfaces';
import type { ServerStatus } from '../../shared/types.js';
import type { Bus } from '../bus.js';
import { createLogger, errMsg } from '../log.js';

const log = createLogger('chain');

const AUTO_CONNECT_MS = 2_500;
const REQUEST_TIMEOUT_MS = 60_000;
const READY_TIMEOUT_MS = 60_000;
/** Force a fresh connection when no best head arrived for this long. */
const WATCHDOG_MS = 90_000;
const WATCHDOG_TICK_MS = 10_000;
const RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 30_000, 60_000];
const ARCHIVE_READY_TIMEOUT_MS = 30_000;
const ARCHIVE_RETRY_MS = 60_000;
/** How long archive() waits for an archive socket that is reconnecting. */
const ARCHIVE_RECONNECT_WAIT_MS = 10_000;

/** Substrate keeps at least this many recent states; a shallower "unknown block" is not pruning (e.g. a reorg). */
const MIN_PRUNING_DEPTH = 256;

/** Errors meaning "this node no longer has the state (or body) of that block". */
const PRUNED_STATE = /State already discarded|UnknownBlock|Unknown block|\b4003\b|Unable to retrieve header/i;

export function isPrunedStateError(e: unknown): boolean {
  return PRUNED_STATE.test(errMsg(e));
}

export interface ChainClientOptions {
  /** Main RPC endpoints, in failover order. */
  endpoints: string[];
  /** Archive node for pruned history; null disables it. */
  archiveEndpoint: string | null;
}

interface Connection {
  api: ApiPromise;
  provider: WsProvider;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms);
    timer.unref();
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/** Resolves true once `api` is connected (or already is), false after `ms`. */
function waitConnected(api: ApiPromise, ms: number): Promise<boolean> {
  if (api.isConnected) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (ok: boolean): void => {
      clearTimeout(timer);
      api.off('connected', onConnected);
      resolve(ok);
    };
    const onConnected = (): void => done(true);
    const timer = setTimeout(() => done(false), ms);
    timer.unref();
    api.on('connected', onConnected);
  });
}

/**
 * ApiPromise over an auto-reconnecting WsProvider. `label` is used for connection
 * logs, which fire only on transitions (the provider emits 'disconnected' on every
 * failed retry). `isCurrent` silences callbacks of a replaced connection.
 */
function createConnection(endpoints: string | string[], label: string, isCurrent: () => boolean): Connection {
  const provider = new WsProvider(endpoints, AUTO_CONNECT_MS, {}, REQUEST_TIMEOUT_MS);
  const api = new ApiPromise({ provider, noInitWarn: true });
  let up = false;
  let wasUp = false;
  api.on('connected', () => {
    if (!isCurrent()) return;
    if (wasUp) log.info(`${label} reconnected: ${provider.endpoint}`);
    up = true;
    wasUp = true;
  });
  api.on('disconnected', () => {
    if (!isCurrent() || !up) return;
    up = false;
    log.warn(`${label} disconnected from ${provider.endpoint}; reconnecting`);
  });
  api.on('error', (e: unknown) => {
    if (isCurrent()) log.debug(`${label} error: ${errMsg(e)}`);
  });
  return { api, provider };
}

/**
 * Connection to the Subtensor RPC that puts best and finalized heads on the bus.
 *
 * - WsProvider rotates through `endpoints` and reconnects every 2.5 s. On reopen it
 *   re-sends every active subscription (rpc-provider `#resubscribe`) and ApiPromise
 *   re-runs its runtime-version subscription, so head subscriptions survive plain
 *   reconnects.
 * - A watchdog replaces the whole connection when no best head arrived for 90 s
 *   (stuck socket, failed re-initialisation, subscription dropped by the node).
 * - `start()` never throws: failures are logged and retried with backoff.
 * - The archive node is connected lazily on first use and reconnects on its own.
 */
export class ChainClient {
  readonly #endpoints: string[];
  readonly #archiveEndpoint: string | null;
  readonly #bus: Bus;

  #conn: Connection | null = null;
  /** Initialised and subscribed (the socket may still be down; see `ready`). */
  #initialized = false;
  #unsubs: Array<() => void> = [];
  /** Incremented per connection; callbacks of replaced connections are ignored. */
  #generation = 0;
  #connecting = false;
  #started = false;
  #stopped = false;
  #failures = 0;
  #retryTimer: NodeJS.Timeout | null = null;
  #watchdog: NodeJS.Timeout | null = null;
  #lastHeadAt = 0;
  #best: { number: number; hash: string } | null = null;
  /** Distance below the best head from which withHistory goes straight to the archive. */
  #prunedDepth: number | null = null;
  #finalized: number | null = null;
  readonly #firstReady: Promise<void>;
  #resolveFirstReady: () => void = () => undefined;

  #archive: Connection | null = null;
  /** Archive connection still initialising (closed by stop()). */
  #archiveConnecting: Connection | null = null;
  #archivePending: Promise<ApiPromise | null> | null = null;
  #archiveRetryAt = 0;

  constructor(opts: ChainClientOptions, bus: Bus) {
    this.#endpoints = [...opts.endpoints];
    this.#archiveEndpoint = opts.archiveEndpoint;
    this.#bus = bus;
    this.#firstReady = new Promise<void>((resolve) => {
      this.#resolveFirstReady = resolve;
    });
  }

  /**
   * Connects and subscribes to heads. Resolves once the first connection is ready
   * (or when stopped); never rejects. Calling it again returns the same promise.
   */
  start(): Promise<void> {
    if (!this.#started && !this.#stopped) {
      this.#started = true;
      this.#watchdog = setInterval(() => this.#checkLiveness(), WATCHDOG_TICK_MS);
      this.#watchdog.unref();
      void this.#connect();
    }
    return this.#firstReady;
  }

  /** The main API. Throws when not connected. */
  get api(): ApiPromise {
    if (!this.ready || !this.#conn) throw new Error('chain not connected');
    return this.#conn.api;
  }

  get ready(): boolean {
    return this.#conn !== null && this.#initialized && this.#conn.api.isConnected;
  }

  get status(): ServerStatus['chain'] {
    const conn = this.ready ? this.#conn : null;
    let specVersion: number | null = null;
    if (conn) {
      try {
        specVersion = conn.api.runtimeVersion.specVersion.toNumber();
      } catch {
        specVersion = null;
      }
    }
    return {
      connected: conn !== null,
      endpoint: conn ? conn.provider.endpoint : null,
      archiveConnected: this.#archive?.api.isConnected ?? false,
      specVersion,
      bestBlock: this.#best?.number ?? null,
      finalizedBlock: this.#finalized,
    };
  }

  /**
   * Archive API, connected on first use. Null when disabled, unreachable (retried at
   * most once a minute) or reconnecting for longer than a few seconds.
   */
  async archive(): Promise<ApiPromise | null> {
    if (!this.#archiveEndpoint || this.#stopped) return null;
    const conn = this.#archive;
    if (conn) return (await waitConnected(conn.api, ARCHIVE_RECONNECT_WAIT_MS)) ? conn.api : null;
    if (!this.#archivePending) {
      if (Date.now() < this.#archiveRetryAt) return null;
      this.#archivePending = this.#connectArchive(this.#archiveEndpoint).finally(() => {
        this.#archivePending = null;
      });
    }
    return this.#archivePending;
  }

  /**
   * Runs `fn` on the main API. When the node no longer has the state it needs
   * ("State already discarded", UnknownBlock, 4003), or the main API is down,
   * runs it on the archive instead.
   *
   * `block`, the height `fn` reads, is an optional hint: once the main node has
   * reported pruned state at depth d below the head, blocks deeper than d/2 go
   * straight to the archive. An ascending backfill then fails on the main node
   * (one round trip plus polkadot.js error lines each) only about
   * log2(d / pruning window) times instead of once per pruned block.
   */
  async withHistory<T>(fn: (api: ApiPromise) => Promise<T>, block?: number): Promise<T> {
    const depth = block !== undefined && this.#best ? this.#best.number - block : null;
    const knownPruned = depth !== null && this.#prunedDepth !== null && depth >= this.#prunedDepth;
    let mainError: unknown = null;
    if (this.ready && !knownPruned) {
      try {
        return await fn(this.api);
      } catch (e) {
        if (!isPrunedStateError(e)) throw e;
        mainError = e;
        if (depth !== null && depth >= MIN_PRUNING_DEPTH) {
          const next = Math.max(MIN_PRUNING_DEPTH, Math.floor(depth / 2));
          this.#prunedDepth = Math.min(this.#prunedDepth ?? next, next);
        }
      }
    }
    const archive = await this.archive();
    if (archive) return fn(archive);
    if (knownPruned && this.ready) return fn(this.api); // no archive: the main node is the only chance
    throw mainError ?? new Error('chain not connected and archive unavailable');
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#watchdog) clearInterval(this.#watchdog);
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#watchdog = null;
    this.#retryTimer = null;
    // taken before any await: a connection that becomes ready later sees #stopped and is not kept
    const archives = [this.#archive, this.#archiveConnecting];
    this.#archive = null;
    this.#archiveConnecting = null;
    await this.#teardown();
    for (const conn of archives) {
      if (conn) await conn.api.disconnect().catch((e: unknown) => log.debug(`archive disconnect: ${errMsg(e)}`));
    }
    this.#resolveFirstReady();
  }

  async #connect(): Promise<void> {
    if (this.#stopped || this.#connecting) return;
    this.#connecting = true;
    const gen = ++this.#generation;
    const isCurrent = (): boolean => gen === this.#generation && !this.#stopped;
    try {
      const conn = createConnection(this.#endpoints, 'RPC', isCurrent);
      this.#conn = conn;
      this.#initialized = false;
      this.#prunedDepth = null;
      await withTimeout(conn.api.isReady, READY_TIMEOUT_MS, 'RPC initialisation');
      if (!isCurrent()) return;
      const unsubHeads = await conn.api.rpc.chain.subscribeNewHeads((h) => this.#onHead(h, gen));
      const unsubFinalized = await conn.api.rpc.chain.subscribeFinalizedHeads((h) => this.#onFinalized(h, gen));
      if (!isCurrent()) {
        unsubHeads();
        unsubFinalized();
        return;
      }
      this.#unsubs.push(unsubHeads, unsubFinalized);
      this.#initialized = true;
      this.#failures = 0;
      this.#lastHeadAt = Date.now();
      log.info(`RPC ready: ${conn.provider.endpoint} (spec ${conn.api.runtimeVersion.specVersion.toNumber()})`);
      this.#resolveFirstReady();
    } catch (e) {
      if (!isCurrent()) return;
      const delay = RETRY_DELAYS_MS[Math.min(this.#failures, RETRY_DELAYS_MS.length - 1)];
      this.#failures++;
      log.warn(`RPC connection failed: ${errMsg(e)}; retrying in ${delay / 1000}s`);
      await this.#teardown();
      this.#scheduleConnect(delay);
    } finally {
      if (gen === this.#generation) this.#connecting = false;
    }
  }

  #scheduleConnect(delay: number): void {
    if (this.#stopped) return;
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      void this.#connect();
    }, delay);
    this.#retryTimer.unref();
  }

  /** Drops the current connection; its pending callbacks become no-ops. */
  async #teardown(): Promise<void> {
    this.#generation++;
    this.#connecting = false;
    this.#initialized = false;
    for (const unsub of this.#unsubs.splice(0)) {
      try {
        unsub();
      } catch (e) {
        log.debug(`unsubscribe: ${errMsg(e)}`);
      }
    }
    const conn = this.#conn;
    this.#conn = null;
    if (conn) await conn.api.disconnect().catch((e: unknown) => log.debug(`disconnect: ${errMsg(e)}`));
  }

  #checkLiveness(): void {
    if (this.#stopped || !this.#initialized) return;
    const idle = Date.now() - this.#lastHeadAt;
    if (idle < WATCHDOG_MS) return;
    log.warn(`no new head for ${Math.round(idle / 1000)}s; reconnecting`);
    void this.#teardown().then(() => this.#connect());
  }

  #onHead(header: Header, gen: number): void {
    if (gen !== this.#generation) return;
    this.#lastHeadAt = Date.now();
    const hash = header.hash.toHex();
    if (this.#best?.hash === hash) return;
    const number = header.number.toNumber();
    this.#best = { number, hash };
    this.#bus.emit('head', { number, hash });
  }

  #onFinalized(header: Header, gen: number): void {
    if (gen !== this.#generation) return;
    const number = header.number.toNumber();
    if (this.#finalized !== null && number <= this.#finalized) return;
    this.#finalized = number;
    this.#bus.emit('finalized', { number, hash: header.hash.toHex() });
  }

  async #connectArchive(endpoint: string): Promise<ApiPromise | null> {
    let conn: Connection | null = null;
    try {
      conn = createConnection(endpoint, 'archive', () => !this.#stopped);
      this.#archiveConnecting = conn;
      await withTimeout(conn.api.isReady, ARCHIVE_READY_TIMEOUT_MS, 'archive initialisation');
      if (this.#stopped) return null; // stop() closed it
      this.#archive = conn;
      log.info(`archive ready: ${conn.provider.endpoint} (spec ${conn.api.runtimeVersion.specVersion.toNumber()})`);
      return conn.api;
    } catch (e) {
      if (this.#stopped) return null;
      this.#archiveRetryAt = Date.now() + ARCHIVE_RETRY_MS;
      log.warn(`archive unavailable: ${errMsg(e)}; retrying in ${ARCHIVE_RETRY_MS / 1000}s`);
      if (conn) await conn.api.disconnect().catch(() => undefined);
      return null;
    } finally {
      this.#archiveConnecting = null;
    }
  }
}
