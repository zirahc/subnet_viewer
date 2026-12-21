/**
 * Alert rules editing: the numeric fields with their units and limits, text
 * parsing for inputs, and what the server changed on save. Price levels are
 * edited (and saved) separately. Pure.
 *
 * The limits are the server's (src/server/services/configStore.ts LIMITS and
 * its clamps), so a value the form accepts is saved as typed.
 */
import type { AlertSettings, PriceLevelRule } from '../../../shared/types';

export type RulesDraft = Omit<AlertSettings, 'priceLevels'>;

/** Digits, optionally grouped by threes with a comma, space or underscore, then an optional fraction. */
const DECIMAL = /^(?:\d+|\d{1,3}(?:[\s,_]\d{3})+)(?:\.\d*)?$|^\.\d+$/;

/**
 * Strict decimal input: digits with an optional sign and fraction; the whole
 * part may be grouped by threes ("1,250.5", "1 250.5"). Rejects what Number()
 * would also read but nobody means in an amount field: hex ("0x10"),
 * exponents ("1e2"), "Infinity", and anything that is not grouping by threes
 * ("0,5" is not 5). null when rejected.
 */
export function parseDecimal(text: string): number | null {
  let t = text.trim();
  let sign = 1;
  if (t.startsWith('-') || t.startsWith('\u2212')) {
    sign = -1;
    t = t.slice(1).trimStart();
  } else if (t.startsWith('+')) {
    t = t.slice(1).trimStart();
  }
  if (!DECIMAL.test(t)) return null;
  const n = sign * Number(t.replace(/[\s,_]/g, ''));
  return Number.isFinite(n) ? n : null;
}

/** A number as plain decimal text for an input, never in exponent form: 1.5e-7 → "0.00000015". */
export function decimalText(n: number): string {
  const s = String(n);
  const m = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(s);
  if (!m) return s;
  const [, sign, int, frac = '', expText] = m;
  const exp = Number(expText);
  if (exp < 0) return `${sign}0.${'0'.repeat(-exp - 1)}${int}${frac}`;
  return `${sign}${int}${frac}${'0'.repeat(Math.max(0, exp - frac.length))}`;
}

export type NumField = 'largeTx.minTao' | 'largeTx.minPoolPct' | 'whaleTao' | 'owner.minTao' | 'wallets.minTao' | 'priceMove.pct' | 'liquidity.pct';

export interface NumSpec {
  label: string;
  unit: string;
  min: number;
  max: number;
  /** Shown value = stored value × scale (pool share is stored as a fraction, edited in percent). */
  scale: number;
}

export const NUM_FIELDS: Record<NumField, NumSpec> = {
  'largeTx.minTao': { label: 'Large trade size', unit: 'τ', min: 0, max: 10_000_000, scale: 1 },
  'largeTx.minPoolPct': { label: 'Large trade share of pool', unit: '% of pool', min: 0, max: 100, scale: 100 },
  whaleTao: { label: 'Whale size', unit: 'τ', min: 0, max: 10_000_000, scale: 1 },
  'owner.minTao': { label: 'Owner trade size', unit: 'τ', min: 0, max: 10_000_000, scale: 1 },
  'wallets.minTao': { label: 'Wallet trade size', unit: 'τ', min: 0, max: 10_000_000, scale: 1 },
  'priceMove.pct': { label: 'Price move', unit: '%', min: 0.1, max: 1000, scale: 1 },
  'liquidity.pct': { label: 'Liquidity drop', unit: '%', min: 1, max: 100, scale: 1 },
};

export const NUM_FIELD_KEYS = Object.keys(NUM_FIELDS) as NumField[];

export function draftOf(settings: AlertSettings): RulesDraft {
  const { priceLevels: _levels, ...rest } = settings;
  return structuredClone(rest);
}

export function readNum(d: RulesDraft, f: NumField): number {
  switch (f) {
    case 'largeTx.minTao':
      return d.largeTx.minTao;
    case 'largeTx.minPoolPct':
      return d.largeTx.minPoolPct;
    case 'whaleTao':
      return d.whaleTao;
    case 'owner.minTao':
      return d.owner.minTao;
    case 'wallets.minTao':
      return d.wallets.minTao;
    case 'priceMove.pct':
      return d.priceMove.pct;
    case 'liquidity.pct':
      return d.liquidity.pct;
  }
}

export function writeNum(d: RulesDraft, f: NumField, v: number): RulesDraft {
  switch (f) {
    case 'largeTx.minTao':
      return { ...d, largeTx: { ...d.largeTx, minTao: v } };
    case 'largeTx.minPoolPct':
      return { ...d, largeTx: { ...d.largeTx, minPoolPct: v } };
    case 'whaleTao':
      return { ...d, whaleTao: v };
    case 'owner.minTao':
      return { ...d, owner: { ...d.owner, minTao: v } };
    case 'wallets.minTao':
      return { ...d, wallets: { ...d.wallets, minTao: v } };
    case 'priceMove.pct':
      return { ...d, priceMove: { ...d.priceMove, pct: v } };
    case 'liquidity.pct':
      return { ...d, liquidity: { ...d.liquidity, pct: v } };
  }
}

/** Display text of a stored value (no floating-point noise: 0.0015 × 100 → "0.15"). */
export function numText(f: NumField, stored: number): string {
  return decimalText(Number((stored * NUM_FIELDS[f].scale).toPrecision(12)));
}

export type NumTexts = Record<NumField, string>;

export function textsOf(d: RulesDraft): NumTexts {
  const out = {} as NumTexts;
  for (const f of NUM_FIELD_KEYS) out[f] = numText(f, readNum(d, f));
  return out;
}

/** Parses an input: the stored value, or an error message. */
export function parseNum(f: NumField, text: string): { value: number } | { error: string } {
  const spec = NUM_FIELDS[f];
  if (text.trim() === '') return { error: 'Enter a number.' };
  const shown = parseDecimal(text);
  if (shown === null) return { error: 'Enter a number, such as 12.5.' };
  if (shown < spec.min || shown > spec.max) {
    return { error: `Between ${spec.min.toLocaleString('en-US')} and ${spec.max.toLocaleString('en-US')} ${spec.unit}.` };
  }
  return { value: Number((shown / spec.scale).toPrecision(12)) };
}

/** The draft with every input applied, or the errors by field. */
export function applyTexts(d: RulesDraft, texts: NumTexts): { draft: RulesDraft; errors: Partial<Record<NumField, string>> } {
  let draft = d;
  const errors: Partial<Record<NumField, string>> = {};
  for (const f of NUM_FIELD_KEYS) {
    const r = parseNum(f, texts[f]);
    if ('error' in r) errors[f] = r.error;
    else draft = writeNum(draft, f, r.value);
  }
  return { draft, errors };
}

/** Deep equality of plain JSON values. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.hasOwn(b, k) && sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Numeric fields the server normalized differently from what was sent, as "Label: sent → saved". */
export function adjustedFields(sent: RulesDraft, saved: RulesDraft): string[] {
  const out: string[] = [];
  for (const f of NUM_FIELD_KEYS) {
    const a = readNum(sent, f);
    const b = readNum(saved, f);
    if (Math.abs(a - b) > 1e-12 * Math.max(1, Math.abs(a))) {
      const spec = NUM_FIELDS[f];
      out.push(`${spec.label}: ${numText(f, a)} → ${numText(f, b)} ${spec.unit}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Price levels
// ---------------------------------------------------------------------------

/** Highest level price the server accepts (TAO per alpha); above it a save is refused. */
export const MAX_LEVEL_PRICE = 1_000_000;

/** Parses the level price field: the price (TAO per alpha), or an error message. */
export function parseLevelPrice(text: string): { value: number } | { error: string } {
  if (text.trim() === '') return { error: 'Enter a price above 0 (TAO per alpha).' };
  const p = parseDecimal(text);
  if (p === null) return { error: 'Enter a price such as 0.05 (TAO per alpha).' };
  if (!(p > 0)) return { error: 'Enter a price above 0 (TAO per alpha).' };
  if (p > MAX_LEVEL_PRICE) return { error: `At most ${MAX_LEVEL_PRICE.toLocaleString('en-US')} τ per α.` };
  return { value: p };
}

export function newRuleId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `pl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Signed distance from the current price to the level, as a fraction of the price. */
export function levelDistance(price: number | null, level: number): number | null {
  return price !== null && price > 0 ? level / price - 1 : null;
}

/** True when the price is already past the level, so the rule waits for the next crossing. */
export function alreadyPast(rule: Pick<PriceLevelRule, 'direction' | 'price'>, price: number | null): boolean {
  if (price === null) return false;
  return rule.direction === 'above' ? price >= rule.price : price <= rule.price;
}
