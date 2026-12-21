/**
 * Number, time and label formatting for the UI. Pure functions with no DOM
 * access (unit-tested in format.test.ts).
 *
 * Conventions: missing values render as "—"; negatives use the true minus
 * sign (U+2212); grouping is en-US so columns look the same for every user.
 */
import type { TxKind, TxRecord } from '../../shared/types';
import { ROOT_NETUID } from '../../shared/types';

export const DASH = '—';
export const MINUS = '\u2212';
const NBSP = '\u00a0';

type Num = number | null | undefined;

export interface AmountOpts {
  /**
   * Abbreviate large amounts (τ1.23K, τ12.3K) instead of only from 1M up, for
   * tight places such as cards and list rows: TAO from 1K, alpha and USD from 10K.
   */
  compact?: boolean;
  /** Prefix positive values with "+". */
  sign?: boolean;
  /** Fixed fraction digits (overrides the adaptive rules). */
  decimals?: number;
}

const nfCache = new Map<string, Intl.NumberFormat>();

function nf(minFrac: number, maxFrac: number): Intl.NumberFormat {
  const key = `${minFrac}:${maxFrac}`;
  let f = nfCache.get(key);
  if (f === undefined) {
    f = new Intl.NumberFormat('en-US', { minimumFractionDigits: minFrac, maximumFractionDigits: maxFrac });
    nfCache.set(key, f);
  }
  return f;
}

const compactFmt = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 });

export function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** Fraction digits needed to show `sig` significant digits of a positive number. */
function sigDecimals(abs: number, sig: number): number {
  if (abs === 0) return 0;
  return Math.max(0, Math.min(12, sig - 1 - Math.floor(Math.log10(abs))));
}

/** Sign prefix for a formatted magnitude; values that round to zero get none. */
function signPrefix(v: number, body: string, plus: boolean): string {
  if (!/[1-9]/.test(body)) return '';
  if (v < 0) return MINUS;
  return plus ? '+' : '';
}

function fixed(abs: number, decimals: number): string {
  const d = Math.max(0, Math.min(12, Math.round(decimals)));
  return nf(d, d).format(abs);
}

// ---------------------------------------------------------------------------
// Amounts
// ---------------------------------------------------------------------------

/** Compact TAO amounts abbreviate from here up (τ1.23K). */
export const TAO_COMPACT_FROM = 1000;

/** TAO amount: "τ1,234.56", "τ12,346", "τ1.23M" (compact: "τ1.23K", "τ12.3K"), "τ0.0123". */
export function fmtTao(v: Num, opts: AmountOpts = {}): string {
  if (!isFiniteNum(v)) return DASH;
  const abs = Math.abs(v);
  let body: string;
  if (opts.decimals !== undefined) body = fixed(abs, opts.decimals);
  else if (abs >= 1e6 || (opts.compact && abs >= TAO_COMPACT_FROM)) body = compactFmt.format(abs);
  else if (abs >= 1e4) body = nf(0, 0).format(abs);
  else if (abs >= 1) body = nf(2, 2).format(abs);
  else if (abs === 0) body = '0';
  else if (abs >= 0.01) body = nf(2, 4).format(abs);
  else body = fixed(abs, sigDecimals(abs, 2));
  return `${signPrefix(v, body, opts.sign ?? false)}τ${body}`;
}

/** Alpha amount with the subnet symbol as a suffix: "1,235 α", "12.50 α", "1.23M α". */
export function fmtAlpha(v: Num, symbol = 'α', opts: AmountOpts = {}): string {
  if (!isFiniteNum(v)) return DASH;
  const abs = Math.abs(v);
  let body: string;
  if (opts.decimals !== undefined) body = fixed(abs, opts.decimals);
  else if (abs >= 1e6 || (opts.compact && abs >= 1e4)) body = compactFmt.format(abs);
  else if (abs >= 1000) body = nf(0, 0).format(abs);
  else if (abs >= 1) body = nf(2, 2).format(abs);
  else if (abs === 0) body = '0';
  else body = fixed(abs, sigDecimals(abs, 3));
  const sym = symbol.trim() === '' ? 'α' : symbol.trim();
  return `${signPrefix(v, body, opts.sign ?? false)}${body}${NBSP}${sym}`;
}

/** US dollars: "$168.75", "$12,345", "$1.23M", "$0.0523". */
export function fmtUsd(v: Num, opts: AmountOpts = {}): string {
  if (!isFiniteNum(v)) return DASH;
  const abs = Math.abs(v);
  let body: string;
  if (opts.decimals !== undefined) body = fixed(abs, opts.decimals);
  else if (abs >= 1e6 || (opts.compact && abs >= 1e4)) body = compactFmt.format(abs);
  else if (abs >= 1000) body = nf(0, 0).format(abs);
  else if (abs >= 1 || abs === 0) body = nf(2, 2).format(abs);
  else body = nf(2, Math.max(2, sigDecimals(abs, 3))).format(abs);
  return `${signPrefix(v, body, opts.sign ?? false)}$${body}`;
}

/**
 * Price in TAO per alpha with a fixed number of significant digits, so tiny
 * prices stay readable: 0.004865 → "0.004865", 0.052331 → "0.05233", 1 → "1.000".
 */
export function fmtPrice(p: Num, opts: { sig?: number; unit?: boolean } = {}): string {
  if (!isFiniteNum(p)) return DASH;
  const abs = Math.abs(p);
  const body = abs === 0 ? '0' : fixed(abs, sigDecimals(abs, opts.sig ?? 4));
  return `${signPrefix(p, body, false)}${opts.unit ? 'τ' : ''}${body}`;
}

/** Fraction as a percentage: 0.0523 → "5.23%" ({ sign: true } → "+5.23%"); adaptive decimals. */
export function fmtPct(fraction: Num, opts: { sign?: boolean; decimals?: number } = {}): string {
  if (!isFiniteNum(fraction)) return DASH;
  const pct = fraction * 100;
  const abs = Math.abs(pct);
  const d = opts.decimals ?? (abs < 10 ? 2 : abs < 100 ? 1 : 0);
  const body = fixed(abs, d);
  return `${signPrefix(pct, body, opts.sign ?? false)}${body}%`;
}

/** Plain compact number: 999 → "999", 1234 → "1.23K", 1.5e6 → "1.5M". */
export function fmtCompact(v: Num, opts: { sign?: boolean } = {}): string {
  if (!isFiniteNum(v)) return DASH;
  const abs = Math.abs(v);
  const body = abs < 1000 ? nf(0, 2).format(abs) : compactFmt.format(abs);
  return `${signPrefix(v, body, opts.sign ?? false)}${body}`;
}

/** Grouped number: 1234.567 → "1,234.57"; fixed decimals with { decimals }. */
export function fmtNum(v: Num, opts: { decimals?: number; sign?: boolean } = {}): string {
  if (!isFiniteNum(v)) return DASH;
  const abs = Math.abs(v);
  const body = opts.decimals !== undefined ? fixed(abs, opts.decimals) : nf(0, 2).format(abs);
  return `${signPrefix(v, body, opts.sign ?? false)}${body}`;
}

/** Count with its noun: plural(1, 'wallet') → "1 wallet", plural(3, 'subnet') → "3 subnets". */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${fmtNum(n)} ${n === 1 ? one : many}`;
}

/** Block number: "#9,768,133". */
export function fmtBlock(n: Num): string {
  if (!isFiniteNum(n)) return DASH;
  return `#${nf(0, 0).format(n)}`;
}

/** Amount in the user's display currency (USD needs a TAO/USD rate, else TAO). */
export function fmtValue(tao: Num, currency: 'tao' | 'usd', taoUsd: Num, opts: AmountOpts = {}): string {
  if (currency === 'usd' && isFiniteNum(taoUsd) && isFiniteNum(tao)) return fmtUsd(tao * taoUsd, opts);
  return fmtTao(tao, opts);
}

/** Smallest TAO amount a list shows as a number; smaller ones read "<τ0.0001". */
export const TAO_DUST = 0.0001;
/** Smallest pool share shown as a number; smaller ones read "<0.01%". */
export const SHARE_FLOOR = 0.0001;

/** Exact TAO amount to the rao (9 decimals), trailing zeros trimmed: "τ0.000000003". */
export function fmtTaoExact(v: Num): string {
  if (!isFiniteNum(v)) return DASH;
  const abs = Math.abs(v);
  const body = abs.toFixed(9).replace(/\.?0+$/, '');
  return `${signPrefix(v, body, false)}τ${nf(0, 9).format(Number(body))}`;
}

/** A cell's text plus the exact value for its tooltip (null when the text is already exact enough). */
export interface CellText {
  text: string;
  title: string | null;
}

/** TAO amount for a list cell: dust reads "<τ0.0001" with the exact amount as the title. */
export function fmtTaoCell(v: Num, opts: AmountOpts = {}): CellText {
  if (isFiniteNum(v) && v > 0 && v < TAO_DUST && opts.decimals === undefined) {
    return { text: `<τ${TAO_DUST}`, title: fmtTaoExact(v) };
  }
  return { text: fmtTao(v, opts), title: null };
}

/**
 * Pool share (fraction) for a list cell: a tiny share reads "<0.01%" instead of
 * "0.00%", and a row that put no TAO through the pool (a burn) reads "—".
 */
export function fmtShareCell(fraction: Num): CellText {
  if (fraction === 0) return { text: '—', title: 'No TAO went through the pool' };
  if (isFiniteNum(fraction) && fraction > 0 && fraction < SHARE_FLOOR) {
    return { text: `<${fmtPct(SHARE_FLOOR)}`, title: fmtPct(fraction, { decimals: 6 }) };
  }
  return { text: fmtPct(fraction), title: null };
}

const ALPHA_ONLY_VERB: Partial<Record<TxKind, string>> = { burn: 'burned', recycle: 'recycled' };

/**
 * The amount of a transaction row. Rows that move no TAO but do move alpha
 * (burns, recycles, stake transfers) show the alpha ("1,234 α burned"; without
 * the verb when `verb` is false, e.g. next to a BURN badge) instead of "τ0";
 * TAO dust reads "<τ0.0001". `unit` says which amount the text shows.
 */
export function txAmountCell(
  tx: Pick<TxRecord, 'tao' | 'alpha' | 'kind'>,
  symbol: string,
  opts: { compact?: boolean; verb?: boolean } = {},
): CellText & { unit: 'tao' | 'alpha' } {
  if (tx.tao === 0 && isFiniteNum(tx.alpha) && tx.alpha > 0) {
    const verb = ALPHA_ONLY_VERB[tx.kind];
    const amount = fmtAlpha(tx.alpha, symbol, { compact: opts.compact });
    const exact = fmtAlpha(tx.alpha, symbol, { decimals: tx.alpha >= 1 ? 4 : 9 });
    return {
      text: verb && opts.verb !== false ? `${amount} ${verb}` : amount,
      title: `No TAO moved: ${exact}${verb ? ` ${verb}` : ''}`,
      unit: 'alpha',
    };
  }
  return { ...fmtTaoCell(tx.tao, { compact: opts.compact }), unit: 'tao' };
}

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

/** Compact age: "now", "12s", "5m", "3h", "2d" ({ suffix: true } → "5m ago"). */
export function timeAgo(ts: Num, now: number = Date.now(), opts: { suffix?: boolean } = {}): string {
  if (!isFiniteNum(ts)) return DASH;
  const s = Math.floor((now - ts) / 1000);
  if (s < 1) return 'now';
  let out: string;
  if (s < 60) out = `${s}s`;
  else if (s < 3600) out = `${Math.floor(s / 60)}m`;
  else if (s < 86_400) out = `${Math.floor(s / 3600)}h`;
  else out = `${Math.floor(s / 86_400)}d`;
  return opts.suffix ? `${out} ago` : out;
}

/** Duration: "45s", "3m 20s", "2h 5m", "3d 4h". */
export function fmtDuration(ms: Num): string {
  if (!isFiniteNum(ms)) return DASH;
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const dateTimeFmt = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const fullFmt = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

/** Local wall-clock time, 24h: "19:35:12". */
export function fmtTime(ts: Num): string {
  return isFiniteNum(ts) ? timeFmt.format(ts) : DASH;
}

/** Local short date and time: "Dec 20, 19:35". */
export function fmtDateTime(ts: Num): string {
  return isFiniteNum(ts) ? dateTimeFmt.format(ts) : DASH;
}

/** Local full timestamp for tooltips: "Dec 20, 2026, 19:35:12". */
export function fmtTimestamp(ts: Num): string {
  return isFiniteNum(ts) ? fullFmt.format(ts) : DASH;
}

const dateFmt = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

/** Local date: "Dec 20, 2026". */
export function fmtDate(ts: Num): string {
  return isFiniteNum(ts) ? dateFmt.format(ts) : DASH;
}

const clockFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dayFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const monthFmt = new Intl.DateTimeFormat(undefined, { month: 'short', year: 'numeric' });

/** Absolute age label: "19:35" within the last day, "Dec 19" this year, "Dec 2025" before. */
export function fmtClock(ts: Num, now: number = Date.now()): string {
  if (!isFiniteNum(ts)) return DASH;
  if (Math.abs(now - ts) < 86_400_000) return clockFmt.format(ts);
  return new Date(ts).getFullYear() === new Date(now).getFullYear() ? dayFmt.format(ts) : monthFmt.format(ts);
}

// ---------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------

/** Up to two initials of a name ("Opentensor Foundation" → "OF"); null without letters or digits. */
export function initialsOf(name: string | null | undefined): string | null {
  const words = (name ?? '').match(/[\p{L}\p{N}]+/gu) ?? [];
  const letters = words.slice(0, 2).map((w) => [...w][0].toUpperCase());
  return letters.length > 0 ? letters.join('') : null;
}

/** "5F3sa2TJAWMqDhXG6jhV4N8ko9SxwGy8TpaNS1repo5EYjQX" → "5F3s…YjQX". */
export function shortAddr(addr: string | null | undefined, head = 4, tail = 4): string {
  if (!addr) return DASH;
  if (addr.length <= head + tail + 1) return addr;
  return `${addr.slice(0, head)}…${addr.slice(-tail)}`;
}

/** Cheap shape check for an SS58 address (base58, 46–48 chars). The server validates for real. */
export function looksLikeSs58(s: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{46,48}$/.test(s.trim());
}

/** "SN64" or "SN64 · Chutes". */
export function subnetLabel(netuid: number, name?: string | null): string {
  const n = name?.trim();
  return n ? `SN${netuid} · ${n}` : `SN${netuid}`;
}

/** Parses "1, 4, 8-12" into unique netuids (0..65535, ranges capped at 1024 items). */
export function parseNetuidList(spec: string): number[] {
  const out = new Set<number>();
  for (const part of spec.split(/[\s,;]+/).filter(Boolean)) {
    const range = /^(?:sn)?(\d{1,5})-(?:sn)?(\d{1,5})$/i.exec(part);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      for (let i = Math.min(a, b); i <= Math.max(a, b) && out.size < 1024; i++) out.add(i);
      continue;
    }
    const single = /^(?:sn)?(\d{1,5})$/i.exec(part);
    if (single) out.add(Number(single[1]));
  }
  return [...out].filter((n) => n >= 0 && n <= 65535);
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

/** Human names for each record kind (filters, tooltips). */
export const TX_KIND_LABELS: Record<TxKind, string> = {
  buy: 'Buy',
  sell: 'Sell',
  root_stake: 'Root stake',
  root_unstake: 'Root unstake',
  fee_sell: 'Fee sale',
  move: 'Stake move',
  swap: 'Stake swap',
  transfer: 'Stake transfer',
  buy_burn: 'Buy and burn',
  burn: 'Burn',
  recycle: 'Recycle',
  basket_swap: 'Basket swap',
  gamma_mint: 'Gamma mint',
  short_open: 'Short open',
  short_close: 'Short close',
  long_open: 'Long open',
  long_close: 'Long close',
  limit_order: 'Limit order',
  tao_transfer: 'TAO transfer',
};

/** Badge words for rows without a pool direction. */
const NEUTRAL_TEXT: Record<TxKind, string> = {
  buy: 'BUY',
  sell: 'SELL',
  root_stake: 'STAKE',
  root_unstake: 'UNSTAKE',
  fee_sell: 'FEE',
  move: 'MOVE',
  swap: 'SWAP',
  transfer: 'XFER',
  buy_burn: 'BURN',
  burn: 'BURN',
  recycle: 'RECYCLE',
  basket_swap: 'BASKET',
  gamma_mint: 'MINT',
  short_open: 'SHORT',
  short_close: 'COVER',
  long_open: 'LONG',
  long_close: 'CLOSE',
  limit_order: 'LIMIT',
  tao_transfer: 'TAO XFER',
};

const COMPOSITE: ReadonlySet<TxKind> = new Set<TxKind>(['move', 'swap', 'transfer', 'basket_swap']);

export interface TxLabel {
  /** Badge word: BUY / SELL (STAKE / UNSTAKE on root) or a neutral kind word. */
  text: string;
  variant: 'buy' | 'sell' | 'neutral';
  /** Extra context, e.g. "move from SN4", "fee", "short open"; null for plain trades. */
  note: string | null;
}

/**
 * The direction word always leads (so direction never depends on color);
 * the kind goes into `note`. Root rows read STAKE / UNSTAKE.
 */
export function txLabel(tx: Pick<TxRecord, 'kind' | 'side' | 'netuid' | 'originNetuid' | 'destNetuid'>): TxLabel {
  const kindNote = TX_KIND_LABELS[tx.kind].toLowerCase();
  if (tx.side === 'neutral') {
    let note: string | null = null;
    if (COMPOSITE.has(tx.kind) && tx.netuid !== null) note = `${kindNote} on SN${tx.netuid}`;
    return { text: NEUTRAL_TEXT[tx.kind], variant: 'neutral', note };
  }
  const isRoot = tx.netuid === ROOT_NETUID;
  const buy = tx.side === 'buy';
  const text = isRoot ? (buy ? 'STAKE' : 'UNSTAKE') : buy ? 'BUY' : 'SELL';
  let note: string | null = null;
  if (COMPOSITE.has(tx.kind)) {
    const other = buy ? tx.originNetuid : tx.destNetuid;
    note = other !== null ? `${kindNote} ${buy ? 'from' : 'to'} SN${other}` : kindNote;
  } else if (!['buy', 'sell', 'root_stake', 'root_unstake'].includes(tx.kind)) {
    note = tx.kind === 'fee_sell' ? 'fee' : kindNote;
  }
  return { text, variant: buy ? 'buy' : 'sell', note };
}
