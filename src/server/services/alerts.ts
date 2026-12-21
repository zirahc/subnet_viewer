import type { AlertKind, AlertRecord, AlertSettings, AlertSeverity, AppConfig, SubnetSummary, TxRecord } from '../../shared/types.js';
import type { Bus, BusEvents } from '../bus.js';
import { quoteOffline } from '../chain/quote.js';
import { CANDLE_MS, type Db } from '../db.js';
import { createLogger, errMsg } from '../log.js';
import {
  MARKET_SEVERITY,
  diffSubnets,
  gateCrossings,
  groupTxs,
  inScope,
  levelKey,
  liquidityDrops,
  matchTx,
  noticeSeverity,
  priceMoves,
  ruleContext,
  stepLevel,
  subnetChangeSeverity,
  type GateSide,
  type KnownSubnet,
  type RuleContext,
  type TxGroup,
} from './alertRules.js';
import {
  gateText,
  liquidityText,
  noticeText,
  priceLevelText,
  priceMoveText,
  subnetChangeText,
  txAlertText,
  txExplorerLink,
  type AlertText,
} from './alertFormat.js';
import type { ConfigStore } from './configStore.js';
import { registrationTime, type MarketService } from './market.js';
import type { Destination, NotificationLink, Notifier, OutboundNotification } from './notifier.js';

const log = createLogger('alerts');

/** Settings key of the persisted rule state (cooldowns, level arming, gate sides, known subnets). */
export const ALERT_STATE_KEY = 'alertState';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WINDOW_MS = { '1h': HOUR, '24h': 24 * HOUR } as const;
const LIQUIDITY_COOLDOWN_MS = HOUR;
/** How far before "an hour ago" the liquidity baseline candle may lie. */
const LIQUIDITY_BASE_TOLERANCE_MS = 30 * MIN;
/** Rows already alerted on (fast feed) per user, so their final version stays quiet: at most this many rows, for this long. */
const DEDUPE_MAX = 10_000;
const DEDUPE_TTL_MS = 30 * MIN;
/**
 * Transaction alerts stored before a restart that are loaded into the dedupe: this far
 * back, and back to the newest indexed transaction (the final feed resumes after it and
 * re-processes blocks the fast feed may already have alerted on).
 */
export const RESTORE_DEDUPE_MS = 2 * HOUR;
/** Line added to pushes of trades whose block is not finalized yet. */
const UNCONFIRMED_NOTE = 'Unconfirmed: the block is not finalized yet.';
/** Things that happened longer ago than this (backfill after downtime) are recorded but neither pushed nor toasted. */
export const STALE_PUSH_MS = 10 * MIN;
/** Push budget per user: at most this many notifications per minute; extra alerts are only recorded. */
export const PUSH_PER_MINUTE = 20;
/** Retention: alerts older than this are deleted, and each user keeps at most ALERTS_PER_USER. */
export const ALERT_RETENTION_MS = 90 * DAY;
export const ALERTS_PER_USER = 2_000;
const PRUNE_EVERY_MS = HOUR;
const FIRST_PRUNE_MS = MIN;
const SAVE_DELAY_MS = 2_000;

/** Cooldown and level-arming keys are `u<userId>:<rule key>`. */
const USER_KEY = /^u(\d+):/;

interface PersistedState {
  v: 2;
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
  /** Happening now (false: recorded while catching up; never pushed or toasted). */
  live: boolean;
  /** In-app path of the deep link, e.g. /subnet/64. */
  path: string;
  /** Pushes only: links under the body (explorer) and a status line; neither is stored. */
  links?: NotificationLink[];
  pushNote?: string;
}

/** One account's rules, ready to evaluate. */
interface UserRules {
  userId: number;
  ctx: RuleContext;
}

export interface AlertEngineDeps {
  db: Pick<Db, 'insertAlert' | 'getSetting' | 'setSetting' | 'candlesAtOrBefore' | 'pruneAlerts' | 'recentTxAlerts' | 'newestTxTs'>;
  bus: Pick<Bus, 'on' | 'emit'>;
  config: Pick<ConfigStore, 'entries' | 'get' | 'has' | 'replace'>;
  notifier: Pick<Notifier, 'send'>;
  /** The user's own push destinations (Telegram chat, Discord webhook). */
  destinations: (userId: number) => Destination[];
  market: Pick<MarketService, 'getSummaries' | 'getSummary' | 'ownerMap' | 'pool'>;
  /** Public base URL for deep links in notifications (null: no link). */
  publicUrl: string | null;
}

/** Same row content: a final row of a block the fast feed already alerted on (a reorged block differs). */
function fingerprint(t: TxRecord): string {
  return `${t.id}|${t.kind}|${t.coldkey ?? ''}|${Math.round(t.tao * 1e6)}`;
}

/** Dedupe key of a stored transaction alert (its txId is the id of the group's first row). */
const restoredKey = (userId: number, txId: string, kind: AlertKind): string => `${userId}|${txId}|${kind}`;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The user id of a per-user state key; null for keys of the single-user version. */
function keyUser(key: string): number | null {
  const m = USER_KEY.exec(key);
  return m ? Number(m[1]) : null;
}

/** Loads persisted state, dropping anything malformed and per-user keys of unknown users (`known`). */
function parseState(raw: unknown, known: (userId: number) => boolean): PersistedState {
  const state: PersistedState = { v: 2, cooldowns: {}, levels: {}, gate: {}, subnets: {} };
  if (!isRecord(raw)) return state;
  const mine = (k: string): boolean => {
    const id = keyUser(k);
    return id !== null && known(id);
  };
  if (isRecord(raw.cooldowns)) for (const [k, v] of Object.entries(raw.cooldowns)) if (typeof v === 'number' && Number.isFinite(v) && mine(k)) state.cooldowns[k] = v;
  if (isRecord(raw.levels)) for (const [k, v] of Object.entries(raw.levels)) if (typeof v === 'boolean' && mine(k)) state.levels[k] = v;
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

/** Any rule of the user is on (users with everything off are skipped entirely). */
function anyRuleOn(a: AlertSettings): boolean {
  return (
    a.largeTx.enabled ||
    a.owner.enabled ||
    a.wallets.enabled ||
    a.priceMove.enabled ||
    a.liquidity.enabled ||
    a.emissionGate.enabled ||
    a.network.enabled ||
    a.priceLevels.some((l) => l.enabled)
  );
}

/**
 * Turns chain activity into alerts for every account, by that account's own
 * AlertSettings:
 * - 'txs' (fast and final): owner, tracked-wallet and large-trade rules. Rows are
 *   grouped once and matched per user; a row that alerted a user from the fast
 *   feed stays quiet for that user when it becomes final, also across a restart
 *   (recent transaction alerts are loaded from the database).
 * - 'snapshot': price moves (one per subnet per window per user), liquidity drops
 *   (one per subnet per hour per user), emission-gate crossings, price levels, and
 *   new / removed subnets and owner changes. Gate sides and the subnet diff are
 *   computed once and shared.
 * - 'ticks': price levels at every best head.
 * - 'notices': scheduled dissolutions and queued registrations.
 * Each alert is stored for its user and broadcast on the bus with `live` (false
 * for trades and blocks older than 10 minutes, e.g. a backfill). Live alerts whose
 * rule has push on (price levels always) go to the user's own Telegram chat and
 * Discord webhook, at most 20 per user per minute; pushes of trades add the explorer
 * link (and whether the block is still unconfirmed), which the stored alert leaves out.
 * Severities: alertRules.ts (txSeverity, MARKET_SEVERITY, subnetChangeSeverity,
 * noticeSeverity). Cooldowns and level arming are
 * keyed per user (`u<id>:`); they, gate sides and known subnets persist in
 * settings. Alerts are kept 90 days, at most 2,000 per user. Handlers never throw.
 */
export class AlertEngine {
  readonly #d: AlertEngineDeps;
  readonly #unsubs: Array<() => void> = [];
  readonly #timers: NodeJS.Timeout[] = [];
  #started = false;

  #cooldowns = new Map<string, number>();
  #levels = new Map<string, boolean>();
  #gate = new Map<number, GateSide>();
  #subnets = new Map<number, KnownSubnet>();
  #dirty = false;
  #saveTimer: NodeJS.Timeout | null = null;

  /** Fingerprint -> users already alerted for that row (insertion-ordered for eviction). */
  readonly #alerted = new Map<string, { at: number; users: Set<number> }>();
  /** Transaction alerts stored before this start (restoredKey), dropped once their block comes by again. */
  readonly #restored = new Set<string>();
  /** Block of the newest prices the price levels were stepped with (snapshots can lag the ticks). */
  #levelsBlock = 0;
  readonly #pushTimes = new Map<number, number[]>();
  readonly #suppressed = new Map<number, number>();
  readonly #ctx = new Map<number, { config: AppConfig; ctx: RuleContext }>();
  #liquidityBase: { bucket: number; map: Map<number, { t: number; taoIn: number }> } | null = null;

  constructor(deps: AlertEngineDeps) {
    this.#d = deps;
    try {
      const s = parseState(deps.db.getSetting(ALERT_STATE_KEY), (id) => deps.config.has(id));
      this.#cooldowns = new Map(Object.entries(s.cooldowns));
      this.#levels = new Map(Object.entries(s.levels));
      this.#gate = numKeyed(s.gate);
      this.#subnets = numKeyed(s.subnets);
    } catch (e) {
      log.error(`alert state unreadable, starting fresh: ${errMsg(e)}`);
    }
    this.#restoreDedupe(Date.now());
  }

  /**
   * Loads the transaction alerts of the last 2 hours (and since the newest indexed
   * transaction) into the dedupe: after a restart the final feed re-processes blocks
   * the fast feed already alerted on, which must stay quiet.
   */
  #restoreDedupe(now: number): void {
    try {
      const newest = this.#d.db.newestTxTs();
      const since = Math.min(now - RESTORE_DEDUPE_MS, newest ?? Number.POSITIVE_INFINITY);
      for (const a of this.#d.db.recentTxAlerts(since)) {
        if (this.#restored.size >= DEDUPE_MAX) break;
        this.#restored.add(restoredKey(a.userId, a.txId, a.kind));
      }
      if (this.#restored.size > 0) log.debug(`${this.#restored.size} recent transaction alert(s) loaded into the dedupe`);
    } catch (e) {
      log.error(`could not load recent alerts for the dedupe: ${errMsg(e)}`);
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
      bus.on('notices', (e) => this.#guard('notices', () => this.#onNotices(e))),
    );
    const prune = setInterval(() => this.prune(), PRUNE_EVERY_MS);
    prune.unref();
    const first = setTimeout(() => this.prune(), FIRST_PRUNE_MS);
    first.unref();
    this.#timers.push(prune, first);
  }

  /** Unsubscribes and saves pending state (call before closing the database). */
  stop(): void {
    for (const off of this.#unsubs.splice(0)) off();
    for (const t of this.#timers.splice(0)) clearTimeout(t);
    this.#started = false;
    if (this.#saveTimer) clearTimeout(this.#saveTimer);
    this.#saveTimer = null;
    if (this.#dirty) this.#save();
  }

  /**
   * Retention (hourly): deletes alerts older than 90 days and all but the newest
   * 2,000 of each user, and forgets the state of deleted accounts.
   */
  prune(now = Date.now()): void {
    try {
      const removed = this.#d.db.pruneAlerts(now - ALERT_RETENTION_MS, ALERTS_PER_USER);
      if (removed > 0) log.info(`pruned ${removed} old alert(s)`);
    } catch (e) {
      log.error(`alert retention failed: ${errMsg(e)}`);
    }
    this.#forgetDeletedUsers();
  }

  #guard(what: string, fn: () => void): void {
    try {
      fn();
    } catch (e) {
      log.error(`${what} evaluation failed: ${errMsg(e)}`);
    }
  }

  /** Every account with at least one rule on (and passing `filter`), with its rule context. */
  #users(filter?: (a: AlertSettings) => boolean): UserRules[] {
    const out: UserRules[] = [];
    const ownerOf = (n: number): string | null => this.#d.market.ownerMap().get(n) ?? null;
    for (const [userId, config] of this.#d.config.entries()) {
      const a = config.alerts;
      if (!anyRuleOn(a) || (filter && !filter(a))) continue;
      let cached = this.#ctx.get(userId);
      if (cached?.config !== config) {
        cached = { config, ctx: ruleContext(config, ownerOf) };
        this.#ctx.set(userId, cached);
      }
      out.push({ userId, ctx: cached.ctx });
    }
    return out;
  }

  #name(netuid: number): string {
    const s = this.#d.market.getSummary(netuid);
    return s?.name || s?.identity?.subnetName || '';
  }

  // -------------------------------------------------------------------------
  // Transactions
  // -------------------------------------------------------------------------

  #onTxs(e: BusEvents['txs'][0]): void {
    const users = this.#users((a) => a.largeTx.enabled || a.owner.enabled || a.wallets.enabled);
    if (users.length === 0 || e.txs.length === 0) return;
    const now = Date.now();
    for (const g of groupTxs(e.txs)) {
      const prints = g.rows.map(fingerprint);
      const live = now - g.ts <= STALE_PUSH_MS;
      let impact: number | null | undefined;
      for (const u of users) {
        if (prints.every((fp) => this.#alerted.get(fp)?.users.has(u.userId))) continue;
        const m = matchTx(g, u.ctx);
        if (!m) continue;
        for (const fp of prints) this.#remember(fp, u.userId, now);
        // stored before a restart: this block was already alerted on
        if (this.#restored.size > 0 && this.#restored.delete(restoredKey(u.userId, g.rows[0].id, m.kind))) continue;
        if (impact === undefined) impact = this.#impact(g);
        const text = txAlertText(g, m, {
          subnetName: (n) => this.#name(n),
          label: (address) => u.ctx.wallets.get(address)?.label || null,
          impactPct: impact,
        });
        this.#emit(u.userId, {
          ...text,
          kind: m.kind,
          severity: m.severity,
          netuid: g.netuid,
          address: m.address,
          txId: g.rows[0].id,
          block: g.block,
          ts: g.ts,
          push: m.push,
          live,
          path: g.netuid !== null ? `/subnet/${g.netuid}` : m.address ? `/wallet/${m.address}` : '/',
          links: [txExplorerLink(g)],
          pushNote: g.final ? undefined : UNCONFIRMED_NOTE,
        });
      }
    }
  }

  #remember(fp: string, userId: number, now: number): void {
    const entry = this.#alerted.get(fp);
    if (entry) {
      entry.users.add(userId);
      return;
    }
    this.#alerted.set(fp, { at: now, users: new Set([userId]) });
    for (const [key, e] of this.#alerted) {
      if (this.#alerted.size <= DEDUPE_MAX && e.at > now - DEDUPE_TTL_MS) break;
      this.#alerted.delete(key);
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
    const now = snapshot.ts;

    // shared by every user: gate sides and the subnet diff are tracked even when nobody listens
    const gate = gateCrossings(summaries, this.#gate);
    if (!sameEntries(gate.next, this.#gate)) {
      this.#gate = gate.next;
      this.#markDirty();
    }
    const diff = diffSubnets(this.#subnets, snapshot.subnets);
    if (diff.changes.length > 0 || diff.next.size !== this.#subnets.size) {
      this.#subnets = diff.next;
      this.#markDirty();
    }

    const users = this.#users();
    const bornAt = (s: SubnetSummary): number => registrationTime(s.registeredAt, snapshot);
    let baseline: Map<number, { t: number; taoIn: number }> | null = null;
    for (const { userId, ctx } of users) {
      const a = ctx.alerts;
      for (const hit of priceMoves(summaries, ctx)) {
        if (!this.#takeCooldown(`u${userId}:pm:${hit.window}:${hit.netuid}`, now, WINDOW_MS[hit.window])) continue;
        this.#emit(userId, { ...priceMoveText(hit, this.#name(hit.netuid)), ...this.#subnetDraft('price_move', MARKET_SEVERITY.priceMove, hit.netuid, now, a.priceMove.push) });
      }
      if (a.liquidity.enabled) {
        baseline ??= this.#liquidityBaseline(now);
        for (const hit of liquidityDrops(summaries, baseline, bornAt, ctx)) {
          if (!this.#takeCooldown(`u${userId}:liq:${hit.netuid}`, now, LIQUIDITY_COOLDOWN_MS)) continue;
          this.#emit(userId, { ...liquidityText(hit, this.#name(hit.netuid)), ...this.#subnetDraft('liquidity', MARKET_SEVERITY.liquidity, hit.netuid, now, a.liquidity.push) });
        }
      }
      if (a.emissionGate.enabled) {
        for (const c of gate.crossings) {
          if (!inScope(a.emissionGate.scope, c.netuid, ctx.watch)) continue;
          this.#emit(userId, { ...gateText(c, this.#name(c.netuid)), ...this.#subnetDraft('emission_gate', MARKET_SEVERITY.emissionGate, c.netuid, now, a.emissionGate.push) });
        }
      }
    }

    this.#evaluateLevels(new Map(summaries.map((s) => [s.netuid, s.price])), snapshot.block, now);

    if (diff.changes.length === 0) return;
    for (const { userId, ctx } of users) {
      const a = ctx.alerts;
      if (!a.network.enabled) continue;
      for (const c of diff.changes) {
        this.#emit(userId, { ...subnetChangeText(c), ...this.#subnetDraft('network', subnetChangeSeverity(c), c.netuid, now, a.network.push) });
      }
    }
  }

  #subnetDraft(kind: AlertKind, severity: AlertSeverity, netuid: number, ts: number, push: boolean): Omit<Draft, keyof AlertText> {
    return { kind, severity, netuid, address: null, txId: null, block: null, ts, push, live: true, path: `/subnet/${netuid}` };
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
   * Steps every enabled price level of every user against the prices of `block`
   * (older prices than already seen are ignored: they could re-arm a level that just
   * fired); fired one-time levels are disabled in their user's config.
   */
  #evaluateLevels(prices: ReadonlyMap<number, number>, block: number, ts: number): void {
    if (block < this.#levelsBlock) return;
    this.#levelsBlock = block;
    const active = new Set<string>();
    const fired: Array<{ userId: number; once: Set<string> }> = [];
    for (const { userId, ctx } of this.#users((a) => a.priceLevels.some((l) => l.enabled))) {
      const rules = ctx.alerts.priceLevels;
      const once = new Set<string>();
      for (const rule of rules) {
        if (!rule.enabled) continue;
        const key = `u${userId}:${levelKey(rule)}`;
        active.add(key);
        const price = prices.get(rule.netuid);
        if (price === undefined || !(price > 0)) continue;
        const prev = this.#levels.get(key);
        const step = stepLevel(rule, price, prev);
        if (step.armed !== prev) {
          this.#levels.set(key, step.armed);
          this.#markDirty();
        }
        if (!step.fired) continue;
        if (rule.once) once.add(rule.id);
        this.#emit(userId, { ...priceLevelText(rule, price, this.#name(rule.netuid)), ...this.#subnetDraft('price_level', MARKET_SEVERITY.priceLevel, rule.netuid, ts, true) });
      }
      if (once.size > 0) fired.push({ userId, once });
    }
    for (const key of this.#levels.keys()) {
      if (!active.has(key)) {
        this.#levels.delete(key);
        this.#markDirty();
      }
    }
    // after the loop: replace() swaps the configs the loop iterates
    for (const { userId, once } of fired) {
      try {
        const config = this.#d.config.get(userId);
        this.#d.config.replace(userId, {
          ...config,
          alerts: { ...config.alerts, priceLevels: config.alerts.priceLevels.map((r) => (once.has(r.id) ? { ...r, enabled: false } : r)) },
        });
      } catch (e) {
        log.error(`could not disable fired one-time price levels of user ${userId}: ${errMsg(e)}`);
      }
    }
  }

  #onNotices(e: BusEvents['notices'][0]): void {
    const users = this.#users((a) => a.network.enabled);
    if (users.length === 0) return;
    const live = Date.now() - e.ts <= STALE_PUSH_MS;
    for (const n of e.notices) {
      const text = noticeText(n, n.netuid !== null ? this.#name(n.netuid) : '');
      if (!text) continue;
      for (const { userId, ctx } of users) {
        this.#emit(userId, {
          ...text,
          kind: 'network',
          severity: noticeSeverity(n),
          netuid: n.netuid,
          address: null,
          txId: null,
          block: n.block,
          ts: e.ts,
          push: ctx.alerts.network.push,
          live,
          path: n.netuid !== null ? `/subnet/${n.netuid}` : '/subnets',
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Output and state
  // -------------------------------------------------------------------------

  #emit(userId: number, d: Draft): void {
    let alert: AlertRecord;
    try {
      alert = this.#d.db.insertAlert(userId, {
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
      log.error(`could not store alert "${d.title}" for user ${userId}: ${errMsg(e)}`);
      return;
    }
    this.#d.bus.emit('alert', { userId, alert, live: d.live });
    if (!d.push || !d.live) return;
    const destinations = this.#d.destinations(userId);
    if (destinations.length === 0 || !this.#pushAllowed(userId)) return;
    // composed for the push only: the stored alert keeps the plain body
    const n: OutboundNotification = {
      title: d.title,
      body: d.pushNote ? `${d.body}\n${d.pushNote}` : d.body,
      url: this.#url(d.path),
      severity: d.severity,
      ...(d.links && d.links.length > 0 ? { links: d.links } : {}),
    };
    for (const dest of destinations) this.#d.notifier.send(userId, dest, n);
  }

  /** Sliding one-minute push budget per user, so a market-wide event cannot flood (and get rate-limited on) Telegram/Discord. */
  #pushAllowed(userId: number): boolean {
    const now = Date.now();
    const times = (this.#pushTimes.get(userId) ?? []).filter((t) => now - t < MIN);
    this.#pushTimes.set(userId, times);
    if (times.length < PUSH_PER_MINUTE) {
      const suppressed = this.#suppressed.get(userId) ?? 0;
      if (suppressed > 0) {
        log.warn(`${suppressed} notification(s) of user ${userId} were not pushed (more than ${PUSH_PER_MINUTE} per minute); they are in the alert history`);
        this.#suppressed.delete(userId);
      }
      times.push(now);
      return true;
    }
    this.#suppressed.set(userId, (this.#suppressed.get(userId) ?? 0) + 1);
    return false;
  }

  #url(path: string): string | null {
    const base = this.#d.publicUrl;
    return base ? `${base.replace(/\/+$/, '')}${path}` : null;
  }

  /** Drops cooldowns, level arming and caches of accounts that no longer exist. */
  #forgetDeletedUsers(): void {
    const gone = (key: string): boolean => {
      const id = keyUser(key);
      return id === null || !this.#d.config.has(id);
    };
    for (const map of [this.#cooldowns, this.#levels] as Array<Map<string, unknown>>) {
      for (const key of map.keys()) {
        if (gone(key)) {
          map.delete(key);
          this.#markDirty();
        }
      }
    }
    for (const map of [this.#ctx, this.#pushTimes, this.#suppressed] as Array<Map<number, unknown>>) {
      for (const id of map.keys()) if (!this.#d.config.has(id)) map.delete(id);
    }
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
      v: 2,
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
