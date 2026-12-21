import type { AlertKind, AlertRecord, AlertSeverity, AppConfig, PriceLevelRule, SubnetSummary, TxRecord } from '../../shared/types.js';
import type { Bus, BusEvents } from '../bus.js';
import type { ChainNotice } from '../chain/parseBlock.js';
import { quoteOffline } from '../chain/quote.js';
import { CANDLE_MS, type Db } from '../db.js';
import { createLogger, errMsg } from '../log.js';
import {
  diffSubnets,
  gateCrossings,
  groupTxs,
  inScope,
  levelKey,
  liquidityDrops,
  matchTx,
  priceMoves,
  ruleContext,
  stepLevel,
  type GateSide,
  type KnownSubnet,
  type RuleContext,
  type TxGroup,
} from './alertRules.js';
import { gateText, liquidityText, noticeText, priceLevelText, priceMoveText, subnetChangeText, txAlertText, type AlertText } from './alertFormat.js';
import type { ConfigStore } from './configStore.js';
import { registrationTime, type MarketService } from './market.js';
import type { Notifier } from './notifier.js';

const log = createLogger('alerts');

/** Settings key of the persisted rule state (cooldowns, level arming, gate sides, known subnets). */
export const ALERT_STATE_KEY = 'alertState';

const MIN = 60_000;
const HOUR = 60 * MIN;
const WINDOW_MS = { '1h': HOUR, '24h': 24 * HOUR } as const;
const LIQUIDITY_COOLDOWN_MS = HOUR;
/** How far before "an hour ago" the liquidity baseline candle may lie. */
const LIQUIDITY_BASE_TOLERANCE_MS = 30 * MIN;
/** Rows already alerted on (fast feed), so their final version stays quiet. */
const DEDUPE_MAX = 10_000;
/** Trades older than this (backfill after downtime) are recorded but not pushed. */
const STALE_PUSH_MS = 10 * MIN;
/** Push budget: at most this many notifications per minute; extra alerts are only recorded. */
const PUSH_PER_MINUTE = 30;
const SAVE_DELAY_MS = 2_000;

interface PersistedState {
  v: 1;
  cooldowns: Record<string, number>;
  levels: Record<string, boolean>;
  gate: Record<string, GateSide>;
  subnets: Record<string, KnownSubnet>;
}

interface Draft extends AlertText {
  kind: AlertKind;
  severity: AlertSeverity;
  netuid: number | null;
  address: string | null;
  txId: string | null;
  block: number | null;
  ts: number;
  push: boolean;
  /** In-app path of the deep link, e.g. /subnet/64. */
  path: string;
}

export interface AlertEngineDeps {
  db: Pick<Db, 'insertAlert' | 'getSetting' | 'setSetting' | 'candlesAtOrBefore'>;
  bus: Pick<Bus, 'on' | 'emit'>;
  config: Pick<ConfigStore, 'get' | 'replace'>;
  notifier: Pick<Notifier, 'send'>;
  market: Pick<MarketService, 'getSummaries' | 'getSummary' | 'ownerMap' | 'pool'>;
  /** Public base URL for deep links in notifications (null: no link). */
  publicUrl: string | null;
}

/** Same row content: a final row of a block the fast feed already alerted on (a reorged block differs). */
function fingerprint(t: TxRecord): string {
  return `${t.id}|${t.kind}|${t.coldkey ?? ''}|${Math.round(t.tao * 1e6)}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Loads persisted state, dropping anything malformed. */
function parseState(raw: unknown): PersistedState {
  const state: PersistedState = { v: 1, cooldowns: {}, levels: {}, gate: {}, subnets: {} };
  if (!isRecord(raw)) return state;
  if (isRecord(raw.cooldowns)) for (const [k, v] of Object.entries(raw.cooldowns)) if (typeof v === 'number' && Number.isFinite(v)) state.cooldowns[k] = v;
  if (isRecord(raw.levels)) for (const [k, v] of Object.entries(raw.levels)) if (typeof v === 'boolean') state.levels[k] = v;
  if (isRecord(raw.gate)) for (const [k, v] of Object.entries(raw.gate)) if (v === 'above' || v === 'below') state.gate[k] = v;
  if (isRecord(raw.subnets)) {
    for (const [k, v] of Object.entries(raw.subnets)) {
      if (isRecord(v) && typeof v.registeredAt === 'number' && typeof v.owner === 'string' && typeof v.name === 'string') {
        state.subnets[k] = { registeredAt: v.registeredAt, owner: v.owner, name: v.name };
      }
    }
  }
  return state;
}

const numKeyed = <V>(o: Record<string, V>): Map<number, V> => new Map(Object.entries(o).map(([k, v]) => [Number(k), v]));

/**
 * Turns chain activity into alerts according to the user's AlertSettings:
 * - 'txs' (fast and final): owner, tracked-wallet and large-trade rules; a row
 *   that alerted from the fast feed stays quiet when it becomes final.
 * - 'snapshot': price moves (one per subnet per window), liquidity drops (one per
 *   subnet per hour), emission-gate crossings, price levels, and new / removed
 *   subnets and owner changes (diff against the known subnets).
 * - 'ticks': price levels at every best head.
 * - 'notices': scheduled dissolutions and queued registrations.
 * Alerts are stored, broadcast on the bus and, when their rule has push on (price
 * levels always), sent through the notifier. Cooldowns, level arming, gate sides
 * and known subnets persist in settings so a restart neither repeats nor misses
 * changes. Handlers never throw.
 */
export class AlertEngine {
  readonly #d: AlertEngineDeps;
  readonly #unsubs: Array<() => void> = [];
  #started = false;

  #cooldowns = new Map<string, number>();
  #levels = new Map<string, boolean>();
  #gate = new Map<number, GateSide>();
  #subnets = new Map<number, KnownSubnet>();
  #dirty = false;
  #saveTimer: NodeJS.Timeout | null = null;

  readonly #alerted = new Set<string>();
  /** Block of the newest prices the price levels were stepped with (snapshots can lag the ticks). */
  #levelsBlock = 0;
  #pushTimes: number[] = [];
  #suppressedPushes = 0;
  #ctx: { config: AppConfig; ctx: RuleContext } | null = null;
  #liquidityBase: { bucket: number; map: Map<number, { t: number; taoIn: number }> } | null = null;

  constructor(deps: AlertEngineDeps) {
    this.#d = deps;
    try {
      const s = parseState(deps.db.getSetting(ALERT_STATE_KEY));
      this.#cooldowns = new Map(Object.entries(s.cooldowns));
      this.#levels = new Map(Object.entries(s.levels));
      this.#gate = numKeyed(s.gate);
      this.#subnets = numKeyed(s.subnets);
    } catch (e) {
      log.error(`alert state unreadable, starting fresh: ${errMsg(e)}`);
    }
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    const { bus } = this.#d;
    this.#unsubs.push(
      bus.on('txs', (e) => this.#guard('txs', () => this.#onTxs(e))),
      bus.on('snapshot', (e) => this.#guard('snapshot', () => this.#onSnapshot(e))),
      bus.on('ticks', (e) => this.#guard('ticks', () => this.#evaluateLevels(e.prices, e.block, e.ts))),
      bus.on('notices', (e) => this.#guard('notices', () => this.#onNotices(e.notices))),
      bus.on('config', () => {
        this.#ctx = null;
      }),
    );
  }

  /** Unsubscribes and saves pending state (call before closing the database). */
  stop(): void {
    for (const off of this.#unsubs.splice(0)) off();
    this.#started = false;
    if (this.#saveTimer) clearTimeout(this.#saveTimer);
    this.#saveTimer = null;
    if (this.#dirty) this.#save();
  }

  #guard(what: string, fn: () => void): void {
    try {
      fn();
    } catch (e) {
      log.error(`${what} evaluation failed: ${errMsg(e)}`);
    }
  }

  #context(): RuleContext {
    const config = this.#d.config.get();
    if (this.#ctx?.config !== config) {
      this.#ctx = { config, ctx: ruleContext(config, (n) => this.#d.market.ownerMap().get(n) ?? null) };
    }
    return this.#ctx.ctx;
  }

  #name(netuid: number): string {
    const s = this.#d.market.getSummary(netuid);
    return s?.name || s?.identity?.subnetName || '';
  }

  // -------------------------------------------------------------------------
  // Transactions
  // -------------------------------------------------------------------------

  #onTxs(e: BusEvents['txs'][0]): void {
    const fresh = e.txs.filter((t) => !this.#alerted.has(fingerprint(t)));
    if (fresh.length === 0) return;
    const ctx = this.#context();
    const now = Date.now();
    for (const g of groupTxs(fresh)) {
      const m = matchTx(g, ctx);
      if (!m) continue;
      for (const t of g.rows) this.#remember(fingerprint(t));
      const text = txAlertText(g, m, {
        subnetName: (n) => this.#name(n),
        label: (address) => ctx.wallets.get(address)?.label || null,
        impactPct: this.#impact(g),
      });
      this.#emit({
        ...text,
        kind: m.kind,
        severity: m.severity,
        netuid: g.netuid,
        address: m.address,
        txId: g.rows[0].id,
        block: g.block,
        ts: g.ts,
        push: m.push && now - g.ts <= STALE_PUSH_MS,
        path: g.netuid !== null ? `/subnet/${g.netuid}` : m.address ? `/wallet/${m.address}` : '/',
      });
    }
  }

  #remember(fp: string): void {
    this.#alerted.add(fp);
    if (this.#alerted.size > DEDUPE_MAX) {
      const oldest = this.#alerted.values().next();
      if (!oldest.done) this.#alerted.delete(oldest.value);
    }
  }

  /** Estimated price impact of the trade against the current pool (offline quote), percent. */
  #impact(g: TxGroup): number | null {
    if (g.netuid === null || g.side === 'neutral') return null;
    const pool = this.#d.market.pool(g.netuid);
    const amount = g.side === 'buy' ? g.tao : g.alpha;
    if (!pool || amount === null || !(amount > 0)) return null;
    const q = quoteOffline(pool, g.side, amount);
    return q.amountOut > 0 ? q.impactPct : null;
  }

  // -------------------------------------------------------------------------
  // Snapshots, ticks and notices
  // -------------------------------------------------------------------------

  #onSnapshot({ snapshot }: BusEvents['snapshot'][0]): void {
    const summaries = this.#d.market.getSummaries();
    const ctx = this.#context();
    const now = snapshot.ts;
    const a = ctx.alerts;

    for (const hit of priceMoves(summaries, ctx)) {
      if (!this.#takeCooldown(`pm:${hit.window}:${hit.netuid}`, now, WINDOW_MS[hit.window])) continue;
      this.#emit({ ...priceMoveText(hit, this.#name(hit.netuid)), ...this.#subnetDraft('price_move', 'info', hit.netuid, now, a.priceMove.push) });
    }

    if (a.liquidity.enabled) {
      const bornAt = (s: SubnetSummary): number => registrationTime(s.registeredAt, snapshot);
      for (const hit of liquidityDrops(summaries, this.#liquidityBaseline(now), bornAt, ctx)) {
        if (!this.#takeCooldown(`liq:${hit.netuid}`, now, LIQUIDITY_COOLDOWN_MS)) continue;
        this.#emit({ ...liquidityText(hit, this.#name(hit.netuid)), ...this.#subnetDraft('liquidity', 'critical', hit.netuid, now, a.liquidity.push) });
      }
    }

    const gate = gateCrossings(summaries, this.#gate);
    if (!sameEntries(gate.next, this.#gate)) {
      this.#gate = gate.next;
      this.#markDirty();
    }
    if (a.emissionGate.enabled) {
      for (const c of gate.crossings) {
        if (!inScope(a.emissionGate.scope, c.netuid, ctx.watch)) continue;
        this.#emit({ ...gateText(c, this.#name(c.netuid)), ...this.#subnetDraft('emission_gate', 'info', c.netuid, now, a.emissionGate.push) });
      }
    }

    this.#evaluateLevels(new Map(summaries.map((s) => [s.netuid, s.price])), snapshot.block, now);

    const diff = diffSubnets(this.#subnets, snapshot.subnets);
    if (diff.changes.length > 0 || diff.next.size !== this.#subnets.size) {
      this.#subnets = diff.next;
      this.#markDirty();
    }
    if (a.network.enabled) {
      for (const c of diff.changes) {
        this.#emit({ ...subnetChangeText(c), ...this.#subnetDraft('network', 'info', c.netuid, now, a.network.push) });
      }
    }
  }

  #subnetDraft(kind: AlertKind, severity: AlertSeverity, netuid: number, ts: number, push: boolean): Omit<Draft, keyof AlertText> {
    return { kind, severity, netuid, address: null, txId: null, block: null, ts, push, path: `/subnet/${netuid}` };
  }

  /** True (and starts the cooldown) when `key` is not cooling down at `now`. */
  #takeCooldown(key: string, now: number, ms: number): boolean {
    const until = this.#cooldowns.get(key);
    if (until !== undefined && now < until) return false;
    this.#cooldowns.set(key, now + ms);
    this.#markDirty();
    return true;
  }

  /** Pool TAO about an hour before `now` per subnet, from the candles (recomputed per 5-minute bucket). */
  #liquidityBaseline(now: number): Map<number, { t: number; taoIn: number }> {
    const start = now - HOUR;
    const bucket = Math.floor(start / CANDLE_MS);
    if (this.#liquidityBase?.bucket !== bucket) {
      const map = new Map<number, { t: number; taoIn: number }>();
      for (const [netuid, row] of this.#d.db.candlesAtOrBefore(start, start - LIQUIDITY_BASE_TOLERANCE_MS)) {
        if (row.taoIn !== null) map.set(netuid, { t: row.t, taoIn: row.taoIn });
      }
      this.#liquidityBase = { bucket, map };
    }
    return this.#liquidityBase.map;
  }

  /**
   * Steps every enabled price level against the prices of `block` (older prices than
   * already seen are ignored: they could re-arm a level that just fired); fired
   * one-time levels are disabled in the config.
   */
  #evaluateLevels(prices: ReadonlyMap<number, number>, block: number, ts: number): void {
    if (block < this.#levelsBlock) return;
    this.#levelsBlock = block;
    const config = this.#d.config.get();
    const rules = config.alerts.priceLevels;
    const live = new Set<string>();
    const fired: PriceLevelRule[] = [];
    for (const rule of rules) {
      if (!rule.enabled) continue;
      const key = levelKey(rule);
      live.add(key);
      const price = prices.get(rule.netuid);
      if (price === undefined || !(price > 0)) continue;
      const prev = this.#levels.get(key);
      const step = stepLevel(rule, price, prev);
      if (step.armed !== prev) {
        this.#levels.set(key, step.armed);
        this.#markDirty();
      }
      if (!step.fired) continue;
      fired.push(rule);
      this.#emit({ ...priceLevelText(rule, price, this.#name(rule.netuid)), ...this.#subnetDraft('price_level', 'info', rule.netuid, ts, true) });
    }
    for (const key of this.#levels.keys()) {
      if (!live.has(key)) {
        this.#levels.delete(key);
        this.#markDirty();
      }
    }
    const once = new Set(fired.filter((r) => r.once).map((r) => r.id));
    if (once.size === 0) return;
    try {
      this.#d.config.replace({
        ...config,
        alerts: { ...config.alerts, priceLevels: rules.map((r) => (once.has(r.id) ? { ...r, enabled: false } : r)) },
      });
    } catch (e) {
      log.error(`could not disable fired one-time price levels: ${errMsg(e)}`);
    }
  }

  #onNotices(notices: readonly ChainNotice[]): void {
    const a = this.#context().alerts;
    if (!a.network.enabled) return;
    for (const n of notices) {
      const text = noticeText(n, n.netuid !== null ? this.#name(n.netuid) : '');
      if (!text) continue;
      this.#emit({
        ...text,
        kind: 'network',
        severity: 'info',
        netuid: n.netuid,
        address: null,
        txId: null,
        block: n.block,
        ts: Date.now(),
        push: a.network.push,
        path: n.netuid !== null ? `/subnet/${n.netuid}` : '/subnets',
      });
    }
  }

  // -------------------------------------------------------------------------
  // Output and state
  // -------------------------------------------------------------------------

  #emit(d: Draft): void {
    let record: AlertRecord;
    try {
      record = this.#d.db.insertAlert({
        ts: d.ts,
        block: d.block,
        kind: d.kind,
        severity: d.severity,
        netuid: d.netuid,
        address: d.address,
        title: d.title,
        body: d.body,
        txId: d.txId,
      });
    } catch (e) {
      log.error(`could not store alert "${d.title}": ${errMsg(e)}`);
      return;
    }
    this.#d.bus.emit('alert', record);
    if (d.push && this.#pushAllowed()) {
      this.#d.notifier.send({ title: d.title, body: d.body, url: this.#url(d.path), severity: d.severity });
    }
  }

  /** Sliding one-minute push budget, so a market-wide event cannot flood (and get rate-limited on) Telegram/Discord. */
  #pushAllowed(): boolean {
    const now = Date.now();
    this.#pushTimes = this.#pushTimes.filter((t) => now - t < MIN);
    if (this.#pushTimes.length < PUSH_PER_MINUTE) {
      if (this.#suppressedPushes > 0) {
        log.warn(`${this.#suppressedPushes} alert notification(s) were not pushed (more than ${PUSH_PER_MINUTE} per minute); they are in the alert history`);
        this.#suppressedPushes = 0;
      }
      this.#pushTimes.push(now);
      return true;
    }
    this.#suppressedPushes++;
    return false;
  }

  #url(path: string): string | null {
    const base = this.#d.publicUrl;
    return base ? `${base.replace(/\/+$/, '')}${path}` : null;
  }

  #markDirty(): void {
    this.#dirty = true;
    if (this.#saveTimer || !this.#started) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      this.#save();
    }, SAVE_DELAY_MS);
    this.#saveTimer.unref();
  }

  #save(): void {
    const now = Date.now();
    for (const [k, until] of this.#cooldowns) if (until <= now) this.#cooldowns.delete(k);
    const state: PersistedState = {
      v: 1,
      cooldowns: Object.fromEntries(this.#cooldowns),
      levels: Object.fromEntries(this.#levels),
      gate: Object.fromEntries(this.#gate),
      subnets: Object.fromEntries(this.#subnets),
    };
    try {
      this.#d.db.setSetting(ALERT_STATE_KEY, state);
      this.#dirty = false;
    } catch (e) {
      log.error(`could not save alert state: ${errMsg(e)}`);
    }
  }
}

function sameEntries<K, V>(a: ReadonlyMap<K, V>, b: ReadonlyMap<K, V>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}
