import { setTimeout as delay } from 'node:timers/promises';
import type { ServerStatus } from '../../shared/types.js';
import type { Bus, BusEvents } from '../bus.js';
import { isPrunedStateError, type ChainClient } from '../chain/client.js';
import { parseBlock, type ParseContext, type ParsedBlock } from '../chain/parseBlock.js';
import type { ServerConfig } from '../config.js';
import { META, type Db, type TxCoverage } from '../db.js';
import { createLogger, errMsg } from '../log.js';

const log = createLogger('indexer');

/** Finalized blocks fetched ahead of the commit cursor. */
const CONCURRENCY = 4;
const MAX_ATTEMPTS = 5;
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000];
const READY_POLL_MS = 1_000;
/** Owner and pool maps come from the first market snapshot; index without them after this. */
const MARKET_WAIT_MS = 60_000;
const FAST_CACHE_SIZE = 32;
const PRUNE_EVERY_MS = 3_600_000;
const COVERAGE_TTL_MS = 10_000;
/** Pending finalized blocks above this count as backfilling (a finalized head normally adds 1-2). */
const BACKFILL_THRESHOLD = 3;
const SKIPPED_KEPT = 100;
const STOP_WAIT_MS = 5_000;
const SKIP_WARN_EVERY_MS = 60_000;
/** Consecutive fast-feed failures before they are reported (single misses are normal, see below). */
const FAST_FAILURES_REPORTED = 10;
const DAY = 86_400_000;

export type IndexerConfig = Pick<ServerConfig, 'backfillBlocks' | 'txRetentionDays'>;
type Chain = Pick<ChainClient, 'api' | 'ready' | 'withHistory' | 'archive' | 'status'>;

/** Where parse contexts come from (MarketService). The maps are empty before the first snapshot. */
export interface ParseContextSource {
  ownerMap(): Map<number, string>;
  poolTaoMap(): Map<number, number>;
}

type Fetched = { kind: 'block'; block: ParsedBlock } | { kind: 'skip'; reason: string } | { kind: 'stopped' };

/**
 * Transaction index.
 * - Fast feed: parses the newest best block (one at a time, stale heads dropped)
 *   and emits 'txs' with final=false. Nothing is persisted.
 * - Final feed: commits finalized blocks strictly in order from meta lastBlock + 1
 *   (fetching up to 4 ahead), through ChainClient.withHistory so the archive serves
 *   pruned state. Per block: rows and lastBlock in one transaction, then 'txs'
 *   (final=true) and 'notices'. A finalized block the fast feed already parsed
 *   with the same hash is reused instead of fetched again.
 * - Start: resumes after lastBlock, or from finalized - backfillBlocks when that is
 *   missing or older (the skipped range is recorded in meta).
 * - Failures: retried with backoff; after 5 attempts (or at once when the state is
 *   pruned and no archive is reachable) the block is logged, recorded in meta and skipped.
 */
export class Indexer {
  readonly #chain: Chain;
  readonly #db: Db;
  readonly #bus: Bus;
  readonly #market: ParseContextSource;
  readonly #cfg: IndexerConfig;
  readonly #ac = new AbortController();
  readonly #unsubs: Array<() => void> = [];
  readonly #timers: NodeJS.Timeout[] = [];
  readonly #inflight = new Set<Promise<unknown>>();
  #started = false;

  /** Last finalized block committed or skipped; null until initialised. */
  #lastBlock: number | null = null;
  /** Latest finalized head. */
  #target = 0;
  #initialized = false;
  /** The next committed block starts a new contiguous range (sets meta indexFromTs). */
  #coverageReset = false;
  #finalLoop: Promise<void> | null = null;

  #fastBusy = false;
  #fastPending: number | null = null;
  #lastFast = 0;
  readonly #fastCache = new Map<number, ParsedBlock>();

  #fastFailures = 0;

  #coverage: { at: number; value: TxCoverage } | null = null;
  #skipWarnedAt = 0;
  #skipsUnreported = 0;

  constructor(chain: Chain, db: Db, bus: Bus, market: ParseContextSource, cfg: IndexerConfig) {
    this.#chain = chain;
    this.#db = db;
    this.#bus = bus;
    this.#market = market;
    this.#cfg = cfg;
  }

  start(): void {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    this.#unsubs.push(
      this.#bus.on('head', (head) => this.#onHead(head)),
      this.#bus.on('finalized', (f) => this.#onFinalized(f)),
    );
    const prune = setInterval(() => this.#prune(), PRUNE_EVERY_MS);
    prune.unref();
    this.#timers.push(prune);
  }

  /** Stops both feeds; nothing is written after this resolves. */
  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#ac.abort();
    for (const off of this.#unsubs.splice(0)) off();
    for (const t of this.#timers.splice(0)) clearInterval(t);
    const pending = [...this.#inflight, ...(this.#finalLoop ? [this.#finalLoop] : [])];
    const timeout = new AbortController();
    await Promise.race([Promise.allSettled(pending), delay(STOP_WAIT_MS, undefined, { signal: timeout.signal }).catch(() => undefined)]);
    timeout.abort();
  }

  get status(): ServerStatus['indexer'] {
    const cov = this.#cachedCoverage();
    const finalized = this.#chain.status.finalizedBlock;
    const last = this.#lastBlock;
    const remaining = last === null ? 0 : Math.max(0, this.#target - last);
    return {
      lastBlock: last,
      lagBlocks: finalized !== null && last !== null ? Math.max(0, finalized - last) : null,
      backfilling: remaining > BACKFILL_THRESHOLD,
      backfillRemaining: remaining,
      oldestBlock: cov.oldestBlock,
      oldestTs: cov.oldestTs,
      txCount: cov.count,
    };
  }

  get #stopped(): boolean {
    return this.#ac.signal.aborted;
  }

  /** Resolves true after `ms`, false at once when stopped. */
  #sleep(ms: number): Promise<boolean> {
    return delay(ms, true, { signal: this.#ac.signal }).catch(() => false);
  }

  #track<T>(p: Promise<T>): void {
    this.#inflight.add(p);
    void p.finally(() => this.#inflight.delete(p));
  }

  #context(final: boolean): ParseContext {
    return { owners: this.#market.ownerMap(), poolTao: this.#market.poolTaoMap(), final };
  }

  // -------------------------------------------------------------------------
  // Fast feed
  // -------------------------------------------------------------------------

  #onHead(head: BusEvents['head'][0]): void {
    if (this.#stopped) return;
    if (this.#fastPending === null || head.number > this.#fastPending) this.#fastPending = head.number;
    if (!this.#fastBusy) this.#track(this.#runFast());
  }

  async #runFast(): Promise<void> {
    this.#fastBusy = true;
    try {
      while (this.#fastPending !== null && !this.#stopped) {
        const n = this.#fastPending;
        this.#fastPending = null;
        if (n <= this.#lastFast || (this.#lastBlock !== null && n <= this.#lastBlock) || !this.#chain.ready) continue;
        try {
          const ctx = this.#context(false);
          const block = await parseBlock(this.#chain.api, n, ctx);
          if (this.#stopped) return;
          this.#lastFast = n;
          this.#fastFailures = 0;
          // rows parsed without owner/pool maps must not be reused as final rows
          if (ctx.owners.size > 0) this.#cacheFast(block);
          if (block.txs.length > 0) this.#bus.emit('txs', { block: n, final: false, txs: block.txs });
        } catch (e) {
          // the newest block is often not on every load-balanced backend yet: single misses are routine
          if (++this.#fastFailures % FAST_FAILURES_REPORTED === 0) log.warn(`fast feed: ${this.#fastFailures} heads in a row failed, last #${n}: ${errMsg(e)}`);
          else log.debug(`fast feed #${n}: ${errMsg(e)}`);
        }
      }
    } finally {
      this.#fastBusy = false;
    }
  }

  #cacheFast(block: ParsedBlock): void {
    this.#fastCache.set(block.number, block);
    while (this.#fastCache.size > FAST_CACHE_SIZE) {
      const oldest = this.#fastCache.keys().next().value;
      if (oldest === undefined) break;
      this.#fastCache.delete(oldest);
    }
  }

  /** The fast feed's parse of `n` when it is the finalized block (same hash), marked final. */
  async #fromFastCache(n: number): Promise<ParsedBlock | null> {
    const cached = this.#fastCache.get(n);
    if (!cached || !this.#chain.ready) return null;
    try {
      const hash = (await this.#chain.api.rpc.chain.getBlockHash(n)).toHex();
      if (hash !== cached.hash) return null;
      return { ...cached, txs: cached.txs.map((t) => ({ ...t, final: true })) };
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Final feed
  // -------------------------------------------------------------------------

  #onFinalized(f: BusEvents['finalized'][0]): void {
    if (this.#stopped) return;
    if (f.number > this.#target) this.#target = f.number;
    this.#kick();
  }

  #kick(): void {
    if (this.#finalLoop || this.#stopped) return;
    this.#finalLoop = this.#runFinal().then(
      (caughtUp) => {
        this.#finalLoop = null;
        // a finalized head that arrived while the loop was finishing
        if (caughtUp && this.#lastBlock !== null && this.#lastBlock < this.#target) this.#kick();
      },
      (e: unknown) => {
        this.#finalLoop = null;
        // e.g. the database is failing: the next finalized head retries
        log.error(`final feed interrupted at #${(this.#lastBlock ?? 0) + 1}: ${errMsg(e)}`);
      },
    );
  }

  /** Commits finalized blocks in order up to the target; false when stopped or not initialised. */
  async #runFinal(): Promise<boolean> {
    if (!this.#initialized && !(await this.#init())) return false;
    const prefetched = new Map<number, Promise<Fetched>>();
    try {
      while (!this.#stopped && this.#lastBlock !== null) {
        const next = this.#lastBlock + 1;
        if (next > this.#target) return true;
        const end = Math.min(this.#target, next + CONCURRENCY - 1);
        for (let n = next; n <= end; n++) if (!prefetched.has(n)) prefetched.set(n, this.#fetch(n));
        const result = await prefetched.get(next)!;
        prefetched.delete(next);
        if (result.kind === 'stopped' || this.#stopped) return false;
        this.#commit(next, result);
      }
      return false;
    } finally {
      // fetches past an interruption are dropped (they never write); let stop() see them settle
      for (const p of prefetched.values()) this.#track(p);
    }
  }

  async #init(): Promise<boolean> {
    await this.#waitForMarket();
    if (this.#stopped) return false;
    const finalized = this.#target;
    const start = Math.max(1, finalized - this.#cfg.backfillBlocks);
    const savedRaw = this.#db.getMeta(META.lastBlock);
    const saved = savedRaw === null ? null : Number.parseInt(savedRaw, 10);
    if (saved === null || !Number.isFinite(saved) || saved < start - 1) {
      if (saved !== null && Number.isFinite(saved)) {
        log.warn(`blocks #${saved + 1}..#${start - 1} were missed while offline (more than BACKFILL_BLOCKS=${this.#cfg.backfillBlocks}); not indexed`);
        this.#db.setMeta(META.lastGap, JSON.stringify({ from: saved + 1, to: start - 1, at: Date.now() }));
      }
      this.#lastBlock = start - 1;
      this.#coverageReset = true;
    } else {
      this.#lastBlock = saved;
      this.#coverageReset = this.#db.getMeta(META.indexFromTs) === null;
    }
    this.#initialized = true;
    const behind = Math.max(0, finalized - this.#lastBlock);
    log.info(`final feed from #${this.#lastBlock + 1} (finalized #${finalized}, ${behind} block${behind === 1 ? '' : 's'} to catch up)`);
    this.#prune();
    return true;
  }

  async #waitForMarket(): Promise<void> {
    if (this.#market.ownerMap().size > 0) return;
    log.info('waiting for the first market snapshot before indexing finalized blocks');
    const timeout = new AbortController();
    let off: () => void = () => undefined;
    const snapshot = new Promise<boolean>((resolve) => {
      off = this.#bus.on('snapshot', () => resolve(true));
    });
    const timer = delay(MARKET_WAIT_MS, false, { signal: AbortSignal.any([this.#ac.signal, timeout.signal]) }).catch(() => false);
    const ok = await Promise.race([snapshot, timer]);
    off();
    timeout.abort();
    if (!ok && !this.#stopped) log.warn(`no market snapshot after ${MARKET_WAIT_MS / 1000} s; indexing without owner and pool data`);
  }

  async #waitReady(): Promise<boolean> {
    while (!this.#chain.ready) {
      if (!(await this.#sleep(READY_POLL_MS))) return false;
    }
    return !this.#stopped;
  }

  /** Parses finalized block `n` with retries. Never rejects. */
  async #fetch(n: number): Promise<Fetched> {
    const reused = await this.#fromFastCache(n);
    if (reused) return { kind: 'block', block: reused };
    for (let attempt = 1; ; attempt++) {
      if (!(await this.#waitReady())) return { kind: 'stopped' };
      try {
        const block = await this.#chain.withHistory((api) => parseBlock(api, n, this.#context(true)), n);
        return { kind: 'block', block };
      } catch (e) {
        if (this.#stopped) return { kind: 'stopped' };
        // retrying cannot help until the archive is back (its reconnects are throttled to one a minute)
        if (isPrunedStateError(e) && !(await this.#chain.archive())) return { kind: 'skip', reason: 'state pruned and archive unavailable' };
        if (attempt >= MAX_ATTEMPTS) return { kind: 'skip', reason: errMsg(e) };
        log.debug(`block #${n} attempt ${attempt}/${MAX_ATTEMPTS} failed: ${errMsg(e)}`);
        if (!(await this.#sleep(RETRY_DELAYS_MS[attempt - 1]))) return { kind: 'stopped' };
      }
    }
  }

  #commit(n: number, result: Exclude<Fetched, { kind: 'stopped' }>): void {
    if (result.kind === 'skip') {
      this.#db.transaction(() => {
        this.#db.setMeta(META.lastBlock, n);
        this.#recordSkip(n);
      });
      this.#lastBlock = n;
      this.#reportSkip(n, result.reason);
      return;
    }
    const b = result.block;
    this.#db.transaction(() => {
      this.#db.replaceBlockTxs(n, b.txs);
      this.#db.setMeta(META.lastBlock, n);
      if (this.#coverageReset) this.#db.setMeta(META.indexFromTs, b.ts);
    });
    this.#coverageReset = false;
    this.#lastBlock = n;
    for (const k of this.#fastCache.keys()) if (k <= n) this.#fastCache.delete(k);
    this.#bus.emit('txs', { block: n, final: true, txs: b.txs });
    if (b.notices.length > 0) this.#bus.emit('notices', { block: n, notices: b.notices });
  }

  #recordSkip(n: number): void {
    let list: number[] = [];
    try {
      const parsed: unknown = JSON.parse(this.#db.getMeta(META.skippedBlocks) ?? '[]');
      if (Array.isArray(parsed)) list = parsed.filter((v): v is number => typeof v === 'number');
    } catch {
      list = [];
    }
    list.push(n);
    this.#db.setMeta(META.skippedBlocks, JSON.stringify(list.slice(-SKIPPED_KEPT)));
    this.#db.setMeta(META.skippedCount, Number(this.#db.getMeta(META.skippedCount) ?? 0) + 1);
  }

  // -------------------------------------------------------------------------
  // Maintenance
  // -------------------------------------------------------------------------

  #prune(): void {
    if (this.#stopped) return;
    try {
      const cutoff = Date.now() - this.#cfg.txRetentionDays * DAY;
      const removed = this.#db.pruneTxs(cutoff);
      const from = Number(this.#db.getMeta(META.indexFromTs));
      if (Number.isFinite(from) && from > 0 && from < cutoff) this.#db.setMeta(META.indexFromTs, cutoff);
      if (removed > 0) log.info(`pruned ${removed} transactions older than ${this.#cfg.txRetentionDays} days`);
    } catch (e) {
      log.error(`transaction pruning failed: ${errMsg(e)}`);
    }
  }

  #cachedCoverage(): TxCoverage {
    const now = Date.now();
    if (!this.#coverage || now - this.#coverage.at >= COVERAGE_TTL_MS) {
      try {
        this.#coverage = { at: now, value: this.#db.txCoverage() };
      } catch (e) {
        log.error(`coverage query failed: ${errMsg(e)}`);
        return this.#coverage?.value ?? { oldestBlock: null, oldestTs: null, count: 0 };
      }
    }
    return this.#coverage.value;
  }

  /** One error line a minute at most; skips in between are counted into the next line (all are in meta). */
  #reportSkip(n: number, reason: string): void {
    const now = Date.now();
    if (now - this.#skipWarnedAt < SKIP_WARN_EVERY_MS) {
      this.#skipsUnreported++;
      return;
    }
    const more = this.#skipsUnreported > 0 ? ` (+${this.#skipsUnreported} more skipped since the last report)` : '';
    this.#skipWarnedAt = now;
    this.#skipsUnreported = 0;
    log.error(`skipped block #${n}: ${reason}${more}`);
  }
}
