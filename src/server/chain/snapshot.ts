import type { ApiPromise } from '@polkadot/api';
import type { ApiDecoration, QueryableStorageEntry } from '@polkadot/api/types';
import type { bool, Bytes, Compact, i64, i128, Option, Struct, u8, u16, u32, u64, u128, Vec } from '@polkadot/types';
import type { AccountId32 } from '@polkadot/types/interfaces';
import type { Codec, INumber, ITuple } from '@polkadot/types/types';
import { BLOCKS_PER_DAY, ROOT_NETUID } from '../../shared/types.js';
import type { ImpactTable, SubnetIdentity, SubnetState } from '../../shared/types.js';
import { createLogger, errMsg } from '../log.js';
import { plainAt, type AtBlock } from './client.js';
import { RAO, bytesToStr, cleanChainText, i96f32, perquintill, rao, u64f64, u64Parts, vecCompactU8ToStr } from './codec.js';
import { quoteOffline, spotPrice, type PoolState } from './quote.js';

const log = createLogger('snapshot');

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

/** Emission-gate diagnostics of one subnet (getAllEmissionGateInfo). */
export interface SnapshotGate {
  /** SubnetMovingPrice as seen by the gate (TAO/alpha). */
  rawEmaPrice: number;
  /** Stage-1 output: EMA price after the maturity discount. */
  effectivePrice: number;
  /** effectivePrice / rawEmaPrice; null when the EMA price is 0. */
  maturityDiscount: number | null;
  /** Stage-2 Hill multiplier 0..1. */
  priceGateMult: number;
  /** 1-based rank by credited flow / sqrt(taoIn); 0 = unranked. */
  flowRank: number;
  unmaturedTao: number;
  initialFundingTao: number;
  /** effectivePrice / sum of effectivePrice over all gate rows. */
  stage1Share: number | null;
  /** stage1Share / gate bar theta; below 1 the Hill gate suppresses emission. */
  gateDistance: number | null;
}

/** Credited flow (getAllCreditedFlow), TAO. */
export interface SnapshotFlow {
  creditedFlowTao: number;
  decayingNetFlowTao: number;
  unmaturedTao: number;
  rank: number;
}

/** One subnet at one block: the A_market.md §7.3 reference row. Amounts in TAO / alpha, prices TAO per alpha. */
export interface SubnetSnapshotRow {
  // identity and state
  netuid: number;
  name: string;
  symbol: string;
  state: SubnetState | null;
  ownerColdkey: string;
  ownerHotkey: string;
  identity: SubnetIdentity | null;
  registeredAt: number;
  /** First emission block; null = start call not made (no emissions). */
  startedAt: number | null;
  ageDays: number;
  emissionEnabled: boolean;
  tempo: number;
  lastStep: number;
  blocksSinceLastStep: number;
  /** lastStep + tempo; null for root. */
  nextEpochBlock: number | null;
  // price
  price: number;
  priceUsd: number | null;
  /** Slow EMA (clamped at 1.0); drives the emission share. */
  emaPrice: number;
  /** 2-hour EMA of unclamped spot. */
  fastEmaPrice: number | null;
  // reserves and supply
  taoIn: number;
  alphaIn: number;
  alphaOut: number;
  alphaTotal: number;
  alphaStaked: number;
  protocolAlpha: number;
  /** Burned alpha, still counted inside alphaOut. */
  alphaBurned: number;
  /** Holder-owned alpha: alphaOut - protocolAlpha - alphaBurned (>= 0). */
  alphaCirculating: number;
  /** TAO weight of the Balancer pool (about 0.5). */
  quoteWeight: number;
  /** Swap fee numerator over 65535. */
  feeRate: number;
  feePct: number;
  // valuation, TAO (null for root, which is a 1:1 stake ledger)
  marketCap: number | null;
  marketCapUsd: number | null;
  outMarketCap: number | null;
  circMarketCap: number | null;
  fdv: number | null;
  poolTvlTao: number | null;
  exitLiquidityTao: number | null;
  /** Root only: total TAO staked on root. */
  rootStakeTao: number | null;
  // emissions (per block unless noted)
  /** Fraction of the block TAO emission (sums to about 1). */
  emissionShare: number;
  taoEmission: number;
  taoEmissionPerDay: number;
  /** tao_in_emission: liquidity added at the current price. */
  taoInjected: number;
  /** SubnetExcessTao: protocol chain buy. */
  chainBuyTao: number;
  chainBuyTaoPerDay: number;
  alphaEmission: number;
  alphaInjected: number;
  emittedAlphaValuePerDay: number;
  pendingAlphaEmission: number;
  /**
   * Share of the subnet's alpha emission burned or recycled instead of paid out, 0..1:
   * the burn and recycle slots of SubnetEmissionWeights plus the part of the miner slot
   * withheld last tempo (MinerBurned: incentive sent to the owner's own hotkeys).
   * null for root or when the runtime lacks the emission weights.
   */
  burnRate: number | null;
  /** Measured alpha staker yield, fraction per year. */
  stakerApr: number | null;
  /** null when not emission-eligible (root, not started) or the runtime lacks the API. */
  gate: SnapshotGate | null;
  flow: SnapshotFlow | null;
  // cumulative counters: diff two snapshots for window metrics
  /** SubnetTaoFlow (net user TAO in, never reset); null when the runtime lacks it. */
  cumNetUserFlowTao: number | null;
  /** subnet_volume (all swaps incl. protocol chain buys). */
  cumVolumeTao: number;
  /** Offline price impact (percent, signed) for 10/100/1000 TAO; null for root or an empty pool. */
  impactPct: ImpactTable | null;
}

export interface EmissionGateParams {
  priceGateEnabled: boolean;
  flowGateEnabled: boolean;
  maturityLambda: number;
  /** EmissionGateBar theta: stage-1 share of the bar-rank subnet. */
  gateBarTheta: number | null;
  gateExponent: number;
  barRank: number;
  flowDecayRateBlocks: number;
  flowMaturityRateBlocks: number;
}

export interface MarketSnapshot {
  block: number;
  hash: string;
  ts: number;
  specVersion: number;
  /** Latest oracle feed, USD per TAO. */
  taoUsd: number | null;
  /** Smoothed on-chain value (rises at most ~2%/h, drops at once). */
  taoUsdAccepted: number | null;
  taoUsdFedAt: number | null;
  /** TAO emitted per block (getBlockEmission; falls back to the sum of subnet emissions). */
  blockEmission: number;
  dailyEmission: number;
  totalIssuance: number;
  subnetCount: number;
  sumSpotPrices: number;
  sumEmaPrices: number;
  /** Sum of EMA prices > 1: root alpha is sold every block. */
  rootSellActive: boolean;
  emissionGate: EmissionGateParams | null;
  subnets: SubnetSnapshotRow[];
  /** Runtime APIs / storage items this runtime lacks or that failed to load; their fields are degraded. */
  missing: string[];
}

export interface LightSnapshotRow {
  netuid: number;
  price: number;
  taoIn: number;
  alphaIn: number;
  alphaOut: number;
  cumVolumeTao: number;
  cumNetUserFlowTao: number | null;
  registeredAt: number;
}

export interface LightSnapshot {
  block: number;
  hash: string;
  ts: number;
  specVersion: number;
  rows: LightSnapshotRow[];
}

export interface LendingInfo {
  /** synthetic_outstanding: alpha owed by open shorts. */
  shortInterestAlpha: number;
  borrowRateBps: number;
  stakerYieldBps: number;
}

// ---------------------------------------------------------------------------
// Codec shapes of the subtensor runtime (spec 600; older runtimes are a subset)
// ---------------------------------------------------------------------------

interface FixedBits extends Struct {
  readonly bits: INumber;
}

interface DynamicInfo extends Struct {
  readonly netuid: Compact<u16>;
  readonly ownerHotkey: AccountId32;
  readonly ownerColdkey: AccountId32;
  readonly subnetName: Vec<Compact<u8>>;
  readonly tokenSymbol: Vec<Compact<u8>>;
  readonly tempo: Compact<u16>;
  readonly lastStep: Compact<u64>;
  readonly blocksSinceLastStep: Compact<u64>;
  readonly alphaIn: Compact<u64>;
  readonly alphaOut: Compact<u64>;
  readonly taoIn: Compact<u64>;
  readonly alphaOutEmission: Compact<u64>;
  readonly alphaInEmission: Compact<u64>;
  readonly taoInEmission: Compact<u64>;
  readonly pendingAlphaEmission: Compact<u64>;
  readonly subnetVolume: Compact<u128>;
  readonly networkRegisteredAt: Compact<u64>;
  /** SubnetIdentityV3 (older runtimes: fewer fields); read by key. */
  readonly subnetIdentity: Option<Struct>;
  readonly movingPrice: FixedBits;
}

interface SubnetPrice extends Struct {
  readonly netuid: u16;
  readonly price: u64;
}

interface EmissionGateInfo extends Struct {
  readonly netuid: u16;
  readonly rawPrice: u128;
  readonly unmaturedU: u128;
  readonly initialFundingU: u128;
  readonly effectivePrice: u128;
  readonly priceGateMult: u128;
  readonly flowRank: u16;
  readonly flowGateMult: u128;
  readonly finalWeight: u128;
}

/** (netuid, N rao, U U64F64 rao bits, R I96F32 rao bits, rank) */
type CreditedFlowRow = ITuple<[u16, i128, u128, i128, u16]>;

interface FlowParams extends Struct {
  readonly priceGateEnabled: bool;
  readonly flowGateEnabled: bool;
  readonly priceMaturityLambda: u128;
  readonly decayRate: u64;
  readonly maturityRate: u64;
  readonly barRank: u16;
  readonly gateExponent: u128;
}

interface TaoUsdPrice extends Struct {
  readonly accepted: u64;
  readonly feed: u64;
  readonly fedAt: u64;
}

interface BalancerState extends Struct {
  readonly quote: INumber;
}

interface MarketView extends Struct {
  readonly syntheticOutstanding: u64;
  readonly stakerYieldBps: u32;
  readonly baseRateBps: u32;
}

type ChainView = Pick<ApiDecoration<'promise'>, 'call' | 'query'>;
type StorageEntry = QueryableStorageEntry<'promise'> | undefined;

// ---------------------------------------------------------------------------
// Degradation helpers
// ---------------------------------------------------------------------------

const WARN_INTERVAL_MS = 10 * 60_000;
const lastWarnAt = new Map<string, number>();

function warnThrottled(key: string, msg: string): void {
  const now = Date.now();
  if (now - (lastWarnAt.get(key) ?? 0) < WARN_INTERVAL_MS) return;
  lastWarnAt.set(key, now);
  log.warn(msg);
}

/**
 * Loads an item the runtime may lack. `load` is undefined when the runtime does not
 * have the API or storage item (older spec): null, recorded in `missing`. A call that
 * fails is not a missing item: its error propagates.
 */
export async function optional<T>(name: string, load: (() => Promise<T>) | undefined, missing: string[]): Promise<T | null> {
  if (!load) {
    missing.push(name);
    return null;
  }
  return load();
}

/**
 * `optional` for the live snapshot, which must not fail because of one item: a failing
 * call resolves to null as well, recorded in `missing` and `failed` (the snapshot then
 * keeps the previous snapshot's values of that item).
 */
export async function tolerant<T>(name: string, load: (() => Promise<T>) | undefined, missing: string[], failed: Set<string>): Promise<T | null> {
  try {
    return await optional(name, load, missing);
  } catch (e) {
    missing.push(name);
    failed.add(name);
    warnThrottled(name, `${name} failed to load, keeping its previous values: ${errMsg(e)}`);
    return null;
  }
}

function isOption<V extends Codec>(v: V | Option<V>): v is Option<V> {
  return typeof (v as Option<V>).isSome === 'boolean' && typeof (v as Option<V>).unwrap === 'function';
}

function unwrapOpt<V extends Codec>(v: V | Option<V>): V | null {
  if (!isOption(v)) return v;
  return v.isSome ? v.unwrap() : null;
}

/** Loader of a storage map keyed by netuid -> Map (Option values unwrapped, None dropped); undefined when the runtime lacks it. */
function mapLoader<V extends Codec>(entry: StorageEntry): (() => Promise<Map<number, V>>) | undefined {
  return (
    entry &&
    (async () => {
      const map = new Map<number, V>();
      for (const [key, value] of await entry.entries<V | Option<V>, [u16]>()) {
        const v = unwrapOpt(value);
        if (v !== null) map.set(key.args[0].toNumber(), v);
      }
      return map;
    })
  );
}

/**
 * The value of an item, or for an item that failed to load (`failed`) the previous
 * snapshot's value when there is one; else `fallback` (the item is absent or empty).
 */
export function carried<T>(value: T | undefined, failed: boolean, previous: T | undefined, fallback: T): T {
  if (value !== undefined) return value;
  return failed && previous !== undefined ? previous : fallback;
}

const big = (v: INumber): bigint => v.toBigInt();
const num = (v: INumber): number => Number(v.toBigInt());

const SUBNET_STATES = new Set<SubnetState>(['Registered', 'Started', 'PendingDissolution', 'Dissolving']);

function toState(v: Codec | undefined): SubnetState | null {
  const s = v?.toString() as SubnetState | undefined;
  return s && SUBNET_STATES.has(s) ? s : null;
}

const IDENTITY_KEYS = [
  'subnetName',
  'githubRepo',
  'subnetContact',
  'subnetUrl',
  'discord',
  'description',
  'logoUrl',
  'additional',
] as const satisfies ReadonlyArray<keyof SubnetIdentity>;

function toIdentity(opt: Option<Struct>): SubnetIdentity | null {
  if (!opt.isSome) return null;
  const s = opt.unwrap();
  const identity = {} as SubnetIdentity;
  for (const k of IDENTITY_KEYS) {
    const v = s.get(k) as Bytes | undefined;
    identity[k] = v ? cleanChainText(bytesToStr(v), k === 'description' || k === 'additional' ? 1024 : 256) : '';
  }
  return identity;
}

function impactTable(pool: PoolState, price: number): ImpactTable | null {
  if (pool.netuid === ROOT_NETUID || !(price > 0) || spotPrice(pool) === 0) return null;
  const buy = (tao: number) => quoteOffline(pool, 'buy', tao).impactPct;
  const sell = (tao: number) => quoteOffline(pool, 'sell', tao / price).impactPct;
  return { buy10: buy(10), buy100: buy(100), buy1000: buy(1000), sell10: sell(10), sell100: sell(100), sell1000: sell(1000) };
}

/** Spot from reserves when the price API is unavailable: root is 1, an empty pool 0. */
function reservePrice(netuid: number, taoIn: number, alphaIn: number, quoteWeight: number): number {
  return netuid === ROOT_NETUID ? 1 : spotPrice({ taoIn, alphaIn, quoteWeight });
}

/**
 * Share of alpha emission burned or recycled: the burn and recycle slots of
 * `[burn, recycle, owner, validator, miner]` (u64::MAX parts) plus the miner slot
 * times MinerBurned (U96F32, 0..1). null without an emission-weights row.
 */
export function burnRateOf(weights: readonly INumber[] | undefined, minerBurned: { readonly bits: INumber } | undefined): number | null {
  if (!weights || weights.length < 5) return null;
  const [burn, recycle, , , miner] = weights.map((w) => u64Parts(w.toBigInt()));
  const withheld = minerBurned ? Math.min(1, Math.max(0, i96f32(big(minerBurned.bits)))) : 0;
  return Math.min(1, burn! + recycle! + miner! * withheld);
}

const DEFAULT_FEE_RATE = 33;

// ---------------------------------------------------------------------------
// Full snapshot
// ---------------------------------------------------------------------------

export interface SnapshotOptions {
  /** `api.at` with known runtime versions (ChainClient.at); default: plain api.at. */
  at?: AtBlock;
  /** Height of the block when the caller knows it (saves the header read). */
  blockNumber?: number;
  /**
   * The previous snapshot: items that fail to load keep its values (per subnet, when
   * the netuid still holds the same subnet) instead of degrading to 0 or null.
   */
  previous?: MarketSnapshot | null;
}

/**
 * One consistent snapshot of every subnet at `blockHash` (default: finalized head).
 * Port of a_snapshot.mjs: about 25 reads in parallel, ~0.5 s. Only the header,
 * timestamp and getAllDynamicInfo are required. Every other item degrades to
 * null/0 when the runtime lacks it; when it fails to load, its values are carried
 * over from `opts.previous` (null/0 without one). Both are listed in `missing`.
 */
export async function takeSnapshot(api: ApiPromise, blockHash?: string, opts: SnapshotOptions = {}): Promise<MarketSnapshot> {
  const hash = blockHash ?? (await api.rpc.chain.getFinalizedHead()).toHex();
  const knownNumber = blockHash === undefined ? undefined : opts.blockNumber;
  const at = await (opts.at ?? plainAt)(api, hash, knownNumber);
  const missing: string[] = [];
  const failed = new Set<string>();
  const opt = <T>(name: string, load: (() => Promise<T>) | undefined): Promise<T | null> => tolerant(name, load, missing, failed);
  const previous = opts.previous ?? null;
  const prevRows = new Map((previous?.subnets ?? []).map((r) => [r.netuid, r]));
  /** A snapshot-level item: its value, else the previous snapshot's when it failed, else `fallback`. */
  const top = <T>(value: T | undefined, item: string, prev: T | undefined, fallback: T): T =>
    carried(value, previous !== null && failed.has(item), prev, fallback);
  const S = at.query.subtensorModule;
  const C = at.call.subnetInfoRuntimeApi;
  const W = at.call.swapRuntimeApi;
  const swapQ = at.query.swap;
  const dynamicInfo = C?.getAllDynamicInfo;
  if (!dynamicInfo) throw new Error(`runtime at ${hash} has no subnetInfoRuntimeApi.getAllDynamicInfo`);

  const [
    header,
    now,
    dyn,
    prices,
    gates,
    credited,
    blockEmission,
    flowParams,
    gateBar,
    usdOpt,
    totalIssuance,
    defaultFeeRate,
    balancer,
    feeRates,
    excess,
    taoFlow,
    yieldEma,
    fastPrice,
    states,
    emEnabled,
    firstEm,
    staked,
    protocolAlpha,
    burned,
    emissionWeights,
    minerBurned,
  ] = await Promise.all([
    knownNumber === undefined ? api.rpc.chain.getHeader(hash) : null,
    at.query.timestamp.now<u64>(),
    dynamicInfo<Vec<Option<DynamicInfo>>>(),
    opt('currentAlphaPriceAll', W?.currentAlphaPriceAll && (() => W.currentAlphaPriceAll<Vec<SubnetPrice>>())),
    opt('getAllEmissionGateInfo', C.getAllEmissionGateInfo && (() => C.getAllEmissionGateInfo<Vec<EmissionGateInfo>>())),
    opt('getAllCreditedFlow', C.getAllCreditedFlow && (() => C.getAllCreditedFlow<Vec<CreditedFlowRow>>())),
    opt('getBlockEmission', C.getBlockEmission && (() => C.getBlockEmission<u64>())),
    opt('getFlowParams', C.getFlowParams && (() => C.getFlowParams<FlowParams>())),
    opt('emissionGateBar', S?.emissionGateBar && (() => S.emissionGateBar<FixedBits>())),
    opt('taoUsdPrice', S?.taoUsdPrice && (() => S.taoUsdPrice<Option<TaoUsdPrice>>())),
    opt('totalIssuance', S?.totalIssuance && (() => S.totalIssuance<u64>())),
    // FeeRate is a ValueQuery with default 33; an unused key (65535) reads the default
    opt(
      'defaultFeeRate',
      swapQ?.defaultFeeRateStore
        ? () => swapQ.defaultFeeRateStore<u16>()
        : swapQ?.feeRate && (() => swapQ.feeRate<u16>(65_535)),
    ),
    opt('swapBalancer', mapLoader<BalancerState>(swapQ?.swapBalancer)),
    opt('feeRate', mapLoader<u16>(swapQ?.feeRate)),
    opt('subnetExcessTao', mapLoader<u64>(S?.subnetExcessTao)),
    opt('subnetTaoFlow', mapLoader<i64>(S?.subnetTaoFlow)),
    opt('subnetStakerYieldEma', mapLoader<u64>(S?.subnetStakerYieldEma)),
    opt('subnetFastMovingPrice', mapLoader<FixedBits>(S?.subnetFastMovingPrice)),
    opt('subnetState', mapLoader<Codec>(S?.subnetState)),
    opt('subnetEmissionEnabled', mapLoader<bool>(S?.subnetEmissionEnabled)),
    opt('firstEmissionBlockNumber', mapLoader<u64>(S?.firstEmissionBlockNumber)),
    opt('totalAlphaStaked', mapLoader<u64>(S?.totalAlphaStaked)),
    opt('subnetProtocolAlpha', mapLoader<u64>(S?.subnetProtocolAlpha)),
    opt('alphaBurned', mapLoader<u64>(at.query.alphaAssets?.alphaBurned)),
    opt('subnetEmissionWeights', mapLoader<Vec<u64>>(S?.subnetEmissionWeights)),
    opt('minerBurned', mapLoader<FixedBits>(S?.minerBurned)),
  ]);

  const block = knownNumber ?? header!.number.toNumber();
  const usd = usdOpt ? unwrapOpt(usdOpt) : null;
  const usdFailed = previous !== null && failed.has('taoUsdPrice');
  const taoUsd = usd ? rao(usd.feed.toBigInt()) : usdFailed ? previous.taoUsd : null;
  const taoUsdAccepted = usd ? rao(usd.accepted.toBigInt()) : usdFailed ? previous.taoUsdAccepted : null;
  const taoUsdFedAt = usd ? Number(usd.fedAt.toBigInt()) : usdFailed ? previous.taoUsdFedAt : null;
  const priceMap = prices ? new Map(prices.map((p) => [p.netuid.toNumber(), rao(p.price.toBigInt())])) : null;
  const gateMap = new Map((gates ?? []).map((g) => [g.netuid.toNumber(), g]));
  const flowMap = new Map(
    (credited ?? []).map(([n, N, U, R, rank]) => [n.toNumber(), { N: N.toBigInt(), U: U.toBigInt(), R: R.toBigInt(), rank: rank.toNumber() }]),
  );
  const fallbackFeeRate = defaultFeeRate?.toNumber() ?? DEFAULT_FEE_RATE;
  const gateBarTheta = top(gateBar ? u64f64(big(gateBar.bits)) : undefined, 'emissionGateBar', previous?.emissionGate?.gateBarTheta ?? undefined, null);
  // shares of subnets the failed gate call did not cover come from the previous snapshot
  const gatesCarried = previous !== null && failed.has('getAllEmissionGateInfo');
  let sumEffective = 0;
  for (const g of gateMap.values()) sumEffective += u64f64(g.effectivePrice.toBigInt());
  // either read failing carries the previous burn rate rather than mixing old and new parts
  const burnFailed = failed.has('subnetEmissionWeights') || failed.has('minerBurned');

  const subnets: SubnetSnapshotRow[] = [];
  let sumSpot = 0;
  let sumGateEma = 0;
  let sumRowEma = 0;
  let sumTaoEmission = 0;
  for (const o of dyn) {
    if (o.isNone) continue;
    const d = o.unwrap();
    const netuid = d.netuid.toNumber(); // key by this, never by vector index
    const isRoot = netuid === ROOT_NETUID;
    const registeredAt = num(d.networkRegisteredAt);
    // the previous row of the same subnet (a netuid registered again since holds another subnet)
    const prevRow = prevRows.get(netuid);
    const p = prevRow?.registeredAt === registeredAt ? prevRow : undefined;
    /** A per-subnet value: read, else the previous row's when `item` failed, else `fallback`. */
    const keep = <T>(value: T | undefined, item: string, prev: T | undefined, fallback: T): T =>
      carried(value, p !== undefined && failed.has(item), prev, fallback);
    const taoIn = rao(d.taoIn.toBigInt());
    const alphaIn = rao(d.alphaIn.toBigInt());
    const alphaOut = rao(d.alphaOut.toBigInt());
    const bal = balancer?.get(netuid);
    const quoteWeight = keep(bal && perquintill(bal.quote.toBigInt()), 'swapBalancer', p?.quoteWeight, 0.5);
    const feeRate = keep(feeRates?.get(netuid)?.toNumber(), 'feeRate', p?.feeRate, keep(undefined, 'defaultFeeRate', p?.feeRate, fallbackFeeRate));
    const price = priceMap?.get(netuid) ?? reservePrice(netuid, taoIn, alphaIn, quoteWeight);
    const g = gateMap.get(netuid);
    const f = flowMap.get(netuid);
    const taoInjected = rao(d.taoInEmission.toBigInt());
    const exc = excess?.get(netuid);
    const chainBuy = keep(exc && rao(exc.toBigInt()), 'subnetExcessTao', p?.chainBuyTao, 0);
    const taoEmission = taoInjected + chainBuy;
    const lastStep = num(d.lastStep);
    const tempo = d.tempo.toNumber();
    const alphaStakedC = staked?.get(netuid);
    const protocolC = protocolAlpha?.get(netuid);
    const burnedC = burned?.get(netuid);
    const alphaStaked = keep(alphaStakedC && rao(alphaStakedC.toBigInt()), 'totalAlphaStaked', p?.alphaStaked, 0);
    const protAlpha = keep(protocolC && rao(protocolC.toBigInt()), 'subnetProtocolAlpha', p?.protocolAlpha, 0);
    const alphaBurned = keep(burnedC && rao(burnedC.toBigInt()), 'alphaBurned', p?.alphaBurned, 0);
    const alphaCirculating = Math.max(0, alphaOut - protAlpha - alphaBurned);
    const marketCap = price * (alphaIn + alphaOut);
    const alphaEmission = rao(d.alphaOutEmission.toBigInt());
    const firstEmission = firstEm?.get(netuid);
    const fast = fastPrice?.get(netuid);
    const yieldC = yieldEma?.get(netuid);
    const flowC = taoFlow?.get(netuid);
    const enabled = emEnabled?.get(netuid);
    const emaPrice = i96f32(big(d.movingPrice.bits));
    const pool: PoolState = { netuid, taoIn, alphaIn, quoteWeight, feeRate };

    let gate: SnapshotGate | null = keep(undefined, 'getAllEmissionGateInfo', p?.gate, null);
    if (g) {
      const rawEmaPrice = u64f64(g.rawPrice.toBigInt());
      const effectivePrice = u64f64(g.effectivePrice.toBigInt());
      const stage1Share = sumEffective > 0 ? effectivePrice / sumEffective : null;
      gate = {
        rawEmaPrice,
        effectivePrice,
        maturityDiscount: rawEmaPrice > 0 ? effectivePrice / rawEmaPrice : null,
        priceGateMult: u64f64(g.priceGateMult.toBigInt()),
        flowRank: g.flowRank.toNumber(),
        unmaturedTao: u64f64(g.unmaturedU.toBigInt()) / RAO,
        initialFundingTao: u64f64(g.initialFundingU.toBigInt()) / RAO,
        stage1Share,
        gateDistance: stage1Share !== null && gateBarTheta ? stage1Share / gateBarTheta : null,
      };
      sumGateEma += rawEmaPrice;
    }

    subnets.push({
      netuid,
      name: cleanChainText(vecCompactU8ToStr(d.subnetName), 64),
      symbol: cleanChainText(vecCompactU8ToStr(d.tokenSymbol), 16),
      state: keep(states ? toState(states.get(netuid)) : undefined, 'subnetState', p?.state, null),
      ownerColdkey: d.ownerColdkey.toString(),
      ownerHotkey: d.ownerHotkey.toString(),
      identity: toIdentity(d.subnetIdentity),
      registeredAt,
      startedAt: keep(firstEmission && Number(firstEmission.toBigInt()), 'firstEmissionBlockNumber', p?.startedAt, null),
      ageDays: (block - registeredAt) / BLOCKS_PER_DAY,
      emissionEnabled: keep(enabled?.isTrue, 'subnetEmissionEnabled', p?.emissionEnabled, true),
      tempo,
      lastStep,
      blocksSinceLastStep: num(d.blocksSinceLastStep),
      nextEpochBlock: isRoot ? null : lastStep + tempo,
      price,
      priceUsd: taoUsd !== null ? price * taoUsd : null,
      emaPrice,
      fastEmaPrice: keep(fast && u64f64(big(fast.bits)), 'subnetFastMovingPrice', p?.fastEmaPrice, null),
      taoIn,
      alphaIn,
      alphaOut,
      alphaTotal: alphaIn + alphaOut,
      alphaStaked,
      protocolAlpha: protAlpha,
      alphaBurned,
      alphaCirculating,
      quoteWeight,
      feeRate,
      feePct: (feeRate / 65_535) * 100,
      marketCap: isRoot ? null : marketCap,
      marketCapUsd: isRoot || taoUsd === null ? null : marketCap * taoUsd,
      outMarketCap: isRoot ? null : price * alphaOut,
      circMarketCap: isRoot ? null : price * alphaCirculating,
      fdv: isRoot ? null : price * 21_000_000,
      poolTvlTao: isRoot ? null : taoIn + alphaIn * price,
      exitLiquidityTao: isRoot || alphaIn + alphaOut === 0 ? null : (taoIn * alphaOut) / (alphaIn + alphaOut),
      rootStakeTao: isRoot ? taoIn : null,
      // provisional when the gate API is missing; normalised below
      emissionShare: keep(g && u64f64(g.finalWeight.toBigInt()), 'getAllEmissionGateInfo', p?.emissionShare, 0),
      taoEmission,
      taoEmissionPerDay: taoEmission * BLOCKS_PER_DAY,
      taoInjected,
      chainBuyTao: chainBuy,
      chainBuyTaoPerDay: chainBuy * BLOCKS_PER_DAY,
      alphaEmission,
      alphaInjected: rao(d.alphaInEmission.toBigInt()),
      emittedAlphaValuePerDay: alphaEmission * BLOCKS_PER_DAY * price,
      pendingAlphaEmission: rao(d.pendingAlphaEmission.toBigInt()),
      burnRate: isRoot
        ? null
        : carried(
            burnFailed || !emissionWeights ? undefined : burnRateOf(emissionWeights.get(netuid), minerBurned?.get(netuid)),
            p !== undefined && burnFailed,
            p?.burnRate,
            null,
          ),
      stakerApr: keep(yieldC && Number(yieldC.toBigInt()) / 1e9 / 1e4, 'subnetStakerYieldEma', p?.stakerApr, null),
      gate,
      flow: keep(
        f && { creditedFlowTao: i96f32(f.R) / RAO, decayingNetFlowTao: rao(f.N), unmaturedTao: u64f64(f.U) / RAO, rank: f.rank },
        'getAllCreditedFlow',
        p?.flow,
        null,
      ),
      cumNetUserFlowTao: keep(taoFlow ? (flowC ? rao(flowC.toBigInt()) : 0) : undefined, 'subnetTaoFlow', p?.cumNetUserFlowTao, null),
      cumVolumeTao: rao(d.subnetVolume.toBigInt()),
      impactPct: impactTable(pool, price),
    });
    if (!isRoot) {
      sumSpot += price;
      sumRowEma += emaPrice;
    }
    sumTaoEmission += taoEmission;
  }

  const blockEm = top(blockEmission ? rao(blockEmission.toBigInt()) : undefined, 'getBlockEmission', previous?.blockEmission, sumTaoEmission);
  if (!gates && !gatesCarried && sumTaoEmission > 0) {
    // older runtimes: derive shares from the per-block emission actually paid
    for (const row of subnets) row.emissionShare = row.taoEmission / sumTaoEmission;
  }
  const sumEmaPrices = gates ? sumGateEma : sumRowEma;

  return {
    block,
    hash,
    ts: Number(now.toBigInt()),
    specVersion: at.runtimeVersion.specVersion.toNumber(),
    taoUsd,
    taoUsdAccepted,
    taoUsdFedAt,
    blockEmission: blockEm,
    dailyEmission: blockEm * BLOCKS_PER_DAY,
    totalIssuance: top(totalIssuance ? rao(totalIssuance.toBigInt()) : undefined, 'totalIssuance', previous?.totalIssuance, 0),
    subnetCount: subnets.length,
    sumSpotPrices: sumSpot,
    sumEmaPrices,
    rootSellActive: sumEmaPrices > 1,
    emissionGate: top(
      flowParams
        ? {
            priceGateEnabled: flowParams.priceGateEnabled.isTrue,
            flowGateEnabled: flowParams.flowGateEnabled.isTrue,
            maturityLambda: u64f64(flowParams.priceMaturityLambda.toBigInt()),
            gateBarTheta,
            gateExponent: u64f64(flowParams.gateExponent.toBigInt()),
            barRank: flowParams.barRank.toNumber(),
            flowDecayRateBlocks: Number(flowParams.decayRate.toBigInt()),
            flowMaturityRateBlocks: Number(flowParams.maturityRate.toBigInt()),
          }
        : undefined,
      'getFlowParams',
      previous?.emissionGate ?? undefined,
      null,
    ),
    subnets,
    missing,
  };
}

// ---------------------------------------------------------------------------
// Light snapshot (history bootstrap at old blocks, possibly older runtimes)
// ---------------------------------------------------------------------------

/**
 * Prices, reserves and cumulative counters at `blockHash`: getAllDynamicInfo,
 * currentAlphaPriceAll (falls back to tao_in/alpha_in when the runtime lacks it)
 * and SubnetTaoFlow (null when the runtime lacks it). A read that fails rejects the
 * whole sample, so the caller retries it rather than storing a hole.
 */
export async function takeLightSnapshot(
  api: ApiPromise,
  blockHash: string,
  opts: Pick<SnapshotOptions, 'at' | 'blockNumber'> = {},
): Promise<LightSnapshot> {
  const at = await (opts.at ?? plainAt)(api, blockHash, opts.blockNumber);
  const dynamicInfo = at.call.subnetInfoRuntimeApi?.getAllDynamicInfo;
  if (!dynamicInfo) throw new Error(`runtime at ${blockHash} has no subnetInfoRuntimeApi.getAllDynamicInfo`);
  const W = at.call.swapRuntimeApi;
  const missing: string[] = [];
  const [header, now, dyn, prices, taoFlow] = await Promise.all([
    opts.blockNumber === undefined ? api.rpc.chain.getHeader(blockHash) : null,
    at.query.timestamp.now<u64>(),
    dynamicInfo<Vec<Option<DynamicInfo>>>(),
    optional('currentAlphaPriceAll', W?.currentAlphaPriceAll && (() => W.currentAlphaPriceAll<Vec<SubnetPrice>>()), missing),
    optional('subnetTaoFlow', mapLoader<i64>(at.query.subtensorModule?.subnetTaoFlow), missing),
  ]);
  const priceMap = prices ? new Map(prices.map((p) => [p.netuid.toNumber(), rao(p.price.toBigInt())])) : null;
  const rows: LightSnapshotRow[] = [];
  for (const o of dyn) {
    if (o.isNone) continue;
    const d = o.unwrap();
    const netuid = d.netuid.toNumber();
    const taoIn = rao(d.taoIn.toBigInt());
    const alphaIn = rao(d.alphaIn.toBigInt());
    const flowC = taoFlow?.get(netuid);
    rows.push({
      netuid,
      price: priceMap?.get(netuid) ?? reservePrice(netuid, taoIn, alphaIn, 0.5),
      taoIn,
      alphaIn,
      alphaOut: rao(d.alphaOut.toBigInt()),
      cumVolumeTao: rao(d.subnetVolume.toBigInt()),
      cumNetUserFlowTao: taoFlow ? (flowC ? rao(flowC.toBigInt()) : 0) : null,
      registeredAt: num(d.networkRegisteredAt),
    });
  }
  return {
    block: opts.blockNumber ?? header!.number.toNumber(),
    hash: blockHash,
    ts: Number(now.toBigInt()),
    specVersion: at.runtimeVersion.specVersion.toNumber(),
    rows,
  };
}

// ---------------------------------------------------------------------------
// Smaller reads
// ---------------------------------------------------------------------------

async function viewAt(api: ApiPromise, blockHash: string | undefined, opts: Pick<SnapshotOptions, 'at' | 'blockNumber'>): Promise<ChainView> {
  return blockHash ? (opts.at ?? plainAt)(api, blockHash, opts.blockNumber) : api;
}

/**
 * Spot prices (TAO per alpha) of every subnet at `blockHash` (default: best block).
 * Falls back to tao_in/alpha_in from dynamic info when the price API is missing.
 */
export async function fetchPrices(
  api: ApiPromise,
  blockHash?: string,
  opts: Pick<SnapshotOptions, 'at' | 'blockNumber'> = {},
): Promise<Map<number, number>> {
  const at = await viewAt(api, blockHash, opts);
  const all = at.call.swapRuntimeApi?.currentAlphaPriceAll;
  if (all) {
    const prices = await all<Vec<SubnetPrice>>();
    return new Map(prices.map((p) => [p.netuid.toNumber(), rao(p.price.toBigInt())]));
  }
  const dynamicInfo = at.call.subnetInfoRuntimeApi?.getAllDynamicInfo;
  if (!dynamicInfo) throw new Error('runtime has neither currentAlphaPriceAll nor getAllDynamicInfo');
  const out = new Map<number, number>();
  for (const o of await dynamicInfo<Vec<Option<DynamicInfo>>>()) {
    if (o.isNone) continue;
    const d = o.unwrap();
    const netuid = d.netuid.toNumber();
    out.set(netuid, reservePrice(netuid, rao(d.taoIn.toBigInt()), rao(d.alphaIn.toBigInt()), 0.5));
  }
  return out;
}

/**
 * Lending market per subnet via `lendingRuntimeApi.marketV2` (V1 `market` on
 * older runtimes), one call at a time. Subnets without a market (None) or whose
 * call fails are left out; a runtime without the lending API yields an empty map.
 */
export async function fetchLending(api: ApiPromise, netuids: readonly number[]): Promise<Map<number, LendingInfo>> {
  const out = new Map<number, LendingInfo>();
  const lending = api.call.lendingRuntimeApi;
  const market = lending?.marketV2 ?? lending?.market;
  if (!market) return out;
  for (const netuid of netuids) {
    try {
      const view = unwrapOpt(await market<Option<MarketView>>(netuid));
      if (!view) continue;
      out.set(netuid, {
        shortInterestAlpha: rao(view.syntheticOutstanding.toBigInt()),
        borrowRateBps: view.baseRateBps.toNumber(),
        stakerYieldBps: view.stakerYieldBps.toNumber(),
      });
    } catch (e) {
      warnThrottled('lending', `lending market read failed (SN${netuid}): ${errMsg(e)}`);
    }
  }
  return out;
}

/** Current subnet registration (lock) cost in TAO; null when unavailable. */
export async function fetchRegistrationCost(api: ApiPromise): Promise<number | null> {
  const cost = api.call.subnetRegistrationRuntimeApi?.getNetworkRegistrationCost;
  if (!cost) return null;
  try {
    return rao((await cost<u64>()).toBigInt());
  } catch (e) {
    warnThrottled('registrationCost', `registration cost unavailable: ${errMsg(e)}`);
    return null;
  }
}
