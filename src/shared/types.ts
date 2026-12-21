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
  ownerActivity: { sellTao30d: number; buyTao30d: number; transfersOut30d: number; lastActionAt: number | null };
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
  /** What selling the whole position would return now, after slippage and fee (TAO). */
  exitTao: number | null;
  /** Locked alpha (cannot be unstaked), if any. */
  lockedAlpha: number | null;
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
  activity: { buyTao24h: number; sellTao24h: number; buyTao7d: number; sellTao7d: number; lastSeen: number | null };
  fetchedAt: number;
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

export interface AppConfig {
  version: 1;
  watchlist: WatchItem[];
  wallets: TrackedWallet[];
  alerts: AlertSettings;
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
  };
  indexer: {
    lastBlock: number | null;
    lagBlocks: number | null;
    backfilling: boolean;
    backfillRemaining: number;
    oldestBlock: number | null;
    oldestTs: number | null;
    txCount: number;
  };
  market: {
    lastSnapshotBlock: number | null;
    lastSnapshotAt: number | null;
    subnetCount: number;
    historyReady: boolean;
    /** 0..1 progress of the price-history bootstrap. */
    historyProgress: number;
  };
  notify: { telegram: boolean; discord: boolean };
  auth: boolean;
}

export interface BootstrapPayload {
  status: ServerStatus;
  network: NetworkInfo | null;
  config: AppConfig;
  subnets: SubnetSummary[];
  unreadAlerts: number;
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
  | { type: 'alert'; alert: AlertRecord }
  | { type: 'config'; config: AppConfig }
  | { type: 'status'; status: ServerStatus };

export type StreamMessageType = StreamMessage['type'];
