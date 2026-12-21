import type { ApiPromise } from '@polkadot/api';
import { ROOT_NETUID, type AccountDetail, type SubnetDetail, type SubnetSummary } from '../../shared/types.js';
import { fetchAccount, fetchEmissionSplit, fetchOwnerStake, fetchValidators, type MarketPrices } from '../chain/accounts.js';
import type { ChainClient } from '../chain/client.js';
import type { Db } from '../db.js';
import { createLogger, errMsg } from '../log.js';
import type { MarketService } from '../services/market.js';
import { HttpError, notFound, unavailable } from './params.js';

const log = createLogger('details');

const DAY = 86_400_000;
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

export type DetailMarket = Pick<MarketService, 'getSummary' | 'getSnapshot' | 'ownerMap'> & MarketPrices;

/**
 * Subnet and account pages: market data plus chain reads (validators, owner stake,
 * emission split: cached 60 s; portfolios: 30 s) and index statistics.
 */
export class DetailService {
  readonly #subnets = new AsyncCache<string, ChainPart>(MAX_CACHED);
  readonly #accounts = new AsyncCache<string, AccountDetail>(MAX_CACHED);

  constructor(
    private readonly chain: Pick<ChainClient, 'ready' | 'api'>,
    private readonly market: DetailMarket,
    private readonly db: Pick<Db, 'ownerStats' | 'addressStats'>,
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
    const stats = netuid === ROOT_NETUID ? null : this.db.ownerStats(netuid, summary.ownerColdkey, Date.now() - 30 * DAY);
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
        base = await fetchAccount(api, address, this.market);
      } catch (e) {
        log.warn(`account ${address}: ${errMsg(e)}`);
        throw new HttpError(502, 'could not read the account from the chain; try again shortly');
      }
      const now = Date.now();
      const day = this.db.addressStats(address, now - DAY);
      const week = this.db.addressStats(address, now - 7 * DAY);
      const ownerOf = [...this.market.ownerMap()]
        .filter(([netuid, owner]) => netuid !== ROOT_NETUID && owner === address)
        .map(([netuid]) => netuid)
        .sort((a, b) => a - b);
      const value: AccountDetail = {
        ...base,
        ownerOf,
        activity: { buyTao24h: day.buyTao, sellTao24h: day.sellTao, buyTao7d: week.buyTao, sellTao7d: week.sellTao, lastSeen: week.lastSeen },
      };
      return { value, ttlMs: ACCOUNT_TTL_MS };
    });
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
