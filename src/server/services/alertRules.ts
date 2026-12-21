import type {
  AlertScope,
  AlertSettings,
  AlertSeverity,
  AppConfig,
  PriceLevelRule,
  SubnetSummary,
  TrackedWallet,
  TxKind,
  TxRecord,
  TxSide,
  WatchItem,
} from '../../shared/types.js';
import { ROOT_NETUID } from '../../shared/types.js';
import type { ChainNotice } from '../chain/parseBlock.js';
import { isPoolTrade } from '../db.js';

/**
 * Alert rule evaluation, free of I/O: the AlertEngine feeds it config, market
 * data and persisted state, and applies cooldowns, dedupe and output.
 */

/** A trade of at least this fraction of the pool is a whale trade whatever its TAO size. */
export const WHALE_POOL_FRACTION = 0.01;
/** Gate distance must pass 1 by this much to flip sides (no flapping around the bar). */
export const GATE_HYSTERESIS = 0.01;
/** A fired price level re-arms once the price is back past the level by this fraction. */
export const LEVEL_REARM = 0.01;
/** Pools smaller than this (TAO) are ignored by the liquidity rule. */
export const MIN_LIQUIDITY_POOL_TAO = 1;

export interface RuleContext {
  alerts: AlertSettings;
  watch: ReadonlyMap<number, WatchItem>;
  /** Tracked wallets with notify on. */
  wallets: ReadonlyMap<string, TrackedWallet>;
  /** Owner coldkey of a subnet (null when unknown). */
  ownerOf(netuid: number): string | null;
}

export function ruleContext(config: AppConfig, ownerOf: (netuid: number) => string | null): RuleContext {
  return {
    alerts: config.alerts,
    watch: new Map(config.watchlist.map((w) => [w.netuid, w])),
    wallets: new Map(config.wallets.filter((w) => w.notify).map((w) => [w.address, w])),
    ownerOf,
  };
}

export function inScope(scope: AlertScope, netuid: number | null, watch: ReadonlyMap<number, WatchItem>): boolean {
  return scope === 'all' || (netuid !== null && watch.has(netuid));
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

/**
 * Rows of one block that read as one action: pool trades of the same coldkey,
 * kind and direction on the same subnet (a split order) are summed; every other
 * row is its own group.
 */
export interface TxGroup {
  rows: TxRecord[];
  netuid: number | null;
  kind: TxKind;
  side: TxSide;
  leg: number;
  coldkey: string | null;
  destColdkey: string | null;
  tao: number;
  alpha: number | null;
  /** Summed pool fraction (null when unknown). */
  poolPct: number | null;
  /** Alpha-weighted execution price (null when not a priced trade). */
  price: number | null;
  isOwnerFlag: boolean;
  final: boolean;
  block: number;
  ts: number;
}

const sumOrNull = (values: ReadonlyArray<number | null>): number | null => {
  let sum: number | null = null;
  for (const v of values) if (v !== null) sum = (sum ?? 0) + v;
  return sum;
};

function toGroup(rows: TxRecord[]): TxGroup {
  const first = rows[0];
  let priced = 0;
  let weight = 0;
  for (const r of rows) {
    if (r.price !== null && r.alpha !== null && r.alpha > 0) {
      priced += r.price * r.alpha;
      weight += r.alpha;
    }
  }
  return {
    rows,
    netuid: first.netuid,
    kind: first.kind,
    side: first.side,
    leg: first.leg,
    coldkey: first.coldkey,
    destColdkey: first.destColdkey,
    tao: rows.reduce((s, r) => s + r.tao, 0),
    alpha: sumOrNull(rows.map((r) => r.alpha)),
    poolPct: sumOrNull(rows.map((r) => r.poolPct)),
    price: rows.length === 1 ? first.price : weight > 0 ? priced / weight : null,
    isOwnerFlag: rows.some((r) => r.isOwner),
    final: rows.every((r) => r.final),
    block: first.block,
    ts: Math.max(...rows.map((r) => r.ts)),
  };
}

/** Groups the successful rows of one block (fee sells dropped), in order of first appearance. */
export function groupTxs(txs: readonly TxRecord[]): TxGroup[] {
  const groups = new Map<string, TxRecord[]>();
  let single = 0;
  for (const t of txs) {
    if (!t.success || t.kind === 'fee_sell') continue;
    const key = isPoolTrade(t) && t.coldkey !== null ? `${t.block}|${t.netuid}|${t.coldkey}|${t.destColdkey ?? ''}|${t.side}|${t.kind}` : `#${single++}`;
    const list = groups.get(key);
    if (list) list.push(t);
    else groups.set(key, [t]);
  }
  return [...groups.values()].map(toGroup);
}

export type TxAlertKind = 'owner' | 'wallet' | 'large_tx';

export interface TxMatch {
  kind: TxAlertKind;
  severity: AlertSeverity;
  push: boolean;
  /** The tracked wallet involved, if any. */
  wallet: TrackedWallet | null;
  /** The address the alert is about (owner, tracked wallet or trader). */
  address: string | null;
  /** The matched party received the stake (incoming transfer) instead of acting. */
  incoming: boolean;
  /** The subnet owner sold or moved stake to another coldkey. */
  ownerExit: boolean;
  whale: boolean;
  /** Threshold-sized pool trade (largeTx minTao / minPoolPct). */
  large: boolean;
}

/** The receiving side of a transfer: leg 1 of a cross-subnet one, the row of a same-subnet one, or a plain TAO transfer. */
function isIncoming(g: TxGroup): boolean {
  return (g.kind === 'transfer' && (g.leg === 1 || g.side === 'neutral')) || g.kind === 'tao_transfer';
}

/**
 * Severity of a matched trade alert. Critical: the owner exits (sells, or transfers
 * stake to another coldkey). Warning: whale trades (>= whaleTao or >= 1% of the pool,
 * tracked wallets' included) and owner buys. Info: everything else (other large trades,
 * other tracked-wallet activity, stake the owner receives).
 */
export function txSeverity(m: { ownerExit: boolean; ownerBuy: boolean; whale: boolean }): AlertSeverity {
  if (m.ownerExit) return 'critical';
  return m.whale || m.ownerBuy ? 'warning' : 'info';
}

/**
 * Which rule (owner > wallet > large trade) a group triggers, with severity
 * (txSeverity) and push; null when none. A minPoolPct of 0 turns the pool-size
 * criterion off.
 */
export function matchTx(g: TxGroup, ctx: RuleContext): TxMatch | null {
  const a = ctx.alerts;
  const n = g.netuid;
  // leg 1 of a cross-subnet transfer belongs to the receiver: the sender acted on leg 0
  const senderActs = !(g.kind === 'transfer' && g.leg === 1);
  const incoming = isIncoming(g);

  const owner = n !== null && n !== ROOT_NETUID ? ctx.ownerOf(n) : null;
  const ownerActs = owner !== null ? senderActs && g.coldkey === owner : g.isOwnerFlag && senderActs;
  const ownerReceives = owner !== null && !ownerActs && incoming && g.destColdkey === owner;
  const transferOut = g.kind === 'transfer' && g.destColdkey !== null && g.destColdkey !== g.coldkey;
  const ownerExit = ownerActs && (g.side === 'sell' || transferOut);
  const ownerBuy = ownerActs && g.side === 'buy';

  const actingWallet = senderActs && g.coldkey !== null ? ctx.wallets.get(g.coldkey) : undefined;
  const receivingWallet = !actingWallet && incoming && g.destColdkey !== null ? ctx.wallets.get(g.destColdkey) : undefined;
  const wallet = actingWallet ?? receivingWallet ?? null;

  const pool = isPoolTrade(g);
  const minTao = (n !== null ? ctx.watch.get(n)?.largeTxTao : null) ?? a.largeTx.minTao;
  const bySize = g.poolPct !== null && a.largeTx.minPoolPct > 0 && g.poolPct >= a.largeTx.minPoolPct;
  const large = pool && (g.tao >= minTao || bySize);
  const whale = pool && (g.tao >= a.whaleTao || (g.poolPct ?? 0) >= WHALE_POOL_FRACTION);

  const ownerHit =
    a.owner.enabled &&
    (ownerActs || ownerReceives) &&
    inScope(a.owner.scope, n, ctx.watch) &&
    g.tao >= a.owner.minTao &&
    (!a.owner.sellsOnly || ownerExit);
  const walletHit = a.wallets.enabled && wallet !== null && g.tao >= a.wallets.minTao;
  const largeHit = a.largeTx.enabled && large && inScope(a.largeTx.scope, n, ctx.watch);
  if (!ownerHit && !walletHit && !largeHit) return null;

  const kind: TxAlertKind = ownerHit ? 'owner' : walletHit ? 'wallet' : 'large_tx';
  const severity = txSeverity({ ownerExit, ownerBuy, whale });
  const push = (ownerHit && a.owner.push) || (walletHit && a.wallets.push) || (largeHit && a.largeTx.push);
  let address: string | null;
  let receives: boolean;
  if (kind === 'owner') {
    address = owner ?? g.coldkey;
    receives = ownerReceives;
  } else if (kind === 'wallet') {
    address = wallet?.address ?? null;
    receives = receivingWallet !== undefined;
  } else {
    address = senderActs ? g.coldkey : g.destColdkey;
    receives = !senderActs;
  }
  return { kind, severity, push, wallet, address, incoming: receives, ownerExit, whale, large };
}

// ---------------------------------------------------------------------------
// Snapshot rules
// ---------------------------------------------------------------------------

/**
 * Severity of the market rules: liquidity drops are critical; price moves, price
 * levels and emission-gate crossings are warnings.
 */
export const MARKET_SEVERITY = {
  priceMove: 'warning',
  priceLevel: 'warning',
  emissionGate: 'warning',
  liquidity: 'critical',
} as const satisfies Record<string, AlertSeverity>;

/** Network rule: a removed (deregistered) subnet is critical, an owner change a warning, a registration info. */
export function subnetChangeSeverity(c: Pick<SubnetChange, 'type'>): AlertSeverity {
  return c.type === 'removed' ? 'critical' : c.type === 'owner' ? 'warning' : 'info';
}

/** Network rule: a scheduled dissolution is critical, a queued registration info. */
export function noticeSeverity(n: Pick<ChainNotice, 'kind'>): AlertSeverity {
  return n.kind === 'dissolve_scheduled' || n.kind === 'network_removed' ? 'critical' : n.kind === 'owner_changed' ? 'warning' : 'info';
}

export interface PriceMoveHit {
  netuid: number;
  window: '1h' | '24h';
  /** Fractional change over the window. */
  change: number;
  price: number;
  high: number | null;
  low: number | null;
}

/** Subnets whose price moved at least `pct` percent over the configured window. */
export function priceMoves(summaries: readonly SubnetSummary[], ctx: RuleContext): PriceMoveHit[] {
  const rule = ctx.alerts.priceMove;
  if (!rule.enabled) return [];
  const out: PriceMoveHit[] = [];
  for (const s of summaries) {
    if (s.netuid === ROOT_NETUID || !inScope(rule.scope, s.netuid, ctx.watch)) continue;
    const w = s.windows[rule.window];
    if (w.priceChange === null || Math.abs(w.priceChange) * 100 < rule.pct) continue;
    out.push({ netuid: s.netuid, window: rule.window, change: w.priceChange, price: s.price, high: w.high, low: w.low });
  }
  return out;
}

export interface LiquidityHit {
  netuid: number;
  fromTao: number;
  toTao: number;
  /** Fractional drop (0.12 = 12%). */
  drop: number;
}

/**
 * Subnets whose pool TAO fell at least `pct` percent since `baseline` (the pool an
 * hour ago). A baseline older than the subnet's registration belongs to the
 * previous subnet on that netuid and is ignored.
 */
export function liquidityDrops(
  summaries: readonly SubnetSummary[],
  baseline: ReadonlyMap<number, { t: number; taoIn: number }>,
  bornAt: (s: SubnetSummary) => number,
  ctx: RuleContext,
): LiquidityHit[] {
  const rule = ctx.alerts.liquidity;
  if (!rule.enabled) return [];
  const out: LiquidityHit[] = [];
  for (const s of summaries) {
    if (s.netuid === ROOT_NETUID || !inScope(rule.scope, s.netuid, ctx.watch)) continue;
    const base = baseline.get(s.netuid);
    if (!base || base.taoIn < MIN_LIQUIDITY_POOL_TAO || base.t < bornAt(s)) continue;
    const drop = (base.taoIn - s.taoIn) / base.taoIn;
    if (drop * 100 >= rule.pct) out.push({ netuid: s.netuid, fromTao: base.taoIn, toTao: s.taoIn, drop });
  }
  return out;
}

export type GateSide = 'above' | 'below';

/** Side of the emission gate bar for `distance` (stage-1 share / bar), with hysteresis around 1. */
export function gateSide(distance: number, prev: GateSide | undefined): GateSide {
  if (prev === 'below') return distance > 1 + GATE_HYSTERESIS ? 'above' : 'below';
  if (prev === 'above') return distance < 1 - GATE_HYSTERESIS ? 'below' : 'above';
  return distance >= 1 ? 'above' : 'below';
}

export interface GateCrossing {
  netuid: number;
  side: GateSide;
  distance: number;
}

/**
 * New gate sides for every subnet with a gate distance, and the subnets that
 * crossed since `prev`. A subnet seen for the first time only records its side.
 */
export function gateCrossings(summaries: readonly SubnetSummary[], prev: ReadonlyMap<number, GateSide>): { next: Map<number, GateSide>; crossings: GateCrossing[] } {
  const next = new Map<number, GateSide>();
  const crossings: GateCrossing[] = [];
  for (const s of summaries) {
    const d = s.gate?.gateDistance;
    if (d === null || d === undefined || !Number.isFinite(d)) continue;
    const before = prev.get(s.netuid);
    const side = gateSide(d, before);
    next.set(s.netuid, side);
    if (before !== undefined && side !== before) crossings.push({ netuid: s.netuid, side, distance: d });
  }
  return { next, crossings };
}

/** State key of a price level: editing the level's subnet, direction or price starts a fresh state. */
export function levelKey(r: PriceLevelRule): string {
  return `${r.id}|${r.netuid}|${r.direction}|${r.price}`;
}

/**
 * One step of a price level: it fires when an armed level is reached and re-arms
 * after the price is back past it by 1%. A level first seen while already reached
 * starts disarmed (it needs a crossing, not a state).
 */
export function stepLevel(rule: Pick<PriceLevelRule, 'direction' | 'price'>, price: number, armed: boolean | undefined): { armed: boolean; fired: boolean } {
  const reached = rule.direction === 'above' ? price >= rule.price : price <= rule.price;
  if (armed === undefined) return { armed: !reached, fired: false };
  if (armed) return reached ? { armed: false, fired: true } : { armed: true, fired: false };
  const back = rule.direction === 'above' ? price <= rule.price * (1 - LEVEL_REARM) : price >= rule.price * (1 + LEVEL_REARM);
  return { armed: back, fired: false };
}

export interface KnownSubnet {
  registeredAt: number;
  owner: string;
  name: string;
}

export type SubnetChange =
  | { type: 'added'; netuid: number; name: string; owner: string; registeredAt: number; replaced: string | null }
  | { type: 'removed'; netuid: number; name: string }
  | { type: 'owner'; netuid: number; name: string; from: string; to: string };

export interface SubnetRowLike {
  netuid: number;
  name: string;
  ownerColdkey: string;
  registeredAt: number;
}

/**
 * Registrations (a new netuid, or a new registration block on a reused one),
 * removals and owner changes since `prev`. Nothing is reported on the first
 * snapshot (empty `prev`) or when the list shrank by more than half (a degraded
 * read rather than mass dissolution; the previous state is kept).
 */
export function diffSubnets(prev: ReadonlyMap<number, KnownSubnet>, rows: readonly SubnetRowLike[]): { next: Map<number, KnownSubnet>; changes: SubnetChange[] } {
  if (prev.size > 0 && rows.length < prev.size / 2) return { next: new Map(prev), changes: [] };
  const next = new Map(rows.map((r) => [r.netuid, { registeredAt: r.registeredAt, owner: r.ownerColdkey, name: r.name }]));
  if (prev.size === 0) return { next, changes: [] };
  const changes: SubnetChange[] = [];
  for (const r of rows) {
    const p = prev.get(r.netuid);
    if (!p || p.registeredAt !== r.registeredAt) {
      changes.push({ type: 'added', netuid: r.netuid, name: r.name, owner: r.ownerColdkey, registeredAt: r.registeredAt, replaced: p ? p.name : null });
    } else if (p.owner !== r.ownerColdkey && r.netuid !== ROOT_NETUID) {
      changes.push({ type: 'owner', netuid: r.netuid, name: r.name, from: p.owner, to: r.ownerColdkey });
    }
  }
  for (const [netuid, p] of prev) if (!next.has(netuid)) changes.push({ type: 'removed', netuid, name: p.name });
  return { next, changes };
}
