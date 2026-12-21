import { setTimeout as sleep } from 'node:timers/promises';
import { ApiPromise, WsProvider } from '@polkadot/api';
import type { ApiDecoration } from '@polkadot/api/types';
import type { Header, RuntimeVersion } from '@polkadot/types/interfaces';
import { u8aToHex } from '@polkadot/util';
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
/** The archive connection (and its per-runtime metadata, ~15 MB each) is closed after this long unused. */
const ARCHIVE_IDLE_MS = 120_000;
const ARCHIVE_IDLE_TICK_MS = 15_000;
/** Archive cooldown after a rate-limit answer: 5 s, doubling up to 2 min; a success resets it. */
const ARCHIVE_COOLDOWN_MIN_MS = 5_000;
const ARCHIVE_COOLDOWN_MAX_MS = 120_000;
/** While the archive keeps rate limiting, a WARN at most this often (other cooldowns log at debug). */
const THROTTLE_WARN_EVERY_MS = 5 * 60_000;
/** Background history reads start only after foreground archive reads have been idle this long. */
const FOREGROUND_GRACE_MS = 2_000;
const PRIORITY_POLL_MS = 500;
/** Block hash -> runtime version entries kept for the registry lookups of historic RPC calls. */
const VERSION_BY_HASH_MAX = 2_048;
/** Re-anchoring the current runtime after a failed attempt. */
const ANCHOR_RETRY_MS = 10_000;
/**
 * polkadot.js keeps the metadata of every runtime it decoded (~15 MB each) for the life
 * of the API. Once blocks of an older runtime than the main API's were read on it (right
 * after an upgrade, the indexer still reads blocks of the previous runtime), the main
 * connection is re-created when none was read for this long.
 */
const RECYCLE_QUIET_MS = 5 * 60_000;
/**
 * RpcCore memoizes the registry lookup of every block hash a historic call used, for the
 * life of the API; the lookup is re-installed (dropping that memo) after this many.
 */
const REGISTRY_MEMO_MAX = 4_096;

/** Substrate keeps at least this many recent states; a shallower "unknown block" is not pruning (e.g. a reorg). */
const MIN_PRUNING_DEPTH = 256;

/** Errors meaning "this node no longer has the state (or body) of that block". */
const PRUNED_STATE = /State already discarded|UnknownBlock|Unknown block|\b4003\b|Unable to retrieve header/i;

export function isPrunedStateError(e: unknown): boolean {
  return PRUNED_STATE.test(errMsg(e));
}

/**
 * Rate-limit answers: the archive's `-32004 Historical work rate limit exceeded
 * {"budget":...,"reason":"budget_exhausted"}` and the usual "rate limit" / "too
 * many requests" wording of RPC gateways.
 */
const RATE_LIMITED = /-32004\b|rate[ -]?limit|budget_exhausted|too many requests/i;

/** True when `e` says the node refused the request because of a rate limit (retrying later helps). */
export function isRateLimitError(e: unknown): boolean {
  return RATE_LIMITED.test(errMsg(e));
}

/**
 * Pause before retrying after the `n`-th consecutive rate-limit error (1 s doubling to
 * 30 s). For archive reads withHistory already waits out the shared cooldown; this is
 * for limits of the main node, which has none.
 */
export function rateLimitRetryMs(n: number): number {
  return Math.min(30_000, 1_000 * 2 ** Math.max(0, Math.min(n, 16) - 1));
}

// ---------------------------------------------------------------------------
// Rate-limit cooldown (pure, unit-tested)
// ---------------------------------------------------------------------------

/**
 * Exponential cooldown after rate-limit answers: `minMs`, doubling up to `maxMs`, reset
 * by a success. A request carries the epoch it started in (`epoch` when it passed the
 * gate): a failure of a request that started before the current cooldown began is part
 * of the same burst and neither extends nor doubles it, and only a request that started
 * after the last cooldown ended can end the throttled period.
 */
export class Cooldown {
  readonly minMs: number;
  readonly maxMs: number;
  #until = 0;
  /** Length of the last cooldown; 0 = not throttled. */
  #delay = 0;
  #epoch = 0;

  constructor(minMs: number, maxMs: number) {
    this.minMs = minMs;
    this.maxMs = maxMs;
  }

  get epoch(): number {
    return this.#epoch;
  }

  /** A cooldown ran and no request has succeeded since. */
  get throttled(): boolean {
    return this.#delay > 0;
  }

  /** End of the current cooldown (ms; in the past when none is running). */
  get until(): number {
    return this.#until;
  }

  remaining(now: number): number {
    return Math.max(0, this.#until - now);
  }

  /** A request of `epoch` was rate limited. Returns the length of the cooldown it starts, or null when one already covers it. */
  fail(epoch: number, now: number): number | null {
    if (epoch !== this.#epoch) return null;
    this.#delay = this.#delay === 0 ? this.minMs : Math.min(this.maxMs, this.#delay * 2);
    this.#until = now + this.#delay;
    this.#epoch++;
    return this.#delay;
  }

  /** A request of `epoch` succeeded. True when that ends a throttled period. */
  succeed(epoch: number): boolean {
    if (epoch !== this.#epoch || this.#delay === 0) return false;
    this.#delay = 0;
    return true;
  }
}

// ---------------------------------------------------------------------------
// Runtime versions by block (pure, unit-tested)
// ---------------------------------------------------------------------------

/**
 * A runtime version as `api.at(hash, knownVersion)` uses it: polkadot.js only compares
 * `specName` and `specVersion` with its registries (`_getBlockRegistryViaVersion`), and
 * plain values keep no codec registry (with its metadata) alive. See `asRuntimeVersion`.
 */
export interface KnownVersion {
  readonly specName: string;
  readonly specVersion: number;
}

export function toKnownVersion(v: { specName: { toString(): string }; specVersion: { toNumber(): number } }): KnownVersion {
  return { specName: v.specName.toString(), specVersion: v.specVersion.toNumber() };
}

/** `Text.eq` accepts a string and `u32.eq` a number, which is all getBlockRegistry reads of a known version. */
function asRuntimeVersion(v: KnownVersion): RuntimeVersion {
  return v as unknown as RuntimeVersion;
}

interface SpecRange {
  lo: number;
  hi: number;
  version: KnownVersion;
}

/**
 * Runtime version of blocks by height, in the sense polkadot.js uses (the runtime that
 * executed the block: the code in its parent's state). Spec versions only increase
 * (frame_system rejects a set_code that does not raise it), so two blocks with the
 * same spec bound a range in which every block has it.
 * - `observe(block, v)`: a fact from the chain (a plain `api.at`). Ranges of other
 *   specs that contradict it shrink.
 * - `setCurrent(v, from)`: a claim, not a fact: the runtime the node reports for its
 *   best head executes blocks from `from` on. `lookup` answers for the claim up to the
 *   `limit` the caller passes (the best head while the runtime-version subscription is
 *   live, frozen while it is not).
 * - `endCurrent(last)`: an upgrade was announced; blocks `from`..`last` of the claim
 *   become facts and the rest is forgotten.
 * Unknown blocks (and blocks two ranges claim) give null: the caller then lets
 * polkadot.js ask the chain, which is never wrong.
 */
export class RuntimeVersionCache {
  readonly #ranges = new Map<number, SpecRange>();
  #open: { version: KnownVersion; from: number } | null = null;

  /** Spec of the open claim; null while unknown or after endCurrent. */
  get currentSpec(): number | null {
    return this.#open?.version.specVersion ?? null;
  }

  observe(block: number, version: KnownVersion): void {
    if (!Number.isSafeInteger(block) || block < 0) return;
    const spec = version.specVersion;
    const open = this.#open;
    if (open) {
      const claimed = open.version.specVersion;
      // a newer runtime than the claimed one: the claim is stale (an upgrade it missed)
      if (spec > claimed) this.#open = null;
      else if (spec < claimed && block >= open.from) open.from = block + 1;
    }
    for (const [s, r] of this.#ranges) {
      if (s < spec && r.hi >= block) r.hi = block - 1;
      if (s > spec && r.lo <= block) r.lo = block + 1;
      if (r.lo > r.hi) this.#ranges.delete(s);
    }
    const r = this.#ranges.get(spec);
    if (r) {
      r.lo = Math.min(r.lo, block);
      r.hi = Math.max(r.hi, block);
    } else {
      this.#ranges.set(spec, { lo: block, hi: block, version });
    }
  }

  setCurrent(version: KnownVersion, from: number): void {
    this.#open = { version, from: Math.max(0, from) };
  }

  /** The open claim stops: blocks from its start up to `last` keep its version, later ones become unknown. */
  endCurrent(last: number): void {
    const open = this.#open;
    this.#open = null;
    if (!open || last < open.from) return;
    this.observe(open.from, open.version);
    this.observe(last, open.version);
  }

  /** The open claim was wrong (the block that set its runtime left the best chain): all its blocks become unknown. */
  dropCurrent(): void {
    this.#open = null;
  }

  lookup(block: number, limit: number): KnownVersion | null {
    const open = this.#open;
    const spans: SpecRange[] = [];
    for (const r of this.#ranges.values()) {
      // facts of the claimed spec and the claim bound one range (specs only increase)
      if (open && r.version.specVersion === open.version.specVersion) {
        spans.push({ lo: Math.min(r.lo, open.from), hi: Math.max(r.hi, limit), version: r.version });
      } else {
        spans.push(r);
      }
    }
    if (open && !this.#ranges.has(open.version.specVersion)) spans.push({ lo: open.from, hi: limit, version: open.version });
    const hits = spans.filter((s) => block >= s.lo && block <= s.hi);
    return hits.length === 1 ? hits[0].version : null;
  }
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

export interface ChainClientOptions {
  /** Main RPC endpoints, in failover order. */
  endpoints: string[];
  /** Archive node for pruned history; null disables it. */
  archiveEndpoint: string | null;
}

export interface HistoryOptions {
  /**
   * Low-priority read (the price-history bootstrap): on the archive it waits while
   * foreground reads (the indexer) are waiting for or using it.
   */
  background?: boolean;
}

/**
 * `api.at(hash)` for block `blockNumber` of `api` (main or archive). Pass
 * ChainClient.atBlock's bound form so the runtime version is reused; `plainAt` is
 * the uncached fallback.
 */
export type AtBlock = (api: ApiPromise, hash: string, blockNumber?: number) => Promise<ApiDecoration<'promise'>>;

/** polkadot.js as is: two extra round trips (header, runtime version) per new block hash. */
export const plainAt: AtBlock = (api, hash) => api.at(hash);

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
 * scheme://host[:port] of an endpoint, for logs and the status API: node URLs
 * from paid providers carry API keys in their path or query.
 */
export function redactEndpoint(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return '(invalid URL)';
  }
}

/**
 * Every historic RPC call (getBlock, getStorage, state_call ... at a hash) makes
 * polkadot.js look up the registry of that hash; it remembers one hash per runtime,
 * so with concurrent reads of several blocks the lookup misses and costs
 * chain_getHeader + state_getRuntimeVersion again. This passes the runtime version
 * that atBlock resolved for the hash instead. Uses the RpcCore registry-swap hook
 * (internal); when it is missing, polkadot.js keeps its own lookup.
 */
function useKnownVersions(api: ApiPromise, versionOf: (hash: string) => KnownVersion | undefined): void {
  type Swap = (blockHash: Uint8Array) => Promise<unknown>;
  const core = (api as unknown as { _rpcCore?: { setRegistrySwap?: (swap: Swap) => void } })._rpcCore;
  const install = core?.setRegistrySwap?.bind(core);
  if (!install) {
    log.debug('RpcCore.setRegistrySwap not found; historic calls look runtime versions up themselves');
    return;
  }
  let lookups = 0;
  const swap: Swap = (blockHash) => {
    // called once per new block hash (RpcCore memoizes it): a fresh install drops that memo
    if (++lookups >= REGISTRY_MEMO_MAX) {
      lookups = 0;
      install(swap);
    }
    const known = versionOf(u8aToHex(blockHash));
    return api.getBlockRegistry(blockHash, known ? asRuntimeVersion(known) : undefined);
  };
  install(swap);
}

/**
 * ApiPromise over an auto-reconnecting WsProvider. `label` is used for connection
 * logs, which fire only on transitions (the provider emits 'disconnected' on every
 * failed retry). `isCurrent` silences callbacks of a replaced connection.
 */
function createConnection(
  endpoints: string | string[],
  label: string,
  isCurrent: () => boolean,
  hooks: { versionOf: (hash: string) => KnownVersion | undefined; onDisconnected?: () => void },
): Connection {
  const provider = new WsProvider(endpoints, AUTO_CONNECT_MS, {}, REQUEST_TIMEOUT_MS);
  const api = new ApiPromise({ provider, noInitWarn: true });
  // initialisation failures surface as the 'error' event and as the isReady timeout of the
  // caller; unhandled, isReadyOrError would also reject as an unhandled rejection
  api.isReadyOrError.catch(() => undefined);
  useKnownVersions(api, hooks.versionOf);
  let up = false;
  let wasUp = false;
  api.on('connected', () => {
    if (!isCurrent()) return;
    if (wasUp) log.info(`${label} reconnected: ${redactEndpoint(provider.endpoint)}`);
    up = true;
    wasUp = true;
  });
  api.on('disconnected', () => {
    if (!isCurrent()) return;
    hooks.onDisconnected?.();
    if (!up) return;
    up = false;
    log.warn(`${label} disconnected from ${redactEndpoint(provider.endpoint)}; reconnecting`);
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
 * - Runtime versions: a runtime-version subscription anchors the current runtime at the
 *   best head, and plain `api.at` results teach older ranges, so `atBlock` can pass the
 *   version and skip polkadot.js's per-block header + runtime-version round trips.
 * - The archive node is connected on first use, shared under a rate-limit cooldown
 *   (foreground reads first), and closed after 2 minutes unused.
 * - After reads of an older runtime's blocks (after an upgrade) the main connection is
 *   re-created once they stop, to drop that runtime's metadata.
 */
export class ChainClient {
  readonly #endpoints: string[];
  readonly #archiveEndpoint: string | null;
  readonly #bus: Bus;
  readonly #stopAc = new AbortController();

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
  #idleTimer: NodeJS.Timeout | null = null;
  #lastHeadAt = 0;
  #best: { number: number; hash: string } | null = null;
  /** Distance below the best head from which withHistory goes straight to the archive. */
  #prunedDepth: number | null = null;
  #finalized: number | null = null;
  readonly #firstReady: Promise<void>;
  #resolveFirstReady: () => void = () => undefined;

  // runtime versions
  readonly #versions = new RuntimeVersionCache();
  readonly #versionByHash = new Map<string, KnownVersion>();
  /** The runtime-version subscription of the current connection confirmed the open range, and the socket has not dropped since. */
  #runtimeLive = false;
  /** Highest block the open range answers for while not live. */
  #runtimeFrozenLimit = -1;
  /** Incremented per runtime-version report; an anchor finishing after a newer report is dropped. */
  #runtimeSeq = 0;
  /** Incremented per dropped socket: an anchor that spans one waits for the next report to go live. */
  #runtimeDrops = 0;
  #anchorTimer: NodeJS.Timeout | null = null;
  /** Last read of an older runtime's block on the main API (0: none since it connected). */
  #oldSpecReadAt = 0;

  // archive
  #archive: Connection | null = null;
  /** Archive connection still initialising (closed by stop()). */
  #archiveConnecting: Connection | null = null;
  #archivePending: Promise<ApiPromise | null> | null = null;
  #archiveRetryAt = 0;
  /** withHistory calls on the archive path (waiting for their turn or reading). */
  #archiveUsers = 0;
  /** Of those, foreground ones; background reads wait while there are any. */
  #archiveForeground = 0;
  #foregroundIdleAt = 0;
  #archiveUsedAt = 0;
  #archiveIdle = false;
  readonly #cooldown = new Cooldown(ARCHIVE_COOLDOWN_MIN_MS, ARCHIVE_COOLDOWN_MAX_MS);
  #throttledSince: number | null = null;
  #throttleWarnAt = 0;
  #throttleCount = 0;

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
      this.#idleTimer = setInterval(() => this.#checkArchiveIdle(), ARCHIVE_IDLE_TICK_MS);
      this.#idleTimer.unref();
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
    const cooling = this.#cooldown.remaining(Date.now()) > 0;
    return {
      connected: conn !== null,
      endpoint: conn ? redactEndpoint(conn.provider.endpoint) : null,
      archiveConnected: this.#archive?.api.isConnected ?? false,
      specVersion,
      bestBlock: this.#best?.number ?? null,
      finalizedBlock: this.#finalized,
      archiveIdle: this.#archiveEndpoint !== null && this.#archive === null && this.#archiveIdle,
      archiveThrottledUntil: cooling ? this.#cooldown.until : null,
    };
  }

  /** ms until archive reads may start again after a rate limit (0: not cooling down). */
  get archiveCooldownMs(): number {
    return this.#cooldown.remaining(Date.now());
  }

  /**
   * Archive API, connected on first use. Null when disabled, unreachable (retried at
   * most once a minute) or reconnecting for longer than a few seconds. The connection
   * is closed again after 2 minutes without use.
   */
  async archive(): Promise<ApiPromise | null> {
    if (!this.#archiveEndpoint || this.#stopped) return null;
    this.#archiveUsedAt = Date.now();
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
   * `api.at(hash)` (default: the main API) for block `blockNumber`. When the runtime
   * version of that block is known it is passed along, which saves polkadot.js's
   * chain_getHeader + state_getRuntimeVersion round trips (also for every later
   * historic call at `hash`). Otherwise this is a plain `api.at`, whose answer
   * teaches the cache the version of that block. Never passes the current runtime's
   * version for a block before the upgrade that introduced it.
   */
  async atBlock(hash: string, blockNumber?: number, api?: ApiPromise): Promise<ApiDecoration<'promise'>> {
    const target = api ?? this.api;
    const key = hash.toLowerCase();
    const known = this.#versionByHash.get(key) ?? (blockNumber === undefined ? null : this.#versions.lookup(blockNumber, this.#runtimeLimit()));
    if (known) {
      this.#rememberHash(key, known);
      const at = await target.at(hash, asRuntimeVersion(known));
      this.#noteRead(known.specVersion, target);
      return at;
    }
    const at = await target.at(hash);
    const version = toKnownVersion(at.runtimeVersion);
    this.#rememberHash(key, version);
    this.#noteRead(version.specVersion, target);
    if (blockNumber !== undefined) this.#versions.observe(blockNumber, version);
    return at;
  }

  /** `atBlock` in the form chain readers take (parseBlock, takeSnapshot, ...). */
  readonly at: AtBlock = (api, hash, blockNumber) => this.atBlock(hash, blockNumber, api);

  /**
   * Learns the runtime version of every block in [from, to] with a few probes (each a
   * block hash and a plain api.at; a binary search for the upgrades in between, at most
   * 40), so later reads of the range pass known versions. Best effort: stops at the first
   * failure. Archive probes take their turn like any history read (`opts.background`).
   */
  async learnVersions(from: number, to: number, opts: HistoryOptions = {}): Promise<void> {
    const lo = Math.max(1, Math.floor(Math.min(from, to)));
    const hi = Math.floor(Math.max(from, to));
    let probes = 0;
    const specAt = async (n: number): Promise<number | null> => {
      const known = this.#versions.lookup(n, this.#runtimeLimit());
      if (known) return known.specVersion;
      if (++probes > 40) return null;
      try {
        return await this.withHistory(
          async (api) => {
            const hash = await api.rpc.chain.getBlockHash(n);
            if (hash.isEmpty) throw new Error(`block ${n} not found`);
            return (await this.atBlock(hash.toHex(), n, api)).runtimeVersion.specVersion.toNumber();
          },
          n,
          opts,
        );
      } catch (e) {
        if (!this.#stopped) log.debug(`runtime version probe at #${n}: ${errMsg(e)}`);
        return null;
      }
    };
    const a = await specAt(lo);
    const b = a === null ? null : await specAt(hi);
    if (a === null || b === null) return;
    const stack: Array<[number, number, number, number]> = [[lo, a, hi, b]];
    while (stack.length > 0 && !this.#stopped) {
      const [x, sx, y, sy] = stack.pop()!;
      // same spec at both ends: observe() already merged the range; adjacent: the boundary is exact
      if (sx === sy || y - x <= 1) continue;
      const m = Math.floor((x + y) / 2);
      const sm = await specAt(m);
      if (sm === null) return;
      stack.push([x, sx, m, sm], [m, sm, y, sy]);
    }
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
   *
   * Archive reads wait out the shared rate-limit cooldown (one WARN per cooldown, not
   * per request) and rethrow the rate-limit error, which callers retry without
   * counting it as a failure. `opts.background` reads also wait while foreground ones
   * are waiting for or using the archive.
   */
  async withHistory<T>(fn: (api: ApiPromise) => Promise<T>, block?: number, opts: HistoryOptions = {}): Promise<T> {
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
    if (this.#archiveEndpoint) {
      const archived = await this.#onArchive(fn, opts.background === true);
      if (archived) return archived.value;
    }
    if (knownPruned && this.ready) return fn(this.api); // no archive: the main node is the only chance
    throw mainError ?? new Error('chain not connected and archive unavailable');
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#stopAc.abort();
    if (this.#watchdog) clearInterval(this.#watchdog);
    if (this.#idleTimer) clearInterval(this.#idleTimer);
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    if (this.#anchorTimer) clearTimeout(this.#anchorTimer);
    this.#watchdog = null;
    this.#idleTimer = null;
    this.#retryTimer = null;
    this.#anchorTimer = null;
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

  // -------------------------------------------------------------------------
  // Main connection
  // -------------------------------------------------------------------------

  async #connect(): Promise<void> {
    if (this.#stopped || this.#connecting) return;
    this.#connecting = true;
    const gen = ++this.#generation;
    const isCurrent = (): boolean => gen === this.#generation && !this.#stopped;
    try {
      const conn = createConnection(this.#endpoints, 'RPC', isCurrent, {
        versionOf: (hash) => this.#versionByHash.get(hash),
        onDisconnected: () => this.#freezeRuntime(),
      });
      this.#conn = conn;
      this.#initialized = false;
      this.#prunedDepth = null;
      this.#oldSpecReadAt = 0;
      await withTimeout(conn.api.isReady, READY_TIMEOUT_MS, 'RPC initialisation');
      if (!isCurrent()) return;
      const unsubHeads = await conn.api.rpc.chain.subscribeNewHeads((h) => this.#onHead(h, gen));
      const unsubFinalized = await conn.api.rpc.chain.subscribeFinalizedHeads((h) => this.#onFinalized(h, gen));
      const unsubRuntime = await conn.api.rpc.state.subscribeRuntimeVersion((v) => this.#onRuntimeVersion(v, gen));
      if (!isCurrent()) {
        unsubHeads();
        unsubFinalized();
        unsubRuntime();
        return;
      }
      this.#unsubs.push(unsubHeads, unsubFinalized, unsubRuntime);
      this.#initialized = true;
      this.#failures = 0;
      this.#lastHeadAt = Date.now();
      log.info(`RPC ready: ${redactEndpoint(conn.provider.endpoint)} (spec ${conn.api.runtimeVersion.specVersion.toNumber()})`);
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
    this.#freezeRuntime();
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
    this.#maybeRecycle();
  }

  // -------------------------------------------------------------------------
  // Runtime versions
  // -------------------------------------------------------------------------

  /**
   * Highest block the current runtime's claim answers for: the best head while the
   * subscription is live (an upgrade is announced when the block that sets the code is
   * imported, before any block it executes), else where it stood when the socket dropped.
   */
  #runtimeLimit(): number {
    return this.#runtimeLive && this.#best ? this.#best.number : this.#runtimeFrozenLimit;
  }

  /** The subscription can no longer announce upgrades: the open claim stops growing where it is. */
  #freezeRuntime(): void {
    this.#runtimeDrops++;
    if (!this.#runtimeLive) return;
    this.#runtimeFrozenLimit = this.#runtimeLimit();
    this.#runtimeLive = false;
  }

  /**
   * The node reports the runtime of its best block: once on subscribing (and after every
   * reconnect), then at each upgrade, when the block that sets the new code is imported;
   * blocks it executes come one block later. A new runtime ends the open range just below
   * the best head seen, then is anchored at the best head fetched after the report.
   */
  #onRuntimeVersion(v: RuntimeVersion, gen: number): void {
    if (gen !== this.#generation || this.#stopped) return;
    const version = toKnownVersion(v);
    const seq = ++this.#runtimeSeq;
    const current = this.#versions.currentSpec;
    if (current === version.specVersion) {
      this.#runtimeLive = true;
      return;
    }
    if (current !== null && version.specVersion < current) {
      // specs only increase: the block that set the claimed runtime left the best chain (a
      // reorg) or this node is behind; none of the claim's blocks can be trusted
      this.#versions.dropCurrent();
      log.info(`runtime spec ${current} -> ${version.specVersion} (the upgrade is not on this node's best chain)`);
    } else {
      // the block that set the new code may be the best head already: it and later blocks become unknown
      this.#versions.endCurrent(Math.min(this.#runtimeLimit(), this.#best?.number ?? -1) - 1);
      if (current !== null) log.info(`runtime upgrade: spec ${current} -> ${version.specVersion}`);
    }
    this.#runtimeLive = false;
    this.#runtimeFrozenLimit = -1;
    void this.#anchorRuntime(version, seq, gen);
  }

  /** The reported runtime executes the blocks after the best head fetched now (a later head than the report's, if anything). */
  async #anchorRuntime(version: KnownVersion, seq: number, gen: number): Promise<void> {
    const conn = this.#conn;
    if (!conn || gen !== this.#generation) return;
    const drops = this.#runtimeDrops;
    try {
      const best = (await conn.api.rpc.chain.getHeader()).number.toNumber();
      if (seq !== this.#runtimeSeq || gen !== this.#generation || this.#stopped) return;
      this.#versions.setCurrent(version, best + 1);
      if (drops === this.#runtimeDrops) {
        this.#runtimeLive = true;
      } else {
        // the socket dropped meanwhile: an upgrade may go unreported until the subscription reports again
        this.#runtimeLive = false;
        this.#runtimeFrozenLimit = best;
      }
    } catch (e) {
      if (seq !== this.#runtimeSeq || gen !== this.#generation || this.#stopped) return;
      log.debug(`anchoring runtime ${version.specVersion} failed: ${errMsg(e)}; retrying`);
      if (this.#anchorTimer) clearTimeout(this.#anchorTimer);
      this.#anchorTimer = setTimeout(() => {
        this.#anchorTimer = null;
        void this.#anchorRuntime(version, seq, gen);
      }, ANCHOR_RETRY_MS);
      this.#anchorTimer.unref();
    }
  }

  #rememberHash(key: string, version: KnownVersion): void {
    this.#versionByHash.delete(key);
    this.#versionByHash.set(key, version);
    if (this.#versionByHash.size > VERSION_BY_HASH_MAX) {
      const oldest = this.#versionByHash.keys().next();
      if (!oldest.done) this.#versionByHash.delete(oldest.value);
    }
  }

  /** A block of an older runtime than the main API's, read on it, leaves that runtime's metadata in memory. */
  #noteRead(spec: number, api: ApiPromise): void {
    const conn = this.#conn;
    if (!conn || api !== conn.api) return;
    try {
      if (spec < conn.api.runtimeVersion.specVersion.toNumber()) this.#oldSpecReadAt = Date.now();
    } catch {
      // not initialised
    }
  }

  /** Re-creates the main connection once older runtimes' blocks are no longer read on it. */
  #maybeRecycle(): void {
    if (this.#oldSpecReadAt === 0 || this.#stopped || !this.ready) return;
    if (Date.now() - this.#oldSpecReadAt < RECYCLE_QUIET_MS) return;
    this.#oldSpecReadAt = 0;
    log.info('re-creating the RPC connection to release the metadata of older runtimes');
    void this.#teardown().then(() => this.#connect());
  }

  // -------------------------------------------------------------------------
  // Archive
  // -------------------------------------------------------------------------

  /** One archive read of withHistory; null when the archive is unavailable. */
  async #onArchive<T>(fn: (api: ApiPromise) => Promise<T>, background: boolean): Promise<{ value: T } | null> {
    this.#archiveUsers++;
    if (!background) this.#archiveForeground++;
    try {
      await this.#archiveTurn(background);
      const archive = await this.archive();
      if (!archive) return null;
      const epoch = this.#cooldown.epoch;
      try {
        const value = await fn(archive);
        if (this.#cooldown.succeed(epoch)) this.#onThrottleEnd();
        return { value };
      } catch (e) {
        if (isRateLimitError(e)) this.#onRateLimited(epoch, e);
        throw e;
      }
    } finally {
      this.#archiveUsers--;
      this.#archiveUsedAt = Date.now();
      if (!background && --this.#archiveForeground === 0) this.#foregroundIdleAt = Date.now();
    }
  }

  /** Waits until an archive read may start: no cooldown running and, for background reads, no foreground demand. */
  async #archiveTurn(background: boolean): Promise<void> {
    for (;;) {
      if (this.#stopped) throw new Error('chain client stopped');
      const wait = this.#cooldown.remaining(Date.now());
      if (wait > 0) {
        await this.#pause(wait);
        continue;
      }
      if (background && (this.#archiveForeground > 0 || Date.now() - this.#foregroundIdleAt < FOREGROUND_GRACE_MS)) {
        await this.#pause(PRIORITY_POLL_MS);
        continue;
      }
      return;
    }
  }

  #pause(ms: number): Promise<void> {
    return sleep(ms, undefined, { signal: this.#stopAc.signal }).catch(() => undefined);
  }

  #onRateLimited(epoch: number, e: unknown): void {
    const now = Date.now();
    const ms = this.#cooldown.fail(epoch, now);
    if (ms === null) return; // a cooldown already covers this burst
    this.#throttleCount++;
    const first = this.#throttledSince === null;
    this.#throttledSince ??= now;
    const reason = errMsg(e).slice(0, 120);
    if (first || now - this.#throttleWarnAt >= THROTTLE_WARN_EVERY_MS) {
      this.#throttleWarnAt = now;
      const more = first ? '' : ` (${this.#throttleCount} cooldowns since ${new Date(this.#throttledSince).toISOString()})`;
      log.warn(`archive rate limit: ${reason}; pausing archive reads for ${ms / 1000}s${more}`);
    } else {
      log.debug(`archive rate limit again; pausing archive reads for ${ms / 1000}s`);
    }
  }

  #onThrottleEnd(): void {
    const since = this.#throttledSince;
    this.#throttledSince = null;
    this.#throttleCount = 0;
    if (since !== null) log.info(`archive reads resumed after ${Math.round((Date.now() - since) / 1000)}s of rate limiting`);
  }

  #checkArchiveIdle(): void {
    const conn = this.#archive;
    if (!conn || this.#stopped || this.#archiveUsers > 0 || this.#archivePending) return;
    if (Date.now() - this.#archiveUsedAt < ARCHIVE_IDLE_MS) return;
    this.#archive = null;
    this.#archiveIdle = true;
    log.info(`archive unused for ${ARCHIVE_IDLE_MS / 60_000} min; disconnected (reconnects on demand)`);
    void conn.api.disconnect().catch((e: unknown) => log.debug(`archive disconnect: ${errMsg(e)}`));
  }

  async #connectArchive(endpoint: string): Promise<ApiPromise | null> {
    let conn: Connection | null = null;
    try {
      // an idle-closed connection stays quiet: its 'disconnected' is not a reconnect
      const isCurrent = (): boolean => !this.#stopped && conn !== null && (this.#archive === conn || this.#archiveConnecting === conn);
      conn = createConnection(endpoint, 'archive', isCurrent, {
        versionOf: (hash) => this.#versionByHash.get(hash),
      });
      this.#archiveConnecting = conn;
      await withTimeout(conn.api.isReady, ARCHIVE_READY_TIMEOUT_MS, 'archive initialisation');
      if (this.#stopped) return null; // stop() closed it
      this.#archive = conn;
      this.#archiveIdle = false;
      this.#archiveUsedAt = Date.now();
      log.info(`archive ready: ${redactEndpoint(conn.provider.endpoint)} (spec ${conn.api.runtimeVersion.specVersion.toNumber()})`);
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
