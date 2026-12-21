import { setTimeout as delay } from 'node:timers/promises';
import { BLOCK_TIME_MS, BLOCKS_PER_HOUR, HISTORY_HOURS_OPTIONS, type HistoryStatus, type ServerStatus } from '../../shared/types.js';
import type { Bus, BusEvents } from '../bus.js';
import { isPrunedStateError, isRateLimitError, rateLimitRetryMs, type AtBlock, type ChainClient } from '../chain/client.js';
import { parseBlock, type ParseContext, type ParsedBlock } from '../chain/parseBlock.js';
import type { ServerConfig } from '../config.js';
import { META, type Db, type TxCoverage } from '../db.js';
import { createLogger, errMsg } from '../log.js';
import { ValidationError } from './configStore.js';
import {
  INDEX_GAPS_META,
  addSkip,
  addSkipBelow,
  closeGaps,
  closeGapsBelow,
  deferGap,
  fillGapBlock,
  gapInfo,
  gapsFromBlocks,
  missingBlocks,
  nextGapBlock,
  parseGaps,
  pruneGaps,
  serializeGaps,
  type IndexGap,
} from './indexGaps.js';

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
/** Skipped blocks are retried in the background this often, while the final feed is caught up. */
const GAP_RETRY_EVERY_MS = 30_000;
/** At most this many gap blocks per retry pass (the archive budget is shared). */
const GAP_BLOCKS_PER_PASS = 50;
/** Gaps listed in the status (newest first). */
const GAPS_REPORTED = 20;
/** A catch-up longer than this first learns the runtime versions of the range (see ChainClient.learnVersions). */
const LEARN_VERSIONS_MIN_BLOCKS = 64;
const STOP_WAIT_MS = 5_000;
const SKIP_WARN_EVERY_MS = 60_000;
/** Consecutive fast-feed failures before they are reported (single misses are normal, see below). */
const FAST_FAILURES_REPORTED = 10;
const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Settings key of the requested history period: { hours }. */
export const HISTORY_SETTING = 'history';
/** The history fill (older blocks, newest first) is resumed this often. */
const HISTORY_EVERY_MS = 15_000;
/** After the archive node could not serve an old block, the fill waits this long. */
const HISTORY_PAUSE_MS = 10 * 60_000;
/** The fill rate in the status is measured over this long. */
const RATE_WINDOW_MS = 5 * 60_000;

export type IndexerConfig = Pick<ServerConfig, 'backfillBlocks' | 'txRetentionDays'>;
type Chain = Pick<ChainClient, 'api' | 'ready' | 'withHistory' | 'archive' | 'status' | 'atBlock' | 'archiveCooldownMs' | 'learnVersions'>;

/** Where parse contexts come from (MarketService). The maps are empty before the first snapshot. */
export interface ParseContextSource {
  ownerMap(): Map<number, string>;
  poolTaoMap(): Map<number, number>;
}

type Fetched = { kind: 'block'; block: ParsedBlock } | { kind: 'skip'; reason: string } | { kind: 'stopped' };
/** An older block for the history fill: also 'limited' (rate limited: pause the pass) and 'unavailable' (no archive). */
type OldFetched = Fetched | { kind: 'limited' } | { kind: 'unavailable'; reason: string };

/** Periods a server with `retentionDays` of transactions accepts (hours), plus its configured default. */
export function historyOptions(retentionDays: number, defaultHours: number): number[] {
  const max = retentionDays * 24;
  const out = new Set(HISTORY_HOURS_OPTIONS.filter((h) => h <= max));
  if (defaultHours > 0 && defaultHours <= max) out.add(defaultHours);
  return [...out].sort((a, b) => a - b);
}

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
 *   pruned and no archive is reachable) the block is logged and skipped. Rate-limit
 *   answers are waited out and never count as attempts.
 * - Gaps: skipped blocks are kept as ranges in meta (indexGaps) and retried in the
 *   background (newest first, backing off per gap) while the final feed is caught up
 *   and the archive is not cooling down. A filled block emits 'txs' and 'notices' like
 *   a final one. Window statistics treat a window that reaches into a gap as indexed
 *   only since the gap (see indexGaps.coveredSince).
 * - History: the index should reach `hours` back (setting 'history', changed with
 *   setHistoryHours; default BACKFILL_BLOCKS). While the final feed is caught up, older
 *   blocks are indexed from the start of the index downward, newest first, as background
 *   archive reads; each one moves meta indexFromBlock / indexFromTs down. Their rows go
 *   to the bus as 'history' (candle counters), not as 'txs': they are neither sent to
 *   browsers nor turned into alerts. A restart after downtime shorter than the period
 *   catches up from where it stopped.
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

  /** Skipped ranges (ascending), mirrored in meta indexGaps. */
  #gaps: IndexGap[] = [];
  /** Time of the last block the final feed committed (start of the next gap). */
  #lastTs: number | null = null;
  #gapPass: Promise<number> | null = null;

  /** Requested history period, hours (a fraction when it comes from BACKFILL_BLOCKS). */
  #historyHours: number;
  #historyPass: Promise<void> | null = null;
  #historyPausedUntil = 0;
  #historyProblem: string | null = null;
  /** First block and time of the contiguous index (cached meta indexFromBlock / indexFromTs). */
  #fromBlock: number | null = null;
  #fromTs: number | null = null;
  /** Blocks the history fill committed lately: [time, count]. */
  #filled: Array<[number, number]> = [];

  /** api.at with the runtime versions ChainClient knows. */
  readonly #at: AtBlock = (api, hash, n) => this.#chain.atBlock(hash, n, api);

  constructor(chain: Chain, db: Db, bus: Bus, market: ParseContextSource, cfg: IndexerConfig) {
    this.#chain = chain;
    this.#db = db;
    this.#bus = bus;
    this.#market = market;
    this.#cfg = cfg;
    this.#historyHours = this.#storedHistoryHours();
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
    const gaps = setInterval(() => {
      if (this.#gaps.length > 0) this.#track(this.retryGaps());
    }, GAP_RETRY_EVERY_MS);
    gaps.unref();
    const history = setInterval(() => this.#kickHistory(), HISTORY_EVERY_MS);
    history.unref();
    this.#timers.push(prune, gaps, history);
  }

  /** Stops both feeds; nothing is written after this resolves. */
  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#ac.abort();
    for (const off of this.#unsubs.splice(0)) off();
    for (const t of this.#timers.splice(0)) clearInterval(t);
    const pending = [
      ...this.#inflight,
      ...(this.#finalLoop ? [this.#finalLoop] : []),
      ...(this.#gapPass ? [this.#gapPass] : []),
      ...(this.#historyPass ? [this.#historyPass] : []),
    ];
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
      gaps: gapInfo(this.#gaps).slice(0, GAPS_REPORTED),
      skippedBlocks: missingBlocks(this.#gaps),
      history: this.historyStatus(),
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
          const block = await parseBlock(this.#chain.api, n, ctx, this.#at);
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
    // after downtime within the history period, catch up from where it stopped
    const window = Math.max(this.#cfg.backfillBlocks, this.#historyBlocks());
    const resumeFrom = Math.max(1, finalized - window);
    const savedRaw = this.#db.getMeta(META.lastBlock);
    const saved = savedRaw === null ? null : Number.parseInt(savedRaw, 10);
    if (saved === null || !Number.isFinite(saved) || saved < resumeFrom - 1) {
      if (saved !== null && Number.isFinite(saved)) {
        log.warn(`blocks #${saved + 1}..#${start - 1} were missed while offline (longer than the ${fmtHours(window / BLOCKS_PER_HOUR)} history); not indexed`);
        this.#db.setMeta(META.lastGap, JSON.stringify({ from: saved + 1, to: start - 1, at: Date.now() }));
      }
      this.#lastBlock = start - 1;
      this.#coverageReset = true;
    } else {
      this.#lastBlock = saved;
      this.#coverageReset = this.#db.getMeta(META.indexFromTs) === null;
    }
    this.#loadGaps(finalized);
    this.#initialized = true;
    const behind = Math.max(0, finalized - this.#lastBlock);
    log.info(`final feed from #${this.#lastBlock + 1} (finalized #${finalized}, ${behind} block${behind === 1 ? '' : 's'} to catch up)`);
    this.#prune();
    // runtime versions of the backlog: a block then needs no extra round trips to find its metadata
    if (behind > LEARN_VERSIONS_MIN_BLOCKS) await this.#chain.learnVersions(this.#lastBlock + 1, finalized);
    return !this.#stopped;
  }

  /** Gaps from meta; on the first start with gap tracking, from the legacy list of skipped blocks. */
  #loadGaps(finalized: number): void {
    const raw = this.#db.getMeta(INDEX_GAPS_META);
    if (raw !== null) {
      this.#gaps = parseGaps(raw);
    } else {
      let legacy: number[] = [];
      try {
        const parsed: unknown = JSON.parse(this.#db.getMeta(META.skippedBlocks) ?? '[]');
        if (Array.isArray(parsed)) legacy = parsed.filter((v): v is number => typeof v === 'number');
      } catch {
        legacy = [];
      }
      // block times estimated from the finalized head
      const now = Date.now();
      this.#gaps = gapsFromBlocks(legacy, { block: finalized, ts: now }, now);
      this.#db.setMeta(INDEX_GAPS_META, serializeGaps(this.#gaps));
    }
    if (this.#gaps.length > 0) {
      log.info(`${missingBlocks(this.#gaps)} blocks missing from the index in ${this.#gaps.length} gap${this.#gaps.length === 1 ? '' : 's'}; retried in the background`);
    }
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

  /** Parses final block `n` (main node, else the archive). */
  #parseFinal(n: number): Promise<ParsedBlock> {
    return this.#chain.withHistory((api) => parseBlock(api, n, this.#context(true), this.#at), n);
  }

  /**
   * Pause after the `limited`-th rate-limit answer in a row: archive reads already wait
   * out the shared cooldown in withHistory, so at most that long (never a busy loop).
   */
  #rateLimitPause(limited: number): number {
    const cooldown = this.#chain.archiveCooldownMs;
    return cooldown > 0 ? Math.min(cooldown, rateLimitRetryMs(limited)) : rateLimitRetryMs(limited);
  }

  /** Parses finalized block `n` with retries. Never rejects. */
  async #fetch(n: number): Promise<Fetched> {
    const reused = await this.#fromFastCache(n);
    if (reused) return { kind: 'block', block: reused };
    for (let attempt = 1, limited = 0; ; ) {
      if (!(await this.#waitReady())) return { kind: 'stopped' };
      try {
        return { kind: 'block', block: await this.#parseFinal(n) };
      } catch (e) {
        if (this.#stopped) return { kind: 'stopped' };
        if (isRateLimitError(e)) {
          // the node asked us to slow down: wait, but never give the block up for it
          limited++;
          log.debug(`block #${n} rate limited (${limited} in a row): ${errMsg(e)}`);
          if (!(await this.#sleep(this.#rateLimitPause(limited)))) return { kind: 'stopped' };
          continue;
        }
        limited = 0;
        // retrying cannot help until the archive is back (its reconnects are throttled to one a minute)
        if (isPrunedStateError(e) && !(await this.#chain.archive())) return { kind: 'skip', reason: 'state pruned and archive unavailable' };
        if (attempt >= MAX_ATTEMPTS) return { kind: 'skip', reason: errMsg(e) };
        log.debug(`block #${n} attempt ${attempt}/${MAX_ATTEMPTS} failed: ${errMsg(e)}`);
        if (!(await this.#sleep(RETRY_DELAYS_MS[attempt - 1]))) return { kind: 'stopped' };
        attempt++;
      }
    }
  }

  #commit(n: number, result: Exclude<Fetched, { kind: 'stopped' }>): void {
    if (result.kind === 'skip') {
      const gaps = addSkip(this.#gaps, n, { afterTs: this.#lastTs, reason: result.reason, now: Date.now() });
      this.#db.transaction(() => {
        this.#db.setMeta(META.lastBlock, n);
        this.#db.setMeta(INDEX_GAPS_META, serializeGaps(gaps));
        this.#db.setMeta(META.skippedCount, Number(this.#db.getMeta(META.skippedCount) ?? 0) + 1);
      });
      this.#gaps = gaps;
      this.#lastBlock = n;
      this.#reportSkip(n, result.reason);
      return;
    }
    const b = result.block;
    const gaps = closeGaps(this.#gaps, n, b.ts);
    this.#db.transaction(() => {
      this.#db.replaceBlockTxs(n, b.txs);
      this.#db.setMeta(META.lastBlock, n);
      if (this.#coverageReset) {
        this.#db.setMeta(META.indexFromTs, b.ts);
        this.#db.setMeta(META.indexFromBlock, n);
      }
      if (gaps !== this.#gaps) this.#db.setMeta(INDEX_GAPS_META, serializeGaps(gaps));
    });
    if (this.#coverageReset) {
      this.#fromBlock = n;
      this.#fromTs = b.ts;
    }
    this.#gaps = gaps;
    this.#coverageReset = false;
    this.#lastBlock = n;
    this.#lastTs = b.ts;
    for (const k of this.#fastCache.keys()) if (k <= n) this.#fastCache.delete(k);
    this.#emitFinal(b);
  }

  #emitFinal(b: ParsedBlock): void {
    this.#bus.emit('txs', { block: b.number, final: true, txs: b.txs });
    if (b.notices.length > 0) this.#bus.emit('notices', { block: b.number, ts: b.ts, notices: b.notices });
  }

  // -------------------------------------------------------------------------
  // Gaps
  // -------------------------------------------------------------------------

  /**
   * One background pass over the skipped blocks that are due (as of `now`): newest
   * first, up to 50 blocks. Runs only while the final feed is caught up, the chain is
   * connected and the archive is not cooling down; a rate-limit answer ends the pass,
   * any other failure postpones that gap (1 min doubling to 6 h). Returns the number
   * of blocks filled. Called by a 30 s timer.
   */
  retryGaps(now = Date.now()): Promise<number> {
    this.#gapPass ??= this.#runGapPass(now).finally(() => {
      this.#gapPass = null;
    });
    return this.#gapPass;
  }

  async #runGapPass(now: number): Promise<number> {
    let filled = 0;
    for (let n = nextGapBlock(this.#gaps, now); n !== null && filled < GAP_BLOCKS_PER_PASS; n = nextGapBlock(this.#gaps, now)) {
      const caughtUp = this.#lastBlock !== null && this.#target - this.#lastBlock <= BACKFILL_THRESHOLD;
      if (this.#stopped || !this.#initialized || !caughtUp || !this.#chain.ready || this.#chain.archiveCooldownMs > 0) break;
      let block: ParsedBlock;
      try {
        block = await this.#parseFinal(n);
      } catch (e) {
        if (this.#stopped || isRateLimitError(e)) break;
        // one attempt per gap and pass: the next is due after its backoff
        const gaps = deferGap(this.#gaps, n, Math.max(now, Date.now()), errMsg(e));
        this.#db.setMeta(INDEX_GAPS_META, serializeGaps(gaps));
        this.#gaps = gaps;
        log.debug(`gap block #${n} still unavailable: ${errMsg(e)}`);
        continue;
      }
      if (this.#stopped) break;
      const gaps = fillGapBlock(this.#gaps, n, block.ts);
      this.#db.transaction(() => {
        this.#db.replaceBlockTxs(n, block.txs);
        this.#db.setMeta(INDEX_GAPS_META, serializeGaps(gaps));
      });
      this.#gaps = gaps;
      filled++;
      this.#emitFinal(block);
    }
    if (filled > 0) {
      const left = missingBlocks(this.#gaps);
      log.info(`indexed ${filled} previously skipped block${filled === 1 ? '' : 's'}${left > 0 ? ` (${left} still missing)` : ''}`);
    }
    return filled;
  }

  // -------------------------------------------------------------------------
  // History: older blocks, down to the requested period
  // -------------------------------------------------------------------------

  /** Periods this server accepts, hours. */
  historyOptions(): number[] {
    return historyOptions(this.#cfg.txRetentionDays, this.#cfg.backfillBlocks / BLOCKS_PER_HOUR);
  }

  /**
   * Sets how far back the index reaches (one of historyOptions()), stores it and starts
   * filling older blocks. Lowering it deletes nothing. Throws ValidationError otherwise.
   */
  setHistoryHours(hours: number): HistoryStatus {
    const options = this.historyOptions();
    if (!options.includes(hours)) throw new ValidationError(`hours must be one of ${options.join(', ')}`);
    if (hours !== this.#historyHours) log.info(`history period set to ${fmtHours(hours)} (was ${fmtHours(this.#historyHours)})`);
    this.#historyHours = hours;
    this.#db.setSetting(HISTORY_SETTING, { hours });
    this.#historyPausedUntil = 0;
    this.#historyProblem = null;
    this.#kickHistory();
    return this.historyStatus();
  }

  historyStatus(now = Date.now()): HistoryStatus {
    const want = this.#historyWant();
    const from = this.#initialized ? this.#indexFrom() : this.#fromBlock;
    const remaining = want === null || from === null ? 0 : Math.max(0, from - want);
    const state = remaining === 0 ? 'idle' : this.#historyPass !== null ? 'filling' : 'waiting';
    return {
      hours: this.#historyHours,
      options: this.historyOptions(),
      targetTs: now - Math.round(this.#historyHours * HOUR),
      fromTs: this.#fromTs ?? metaNumber(this.#db.getMeta(META.indexFromTs)),
      remainingBlocks: remaining,
      state,
      waitingFor: state !== 'waiting' ? null : this.#initialized && this.#chain.ready && this.#caughtUp() ? 'archive' : 'live',
      rate: this.#fillRate(now),
      problem: remaining > 0 ? this.#historyProblem : null,
    };
  }

  /** Runs one history pass now (tests); resolves when it ends. */
  fillHistory(): Promise<void> {
    this.#kickHistory();
    return this.#historyPass ?? Promise.resolve();
  }

  #storedHistoryHours(): number {
    const fallback = this.#cfg.backfillBlocks / BLOCKS_PER_HOUR;
    const v = this.#db.getSetting(HISTORY_SETTING);
    const hours = typeof v === 'object' && v !== null ? (v as { hours?: unknown }).hours : undefined;
    if (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0) return fallback;
    const options = this.historyOptions();
    // a period the retention no longer allows falls back to the longest it does
    return options.includes(hours) ? hours : Math.max(fallback, ...options.filter((h) => h < hours));
  }

  #historyBlocks(): number {
    return Math.round(this.#historyHours * BLOCKS_PER_HOUR);
  }

  /** Oldest block the index should reach; null before the finalized head is known. */
  #historyWant(): number | null {
    return this.#target > 0 ? Math.max(1, this.#target - this.#historyBlocks()) : null;
  }

  /** First block of the contiguous index (meta; for older databases from the first row since indexFromTs). */
  #indexFrom(): number | null {
    if (this.#fromBlock !== null) return this.#fromBlock;
    const saved = metaNumber(this.#db.getMeta(META.indexFromBlock));
    const fromTs = metaNumber(this.#db.getMeta(META.indexFromTs));
    let from = saved;
    if (from === null && fromTs !== null) {
      from = this.#db.firstTxBlockSince(fromTs) ?? (this.#lastBlock !== null ? this.#lastBlock + 1 : null);
      if (from !== null) this.#db.setMeta(META.indexFromBlock, from);
    }
    if (from === null) return null;
    this.#fromBlock = from;
    this.#fromTs = fromTs;
    return from;
  }

  #caughtUp(): boolean {
    return this.#lastBlock !== null && this.#target - this.#lastBlock <= BACKFILL_THRESHOLD;
  }

  #kickHistory(): void {
    if (this.#historyPass || this.#stopped || !this.#initialized) return;
    const want = this.#historyWant();
    const from = this.#indexFrom();
    if (want === null || from === null || from <= want || Date.now() < this.#historyPausedUntil) return;
    if (!this.#caughtUp() || !this.#chain.ready || this.#chain.archiveCooldownMs > 0) return;
    this.#historyPass = this.#runHistory()
      .catch((e: unknown) => log.error(`history fill interrupted at #${(this.#fromBlock ?? 0) - 1}: ${errMsg(e)}`))
      .finally(() => {
        this.#historyPass = null;
      });
  }

  /**
   * Indexes older blocks newest first, CONCURRENCY at a time, while the final feed is
   * caught up and the archive accepts reads. A rate limit ends the pass (the timer starts
   * the next); an unreachable archive pauses the fill for 10 minutes.
   */
  async #runHistory(): Promise<void> {
    let from = this.#indexFrom();
    let learned = false;
    const startedWith = from;
    while (from !== null && !this.#stopped) {
      const want = this.#historyWant();
      if (want === null || from <= want) break;
      if (!this.#caughtUp() || !this.#chain.ready || this.#chain.archiveCooldownMs > 0) break;
      if (!learned && from - want > LEARN_VERSIONS_MIN_BLOCKS) {
        learned = true;
        await this.#chain.learnVersions(want, from - 1, { background: true });
        continue;
      }
      const low = Math.max(want, from - CONCURRENCY);
      const blocks: number[] = [];
      for (let n = from - 1; n >= low; n--) blocks.push(n);
      const results = await Promise.all(blocks.map((n) => this.#fetchOld(n)));
      for (let i = 0; i < blocks.length; i++) {
        const r = results[i]!;
        if (this.#stopped || r.kind === 'stopped' || r.kind === 'limited') return;
        if (r.kind === 'unavailable') {
          this.#historyProblem = r.reason;
          this.#historyPausedUntil = Date.now() + HISTORY_PAUSE_MS;
          log.warn(`history fill paused for ${HISTORY_PAUSE_MS / 60_000} min at #${blocks[i]}: ${r.reason}`);
          return;
        }
        this.#commitOld(blocks[i]!, r);
        from = blocks[i]!;
      }
      this.#historyProblem = null;
    }
    if (startedWith !== null && from !== null && from < startedWith && from <= (this.#historyWant() ?? 0)) {
      log.info(`history filled: the index now reaches back to block #${from} (${fmtHours(this.#historyHours)})`);
    }
  }

  /** Parses older block `n` as a background archive read, with retries. Never rejects. */
  async #fetchOld(n: number): Promise<OldFetched> {
    for (let attempt = 1; ; attempt++) {
      if (this.#stopped) return { kind: 'stopped' };
      try {
        const block = await this.#chain.withHistory((api) => parseBlock(api, n, this.#context(true), this.#at), n, { background: true });
        return { kind: 'block', block };
      } catch (e) {
        if (this.#stopped) return { kind: 'stopped' };
        if (isRateLimitError(e)) return { kind: 'limited' };
        if (isPrunedStateError(e) && !(await this.#chain.archive())) {
          return { kind: 'unavailable', reason: 'The archive node is not reachable, so older blocks cannot be read right now.' };
        }
        if (attempt >= MAX_ATTEMPTS) return { kind: 'skip', reason: errMsg(e) };
        log.debug(`older block #${n} attempt ${attempt}/${MAX_ATTEMPTS} failed: ${errMsg(e)}`);
        if (!(await this.#sleep(RETRY_DELAYS_MS[attempt - 1]!))) return { kind: 'stopped' };
      }
    }
  }

  /** Commits older block `n` (or records it as a gap): the index now starts there. */
  #commitOld(n: number, r: Extract<OldFetched, { kind: 'block' | 'skip' }>): void {
    const now = Date.now();
    if (r.kind === 'skip') {
      const beforeTs = this.#fromTs;
      const ts = beforeTs === null ? null : beforeTs - BLOCK_TIME_MS;
      const gaps = addSkipBelow(this.#gaps, n, { beforeTs, reason: r.reason, now });
      this.#db.transaction(() => {
        this.#db.setMeta(INDEX_GAPS_META, serializeGaps(gaps));
        this.#db.setMeta(META.indexFromBlock, n);
        if (ts !== null) this.#db.setMeta(META.indexFromTs, ts);
      });
      this.#gaps = gaps;
      this.#fromBlock = n;
      this.#fromTs = ts;
      this.#reportSkip(n, r.reason);
      return;
    }
    const b = r.block;
    const gaps = closeGapsBelow(this.#gaps, n, b.ts);
    this.#db.transaction(() => {
      this.#db.replaceBlockTxs(n, b.txs);
      this.#db.setMeta(META.indexFromBlock, n);
      this.#db.setMeta(META.indexFromTs, b.ts);
      if (gaps !== this.#gaps) this.#db.setMeta(INDEX_GAPS_META, serializeGaps(gaps));
    });
    this.#gaps = gaps;
    this.#fromBlock = n;
    this.#fromTs = b.ts;
    const last = this.#filled[this.#filled.length - 1];
    if (last && now - last[0] < 1_000) last[1]++;
    else this.#filled.push([now, 1]);
    if (b.txs.length > 0) this.#bus.emit('history', { txs: b.txs });
  }

  /** Older blocks indexed per minute over the last few minutes; null when none were. */
  #fillRate(now: number): number | null {
    while (this.#filled.length > 0 && now - this.#filled[0]![0] > RATE_WINDOW_MS) this.#filled.shift();
    if (this.#filled.length === 0) return null;
    const blocks = this.#filled.reduce((sum, [, n]) => sum + n, 0);
    const minutes = Math.max(10_000, now - this.#filled[0]![0]) / 60_000;
    return Math.round(blocks / minutes);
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
      if (Number.isFinite(from) && from > 0 && from < cutoff) {
        this.#db.setMeta(META.indexFromTs, cutoff);
        this.#fromTs = cutoff;
      }
      const gaps = pruneGaps(this.#gaps, cutoff);
      if (gaps !== this.#gaps) {
        this.#db.setMeta(INDEX_GAPS_META, serializeGaps(gaps));
        this.#gaps = gaps;
      }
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

  /** One error line a minute at most; skips in between are counted into the next line (all are in meta indexGaps). */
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

function metaNumber(raw: string | null): number | null {
  if (raw === null) return null;
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : null;
}

/** "2 hours", "1 day", "7 days", "30 min". */
export function fmtHours(hours: number): string {
  if (hours < 1) return `${Math.round(hours * 60)} min`;
  if (hours >= 24 && hours % 24 === 0) return hours === 24 ? '1 day' : `${hours / 24} days`;
  const h = Math.round(hours * 10) / 10;
  return h === 1 ? '1 hour' : `${h} hours`;
}
