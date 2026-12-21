/**
 * HolderService: who holds each subnet's alpha (chain/holders.ts), rescanned every
 * 30 minutes and kept in memory: the largest 1,000 holders per subnet, with the
 * holder count and the total. After a restart the first scan runs a minute after
 * the chain and the first market snapshot are up; until then the list is empty.
 */
import type { ApiPromise } from '@polkadot/api';
import type { HoldersPayload, SubnetHolder } from '../../shared/types.js';
import type { ChainClient } from '../chain/client.js';
import { HOLDERS_KEPT, protocolLabel, scanHolders, type HolderScan, type OwnerCache } from '../chain/holders.js';
import { createLogger, errMsg } from '../log.js';
import type { MarketService } from './market.js';

const log = createLogger('holders');

const MIN = 60_000;
export const HOLDER_SCAN_EVERY_MS = 30 * MIN;
const FIRST_DELAY_MS = MIN;
const RETRY_MS = 3 * MIN;
const TICK_MS = 15_000;
/** Hotkey owners change only with a coldkey swap: re-read them all once a day. */
const OWNER_CACHE_MS = 24 * 60 * MIN;
export const HOLDERS_DEFAULT_LIMIT = 100;

export type HolderScanner = (api: ApiPromise, owners: OwnerCache) => Promise<HolderScan>;

export interface HolderServiceOptions {
  scanEveryMs?: number;
  /** Wait after the chain and market are first ready. */
  firstDelayMs?: number;
  /** The chain read; default scanHolders. */
  scan?: HolderScanner;
  now?: () => number;
}

/** The served page of one subnet's holders (pure). */
export function holdersPayload(scan: HolderScan | null, netuid: number, limit: number, scanEveryMs: number): HoldersPayload {
  const s = scan?.subnets.get(netuid);
  const total = s?.total ?? 0;
  const holders: SubnetHolder[] = (s?.top ?? []).slice(0, Math.max(0, limit)).map((h) => ({
    coldkey: h.coldkey,
    name: scan?.names.get(h.coldkey) ?? null,
    protocol: protocolLabel(h.coldkey),
    alpha: h.alpha,
    share: total > 0 ? h.alpha / total : 0,
  }));
  return {
    netuid,
    scannedAt: scan?.ts ?? null,
    block: scan?.block ?? null,
    scanEveryMinutes: Math.round(scanEveryMs / MIN),
    holderCount: s?.count ?? 0,
    totalAlpha: total,
    holders,
    maxListed: HOLDERS_KEPT,
  };
}

export class HolderService {
  readonly #scanEveryMs: number;
  readonly #firstDelayMs: number;
  readonly #scan: HolderScanner;
  readonly #now: () => number;
  #latest: HolderScan | null = null;
  #lastAttempt: number | null = null;
  #readySince: number | null = null;
  #retryAt = 0;
  #owners: OwnerCache = new Map();
  #ownersAt = 0;
  #timer: ReturnType<typeof setInterval> | null = null;
  #running: Promise<void> | null = null;

  constructor(
    private readonly chain: Pick<ChainClient, 'ready' | 'api'>,
    private readonly market: Pick<MarketService, 'getSnapshot'>,
    opts: HolderServiceOptions = {},
  ) {
    this.#scanEveryMs = opts.scanEveryMs ?? HOLDER_SCAN_EVERY_MS;
    this.#firstDelayMs = opts.firstDelayMs ?? FIRST_DELAY_MS;
    this.#scan = opts.scan ?? scanHolders;
    this.#now = opts.now ?? Date.now;
  }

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

  /** One subnet's largest holders, at most `limit` (1 to HOLDERS_KEPT). */
  payload(netuid: number, limit = HOLDERS_DEFAULT_LIMIT): HoldersPayload {
    return holdersPayload(this.#latest, netuid, Math.min(HOLDERS_KEPT, Math.max(1, limit)), this.#scanEveryMs);
  }

  /** Called by the timer; exposed for tests. */
  tick(): void {
    this.#tick();
  }

  #tick(): void {
    if (this.#running) return;
    const now = this.#now();
    if (!this.chain.ready || this.market.getSnapshot() === null) {
      this.#readySince = null;
      return;
    }
    this.#readySince ??= now;
    if (this.#lastAttempt === null && now - this.#readySince < this.#firstDelayMs) return;
    if (now < this.#retryAt) return;
    if (this.#latest !== null && now - this.#latest.ts < this.#scanEveryMs) return;
    this.#running = this.scanNow().finally(() => {
      this.#running = null;
    });
  }

  /** One scan; a failure is logged and retried after 3 minutes, keeping the last list. Never throws. */
  async scanNow(): Promise<void> {
    const now = this.#now();
    this.#lastAttempt = now;
    if (now - this.#ownersAt > OWNER_CACHE_MS) {
      this.#owners = new Map();
      this.#ownersAt = now;
    }
    try {
      const t0 = performance.now();
      const scan = await this.#scan(this.chain.api, this.#owners);
      this.#latest = scan;
      this.#retryAt = 0;
      const secs = ((performance.now() - t0) / 1000).toFixed(1);
      log.info(`holders of ${scan.subnets.size} subnets (${scan.positions.toLocaleString('en-US')} positions) at block ${scan.block} (${secs} s)`);
    } catch (e) {
      this.#retryAt = this.#now() + RETRY_MS;
      log.warn(`holder scan failed, retrying in ${RETRY_MS / MIN} min: ${errMsg(e)}`);
    }
  }
}
