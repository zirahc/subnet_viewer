/**
 * API contract shared by the server and the web app.
 *
 * Conventions
 * - Amounts are JS numbers in whole TAO or whole alpha (chain rao / 1e9).
 * - Prices are TAO per alpha. USD values use NetworkInfo.taoUsd.
 * - Fractions are 0..1 (0.05 = 5%) unless a field name ends in "Pct" (then 5 = 5%).
 * - Times are milliseconds since the Unix epoch; blocks are block numbers.
 * - netuid 0 is root: a 1:1 TAO stake ledger, not a trading pool (price 1, no market cap).
 *
 * This file must stay dependency-free (types and constants only) so both
 * tsconfigs can include it.
 */

export const BLOCK_TIME_MS = 12_000;
export const BLOCKS_PER_HOUR = 300;
export const BLOCKS_PER_DAY = 7_200;
export const ALPHA_MAX_SUPPLY = 21_000_000;
export const ROOT_NETUID = 0;

// ---------------------------------------------------------------------------
// Subnets
// ---------------------------------------------------------------------------

export type SubnetState = 'Registered' | 'Started' | 'PendingDissolution' | 'Dissolving';

export interface SubnetIdentity {
  subnetName: string;
  githubRepo: string;
  subnetContact: string;
  subnetUrl: string;
  discord: string;
  description: string;
  logoUrl: string;
  additional: string;
}

/** Emission-gate diagnostics (from getAllEmissionGateInfo). null when not emission-eligible. */
export interface SubnetGate {
  /** Slow EMA price after the maturity discount (TAO/alpha). */
  effectivePrice: number;
  /** effectivePrice / rawEmaPrice (1 = no recent unmatured buys). */
  maturityDiscount: number | null;
  /** Hill price-gate multiplier 0..1 (below ~0.5 = outside the top ~48). */
  priceGateMult: number;
  /** Rank by credited flow / sqrt(taoIn); 0 = unranked. Informational while the flow gate is off. */
  flowRank: number;
  /** Unmatured recent buy mass, TAO. */
  unmaturedTao: number;
  /** Stage-1 share divided by the gate bar theta; < 1 means the gate suppresses emission. */
  gateDistance: number | null;
}

/** Credited flow (getAllCreditedFlow). */
export interface SubnetFlowInfo {
  /** R = N - U, TAO. */
  creditedFlowTao: number;
  /** N: decaying net traded TAO (60-day time constant), TAO. */
  decayingNetFlowTao: number;
  /** U: unmatured mass, TAO. */
  unmaturedTao: number;
  rank: number;
}

/** Price impact (percent, signed: buys positive, sells negative) for a trade of N TAO. */
export interface ImpactTable {
  buy10: number;
  buy100: number;
  buy1000: number;
  sell10: number;
  sell100: number;
  sell1000: number;
}

export type WindowKey = '1h' | '24h' | '7d';

/**
 * Activity over a trailing window.
 * Chain-counter fields (priceChange, volumeTao, netFlowTao) come from snapshot
 * differences and are available as soon as price history exists.
 * Index fields (buyTao..sells) come from indexed events; `indexedFrom` says
 * since when the index covers this window (null = fully covered).
 */
export interface WindowStats {
  /** Fractional price change over the window, null when no history. */
  priceChange: number | null;
  high: number | null;
  low: number | null;
  /** All pool swaps in TAO, both directions, including protocol chain buys (cumulative counter diff). */
  volumeTao: number | null;
  /** Net user TAO flow into the pool (stakes in minus unstakes out; SubnetTaoFlow diff). */
  netFlowTao: number | null;
  /** From the index: user pool buys / sells in TAO (all buy-side / sell-side kinds). */
  buyTao: number | null;
  sellTao: number | null;
  buys: number | null;
  sells: number | null;
  /** Largest single pool trade in TAO in the window (index). */
  largestTradeTao: number | null;
  /** ms timestamp the index coverage starts at, when the window is only partly indexed. */
  indexedFrom: number | null;
}

/** Everything the dashboard needs for one subnet. Server-computed, refreshed each market snapshot. */
export interface SubnetSummary {
  netuid: number;
  name: string;
  symbol: string;
  state: SubnetState | null;
  ownerColdkey: string;
  ownerHotkey: string;
  identity: SubnetIdentity | null;
  registeredAt: number;
  /** First emission block; null = start call not made yet (no emissions). */
  startedAt: number | null;
  ageDays: number;
  emissionEnabled: boolean;
  tempo: number;
  nextEpochBlock: number | null;

  /** Spot price, TAO per alpha (swapRuntimeApi.currentAlphaPriceAll). */
  price: number;
  priceUsd: number | null;
  /** Slow EMA price (drives emission share). */
  emaPrice: number;
  /** Fast 2-hour EMA price. */
  fastEmaPrice: number | null;

  /** Pool reserves and supply (alpha units unless noted). */
  taoIn: number;
  alphaIn: number;
  alphaOut: number;
  alphaStaked: number;
  protocolAlpha: number;
  alphaBurned: number;
  /** Holder-owned alpha: alphaOut - protocolAlpha - alphaBurned. */
  alphaCirculating: number;
  /** Swap fee in percent (0.0503 = 0.05%). */
  feePct: number;

  /** price * (alphaIn + alphaOut), TAO (btcli convention). null for root. */
  marketCap: number | null;
  /** price * alphaCirculating, TAO: value owned by holders. null for root. */
  circMarketCap: number | null;
  /** price * 21M, TAO. null for root. */
  fdv: number | null;
  /** taoIn + alphaIn * price, TAO. */
  poolTvlTao: number | null;
  /** Max TAO obtainable by selling all alphaOut. */
  exitLiquidityTao: number | null;
  /** Root only: total TAO staked on root. */
  rootStakeTao: number | null;

  /** Fraction of the network's TAO emission (sums to 1 across subnets). */
  emissionShare: number;
  taoEmissionPerDay: number;
  /** Protocol "chain buy" TAO per day (constant buy pressure). */
  chainBuyTaoPerDay: number;
  /** TAO value of alpha emitted per day (potential sell overhang). */
  emittedAlphaValuePerDay: number;
  /**
   * Share of the subnet's alpha emission burned or recycled instead of paid out
   * (burn and recycle slots plus the miner emission withheld by the owner), 0..1.
   * null for root or when unknown.
   */
  burnRate: number | null;
  /** Measured alpha staking APR, fraction per year. */
  stakerApr: number | null;
  gate: SubnetGate | null;
  flow: SubnetFlowInfo | null;
  impact: ImpactTable | null;

  /** Lending market (refreshed every ~300 blocks); null when unknown. */
  shortInterestAlpha: number | null;
  borrowRateBps: number | null;

  windows: Record<WindowKey, WindowStats>;
  /** Hourly closing prices for the last 24h, oldest first (<= 25 points). */
  spark24h: number[];
  /** Last indexed pool trade time, ms. */
  lastTradeAt: number | null;
  /** Block of the snapshot these values come from. */
  updatedBlock: number;
}

/** Extra detail for the subnet page. */
export interface SubnetDetail {
  summary: SubnetSummary;
  /** Owner's stake on this subnet (alpha held by the owner coldkey across hotkeys). */
  ownerStake: { alpha: number; valueTao: number } | null;
  /** Top validators by stake on this subnet. */
  validators: ValidatorInfo[];
  neurons: { total: number; validators: number; miners: number; maxUids: number | null } | null;
  /** Emission split of alpha emission (fractions). */
  emissionSplit: { owner: number; validator: number; miner: number; burn: number; recycle: number } | null;
  /** Owner activity on this subnet in the last 30 days (from the index). */
  ownerActivity: {
    sellTao30d: number;
    buyTao30d: number;
    transfersOut30d: number;
    lastActionAt: number | null;
    /**
     * Start of the period the sums cover (ms): the window start, or later when the index
     * (its retention, start or a gap) does not reach back that far.
     */
    coveredFrom?: number;
    /** The sums cover the whole 30 days. */
    complete?: boolean;
    /** Length of the covered period (ms): now - coveredFrom. */
    windowMs?: number;
  };
  fetchedAt: number;
}

export interface ValidatorInfo {
  uid: number;
  hotkey: string;
  coldkey: string;
  name: string | null;
  /** Total stake weight in alpha (alpha + TAO-weighted root stake as reported by the metagraph). */
  stakeAlpha: number;
  /** Validator take, fraction. */
  take: number | null;
  /** Dividends share, fraction. */
  dividends: number | null;
}

// ---------------------------------------------------------------------------
// Validators (every permit holder on the network, from periodic chain scans)
// ---------------------------------------------------------------------------

/** A validator's permit on one subnet. */
export interface ValidatorSubnet {
  netuid: number;
  uid: number;
  /** Alpha staked to the hotkey itself on this subnet (TAO on root). */
  stake: number;
  /**
   * Stake weight from the metagraph, alpha: own and inherited alpha plus TAO-weighted
   * root stake. A child hotkey validates with weight inherited from its parents.
   */
  stakeWeight: number;
  /** Parent hotkeys it inherits stake weight from on this subnet. */
  parents: number;
  /** Share of the subnet's validator dividends, 0..1. */
  dividends: number;
  /** Block this UID was registered at. */
  registeredBlock: number;
}

export interface ValidatorEntry {
  hotkey: string;
  /** Owner coldkey of the hotkey. */
  coldkey: string;
  /** Identity name of the owner coldkey; null when none is set. */
  name: string | null;
  /** Delegate take, 0..1. */
  take: number | null;
  /** TAO staked to the hotkey itself on root. */
  rootStakeTao: number;
  /** rootStakeTao plus its own alpha on its permitted subnets valued at spot, TAO (inherited stake not counted). */
  stakeTao: number;
  /** Subnets where it holds a validator permit (root included), by netuid. */
  subnets: ValidatorSubnet[];
  /** Holds a permit in the latest scan; false: held one within the window, values as of lastSeenAt. */
  active: boolean;
  /** When it became a validator as far as the scans tell (ms); null when it already was one when tracking began. */
  firstSeenAt: number | null;
  /** Latest scan that saw it with a permit (ms). */
  lastSeenAt: number;
}

export interface ValidatorsPayload {
  /** Latest successful scan (ms) and its block; null before the first scan. */
  scannedAt: number | null;
  block: number | null;
  /** Validators that held a permit within this many hours of the latest scan are listed. */
  windowHours: number;
  /** The chain is scanned this often. */
  scanEveryMinutes: number;
  /** Validators are sorted by stakeTao, largest first. */
  validators: ValidatorEntry[];
}

/** A coldkey holding stake on a subnet, summed over every hotkey it stakes to. */
export interface SubnetHolder {
  coldkey: string;
  /** On-chain identity name of the coldkey; null without one. */
  name: string | null;
  /** Protocol account label (burn, lending, limit orders, crowdloan, subnet pool…); null for a person's wallet. */
  protocol: string | null;
  /** Staked alpha (TAO on root). */
  alpha: number;
  /** Share of all stake on the subnet, 0..1. */
  share: number;
}

/** GET /api/subnets/:netuid/holders: largest holders from the latest holder scan. */
export interface HoldersPayload {
  netuid: number;
  /** Latest successful scan (ms) and its block; null before the first scan. */
  scannedAt: number | null;
  block: number | null;
  /** The chain is scanned this often. */
  scanEveryMinutes: number;
  /** Coldkeys with stake on the subnet. */
  holderCount: number;
  /** Stake of all holders (alpha; TAO on root). */
  totalAlpha: number;
  /** Largest first; at most the requested limit. */
  holders: SubnetHolder[];
  /** The most holders the server keeps per subnet (the largest `limit` worth asking for). */
  maxListed: number;
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

export interface NetworkInfo {
  block: number;
  ts: number;
  /** USD per TAO from the on-chain oracle feed (falls back to CoinGecko if the chain has none). */
  taoUsd: number | null;
  taoUsdSource: 'chain' | 'coingecko' | null;
  /** TAO emitted per block (network). */
  blockEmission: number;
  dailyEmission: number;
  totalIssuance: number;
  subnetCount: number;
  /** Sum of slow EMA prices; > 1 means root alpha is sold each block. */
  sumEmaPrices: number;
  rootSellActive: boolean;
  /** Emission gate bar theta (stage-1 share of the bar-rank subnet). */
  gateBarTheta: number | null;
  barRank: number | null;
  /** Current subnet registration cost, TAO. */
  registrationCostTao: number | null;
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

/**
 * Record kinds (one chain action can produce two rows: a cross-subnet move/swap/
 * transfer is a sell leg on the origin subnet (leg 0) and a buy leg on the
 * destination (leg 1)).
 */
export type TxKind =
  | 'buy'
  | 'sell'
  | 'root_stake'
  | 'root_unstake'
  | 'fee_sell'
  | 'move'
  | 'swap'
  | 'transfer'
  | 'buy_burn'
  | 'burn'
  | 'recycle'
  | 'basket_swap'
  | 'gamma_mint'
  | 'short_open'
  | 'short_close'
  | 'long_open'
  | 'long_close'
  | 'limit_order'
  | 'tao_transfer';

/** Direction of this row on its own subnet's pool. neutral = no pool swap (bookkeeping, burns, transfers). */
export type TxSide = 'buy' | 'sell' | 'neutral';

export interface TxRecord {
  /** `${block}-${eventIndex}-${leg}`: unique and stable. */
  id: string;
  block: number;
  ts: number;
  extIndex: number | null;
  extHash: string | null;
  eventIndex: number;
  leg: number;
  kind: TxKind;
  side: TxSide;
  /** Subnet this row belongs to (null for tao_transfer). */
  netuid: number | null;
  /** For move/swap/transfer/basket_swap: both ends. */
  originNetuid: number | null;
  destNetuid: number | null;
  /** Acting coldkey (from the event, never the signer). */
  coldkey: string | null;
  /** Receiving coldkey for transfers. */
  destColdkey: string | null;
  hotkey: string | null;
  destHotkey: string | null;
  /** TAO amount of this row (always >= 0). For buys: gross TAO paid incl. fee. For sells: TAO received. */
  tao: number;
  alpha: number | null;
  fee: number | null;
  feeUnit: 'tao' | 'alpha' | null;
  /** Effective execution price, TAO per alpha (null if not a priced trade). */
  price: number | null;
  /** tao / pool taoIn at the time, fraction (pool-size-relative trade size). */
  poolPct: number | null;
  /** Leaf call that produced it, e.g. "subtensorModule.addStakeLimit". */
  call: string | null;
  signer: string | null;
  /** Submitted through the MEV shield (encrypted mempool). */
  shielded: boolean;
  success: boolean;
  /** 'limitOrder' when executed by a limit-order relayer. */
  via: string | null;
  orderType: string | null;
  /** coldkey (or destColdkey for incoming transfers) is the owner coldkey of `netuid`. */
  isOwner: boolean;
  /** false while the block is not finalized yet (fast feed); final rows replace them. */
  final: boolean;
}

export interface TxQuery {
  netuid?: number;
  /** Matches coldkey OR destColdkey. */
  address?: string;
  /** Comma-separated kinds. */
  kinds?: TxKind[];
  side?: TxSide;
  minTao?: number;
  /** Share of the pool, as a fraction (0.01 = 1%). Given with minTao, a row matches either. */
  minPoolPct?: number;
  ownerOnly?: boolean;
  /** Return rows strictly older than this id's (block, eventIndex, leg). */
  before?: string;
  limit?: number;
}

export interface TxPage {
  txs: TxRecord[];
  /** Pass as `before` to get the next page; null at the end. */
  next: string | null;
}

// ---------------------------------------------------------------------------
// Market history
// ---------------------------------------------------------------------------

export type Timeframe = '5m' | '1h' | '4h' | '1d';

export interface Candle {
  /** Bucket start, ms. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** Pool volume in TAO in the bucket (chain counter diff), null if unknown. */
  volTao: number | null;
  /** Net user flow in TAO in the bucket (chain counter diff), null if unknown. */
  netFlowTao: number | null;
  /** Indexed user buys / sells in TAO. */
  buyTao: number;
  sellTao: number;
  /** Pool TAO at bucket close. */
  taoIn: number | null;
  /** Market cap (btcli convention) at bucket close, TAO. */
  marketCap: number | null;
}

export interface CompareSeries {
  netuid: number;
  name: string;
  /** Indexed to 100 at the first point. */
  points: Array<{ t: number; v: number }>;
}

export interface Quote {
  netuid: number;
  side: 'buy' | 'sell';
  /** TAO for buys, alpha for sells. */
  amountIn: number;
  /** Alpha for buys, TAO for sells. */
  amountOut: number;
  /** Swap fee, in the input unit. */
  fee: number;
  spot: number;
  /** TAO per alpha actually paid / received. */
  effPrice: number;
  /** Signed percent vs spot. */
  impactPct: number;
  /** Spot price right after the trade. */
  priceAfter: number;
  source: 'chain' | 'offline';
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

export interface StakePosition {
  netuid: number;
  hotkey: string;
  hotkeyName: string | null;
  alpha: number;
  /** alpha * spot price (TAO); root: alpha == TAO. */
  valueTao: number;
  /**
   * What selling the position's sellable alpha would return now, after slippage and fee
   * (TAO): its pro-rata share of one sale of everything sellable on the subnet, so the
   * positions of a subnet add up to its exit (AccountDetail.exits).
   */
  exitTao: number | null;
  /** Locked alpha (cannot be unstaked), if any. */
  lockedAlpha: number | null;
  /**
   * The position's share of the subnet's sellable alpha (its alpha less locked and
   * collateral alpha, pro rata); exitTao prices this amount.
   */
  sellableAlpha?: number | null;
}

/**
 * Exit value of everything a wallet holds on one subnet. Selling moves the price, so
 * a subnet is quoted once for its total sellable alpha; positions get pro-rata shares.
 */
export interface SubnetExit {
  netuid: number;
  /** Alpha over all positions on the subnet. */
  alpha: number;
  lockedAlpha: number;
  /** Alpha that is neither locked nor sellable (e.g. lending collateral). */
  collateralAlpha: number;
  sellableAlpha: number;
  /** Spot value of `alpha` (TAO). */
  valueTao: number;
  /** One sale of `sellableAlpha` after slippage and fee (TAO); null when the pool is unknown. */
  exitTao: number | null;
}

export interface AccountIdentity {
  name: string | null;
  url: string | null;
  github: string | null;
  discord: string | null;
  description: string | null;
  image: string | null;
}

export interface AccountDetail {
  address: string;
  identity: AccountIdentity | null;
  freeTao: number;
  reservedTao: number;
  /** Sum of position values (TAO). */
  stakedValueTao: number;
  totalValueTao: number;
  positions: StakePosition[];
  /** Subnets whose owner coldkey is this address. */
  ownerOf: number[];
  /** Index stats for this address over 24h / 7d. */
  activity: {
    buyTao24h: number;
    sellTao24h: number;
    buyTao7d: number;
    sellTao7d: number;
    lastSeen: number | null;
    /** Start of the period the 24h sums cover (ms; later than now - 24h when the index does not reach back that far). */
    coveredFrom24h?: number;
    /** Same for the 7d sums. */
    coveredFrom7d?: number;
    /** The 24h sums cover the whole 24 hours. */
    complete24h?: boolean;
    /** The 7d sums cover the whole 7 days. */
    complete7d?: boolean;
  };
  fetchedAt: number;
  /**
   * What selling every position would return now (TAO): the sum of `exits`, each subnet
   * quoted once. Lower than the sum of separately quoted positions on a shared subnet.
   */
  exitTao?: number;
  /** Exit per subnet held (staked subnets only). */
  exits?: SubnetExit[];
  /** exitTao uses spot value for subnets whose pool is unknown. */
  exitApproximate?: boolean;
}

// ---------------------------------------------------------------------------
// User configuration (single-user app, persisted server-side)
// ---------------------------------------------------------------------------

export interface WatchItem {
  netuid: number;
  note: string;
  /** Per-subnet large-trade threshold override (TAO); null = global setting. */
  largeTxTao: number | null;
}

export interface TrackedWallet {
  address: string;
  label: string;
  /** Send alerts for this wallet's activity. */
  notify: boolean;
}

export interface PriceLevelRule {
  id: string;
  netuid: number;
  direction: 'above' | 'below';
  /** TAO per alpha. */
  price: number;
  /** Disable after it fires once. */
  once: boolean;
  enabled: boolean;
}

export type AlertScope = 'watchlist' | 'all';

export interface AlertSettings {
  /** Large pool trades. A trade qualifies if tao >= minTao OR poolPct >= minPoolPct. */
  largeTx: { enabled: boolean; scope: AlertScope; minTao: number; minPoolPct: number; push: boolean };
  /** UI "whale" highlight threshold, TAO. */
  whaleTao: number;
  /** Subnet owner coldkey activity on their own subnet. */
  owner: { enabled: boolean; scope: AlertScope; minTao: number; sellsOnly: boolean; push: boolean };
  /** Tracked wallets activity (wallets with notify=true). */
  wallets: { enabled: boolean; minTao: number; push: boolean };
  /** Price moves of at least `pct` percent within `window`. */
  priceMove: { enabled: boolean; scope: AlertScope; pct: number; window: '1h' | '24h'; push: boolean };
  /** Pool TAO liquidity drop of at least `pct` percent within 1h. */
  liquidity: { enabled: boolean; scope: AlertScope; pct: number; push: boolean };
  /** Emission gate: subnet falls below / rises above the gate bar (gateDistance crosses 1). */
  emissionGate: { enabled: boolean; scope: AlertScope; push: boolean };
  priceLevels: PriceLevelRule[];
  /** New subnet registrations, owner changes, dissolutions. */
  network: { enabled: boolean; push: boolean };
}

/** Longest note, in characters (code points). */
export const NOTE_MAX_CHARS = 1_000;

/**
 * A note the user saved: on a subnet (dashboard card and subnet page), or a
 * general one that belongs to no subnet (the notes panel, open on every page).
 */
export interface SubnetNote {
  /** 1-64 of A-Z a-z 0-9 _ -, made by the browser; unique within the config. */
  id: string;
  /** The subnet the note is about; null for a general note. */
  netuid: number | null;
  /** 1 to NOTE_MAX_CHARS characters; line breaks are kept. */
  text: string;
  createdAt: number;
  /** Equal to createdAt until the note is edited. */
  updatedAt: number;
}

export interface AppConfig {
  version: 1;
  watchlist: WatchItem[];
  wallets: TrackedWallet[];
  alerts: AlertSettings;
  /**
   * Notes on subnets and general notes, oldest first. The server always returns the list; configs
   * saved before notes existed (backups, a guest's browser copy) have none. A PUT
   * without it keeps the stored notes.
   */
  notes?: SubnetNote[];
  updatedAt: number;
}

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------

export type AlertKind =
  | 'large_tx'
  | 'owner'
  | 'wallet'
  | 'price_move'
  | 'price_level'
  | 'liquidity'
  | 'emission_gate'
  | 'network'
  | 'system';

export type AlertSeverity = 'info' | 'warning' | 'critical';

export interface AlertRecord {
  id: number;
  ts: number;
  block: number | null;
  kind: AlertKind;
  severity: AlertSeverity;
  netuid: number | null;
  address: string | null;
  title: string;
  body: string;
  /** Related transaction id, if any. */
  txId: string | null;
  read: boolean;
}

// ---------------------------------------------------------------------------
// Status, bootstrap and live stream
// ---------------------------------------------------------------------------

/** A range of finalized blocks missing from the transaction index. */
export interface IndexGapInfo {
  from: number;
  to: number;
  /** Time of the last indexed block before the gap (ms); null when unknown. */
  fromTs: number | null;
  /** Time of the first indexed block after the gap (ms); null until one is indexed. */
  toTs: number | null;
  /** Background retries so far. */
  attempts: number;
  /** ms timestamp of the next retry. */
  retryAt: number;
}

/** Periods the transaction index can be asked to cover, in hours (PUT /api/history). */
export const HISTORY_HOURS_OPTIONS: readonly number[] = [2, 6, 12, 24, 72, 168];

/**
 * How far back the transaction index reaches (trades, stakes, transfers, owner
 * moves). One setting for the whole server: raising it indexes older blocks from
 * the archive node in the background, newest first; lowering it deletes nothing
 * (TX_RETENTION_DAYS does).
 */
export interface HistoryStatus {
  /** Requested period, hours. */
  hours: number;
  /** Periods this server accepts (those within its transaction retention), hours. */
  options: number[];
  /** Start of the requested period (ms): now − hours. */
  targetTs: number;
  /** Time from which the index is contiguous (ms); null before anything is indexed. */
  fromTs: number | null;
  /** Older blocks still to index before the index reaches targetTs. */
  remainingBlocks: number;
  /**
   * idle: the index reaches the period (or there is nothing to do); filling: older
   * blocks are being indexed; waiting: paused until the live index has caught up or
   * the archive node accepts more reads.
   */
  state: 'idle' | 'filling' | 'waiting';
  /**
   * While waiting: live, the live index is still catching up (or the chain is not
   * connected); archive, the archive node is rate-limiting history reads (other archive
   * work, such as the price-history bootstrap, shares its budget). Null otherwise.
   */
  waitingFor: 'live' | 'archive' | null;
  /** Older blocks indexed per minute lately; null when not measured. */
  rate: number | null;
  /** Why older blocks cannot be indexed now (e.g. no archive node); null otherwise. */
  problem: string | null;
}

/** Body of PUT /api/history (signed-in users). */
export interface HistoryRequest {
  hours: number;
}

export interface ServerStatus {
  version: string;
  startedAt: number;
  chain: {
    connected: boolean;
    endpoint: string | null;
    archiveConnected: boolean;
    specVersion: number | null;
    bestBlock: number | null;
    finalizedBlock: number | null;
    /** The archive connection was closed after 2 minutes unused; the next history read reconnects it. */
    archiveIdle?: boolean;
    /** ms timestamp until which archive reads pause after a rate-limit answer; null when not cooling down. */
    archiveThrottledUntil?: number | null;
  };
  indexer: {
    lastBlock: number | null;
    lagBlocks: number | null;
    backfilling: boolean;
    backfillRemaining: number;
    oldestBlock: number | null;
    oldestTs: number | null;
    txCount: number;
    /**
     * Finalized blocks the index is missing (their state could not be read), as ranges,
     * newest first. They are retried in the background; empty when the index is whole.
     */
    gaps?: IndexGapInfo[];
    /** Blocks currently missing from the index (sum of the gap sizes). */
    skippedBlocks?: number;
    /** How far back the index reaches, and the fill of older blocks toward it. */
    history?: HistoryStatus;
  };
  market: {
    lastSnapshotBlock: number | null;
    lastSnapshotAt: number | null;
    subnetCount: number;
    historyReady: boolean;
    /** 0..1 progress of the price-history bootstrap. */
    historyProgress: number;
  };
  /**
   * Push channels the server can deliver to. telegram: TELEGRAM_BOT_TOKEN is set
   * (each user adds their own chat). discord: always true (each user adds their
   * own webhook).
   */
  notify: { telegram: boolean; discord: boolean };
  /** The optional site-wide Basic-auth gate (APP_PASSWORD) is on. */
  auth: boolean;
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

/**
 * Accounts are optional. Guests browse everything; their watchlist and settings
 * live in their browser only (localStorage), and they get no alerts. A signed-in
 * user's AppConfig is stored on the server, follows them across devices, and
 * drives their own alerts (in-app, plus their own Telegram chat / Discord webhook).
 * Sessions are an HttpOnly cookie; the browser never sees the token.
 */
export interface PublicUser {
  id: number;
  /** As typed at sign-up (3-32 of A-Z a-z 0-9 _ . -); unique ignoring case. */
  username: string;
  createdAt: number;
}

/** Per-account caps on config lists (the server rejects larger lists with 400). */
export interface ConfigLimits {
  watchlist: number;
  wallets: number;
  priceLevels: number;
  notes: number;
}

export interface AccountInfo {
  /** The signed-in user; null for a guest. */
  user: PublicUser | null;
  /** New accounts can be created (SIGNUP_OPEN and the MAX_USERS cap). */
  signupOpen: boolean;
  limits: ConfigLimits;
  /** Password length bounds for sign-up and password changes. */
  password: { minLength: number; maxLength: number };
}

/** Body of POST /api/auth/signup. */
export interface SignUpRequest {
  username: string;
  password: string;
  /** Optional starting config (e.g. the guest's browser config); validated like PUT /api/config. Omitted: server defaults. */
  config?: unknown;
}

/** Body of POST /api/auth/signin. */
export interface SignInRequest {
  username: string;
  password: string;
}

/** Response of sign-up and sign-in (the session cookie is set on the response). */
export interface AuthResult {
  user: PublicUser;
  config: AppConfig;
}

/** A signed-in user's own push channels (GET/PUT /api/account/channels). Secrets are never returned in full. */
export interface ChannelSettings {
  telegram: {
    /** The server has a Telegram bot (TELEGRAM_BOT_TOKEN). */
    available: boolean;
    /** The bot's @username (without @), for a t.me link; null until known. */
    botUsername: string | null;
    /** Linked chat id (a number as text; groups are negative); null when not connected. */
    chatId: string | null;
    /** A "Connect Telegram" link is waiting to be opened (POST /api/account/telegram/link). */
    linkPending: boolean;
    /** Linking by deep link works (false when another program polls the bot); manual chat-id entry always works. */
    linkSupported: boolean;
    /** Last delivery failure for this chat, e.g. "the bot was blocked"; cleared by a success. */
    lastError: string | null;
  };
  discord: {
    webhookSet: boolean;
    /** Masked webhook, e.g. "discord.com/api/webhooks/1234…/••••wxyz"; null when not set. */
    webhookHint: string | null;
    lastError: string | null;
  };
}

/** Body of PUT /api/account/channels: a field that is absent stays; null or "" clears it. */
export interface ChannelSettingsUpdate {
  telegramChatId?: string | null;
  /** Must be https://discord.com/api/webhooks/<id>/<token> (discordapp.com, ptb. and canary. also accepted). */
  discordWebhookUrl?: string | null;
}

export interface TelegramLink {
  /** https://t.me/<bot>?start=<code>: opening it and pressing Start links that chat to this account. */
  url: string;
  expiresAt: number;
}

export interface BootstrapPayload {
  status: ServerStatus;
  network: NetworkInfo | null;
  /** The signed-in user's config, or the server's guest default (the web keeps a guest's own copy in localStorage). */
  config: AppConfig;
  subnets: SubnetSummary[];
  /** Always 0 for guests. */
  unreadAlerts: number;
  account: AccountInfo;
}

/** Messages on GET /api/stream (SSE). Each is sent as `event: <type>` with the JSON object as data. */
export type StreamMessage =
  | { type: 'hello'; status: ServerStatus; network: NetworkInfo | null; serverTime: number }
  /** New best head (fast) and finalized head. */
  | { type: 'block'; best: number; finalized: number | null; ts: number }
  /** Spot prices at the best head: [netuid, price] pairs, all subnets. */
  | { type: 'ticks'; block: number; ts: number; taoUsd: number | null; ticks: Array<[number, number]> }
  /** A new market snapshot is available: refetch GET /api/subnets. */
  | { type: 'snapshot'; block: number; ts: number; network: NetworkInfo }
  /**
   * Parsed transactions of one block. final=false comes from the best head (fast feed);
   * when final=true arrives for that block, it replaces every earlier row of the block.
   */
  | { type: 'txs'; block: number; final: boolean; txs: TxRecord[] }
  /**
   * Sent only to the owner's own connections. live=false: recorded while catching
   * up (startup backfill, trades older than 10 minutes): list it, but do not toast,
   * beep or show a desktop notification.
   */
  | { type: 'alert'; alert: AlertRecord; live: boolean }
  /** Sent only to the signed-in user's own connections (other tabs and devices). */
  | { type: 'config'; config: AppConfig }
  | { type: 'status'; status: ServerStatus };

export type StreamMessageType = StreamMessage['type'];
