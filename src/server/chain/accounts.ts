import type { ApiPromise } from '@polkadot/api';
import type { BTreeMap, bool, Bytes, Compact, Option, Struct, u16, u64, u128, Vec } from '@polkadot/types';
import type { AccountId32 } from '@polkadot/types/interfaces';
import type { Codec } from '@polkadot/types/types';
import type { AccountDetail, AccountIdentity, StakePosition, SubnetDetail, SubnetExit, ValidatorInfo } from '../../shared/types.js';
import { ROOT_NETUID } from '../../shared/types.js';
import { createLogger, errMsg } from '../log.js';
import { bytesToStr, cleanChainText, rao, u64Parts } from './codec.js';
import { quoteOffline, type PoolState } from './quote.js';
import { fetchPrices } from './snapshot.js';

/**
 * Coldkey portfolios, identities, validators, emission split and owner stake
 * (docs/research/C_accounts.md, verified on finney spec 600). Codecs are decoded
 * into plain records at the boundary; the assembly below them is pure.
 */

const log = createLogger('accounts');

const IDENTITY_TTL_MS = 3_600_000;
const CACHE_MAX_ENTRIES = 10_000;
/** Positions below this many alpha (1,000 rao) are dust left by unstakes. */
const DUST_ALPHA = 1e-6;
const PER_U16 = 65_535;

/** Selective-metagraph field indexes (C_accounts.md §4.2): netuid, numUids, maxUids, hotkeys, coldkeys, identities, validatorPermit, dividends, totalStake. */
const VALIDATOR_FIELDS = [0, 30, 31, 52, 53, 54, 57, 61, 69];

// ---------------------------------------------------------------------------
// Codec shapes (subtensor runtime APIs; not in the polkadot.js augmentation)
// ---------------------------------------------------------------------------

interface StakeInfo extends Struct {
  readonly hotkey: AccountId32;
  readonly coldkey: AccountId32;
  readonly netuid: Compact<u16>;
  /** Alpha rao (TAO rao on root). */
  readonly stake: Compact<u64>;
}

interface StakeAvailability extends Struct {
  readonly total: Compact<u64>;
  readonly locked: Compact<u64>;
  readonly available: Compact<u64>;
}

type AvailabilityMap = BTreeMap<AccountId32, BTreeMap<u16, StakeAvailability>>;

interface LockState extends Struct {
  readonly lockedMass: u64;
}

interface ChainIdentityV2 extends Struct {
  readonly name: Bytes;
  readonly url: Bytes;
  readonly githubRepo: Bytes;
  readonly image: Bytes;
  readonly discord: Bytes;
  readonly description: Bytes;
}

interface AccountInfo extends Struct {
  readonly data: Struct & { readonly free: u128; readonly reserved: u128 };
}

interface SelectiveMetagraph extends Struct {
  readonly numUids: Option<Compact<u16>>;
  readonly maxUids: Option<Compact<u16>>;
  readonly hotkeys: Option<Vec<AccountId32>>;
  readonly coldkeys: Option<Vec<AccountId32>>;
  readonly identities: Option<Vec<Option<ChainIdentityV2>>>;
  readonly validatorPermit: Option<Vec<bool>>;
  readonly dividends: Option<Vec<Compact<u16>>>;
  readonly totalStake: Option<Vec<Compact<u64>>>;
}

interface EmissionWeights extends Struct {
  readonly burn: Compact<u64>;
  readonly recycle: Compact<u64>;
  readonly owner: Compact<u64>;
  readonly validator: Compact<u64>;
  readonly miner: Compact<u64>;
}

// ---------------------------------------------------------------------------
// Pure assembly (unit-tested)
// ---------------------------------------------------------------------------

/** One decoded StakeInfo row. */
export interface RawPosition {
  netuid: number;
  hotkey: string;
  alpha: number;
}

/** Lock mass per subnet (alpha) and, when known, the hotkey the lock points at. */
export interface SubnetLock {
  locked: number;
  hotkey: string | null;
}

/** getStakeAvailabilityForColdkeys of one coldkey on one subnet (alpha, summed over its hotkeys). */
export interface SubnetAvailability {
  total: number;
  locked: number;
  /** total - locked - miner collateral. */
  available: number;
}

export interface PositionInputs {
  positions: readonly RawPosition[];
  /** TAO per alpha; root is always 1. */
  price: (netuid: number) => number | null;
  pool: (netuid: number) => PoolState | null;
  locks: ReadonlyMap<number, SubnetLock>;
  /** Per-subnet availability; collateral is what it holds back besides the lock. Missing: no collateral. */
  availability?: ReadonlyMap<number, SubnetAvailability> | null;
  hotkeyNames: ReadonlyMap<string, string | null>;
}

export interface Portfolio {
  /** Largest first. */
  positions: StakePosition[];
  /** One per subnet held, largest first. */
  exits: SubnetExit[];
  /** Sum of the subnet exits (TAO); spot value of the sellable alpha where the pool is unknown. */
  exitTao: number;
  /** Some subnet had no pool to quote against. */
  exitApproximate: boolean;
}

const ROOT_POOL: PoolState = { netuid: ROOT_NETUID, taoIn: 0, alphaIn: 0, quoteWeight: 0.5, feeRate: 0 };

/**
 * Positions valued at spot, and what exiting them returns. Selling moves the pool
 * price, so every subnet is quoted once (offline, against the current pool) for all
 * the coldkey can sell there: its alpha less the lock and miner collateral (from the
 * availability). Positions get pro-rata shares of that sale by their sellable alpha.
 * A subnet's lock sits on the position whose hotkey holds it (else the largest one
 * there), capped at its alpha; collateral and any lock beyond the holder's alpha are
 * spread over the unlocked alpha.
 */
export function buildPortfolio(input: PositionInputs): Portfolio {
  const bySubnet = new Map<number, RawPosition[]>();
  for (const p of input.positions) {
    if (!(p.alpha >= DUST_ALPHA)) continue;
    const list = bySubnet.get(p.netuid);
    if (list) list.push(p);
    else bySubnet.set(p.netuid, [p]);
  }
  const positions: StakePosition[] = [];
  const exits: SubnetExit[] = [];
  let exitTao = 0;
  let exitApproximate = false;
  for (const [netuid, held] of bySubnet) {
    const isRoot = netuid === ROOT_NETUID;
    const price = isRoot ? 1 : (input.price(netuid) ?? 0);
    const pool = isRoot ? ROOT_POOL : input.pool(netuid);
    const alpha = held.reduce((sum, p) => sum + p.alpha, 0);
    const lock = input.locks.get(netuid);
    const locked = lock && lock.locked > 0 ? lock.locked : 0;
    const a = input.availability?.get(netuid);
    const collateral = a ? Math.max(0, a.total - a.locked - a.available) : 0;
    const sellable = Math.max(0, alpha - locked - collateral);
    const holder = locked > 0 ? (held.find((p) => p.hotkey === lock?.hotkey) ?? [...held].sort((x, y) => y.alpha - x.alpha)[0]) : undefined;
    const lockedOn = (p: RawPosition): number => (p === holder ? Math.min(locked, p.alpha) : 0);
    const unlocked = alpha - (holder ? lockedOn(holder) : 0);
    const exit = pool ? (sellable > 0 ? quoteOffline({ ...pool, netuid }, 'sell', sellable).amountOut : 0) : null;
    if (exit === null) exitApproximate = true;
    exitTao += exit ?? sellable * price;
    exits.push({ netuid, alpha, lockedAlpha: locked, collateralAlpha: collateral, sellableAlpha: sellable, valueTao: alpha * price, exitTao: exit });
    for (const p of held) {
      const share = unlocked > 0 ? (p.alpha - lockedOn(p)) / unlocked : 0;
      const sellableAlpha = sellable * share;
      positions.push({
        netuid,
        hotkey: p.hotkey,
        hotkeyName: input.hotkeyNames.get(p.hotkey) ?? null,
        alpha: p.alpha,
        valueTao: p.alpha * price,
        exitTao: exit === null ? null : exit * share,
        lockedAlpha: p === holder ? lockedOn(p) : null,
        sellableAlpha,
      });
    }
  }
  positions.sort((x, y) => y.valueTao - x.valueTao || x.netuid - y.netuid);
  exits.sort((x, y) => y.valueTao - x.valueTao || x.netuid - y.netuid);
  return { positions, exits, exitTao, exitApproximate };
}

/** The positions of `buildPortfolio`. */
export function buildPositions(input: PositionInputs): StakePosition[] {
  return buildPortfolio(input).positions;
}

export interface RawNeuron {
  uid: number;
  hotkey: string;
  coldkey: string;
  name: string | null;
  permit: boolean;
  /** Alpha (+ TAO-weighted root stake). */
  totalStake: number;
  /** PerU16 parts. */
  dividends: number | null;
}

/** Permit holders by stake, top `limit`; `take` comes later from the Delegates map. */
export function topValidators(neurons: readonly RawNeuron[], limit: number): ValidatorInfo[] {
  return neurons
    .filter((n) => n.permit)
    .sort((a, b) => b.totalStake - a.totalStake || a.uid - b.uid)
    .slice(0, Math.max(0, limit))
    .map((n) => ({
      uid: n.uid,
      hotkey: n.hotkey,
      coldkey: n.coldkey,
      name: n.name,
      stakeAlpha: n.totalStake,
      take: null,
      dividends: n.dividends === null ? null : n.dividends / PER_U16,
    }));
}

function cleanText(s: string): string | null {
  // identities are free-form bytes that anyone can set: see cleanChainText
  const t = cleanChainText(s, 1024);
  return t === '' ? null : t;
}

export function toAccountIdentity(fields: { name: string; url: string; githubRepo: string; discord: string; description: string; image: string }): AccountIdentity | null {
  const identity: AccountIdentity = {
    name: cleanText(fields.name),
    url: cleanText(fields.url),
    github: cleanText(fields.githubRepo),
    discord: cleanText(fields.discord),
    description: cleanText(fields.description),
    image: cleanText(fields.image),
  };
  return Object.values(identity).some((v) => v !== null) ? identity : null;
}

// ---------------------------------------------------------------------------
// Caches
// ---------------------------------------------------------------------------

/** Map with per-entry expiry and a size bound (oldest insertions evicted first). */
class TtlMap<K, V> {
  readonly #entries = new Map<K, { at: number; value: V }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
  ) {}

  get(key: K, now = Date.now()): { value: V } | undefined {
    const e = this.#entries.get(key);
    if (!e) return undefined;
    if (now - e.at >= this.ttlMs) {
      this.#entries.delete(key);
      return undefined;
    }
    return { value: e.value };
  }

  set(key: K, value: V, now = Date.now()): void {
    this.#entries.delete(key);
    this.#entries.set(key, { at: now, value });
    while (this.#entries.size > this.maxEntries) {
      const oldest = this.#entries.keys().next();
      if (oldest.done) break;
      this.#entries.delete(oldest.value);
    }
  }
}

const identityCache = new TtlMap<string, AccountIdentity | null>(IDENTITY_TTL_MS, CACHE_MAX_ENTRIES);
/** hotkey -> controlling coldkey (Owner map). */
const hotkeyOwnerCache = new TtlMap<string, string>(IDENTITY_TTL_MS, CACHE_MAX_ENTRIES);

// ---------------------------------------------------------------------------
// Chain reads
// ---------------------------------------------------------------------------

/** Elements of an Option<Vec<T>> selective-metagraph field (empty when not returned). */
function vec<T extends Codec>(opt: Option<Vec<T>>): T[] {
  return opt.isSome ? [...opt.unwrap()] : [];
}

/** Resolves `fallback` when an optional lookup fails, so one missing detail does not fail the whole read. */
function soft<T>(p: Promise<T>, fallback: T, what: string): Promise<T> {
  return p.catch((e: unknown) => {
    log.debug(`${what}: ${errMsg(e)}`);
    return fallback;
  });
}

function decodeIdentity(opt: Option<ChainIdentityV2>): AccountIdentity | null {
  if (!opt.isSome) return null;
  const id = opt.unwrap();
  return toAccountIdentity({
    name: bytesToStr(id.name),
    url: bytesToStr(id.url),
    githubRepo: bytesToStr(id.githubRepo),
    discord: bytesToStr(id.discord),
    description: bytesToStr(id.description),
    image: bytesToStr(id.image),
  });
}

/** Coldkey identities (IdentitiesV2), cached for an hour. Missing storage yields nulls. */
export async function fetchIdentities(api: ApiPromise, coldkeys: readonly string[]): Promise<Map<string, AccountIdentity | null>> {
  const out = new Map<string, AccountIdentity | null>();
  const missing: string[] = [];
  for (const ck of new Set(coldkeys)) {
    const hit = identityCache.get(ck);
    if (hit) out.set(ck, hit.value);
    else missing.push(ck);
  }
  const query = api.query.subtensorModule?.identitiesV2;
  if (missing.length === 0 || !query) {
    for (const ck of missing) out.set(ck, null);
    return out;
  }
  const values = await query.multi<Option<ChainIdentityV2>>(missing);
  missing.forEach((ck, i) => {
    const identity = decodeIdentity(values[i]);
    identityCache.set(ck, identity);
    out.set(ck, identity);
  });
  return out;
}

/** Display names of hotkeys: the identity name of each hotkey's controlling coldkey. */
async function fetchHotkeyNames(api: ApiPromise, hotkeys: readonly string[]): Promise<Map<string, string | null>> {
  const unique = [...new Set(hotkeys)];
  const controllers = new Map<string, string>();
  const unknown: string[] = [];
  for (const hk of unique) {
    const hit = hotkeyOwnerCache.get(hk);
    if (hit) controllers.set(hk, hit.value);
    else unknown.push(hk);
  }
  const ownerQuery = api.query.subtensorModule?.owner;
  if (unknown.length > 0 && ownerQuery) {
    const owners = await ownerQuery.multi<AccountId32>(unknown);
    unknown.forEach((hk, i) => {
      const ck = owners[i].toString();
      hotkeyOwnerCache.set(hk, ck);
      controllers.set(hk, ck);
    });
  }
  const identities = await fetchIdentities(api, [...controllers.values()]);
  return new Map(unique.map((hk) => {
    const ck = controllers.get(hk);
    return [hk, ck ? (identities.get(ck)?.name ?? null) : null];
  }));
}

/** Per-subnet stake availability of one coldkey (all subnets when `netuids` is null); null when the API is missing. */
async function fetchAvailability(api: ApiPromise, coldkey: string, netuids: number[] | null): Promise<Map<number, SubnetAvailability> | null> {
  const call = api.call.stakeInfoRuntimeApi?.getStakeAvailabilityForColdkeys;
  if (!call) return null;
  const result = await call<AvailabilityMap>([coldkey], netuids);
  const out = new Map<number, SubnetAvailability>();
  for (const [ck, perSubnet] of result) {
    if (ck.toString() !== coldkey) continue;
    for (const [netuid, s] of perSubnet) {
      out.set(netuid.toNumber(), { total: rao(s.total.toBigInt()), locked: rao(s.locked.toBigInt()), available: rao(s.available.toBigInt()) });
    }
  }
  return out;
}

/** netuid -> hotkey of this coldkey's lock (Lock(coldkey, netuid, hotkey); one lock per coldkey and subnet). */
async function fetchLockHotkeys(api: ApiPromise, coldkey: string): Promise<Map<number, string>> {
  const lock = api.query.subtensorModule?.lock;
  const out = new Map<number, string>();
  if (!lock) return out;
  const entries = await lock.entries<Option<LockState>, [AccountId32, u16, AccountId32]>(coldkey);
  for (const [key, value] of entries) {
    if (value.isSome && value.unwrap().lockedMass.toBigInt() > 0n) out.set(key.args[1].toNumber(), key.args[2].toString());
  }
  return out;
}

export interface MarketPrices {
  price(netuid: number): number | null;
  pool(netuid: number): PoolState | null;
}

/**
 * Balances and stake positions of `address`, valued with the market's spot prices
 * (read from the chain when the market has none yet), and their exit value (see
 * buildPortfolio). Locks and collateral come from getStakeAvailabilityForColdkeys,
 * which rolls decaying locks forward.
 */
export async function fetchAccount(api: ApiPromise, address: string, market: MarketPrices): Promise<Omit<AccountDetail, 'activity' | 'ownerOf'>> {
  const stakeInfo = api.call.stakeInfoRuntimeApi?.getStakeInfoForColdkey;
  if (!stakeInfo) throw new Error('runtime has no stakeInfoRuntimeApi.getStakeInfoForColdkey');
  const [account, infos, availability, identities] = await Promise.all([
    api.query.system.account<AccountInfo>(address),
    stakeInfo<Vec<StakeInfo>>(address),
    soft(fetchAvailability(api, address, null), null, `stake availability of ${address}`),
    soft(fetchIdentities(api, [address]), new Map<string, AccountIdentity | null>(), `identity of ${address}`),
  ]);
  const raw: RawPosition[] = infos.map((p) => ({ netuid: p.netuid.toNumber(), hotkey: p.hotkey.toString(), alpha: rao(p.stake.toBigInt()) }));

  const locks = new Map<number, SubnetLock>();
  for (const [netuid, a] of availability ?? []) if (a.locked > 0) locks.set(netuid, { locked: a.locked, hotkey: null });
  // the lock hotkey matters only where the coldkey holds several positions on a locked subnet
  const ambiguous = [...locks.keys()].some((n) => raw.filter((p) => p.netuid === n && p.alpha >= DUST_ALPHA).length > 1);
  const needPrices = raw.some((p) => p.netuid !== ROOT_NETUID && market.price(p.netuid) === null);
  const [lockHotkeys, hotkeyNames, chainPrices] = await Promise.all([
    ambiguous ? soft(fetchLockHotkeys(api, address), new Map<number, string>(), `locks of ${address}`) : new Map<number, string>(),
    soft(fetchHotkeyNames(api, raw.map((p) => p.hotkey)), new Map<string, string | null>(), 'hotkey names'),
    needPrices ? soft<Map<number, number> | null>(fetchPrices(api), null, 'spot prices') : null,
  ]);
  for (const [netuid, lock] of locks) lock.hotkey = lockHotkeys.get(netuid) ?? null;

  const { positions, exits, exitTao, exitApproximate } = buildPortfolio({
    positions: raw,
    price: (n) => market.price(n) ?? chainPrices?.get(n) ?? null,
    pool: (n) => market.pool(n),
    locks,
    availability,
    hotkeyNames,
  });
  const freeTao = rao(account.data.free.toBigInt());
  const reservedTao = rao(account.data.reserved.toBigInt());
  const stakedValueTao = positions.reduce((sum, p) => sum + p.valueTao, 0);
  return {
    address,
    identity: identities.get(address) ?? null,
    freeTao,
    reservedTao,
    stakedValueTao,
    totalValueTao: freeTao + reservedTao + stakedValueTao,
    positions,
    fetchedAt: Date.now(),
    exitTao,
    exits,
    exitApproximate,
  };
}

/** Top validators of a subnet by stake (one selective-metagraph call) plus UID counts. */
export async function fetchValidators(api: ApiPromise, netuid: number, limit: number): Promise<{ validators: ValidatorInfo[]; neurons: SubnetDetail['neurons'] }> {
  const call = api.call.subnetInfoRuntimeApi?.getSelectiveMetagraph;
  if (!call) return { validators: [], neurons: null };
  const opt = await call<Option<SelectiveMetagraph>>(netuid, VALIDATOR_FIELDS);
  if (opt.isNone) return { validators: [], neurons: null };
  const m = opt.unwrap();
  const hotkeys = vec(m.hotkeys);
  const coldkeys = vec(m.coldkeys);
  const identities = vec(m.identities);
  const permits = vec(m.validatorPermit);
  const dividends = vec(m.dividends);
  const stakes = vec(m.totalStake);
  const neurons: RawNeuron[] = hotkeys.map((hk, uid) => {
    const identity = identities[uid];
    return {
      uid,
      hotkey: hk.toString(),
      coldkey: coldkeys[uid]?.toString() ?? '',
      name: identity?.isSome ? cleanText(bytesToStr(identity.unwrap().name)) : null,
      permit: permits[uid]?.isTrue ?? false,
      totalStake: stakes[uid] ? rao(stakes[uid].toBigInt()) : 0,
      dividends: dividends[uid] ? dividends[uid].toNumber() : null,
    };
  });
  const validators = topValidators(neurons, limit);
  const delegates = api.query.subtensorModule?.delegates;
  if (validators.length > 0 && delegates) {
    // Delegates is a ValueQuery: a hotkey that never set a take reads the default (18%), which is what applies to it
    const takes = await delegates.multi<u16>(validators.map((v) => v.hotkey));
    validators.forEach((v, i) => {
      v.take = takes[i].toNumber() / PER_U16;
    });
  }
  const total = m.numUids.isSome ? m.numUids.unwrap().toNumber() : hotkeys.length;
  const validatorCount = neurons.filter((n) => n.permit).length;
  return {
    validators,
    neurons: {
      total,
      validators: validatorCount,
      miners: Math.max(0, total - validatorCount),
      maxUids: m.maxUids.isSome ? m.maxUids.unwrap().toNumber() : null,
    },
  };
}

/** Alpha emission split of a subnet (getSubnetEmissionWeightsV2, u64::MAX parts); null for root or an unknown subnet. */
export async function fetchEmissionSplit(api: ApiPromise, netuid: number): Promise<SubnetDetail['emissionSplit']> {
  if (netuid === ROOT_NETUID) return null;
  const C = api.call.subnetInfoRuntimeApi;
  const call = C?.getSubnetEmissionWeightsV2 ?? C?.getSubnetEmissionWeights;
  if (!call) return null;
  const opt = await call<Option<EmissionWeights>>(netuid);
  if (opt.isNone) return null;
  const w = opt.unwrap();
  return {
    owner: u64Parts(w.owner.toBigInt()),
    validator: u64Parts(w.validator.toBigInt()),
    miner: u64Parts(w.miner.toBigInt()),
    burn: u64Parts(w.burn.toBigInt()),
    recycle: u64Parts(w.recycle.toBigInt()),
  };
}

/** Alpha the owner coldkey holds on its own subnet (all hotkeys), valued at `price`; null for root. */
export async function fetchOwnerStake(api: ApiPromise, ownerColdkey: string, netuid: number, price: number): Promise<SubnetDetail['ownerStake']> {
  if (netuid === ROOT_NETUID) return null;
  const availability = await fetchAvailability(api, ownerColdkey, [netuid]);
  let alpha: number;
  if (availability) {
    alpha = availability.get(netuid)?.total ?? 0;
  } else {
    const stakeInfo = api.call.stakeInfoRuntimeApi?.getStakeInfoForColdkey;
    if (!stakeInfo) return null;
    const infos = await stakeInfo<Vec<StakeInfo>>(ownerColdkey);
    alpha = infos.filter((p) => p.netuid.toNumber() === netuid).reduce((sum, p) => sum + rao(p.stake.toBigInt()), 0);
  }
  return { alpha, valueTao: alpha * price };
}
