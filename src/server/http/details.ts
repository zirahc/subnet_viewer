import type { ApiPromise } from '@polkadot/api';
import { ROOT_NETUID, type AccountDetail, type SubnetDetail, type SubnetSummary } from '../../shared/types.js';
import { fetchAccount, fetchEmissionSplit, fetchOwnerStake, fetchValidators, type MarketPrices } from '../chain/accounts.js';
import type { ChainClient } from '../chain/client.js';
import { META, type Db } from '../db.js';
import { createLogger, errMsg } from '../log.js';
import { INDEX_GAPS_META, coveredSince, parseGaps, type IndexGap } from '../services/indexGaps.js';
import type { MarketService } from '../services/market.js';
import { createInflightLimits, type InflightLimits } from './inflight.js';
import { HttpError, notFound, unavailable } from './params.js';

const log = createLogger('details');

const DAY = 86_400_000;
const OWNER_WINDOW_MS = 30 * DAY;
/** The index start (meta, or a COUNT over the index) is re-read at most this often. */
const INDEX_STATE_TTL_MS = 10_000;
const SUBNET_TTL_MS = 60_000;
/** A subnet detail with a failed chain read is retried sooner. */
const SUBNET_RETRY_MS = 10_000;
const ACCOUNT_TTL_MS = 30_000;
const VALIDATOR_LIMIT = 64;
const MAX_CACHED = 500;

/** Results cached per key with a TTL chosen by the loader; concurrent misses share one load. Failures are not cached. */
class AsyncCache<K, V> {
  readonly #entries = new Map<K, { value: V; expires: number }>();
  readonly #pending = new Map<K, Promise<V>>();

  constructor(private readonly maxEntries: number) {}

  get(key: K, load: () => Promise<{ value: V; ttlMs: number }>): Promise<V> {
    const hit = this.#entries.get(key);
    if (hit && hit.expires > Date.now()) return Promise.resolve(hit.value);
    let pending = this.#pending.get(key);
    if (!pending) {
      pending = load()
        .then(({ value, ttlMs }) => {
          this.#entries.delete(key);
          this.#entries.set(key, { value, expires: Date.now() + ttlMs });
          this.#evict();
          return value;
        })
        .finally(() => this.#pending.delete(key));
      this.#pending.set(key, pending);
    }
    return pending;
  }

  #evict(): void {
    const now = Date.now();
    for (const [k, e] of this.#entries) if (e.expires <= now) this.#entries.delete(k);
    while (this.#entries.size > this.maxEntries) {
      const oldest = this.#entries.keys().next();
      if (oldest.done) break;
      this.#entries.delete(oldest.value);
    }
  }
}

type ChainPart = Pick<SubnetDetail, 'ownerStake' | 'validators' | 'neurons' | 'emissionSplit' | 'fetchedAt'>;

/** The part of [start, now] that index statistics can cover. */
export interface WindowCoverage {
  /** Statistics are summed from here (ms): the window start, or later when the index does not reach back that far. */
  coveredFrom: number;
  /** The whole window is covered. */
  complete: boolean;
  /** now - coveredFrom. */
  windowMs: number;
}

/**
 * Coverage of the window [start, now] by the transaction index: from the later of the
 * window start and the index start (meta indexFromTs, else the oldest retained row),
 * moved past any gap of skipped blocks inside the window. Without any index nothing
 * is covered (coveredFrom = now). `indexStart` undefined: unknown, the whole window
 * is assumed covered.
 */
export function windowCoverage(start: number, now: number, indexStart: number | null | undefined, gaps: readonly IndexGap[]): WindowCoverage {
  const from = indexStart === undefined ? start : (coveredSince(indexStart, gaps, start, now) ?? now);
  const coveredFrom = Math.min(now, Math.max(start, from));
  return { coveredFrom, complete: coveredFrom <= start, windowMs: now - coveredFrom };
}

/** What DetailService reads from the database; getMeta and txCoverage tell how far back the index reaches. */
export type DetailDb = Pick<Db, 'ownerStats' | 'addressStats'> & Partial<Pick<Db, 'getMeta' | 'txCoverage'>>;

export type DetailMarket = Pick<MarketService, 'getSummary' | 'getSnapshot' | 'ownerMap'> & MarketPrices;

/**
 * Subnet and account pages: market data plus chain reads (validators, owner stake,
 * emission split: cached 60 s; portfolios: 30 s) and index statistics. Chain reads of
 * pages that are not cached run under `limits` (2 at once per family; 503 when busy).
 */
export class DetailService {
  readonly #subnets = new AsyncCache<string, ChainPart>(MAX_CACHED);
  readonly #accounts = new AsyncCache<string, AccountDetail>(MAX_CACHED);
  #indexState: { at: number; start: number | null | undefined; gaps: IndexGap[] } | null = null;

  constructor(
    private readonly chain: Pick<ChainClient, 'ready' | 'api'>,
    private readonly market: DetailMarket,
    private readonly db: DetailDb,
    private readonly limits: Pick<InflightLimits, 'subnets' | 'accounts'> = createInflightLimits(),
  ) {}

  /** The summary of a listed subnet; 503 before the first market snapshot, 404 for an unknown netuid. */
  summary(netuid: number): SubnetSummary {
    const s = this.market.getSummary(netuid);
    if (s) return s;
    if (!this.market.getSnapshot()) throw unavailable('market data is still loading; try again in a minute');
    throw notFound(`subnet ${netuid} does not exist`);
  }

  async subnet(netuid: number): Promise<SubnetDetail> {
    const summary = this.summary(netuid);
    const chain = await this.#subnets.get(`${netuid}|${summary.ownerColdkey}|${summary.registeredAt}`, () => this.#loadSubnet(summary));
    const now = Date.now();
    // the sums cover only what the index holds (retention is often shorter than 30 days)
    const cov = this.#coverage(now - OWNER_WINDOW_MS, now);
    const stats = netuid === ROOT_NETUID ? null : this.db.ownerStats(netuid, summary.ownerColdkey, cov.coveredFrom);
    return {
      summary,
      ownerStake: chain.ownerStake,
      validators: chain.validators,
      neurons: chain.neurons,
      emissionSplit: chain.emissionSplit,
      ownerActivity: {
        sellTao30d: stats?.sellTao ?? 0,
        buyTao30d: stats?.buyTao ?? 0,
        transfersOut30d: stats?.transfersOut ?? 0,
        lastActionAt: stats?.lastActionAt ?? null,
        coveredFrom: cov.coveredFrom,
        complete: cov.complete,
        windowMs: cov.windowMs,
      },
      fetchedAt: chain.fetchedAt,
    };
  }

  async account(address: string): Promise<AccountDetail> {
    return this.#accounts.get(address, async () => {
      const api = this.#api();
      if (!api) throw unavailable('not connected to the chain; try again shortly');
      let base: Omit<AccountDetail, 'activity' | 'ownerOf'>;
      try {
        base = await this.limits.accounts.run(() => fetchAccount(api, address, this.market));
      } catch (e) {
        if (e instanceof HttpError) throw e; // busy
        log.warn(`account ${address}: ${errMsg(e)}`);
        throw new HttpError(502, 'could not read the account from the chain; try again shortly');
      }
      const now = Date.now();
      const cov24h = this.#coverage(now - DAY, now);
      const cov7d = this.#coverage(now - 7 * DAY, now);
      const day = this.db.addressStats(address, cov24h.coveredFrom);
      const week = this.db.addressStats(address, cov7d.coveredFrom);
      const ownerOf = [...this.market.ownerMap()]
        .filter(([netuid, owner]) => netuid !== ROOT_NETUID && owner === address)
        .map(([netuid]) => netuid)
        .sort((a, b) => a - b);
      const value: AccountDetail = {
        ...base,
        ownerOf,
        activity: {
          buyTao24h: day.buyTao,
          sellTao24h: day.sellTao,
          buyTao7d: week.buyTao,
          sellTao7d: week.sellTao,
          lastSeen: week.lastSeen,
          coveredFrom24h: cov24h.coveredFrom,
          coveredFrom7d: cov7d.coveredFrom,
          complete24h: cov24h.complete,
          complete7d: cov7d.complete,
        },
      };
      return { value, ttlMs: ACCOUNT_TTL_MS };
    });
  }

  #coverage(start: number, now: number): WindowCoverage {
    const s = this.#readIndexState(now);
    return windowCoverage(start, now, s.start, s.gaps);
  }

  /** Index start and gaps, cached briefly; start undefined when this database cannot tell. */
  #readIndexState(now: number): { start: number | null | undefined; gaps: IndexGap[] } {
    const cached = this.#indexState;
    if (cached && now - cached.at >= 0 && now - cached.at < INDEX_STATE_TTL_MS) return cached;
    let start: number | null | undefined;
    let gaps: IndexGap[] = [];
    try {
      const { getMeta, txCoverage } = this.db;
      if (getMeta) {
        const v = Number(getMeta.call(this.db, META.indexFromTs));
        start = Number.isFinite(v) && v > 0 ? v : null;
        gaps = parseGaps(getMeta.call(this.db, INDEX_GAPS_META));
      }
      if ((start === null || start === undefined) && txCoverage) start = txCoverage.call(this.db).oldestTs;
    } catch (e) {
      log.warn(`index coverage unavailable: ${errMsg(e)}`);
      start = undefined;
    }
    const state = { at: now, start, gaps };
    this.#indexState = state;
    return state;
  }

  #api(): ApiPromise | null {
    if (!this.chain.ready) return null;
    try {
      return this.chain.api;
    } catch {
      return null;
    }
  }

  async #loadSubnet(s: SubnetSummary): Promise<{ value: ChainPart; ttlMs: number }> {
    const api = this.#api();
    if (!api) return { value: { ownerStake: null, validators: [], neurons: null, emissionSplit: null, fetchedAt: Date.now() }, ttlMs: SUBNET_RETRY_MS };
    return this.limits.subnets.run(() => this.#readSubnet(api, s));
  }

  async #readSubnet(api: ApiPromise, s: SubnetSummary): Promise<{ value: ChainPart; ttlMs: number }> {
    const price = this.market.price(s.netuid) ?? s.price;
    const [stake, validators, split] = await Promise.allSettled([
      fetchOwnerStake(api, s.ownerColdkey, s.netuid, price),
      fetchValidators(api, s.netuid, VALIDATOR_LIMIT),
      fetchEmissionSplit(api, s.netuid),
    ]);
    let failed = false;
    const settled = <T>(r: PromiseSettledResult<T>, what: string, fallback: T): T => {
      if (r.status === 'fulfilled') return r.value;
      failed = true;
      log.warn(`SN${s.netuid} ${what}: ${errMsg(r.reason)}`);
      return fallback;
    };
    const v = settled(validators, 'validators', { validators: [], neurons: null });
    const value: ChainPart = {
      ownerStake: settled(stake, 'owner stake', null),
      validators: v.validators,
      neurons: v.neurons,
      emissionSplit: settled(split, 'emission split', null),
      fetchedAt: Date.now(),
    };
    return { value, ttlMs: failed ? SUBNET_RETRY_MS : SUBNET_TTL_MS };
  }
}
