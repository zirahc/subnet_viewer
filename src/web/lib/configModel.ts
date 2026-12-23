/**
 * AppConfig rules the web enforces itself, for accounts and guests. Pure.
 * - isAppConfig: a deep shape check for configs kept in this browser (a guest's
 *   copy in localStorage, or a backup restored by a guest), which never pass
 *   the server's validation before the UI reads them.
 * - Limits: the per-account caps on lists (AccountInfo.limits). The server
 *   rejects longer lists with 400; the web stops an edit before it is sent.
 * - Extras and merge: what a guest's browser config has that an account lacks,
 *   and the union of the two (account order first).
 */
import type { AlertScope, AppConfig, ConfigLimits, PriceLevelRule, SubnetNote, TrackedWallet, WatchItem } from '../../shared/types';
import { fmtNum } from './format';

// ---------------------------------------------------------------------------
// Shape
// ---------------------------------------------------------------------------

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isScope = (v: unknown): v is AlertScope => v === 'watchlist' || v === 'all';
const isNetuid = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 65535;

function isWatchItem(v: unknown): v is WatchItem {
  return isObject(v) && isNetuid(v.netuid) && typeof v.note === 'string' && (v.largeTxTao === null || isNum(v.largeTxTao));
}

function isWallet(v: unknown): v is TrackedWallet {
  return isObject(v) && typeof v.address === 'string' && v.address !== '' && typeof v.label === 'string' && isBool(v.notify);
}

function isLevel(v: unknown): v is PriceLevelRule {
  return (
    isObject(v) &&
    typeof v.id === 'string' &&
    isNetuid(v.netuid) &&
    (v.direction === 'above' || v.direction === 'below') &&
    isNum(v.price) &&
    isBool(v.once) &&
    isBool(v.enabled)
  );
}

function isNote(v: unknown): v is SubnetNote {
  return (
    isObject(v) &&
    typeof v.id === 'string' &&
    v.id !== '' &&
    (v.netuid === null || isNetuid(v.netuid)) &&
    typeof v.text === 'string' &&
    isNum(v.createdAt) &&
    isNum(v.updatedAt)
  );
}

/** Every alert section with each field the app reads, by type. */
function isAlerts(a: unknown): boolean {
  if (!isObject(a)) return false;
  const { largeTx: lt, owner: ow, wallets: wa, priceMove: pm, liquidity: lq, emissionGate: eg, network: nw } = a;
  return (
    isObject(lt) &&
    isBool(lt.enabled) &&
    isScope(lt.scope) &&
    isNum(lt.minTao) &&
    isNum(lt.minPoolPct) &&
    isBool(lt.push) &&
    isNum(a.whaleTao) &&
    isObject(ow) &&
    isBool(ow.enabled) &&
    isScope(ow.scope) &&
    isNum(ow.minTao) &&
    isBool(ow.sellsOnly) &&
    isBool(ow.push) &&
    isObject(wa) &&
    isBool(wa.enabled) &&
    isNum(wa.minTao) &&
    isBool(wa.push) &&
    isObject(pm) &&
    isBool(pm.enabled) &&
    isScope(pm.scope) &&
    isNum(pm.pct) &&
    (pm.window === '1h' || pm.window === '24h') &&
    isBool(pm.push) &&
    isObject(lq) &&
    isBool(lq.enabled) &&
    isScope(lq.scope) &&
    isNum(lq.pct) &&
    isBool(lq.push) &&
    isObject(eg) &&
    isBool(eg.enabled) &&
    isScope(eg.scope) &&
    isBool(eg.push) &&
    Array.isArray(a.priceLevels) &&
    a.priceLevels.every(isLevel) &&
    isObject(nw) &&
    isBool(nw.enabled) &&
    isBool(nw.push)
  );
}

/** A complete version-1 config whose every field has the type the app expects (extra fields are allowed). */
export function isAppConfig(v: unknown): v is AppConfig {
  return (
    isObject(v) &&
    v.version === 1 &&
    Array.isArray(v.watchlist) &&
    v.watchlist.every(isWatchItem) &&
    Array.isArray(v.wallets) &&
    v.wallets.every(isWallet) &&
    isAlerts(v.alerts) &&
    (v.notes === undefined || (Array.isArray(v.notes) && v.notes.every(isNote))) &&
    isNum(v.updatedAt)
  );
}

const NO_NOTES: readonly SubnetNote[] = Object.freeze([]);

/** The config's notes (none in configs saved before notes existed). */
export function notesOf(c: AppConfig | null): readonly SubnetNote[] {
  return c?.notes ?? NO_NOTES;
}

/** A stored config (JSON text), or null when it is absent, not JSON or not shape-valid. */
export function parseStoredConfig(raw: string | null): AppConfig | null {
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return isAppConfig(v) ? v : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export type LimitKind = keyof ConfigLimits;

export const LIMIT_KINDS: readonly LimitKind[] = ['watchlist', 'wallets', 'priceLevels', 'notes'];

/** Used until the server says otherwise (the documented server defaults). */
export const DEFAULT_LIMITS: Readonly<ConfigLimits> = Object.freeze({ watchlist: 64, wallets: 50, priceLevels: 50, notes: 200 });

export function listSize(c: AppConfig, kind: LimitKind): number {
  if (kind === 'watchlist') return c.watchlist.length;
  if (kind === 'wallets') return c.wallets.length;
  if (kind === 'notes') return notesOf(c).length;
  return c.alerts.priceLevels.length;
}

/** Free places in a list; Infinity when the limits are unknown. */
export function roomLeft(c: AppConfig | null, limits: ConfigLimits | null, kind: LimitKind): number {
  if (limits === null) return Infinity;
  return Math.max(0, limits[kind] - (c === null ? 0 : listSize(c, kind)));
}

export interface LimitProblem {
  kind: LimitKind;
  title: string;
  body: string;
}

const LIMIT_COPY: Record<LimitKind, { title: string; noun: string; holds: string; fix: string }> = {
  watchlist: { title: 'Watchlist is full', noun: 'subnets', holds: 'The watchlist holds up to', fix: 'Remove one to add another.' },
  wallets: { title: 'Wallet list is full', noun: 'wallets', holds: 'You can track up to', fix: 'Stop tracking one to add another.' },
  priceLevels: { title: 'Price levels are full', noun: 'price levels', holds: 'You can have up to', fix: 'Delete one to add another.' },
  notes: { title: 'Notes are full', noun: 'notes', holds: 'You can keep up to', fix: 'Delete one to write another.' },
};

/** "The watchlist holds up to 64 subnets. Remove one to add another." (or "…, so 2 more fit." while some room is left). */
export function limitMessage(kind: LimitKind, limit: number, have: number): LimitProblem {
  const copy = LIMIT_COPY[kind];
  const cap = `${copy.holds} ${fmtNum(limit)} ${copy.noun}`;
  const room = Math.max(0, limit - have);
  const body = room === 0 ? `${cap}. ${copy.fix}` : `${cap}, so ${fmtNum(room)} more ${room === 1 ? 'fits' : 'fit'}.`;
  return { kind, title: copy.title, body };
}

/**
 * The first list that `next` grows past its limit, or null. Shrinking a list,
 * or editing one that is already over its limit without growing it, is fine.
 */
export function limitProblem(current: AppConfig, next: AppConfig, limits: ConfigLimits | null): LimitProblem | null {
  if (limits === null) return null;
  for (const kind of LIMIT_KINDS) {
    const before = listSize(current, kind);
    const after = listSize(next, kind);
    if (after > before && after > limits[kind]) return limitMessage(kind, limits[kind], before);
  }
  return null;
}

/** The first list of a whole config (a restored file) that is over its limit, or null. */
export function overLimit(config: AppConfig, limits: ConfigLimits | null): LimitProblem | null {
  if (limits === null) return null;
  for (const kind of LIMIT_KINDS) {
    const size = listSize(config, kind);
    if (size > limits[kind]) {
      const copy = LIMIT_COPY[kind];
      return { kind, title: copy.title, body: `It has ${fmtNum(size)} ${copy.noun}. ${copy.holds} ${fmtNum(limits[kind])}.` };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Guest config → account
// ---------------------------------------------------------------------------

export interface ConfigExtras {
  subnets: readonly WatchItem[];
  wallets: readonly TrackedWallet[];
  notes: readonly SubnetNote[];
}

/** Items of `items` whose key is not in `have`, in order, each key once. */
function missing<T, K>(have: readonly T[], items: readonly T[], key: (item: T) => K): T[] {
  const seen = new Set(have.map(key));
  const out: T[] = [];
  for (const item of items) {
    const k = key(item);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

/** Watched subnets, tracked wallets and notes of `from` that `into` lacks, in `from`'s order. */
export function configExtras(
  into: AppConfig,
  from: { watchlist: readonly WatchItem[]; wallets: readonly TrackedWallet[]; notes?: readonly SubnetNote[] },
): ConfigExtras {
  return {
    subnets: missing(into.watchlist, from.watchlist, (w) => w.netuid),
    wallets: missing(into.wallets, from.wallets, (w) => w.address),
    notes: missing(notesOf(into), from.notes ?? [], (n) => n.id),
  };
}

export function hasExtras(extras: ConfigExtras): boolean {
  return extras.subnets.length > 0 || extras.wallets.length > 0 || extras.notes.length > 0;
}

export interface MergeResult {
  /** `into` itself when nothing was added. */
  config: AppConfig;
  added: { subnets: number; wallets: number; notes: number };
  /** Extras left out because the list was full. */
  skipped: { subnets: number; wallets: number; notes: number };
}

/**
 * Union by netuid and address: `into` keeps its items and order, then gets the
 * extras it still lacks (with their notes, thresholds, labels and alert
 * switches), as many as its limits allow.
 */
export function mergeExtras(into: AppConfig, extras: ConfigExtras, limits: ConfigLimits | null): MergeResult {
  const fresh = configExtras(into, { watchlist: extras.subnets, wallets: extras.wallets, notes: extras.notes });
  const subnets = fresh.subnets.slice(0, roomLeft(into, limits, 'watchlist'));
  const wallets = fresh.wallets.slice(0, roomLeft(into, limits, 'wallets'));
  const notes = fresh.notes.slice(0, roomLeft(into, limits, 'notes'));
  const changed = subnets.length > 0 || wallets.length > 0 || notes.length > 0;
  return {
    config: changed
      ? {
          ...into,
          watchlist: [...into.watchlist, ...subnets],
          wallets: [...into.wallets, ...wallets],
          notes: [...notesOf(into), ...notes],
        }
      : into,
    added: { subnets: subnets.length, wallets: wallets.length, notes: notes.length },
    skipped: {
      subnets: fresh.subnets.length - subnets.length,
      wallets: fresh.wallets.length - wallets.length,
      notes: fresh.notes.length - notes.length,
    },
  };
}

/** "3 subnets, 1 wallet and 2 notes", "2 subnets", "1 wallet" (empty when all are 0). */
export function countsText(subnets: number, wallets: number, notes = 0): string {
  const parts: string[] = [];
  if (subnets > 0) parts.push(`${fmtNum(subnets)} ${subnets === 1 ? 'subnet' : 'subnets'}`);
  if (wallets > 0) parts.push(`${fmtNum(wallets)} ${wallets === 1 ? 'wallet' : 'wallets'}`);
  if (notes > 0) parts.push(`${fmtNum(notes)} ${notes === 1 ? 'note' : 'notes'}`);
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}
