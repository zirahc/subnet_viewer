/**
 * ValidatorService: scans the chain for every validator (chain/validators.ts)
 * every 30 minutes and keeps a registry in SQLite of when each hotkey was first
 * and last seen with a validator permit.
 *
 * The list it serves holds everyone who held a permit within 12 hours of the
 * latest scan: validators that appear are added by the next scan, and those that
 * lose their permit stay listed (inactive, with their last values) for the rest
 * of the window. `firstSeenAt` tells which ones are new; validators that were
 * already there when tracking began (the first scan, or the first after a pause
 * longer than the window) have none, unless their registration is recent enough
 * to date them.
 */
import type { ApiPromise } from '@polkadot/api';
import { BLOCK_TIME_MS, type ValidatorEntry, type ValidatorsPayload, type ValidatorSubnet } from '../../shared/types.js';
import type { ChainClient } from '../chain/client.js';
import { scanValidators, type ScannedValidator, type ValidatorScan } from '../chain/validators.js';
import { META, type Db, type StoredValidator } from '../db.js';
import { createLogger, errMsg } from '../log.js';
import type { MarketService } from './market.js';

const log = createLogger('validators');

const MIN = 60_000;
const HOUR = 60 * MIN;
export const VALIDATOR_SCAN_EVERY_MS = 30 * MIN;
export const VALIDATOR_WINDOW_MS = 12 * HOUR;
/** Registry rows not seen for this long are forgotten. */
const RETENTION_MS = 30 * 24 * HOUR;
const RETRY_MS = 2 * MIN;
const TICK_MS = 15_000;

export type ValidatorScanner = (api: ApiPromise, price: (netuid: number) => number | null) => Promise<ValidatorScan>;

export interface ValidatorServiceOptions {
  scanEveryMs?: number;
  windowMs?: number;
  /** The chain read; default scanValidators. */
  scan?: ValidatorScanner;
  now?: () => number;
}

export type ValidatorDb = Pick<Db, 'getMeta' | 'setMeta' | 'transaction' | 'recordValidators' | 'validatorsSeenSince' | 'pruneValidators'>;

function metaNumber(v: string | null): number | null {
  if (v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function toSubnet(v: unknown): ValidatorSubnet | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (!isNum(o.netuid) || !isNum(o.uid) || !isNum(o.stake) || !isNum(o.dividends) || !isNum(o.registeredBlock)) return null;
  return {
    netuid: o.netuid,
    uid: o.uid,
    stake: o.stake,
    stakeWeight: isNum(o.stakeWeight) ? o.stakeWeight : o.stake,
    parents: isNum(o.parents) ? o.parents : 0,
    dividends: o.dividends,
    registeredBlock: o.registeredBlock,
  };
}

/** The scan data stored with a registry row, or null when it does not have the expected shape. */
export function toScanned(data: unknown): ScannedValidator | null {
  if (!data || typeof data !== 'object') return null;
  const o = data as Record<string, unknown>;
  if (typeof o.hotkey !== 'string' || typeof o.coldkey !== 'string' || !isNum(o.rootStakeTao) || !isNum(o.stakeTao) || !Array.isArray(o.subnets)) return null;
  const subnets = o.subnets.map(toSubnet);
  if (subnets.some((s) => s === null)) return null;
  return {
    hotkey: o.hotkey,
    coldkey: o.coldkey,
    name: typeof o.name === 'string' ? o.name : null,
    take: isNum(o.take) ? o.take : null,
    rootStakeTao: o.rootStakeTao,
    stakeTao: o.stakeTao,
    subnets: subnets as ValidatorSubnet[],
  };
}

/**
 * When a validator became one, as far as the registry tells: the scan that first
 * saw it; for one already there when tracking began, its earliest permitted UID's
 * registration when that falls within the window (it cannot have validated
 * before registering), else null.
 */
export function firstSeenAt(row: StoredValidator, subnets: readonly ValidatorSubnet[], windowStart: number): number | null {
  if (!row.baseline) return row.firstSeen;
  if (subnets.length === 0) return null;
  const registered = Math.min(...subnets.map((s) => s.registeredBlock));
  const at = row.lastSeen - Math.max(0, row.lastBlock - registered) * BLOCK_TIME_MS;
  return at >= windowStart ? at : null;
}

/** The served list: every row seen within the window of the latest scan, by stake, largest first. */
export function buildValidatorsPayload(
  stored: readonly StoredValidator[],
  scannedAt: number | null,
  block: number | null,
  opts: { windowMs: number; scanEveryMs: number },
): ValidatorsPayload {
  const validators: ValidatorEntry[] = [];
  if (scannedAt !== null) {
    const windowStart = scannedAt - opts.windowMs;
    for (const row of stored) {
      if (row.lastSeen < windowStart) continue;
      const v = toScanned(row.data);
      if (!v) continue;
      validators.push({
        ...v,
        hotkey: row.hotkey,
        coldkey: row.coldkey,
        active: row.lastBlock === block,
        firstSeenAt: firstSeenAt(row, v.subnets, windowStart),
        lastSeenAt: row.lastSeen,
      });
    }
  }
  validators.sort((a, b) => b.stakeTao - a.stakeTao || (a.hotkey < b.hotkey ? -1 : a.hotkey > b.hotkey ? 1 : 0));
  return {
    scannedAt,
    block,
    windowHours: opts.windowMs / HOUR,
    scanEveryMinutes: opts.scanEveryMs / MIN,
    validators,
  };
}

export class ValidatorService {
  readonly #scanEveryMs: number;
  readonly #windowMs: number;
  readonly #scan: ValidatorScanner;
  readonly #now: () => number;
  #payload: ValidatorsPayload;
  #timer: ReturnType<typeof setInterval> | null = null;
  #running: Promise<void> | null = null;
  #retryAt = 0;

  constructor(
    private readonly chain: Pick<ChainClient, 'ready' | 'api'>,
    private readonly db: ValidatorDb,
    private readonly market: Pick<MarketService, 'price' | 'getSnapshot'>,
    opts: ValidatorServiceOptions = {},
  ) {
    this.#scanEveryMs = opts.scanEveryMs ?? VALIDATOR_SCAN_EVERY_MS;
    this.#windowMs = opts.windowMs ?? VALIDATOR_WINDOW_MS;
    this.#scan = opts.scan ?? scanValidators;
    this.#now = opts.now ?? Date.now;
    // the last scans' list survives a restart
    this.#payload = this.#build();
  }

  /** Scans once the chain and the market prices are up, then every 30 minutes (retrying failures after 2). */
  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => this.#tick(), TICK_MS);
    this.#timer.unref();
    this.#tick();
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    await this.#running;
  }

  /** The current list; the same object until the next scan. */
  payload(): ValidatorsPayload {
    return this.#payload;
  }

  #tick(): void {
    if (this.#running || !this.chain.ready || this.market.getSnapshot() === null) return;
    const now = this.#now();
    const last = metaNumber(this.db.getMeta(META.validatorsScannedAt));
    if (now < this.#retryAt || (last !== null && now - last < this.#scanEveryMs)) return;
    this.#running = this.scanNow().finally(() => {
      this.#running = null;
    });
  }

  /** One scan, recorded; a failure is logged and retried after 2 minutes. Never throws. */
  async scanNow(): Promise<void> {
    try {
      const t0 = performance.now();
      const scan = await this.#scan(this.chain.api, (netuid) => this.market.price(netuid));
      this.#record(scan, Math.round(performance.now() - t0));
      this.#retryAt = 0;
    } catch (e) {
      this.#retryAt = this.#now() + RETRY_MS;
      log.warn(`validator scan failed, retrying in ${RETRY_MS / MIN} min: ${errMsg(e)}`);
    }
  }

  #record(scan: ValidatorScan, ms: number): void {
    const previous = metaNumber(this.db.getMeta(META.validatorsScannedAt));
    // without a scan within the window, nobody can be told apart as new
    const baseline = previous === null || scan.ts - previous > this.#windowMs;
    const known = new Set(this.#payload.validators.map((v) => v.hotkey));
    this.db.transaction(() => {
      this.db.recordValidators(
        scan.validators.map((v) => ({ hotkey: v.hotkey, coldkey: v.coldkey, data: v })),
        scan.ts,
        scan.block,
        baseline,
      );
      this.db.setMeta(META.validatorsScannedAt, scan.ts);
      this.db.setMeta(META.validatorsBlock, scan.block);
    });
    this.db.pruneValidators(scan.ts - RETENTION_MS);
    this.#payload = this.#build();
    const added = baseline ? 0 : scan.validators.filter((v) => !known.has(v.hotkey)).length;
    const lost = this.#payload.validators.filter((v) => !v.active).length;
    log.info(
      `${scan.validators.length} validators on ${scan.subnetCount} subnets at block ${scan.block} (${ms} ms)` +
        (baseline ? '; tracking started' : `; ${added} new since the last scan, ${lost} without a permit now`),
    );
  }

  #build(): ValidatorsPayload {
    const scannedAt = metaNumber(this.db.getMeta(META.validatorsScannedAt));
    const block = metaNumber(this.db.getMeta(META.validatorsBlock));
    const stored = scannedAt === null ? [] : this.db.validatorsSeenSince(scannedAt - this.#windowMs);
    return buildValidatorsPayload(stored, scannedAt, block, { windowMs: this.#windowMs, scanEveryMs: this.#scanEveryMs });
  }
}
