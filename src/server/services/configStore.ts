import { randomUUID } from 'node:crypto';
import { NOTE_MAX_CHARS } from '../../shared/types.js';
import type { AlertScope, AlertSettings, AppConfig, ConfigLimits, PriceLevelRule, SubnetNote, TrackedWallet, WatchItem } from '../../shared/types.js';
import type { Bus } from '../bus.js';
import { isValidAddress } from '../chain/codec.js';
import type { ServerConfig } from '../config.js';
import type { Db } from '../db.js';
import { createLogger, errMsg } from '../log.js';

const log = createLogger('config');

export const FALLBACK_WATCHLIST: readonly number[] = [64, 51, 4, 8, 120, 3];

export const LIMITS = {
  /** Per-account list caps (CONFIG_LIMITS): larger lists are rejected. */
  watchlist: 64,
  wallets: 50,
  priceLevels: 50,
  /** Notes, on subnets and general ones together, each up to NOTE_MAX_CHARS characters. */
  notes: 200,
  noteChars: 280,
  labelChars: 64,
  idChars: 64,
  /** Largest TAO threshold anywhere (alerts, whale highlight, per-subnet overrides). */
  maxTao: 10_000_000,
  /** Smallest per-subnet large-trade override, TAO. */
  minOverrideTao: 0.001,
  maxLevelPrice: 1_000_000,
} as const;

/** The per-account list caps, as published to the web app (AccountInfo.limits). */
export const CONFIG_LIMITS: Readonly<ConfigLimits> = Object.freeze({
  watchlist: LIMITS.watchlist,
  wallets: LIMITS.wallets,
  priceLevels: LIMITS.priceLevels,
  notes: LIMITS.notes,
});

/** Rejected input; the message names the offending field. */
export class ValidationError extends Error {
  override readonly name = 'ValidationError';
}

const DEFAULT_ALERTS: AlertSettings = {
  largeTx: { enabled: true, scope: 'watchlist', minTao: 25, minPoolPct: 0.005, push: true },
  whaleTao: 50,
  owner: { enabled: true, scope: 'watchlist', minTao: 1, sellsOnly: false, push: true },
  wallets: { enabled: true, minTao: 0, push: true },
  priceMove: { enabled: true, scope: 'watchlist', pct: 5, window: '1h', push: false },
  liquidity: { enabled: true, scope: 'watchlist', pct: 10, push: true },
  emissionGate: { enabled: true, scope: 'watchlist', push: false },
  priceLevels: [],
  network: { enabled: true, push: false },
};

export interface ConfigSeed {
  watchlist: readonly number[];
  wallets: ReadonlyArray<{ label: string; address: string }>;
}

/** The default config: env seeds (invalid wallet addresses are skipped) over the defaults. */
export function defaultConfig(seed: ConfigSeed, now = Date.now()): AppConfig {
  const netuids = seed.watchlist.length > 0 ? seed.watchlist : FALLBACK_WATCHLIST;
  const wallets: TrackedWallet[] = [];
  for (const w of seed.wallets) {
    const address = w.address.trim();
    if (!isValidAddress(address)) {
      log.warn(`DEFAULT_WALLETS: skipping invalid address "${address.slice(0, 64)}"`);
      continue;
    }
    if (wallets.some((x) => x.address === address)) continue;
    wallets.push({ address, label: cleanText(w.label, LIMITS.labelChars), notify: true });
  }
  return {
    version: 1,
    watchlist: [...new Set(netuids)].slice(0, LIMITS.watchlist).map((netuid) => ({ netuid, note: '', largeTxTao: null })),
    wallets: wallets.slice(0, LIMITS.wallets),
    alerts: structuredClone(DEFAULT_ALERTS),
    notes: [],
    updatedAt: now,
  };
}

// ---------------------------------------------------------------------------
// Validation (pure)
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function fail(path: string, msg: string): never {
  throw new ValidationError(`${path} ${msg}`);
}

/** Trims, removes control characters and caps the length in characters (code points, as the web counts). */
function cleanText(s: string, max: number): string {
  const t = s.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (t.length <= max) return t;
  const chars = Array.from(t);
  return chars.length > max ? chars.slice(0, max).join('') : t;
}

function obj(v: unknown, path: string): Obj {
  if (!isObj(v)) fail(path, 'must be an object');
  return v;
}

/** The section at `key`, or an empty object (all fields default) when absent. */
function section(parent: Obj, key: string, path: string): Obj {
  const v = parent[key];
  return v === undefined ? {} : obj(v, `${path}.${key}`);
}

function bool(o: Obj, key: string, def: boolean, path: string): boolean {
  const v = o[key];
  if (v === undefined) return def;
  if (typeof v !== 'boolean') fail(`${path}.${key}`, 'must be true or false');
  return v;
}

function finiteNumber(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(path, 'must be a finite number');
  return v;
}

/** A number clamped into [min, max]. */
function clamped(o: Obj, key: string, def: number, min: number, max: number, path: string): number {
  const v = o[key];
  if (v === undefined) return def;
  return Math.min(max, Math.max(min, finiteNumber(v, `${path}.${key}`)));
}

function oneOf<T extends string>(o: Obj, key: string, def: T, values: readonly T[], path: string): T {
  const v = o[key];
  if (v === undefined) return def;
  if (typeof v !== 'string' || !values.includes(v as T)) fail(`${path}.${key}`, `must be one of ${values.map((x) => `"${x}"`).join(', ')}`);
  return v as T;
}

function text(o: Obj, key: string, max: number, path: string): string {
  const v = o[key];
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') fail(`${path}.${key}`, 'must be a string');
  return cleanText(v, max);
}

function netuid(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 65_535) fail(path, 'must be an integer from 0 to 65535');
  return v;
}

function list(v: unknown, max: number, path: string): unknown[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) fail(path, 'must be an array');
  if (v.length > max) fail(path, `has ${v.length} entries; at most ${max} are allowed`);
  return v;
}

const SCOPES: readonly AlertScope[] = ['watchlist', 'all'];

function watchItems(v: unknown): WatchItem[] {
  const out: WatchItem[] = [];
  const seen = new Set<number>();
  list(v, LIMITS.watchlist, 'watchlist').forEach((raw, i) => {
    const path = `watchlist[${i}]`;
    const o = obj(raw, path);
    const n = netuid(o.netuid, `${path}.netuid`);
    let largeTxTao: number | null = null;
    if (o.largeTxTao !== undefined && o.largeTxTao !== null) {
      largeTxTao = Math.min(LIMITS.maxTao, Math.max(LIMITS.minOverrideTao, finiteNumber(o.largeTxTao, `${path}.largeTxTao`)));
    }
    if (seen.has(n)) return;
    seen.add(n);
    out.push({ netuid: n, note: text(o, 'note', LIMITS.noteChars, path), largeTxTao });
  });
  return out;
}

function trackedWallets(v: unknown): TrackedWallet[] {
  const out: TrackedWallet[] = [];
  const seen = new Set<string>();
  list(v, LIMITS.wallets, 'wallets').forEach((raw, i) => {
    const path = `wallets[${i}]`;
    const o = obj(raw, path);
    if (typeof o.address !== 'string') fail(`${path}.address`, 'must be a string');
    const address = o.address.trim();
    if (!isValidAddress(address)) fail(`${path}.address`, `"${address.slice(0, 64)}" is not a valid SS58 address (prefix 42)`);
    const label = text(o, 'label', LIMITS.labelChars, path);
    const notify = bool(o, 'notify', true, path);
    if (seen.has(address)) return;
    seen.add(address);
    out.push({ address, label, notify });
  });
  return out;
}

const LEVEL_ID = /^[A-Za-z0-9_-]{1,64}$/;

function priceLevels(v: unknown, path: string): PriceLevelRule[] {
  const out: PriceLevelRule[] = [];
  const ids = new Set<string>();
  list(v, LIMITS.priceLevels, path).forEach((raw, i) => {
    const p = `${path}[${i}]`;
    const o = obj(raw, p);
    let id = typeof o.id === 'string' && LEVEL_ID.test(o.id) ? o.id : null;
    if (o.id !== undefined && o.id !== null && id === null) fail(`${p}.id`, 'must be 1-64 letters, digits, "-" or "_"');
    if (id === null || ids.has(id)) id = randomUUID();
    ids.add(id);
    if (o.direction === undefined) fail(`${p}.direction`, 'is required');
    const price = finiteNumber(o.price, `${p}.price`);
    if (!(price > 0) || price > LIMITS.maxLevelPrice) fail(`${p}.price`, `must be greater than 0 and at most ${LIMITS.maxLevelPrice}`);
    out.push({
      id,
      netuid: netuid(o.netuid, `${p}.netuid`),
      direction: oneOf(o, 'direction', 'above', ['above', 'below'], p),
      price,
      once: bool(o, 'once', false, p),
      enabled: bool(o, 'enabled', true, p),
    });
  });
  return out;
}

/** Note text: line breaks kept (CRLF/CR become LF), tabs become spaces, other control characters are dropped; trimmed and capped. */
export function cleanNoteText(s: string): string {
  const t = s
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .trim();
  const chars = Array.from(t);
  return chars.length > NOTE_MAX_CHARS ? chars.slice(0, NOTE_MAX_CHARS).join('').trimEnd() : t;
}

function noteTime(o: Obj, key: string, def: number, path: string): number {
  const v = o[key];
  if (v === undefined || v === null) return def;
  return Math.max(0, Math.round(finiteNumber(v, `${path}.${key}`)));
}

/** A note's subnet: a netuid, or null for a general note (one about no subnet). */
function noteNetuid(v: unknown, path: string): number | null {
  if (v === null) return null;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 65_535) fail(path, 'must be an integer from 0 to 65535, or null for a general note');
  return v;
}

/** Notes: ids made unique (a missing or repeated id gets a new one), empty notes dropped. */
function subnetNotes(v: unknown, now: number): SubnetNote[] {
  const out: SubnetNote[] = [];
  const ids = new Set<string>();
  list(v, LIMITS.notes, 'notes').forEach((raw, i) => {
    const p = `notes[${i}]`;
    const o = obj(raw, p);
    let id = typeof o.id === 'string' && LEVEL_ID.test(o.id) ? o.id : null;
    if (o.id !== undefined && o.id !== null && id === null) fail(`${p}.id`, 'must be 1-64 letters, digits, "-" or "_"');
    const n = noteNetuid(o.netuid, `${p}.netuid`);
    if (typeof o.text !== 'string') fail(`${p}.text`, 'must be a string');
    const text = cleanNoteText(o.text);
    if (text === '') return;
    if (id === null || ids.has(id)) id = randomUUID();
    ids.add(id);
    const createdAt = noteTime(o, 'createdAt', now, p);
    out.push({ id, netuid: n, text, createdAt, updatedAt: Math.max(createdAt, noteTime(o, 'updatedAt', createdAt, p)) });
  });
  return out;
}

function alertSettings(v: unknown): AlertSettings {
  const path = 'alerts';
  const a = v === undefined ? {} : obj(v, path);
  const d = DEFAULT_ALERTS;
  const T = LIMITS.maxTao;

  const large = section(a, 'largeTx', path);
  const lp = `${path}.largeTx`;
  const owner = section(a, 'owner', path);
  const op = `${path}.owner`;
  const wallets = section(a, 'wallets', path);
  const wp = `${path}.wallets`;
  const move = section(a, 'priceMove', path);
  const mp = `${path}.priceMove`;
  const liq = section(a, 'liquidity', path);
  const qp = `${path}.liquidity`;
  const gate = section(a, 'emissionGate', path);
  const gp = `${path}.emissionGate`;
  const net = section(a, 'network', path);
  const np = `${path}.network`;

  return {
    largeTx: {
      enabled: bool(large, 'enabled', d.largeTx.enabled, lp),
      scope: oneOf(large, 'scope', d.largeTx.scope, SCOPES, lp),
      minTao: clamped(large, 'minTao', d.largeTx.minTao, 0, T, lp),
      minPoolPct: clamped(large, 'minPoolPct', d.largeTx.minPoolPct, 0, 1, lp),
      push: bool(large, 'push', d.largeTx.push, lp),
    },
    whaleTao: clamped(a, 'whaleTao', d.whaleTao, 0, T, path),
    owner: {
      enabled: bool(owner, 'enabled', d.owner.enabled, op),
      scope: oneOf(owner, 'scope', d.owner.scope, SCOPES, op),
      minTao: clamped(owner, 'minTao', d.owner.minTao, 0, T, op),
      sellsOnly: bool(owner, 'sellsOnly', d.owner.sellsOnly, op),
      push: bool(owner, 'push', d.owner.push, op),
    },
    wallets: {
      enabled: bool(wallets, 'enabled', d.wallets.enabled, wp),
      minTao: clamped(wallets, 'minTao', d.wallets.minTao, 0, T, wp),
      push: bool(wallets, 'push', d.wallets.push, wp),
    },
    priceMove: {
      enabled: bool(move, 'enabled', d.priceMove.enabled, mp),
      scope: oneOf(move, 'scope', d.priceMove.scope, SCOPES, mp),
      pct: clamped(move, 'pct', d.priceMove.pct, 0.1, 1_000, mp),
      window: oneOf(move, 'window', d.priceMove.window, ['1h', '24h'], mp),
      push: bool(move, 'push', d.priceMove.push, mp),
    },
    liquidity: {
      enabled: bool(liq, 'enabled', d.liquidity.enabled, qp),
      scope: oneOf(liq, 'scope', d.liquidity.scope, SCOPES, qp),
      pct: clamped(liq, 'pct', d.liquidity.pct, 1, 100, qp),
      push: bool(liq, 'push', d.liquidity.push, qp),
    },
    emissionGate: {
      enabled: bool(gate, 'enabled', d.emissionGate.enabled, gp),
      scope: oneOf(gate, 'scope', d.emissionGate.scope, SCOPES, gp),
      push: bool(gate, 'push', d.emissionGate.push, gp),
    },
    priceLevels: priceLevels(a.priceLevels, `${path}.priceLevels`),
    network: {
      enabled: bool(net, 'enabled', d.network.enabled, np),
      push: bool(net, 'push', d.network.push, np),
    },
  };
}

/**
 * Validates and normalizes a whole AppConfig: unknown keys are dropped, absent
 * fields take their defaults, numbers are clamped into range, strings trimmed and
 * capped, the watchlist and wallets de-duplicated (first entry wins) and price-level
 * ids made unique. Wrong types, invalid netuids or addresses and oversized lists
 * throw a ValidationError. `updatedAt` is set by the caller.
 */
export function normalizeConfig(input: unknown, updatedAt: number): AppConfig {
  if (!isObj(input)) throw new ValidationError('config must be a JSON object');
  if (input.version !== undefined && input.version !== 1) fail('version', `${JSON.stringify(input.version)} is not supported (expected 1)`);
  return {
    version: 1,
    watchlist: watchItems(input.watchlist),
    wallets: trackedWallets(input.wallets),
    alerts: alertSettings(input.alerts),
    notes: subnetNotes(input.notes, updatedAt),
    updatedAt,
  };
}

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

// ---------------------------------------------------------------------------
// ConfigStore
// ---------------------------------------------------------------------------

type ConfigDb = Pick<Db, 'listUserConfigs' | 'setUserConfig' | 'deleteUserConfig'>;

/**
 * Every account's configuration (watchlist, tracked wallets, alert rules), stored
 * in user_configs and all held in memory (the table is small); the alert engine
 * iterates them. Guests get `guestDefault()`, built from DEFAULT_WATCHLIST /
 * DEFAULT_WALLETS; their own copy lives in their browser. A stored config that
 * no longer validates falls back to the defaults (and stays in the database until
 * the user saves again). Returned configs are frozen.
 */
export class ConfigStore {
  readonly #db: ConfigDb;
  readonly #bus: Pick<Bus, 'emit'>;
  readonly #seed: ConfigSeed;
  readonly #guest: AppConfig;
  readonly #configs = new Map<number, AppConfig>();

  constructor(db: ConfigDb, bus: Pick<Bus, 'emit'>, cfg: Pick<ServerConfig, 'defaultWatchlist' | 'defaultWallets'>) {
    this.#db = db;
    this.#bus = bus;
    this.#seed = { watchlist: cfg.defaultWatchlist, wallets: cfg.defaultWallets };
    this.#guest = deepFreeze(defaultConfig(this.#seed));
    let invalid = 0;
    for (const row of db.listUserConfigs()) {
      let config: AppConfig | null = null;
      if (row.config !== null) {
        try {
          const stored = row.config;
          const updatedAt = isObj(stored) && typeof stored.updatedAt === 'number' && Number.isFinite(stored.updatedAt) ? stored.updatedAt : row.updatedAt;
          config = normalizeConfig(stored, updatedAt);
        } catch (e) {
          log.error(`stored config of user ${row.userId} is invalid (${errMsg(e)}); using defaults until it is saved again`);
        }
      }
      if (config === null) {
        invalid++;
        config = defaultConfig(this.#seed);
      }
      this.#configs.set(row.userId, deepFreeze(config));
    }
    log.info(`loaded ${this.#configs.size} user config(s)${invalid > 0 ? ` (${invalid} replaced by defaults)` : ''}`);
  }

  /** What guests (and new accounts without an imported config) start from. */
  guestDefault(): AppConfig {
    return this.#guest;
  }

  /** The user's config (the defaults when the user has none stored). */
  get(userId: number): AppConfig {
    return this.#configs.get(userId) ?? this.#guest;
  }

  has(userId: number): boolean {
    return this.#configs.has(userId);
  }

  /** Every loaded user config (for the alert engine). */
  entries(): IterableIterator<[number, AppConfig]> {
    return this.#configs.entries();
  }

  get size(): number {
    return this.#configs.size;
  }

  /** Validates `input` like replace() without storing it; throws ValidationError. */
  validate(input: unknown): AppConfig {
    return normalizeConfig(input, Date.now());
  }

  /**
   * Stores the first config of a new account: `input` (e.g. the guest's browser
   * config, validated like replace()) or the defaults. Not broadcast.
   */
  create(userId: number, input?: unknown): AppConfig {
    const config = deepFreeze(input === undefined ? defaultConfig(this.#seed) : normalizeConfig(input, Date.now()));
    this.#db.setUserConfig(userId, config, config.updatedAt);
    this.#configs.set(userId, config);
    return config;
  }

  /**
   * Validates, persists and broadcasts the user's whole new config; throws ValidationError
   * on bad input. A config without `notes` (a backup from before notes, an older tab)
   * keeps the stored notes.
   */
  replace(userId: number, input: unknown): AppConfig {
    const prev = this.#configs.get(userId);
    const kept = isObj(input) && input.notes === undefined ? prev?.notes : undefined;
    const normalized = normalizeConfig(input, Math.max(Date.now(), (prev?.updatedAt ?? 0) + 1));
    const next = deepFreeze(kept ? { ...normalized, notes: kept } : normalized);
    this.#db.setUserConfig(userId, next, next.updatedAt);
    this.#configs.set(userId, next);
    this.#bus.emit('config', { userId, config: next });
    return next;
  }

  /** Forgets a deleted account's config. */
  delete(userId: number): void {
    this.#db.deleteUserConfig(userId);
    this.#configs.delete(userId);
  }
}
