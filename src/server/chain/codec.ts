import { isHex } from '@polkadot/util';
import { decodeAddress } from '@polkadot/util-crypto';

/**
 * Conversions from raw chain integers to JS numbers.
 *
 * Chain amounts are u64/u128. Never call `.toNumber()` on them (it throws above
 * 2^53) and never rely on `.toJSON()` (hex for large values): read `.toBigInt()`
 * and convert here. Integer and fractional parts are converted separately so the
 * integer part stays exact for any magnitude.
 */

export const RAO = 1e9;
const RAO_BIG = 1_000_000_000n;
const Q32 = 2 ** 32;
const Q64 = 2 ** 64;
const PERQUINTILL_BIG = 1_000_000_000_000_000_000n;
const U64_MAX = 18446744073709551615;

/** Bittensor SS58 prefix (generic Substrate). */
export const SS58_PREFIX = 42;

/** b"modl": prefix of PalletId-derived accounts (subnet pools, lending custody, fee pots). */
const MODL = [0x6d, 0x6f, 0x64, 0x6c] as const;

function scaled(v: bigint, unit: bigint, unitFloat: number): number {
  return Number(v / unit) + Number(v % unit) / unitFloat;
}

/** rao (or alpha rao, 9 decimals) -> whole TAO / alpha. Works for negative i64/i128 values too. */
export function rao(v: bigint): number {
  return scaled(v, RAO_BIG, RAO);
}

/** Fixed point with 32 fractional bits (I96F32 / U96F32), e.g. moving_price, rootProp. Signed. */
export function i96f32(bits: bigint): number {
  const whole = bits >> 32n; // arithmetic shift: floor for negatives, so the remainder below is >= 0
  return Number(whole) + Number(bits - (whole << 32n)) / Q32;
}

/** Fixed point with 64 fractional bits (U64F64 / I64F64), e.g. gate info, fast EMA price. */
export function u64f64(bits: bigint): number {
  const whole = bits >> 64n;
  return Number(whole) + Number(bits - (whole << 64n)) / Q64;
}

/** Perquintill (parts per 1e18), e.g. swap balancer weights. */
export function perquintill(v: bigint): number {
  return scaled(v, PERQUINTILL_BIG, 1e18);
}

/** "u64::MAX parts" normalisation used by subnet emission weights. */
export function u64Parts(v: bigint): number {
  return Number(v) / U64_MAX;
}

/** Anything that yields numbers: a `Vec<Compact<u8>>` codec or a plain number array. */
export type ByteNumbers = ArrayLike<number | { toNumber(): number }>;

/** Vec<Compact<u8>> (dynamic-info names and symbols, may be multi-byte UTF-8) -> string. */
export function vecCompactU8ToStr(v: ByteNumbers): string {
  const bytes = new Uint8Array(v.length);
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    bytes[i] = typeof c === 'number' ? c : c.toNumber();
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Control, format (bidi overrides, zero-width spaces, BOM) and line/paragraph
 * separator characters, except the zero-width joiner that emoji sequences need.
 */
const UNSAFE_CHARS = /(?!\u200d)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * Text that anyone can write on chain (subnet names, symbols, identities), made
 * safe to show and to put into alert titles: NFC-normalized, unsafe characters
 * replaced by spaces, whitespace collapsed, trimmed, and capped at `max` code
 * points. Without this, a name holding newlines or bidi overrides could forge
 * the text of an alert ("OWNER BOUGHT" over "OWNER SOLD").
 */
export function cleanChainText(s: string, max: number): string {
  const t = s.normalize('NFC').replace(UNSAFE_CHARS, ' ').replace(/\s+/gu, ' ').trim();
  const cps = Array.from(t);
  return cps.length > max ? cps.slice(0, max).join('').trimEnd() : t;
}

/** `Bytes` codec (bare, without the length prefix) or raw bytes -> UTF-8 string. */
export function bytesToStr(b: Uint8Array | { toU8a(isBare?: boolean): Uint8Array }): string {
  const u8a = 'toU8a' in b && typeof b.toU8a === 'function' ? b.toU8a(true) : (b as Uint8Array);
  return Buffer.from(u8a).toString('utf8');
}

/** AccountId as SS58 string, raw bytes, or an AccountId codec. */
export type AccountLike = string | Uint8Array | { toU8a(): Uint8Array };

/** True when the AccountId32 starts with the bytes "modl" (a pallet account, not a user). */
export function isModl(account: AccountLike): boolean {
  let u8a: Uint8Array;
  if (typeof account === 'string') {
    try {
      u8a = decodeAddress(account);
    } catch {
      return false;
    }
  } else {
    u8a = 'toU8a' in account && typeof account.toU8a === 'function' ? account.toU8a() : (account as Uint8Array);
  }
  return u8a.length >= MODL.length && MODL.every((b, i) => u8a[i] === b);
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;

/** SS58 check: base58, valid checksum, prefix 42 and a 32-byte account id. Rejects hex and raw keys. */
export function isValidAddress(s: string): boolean {
  if (typeof s !== 'string' || s.length < 40 || s.length > 60 || isHex(s) || !BASE58.test(s)) return false;
  try {
    return decodeAddress(s, false, SS58_PREFIX).length === 32;
  } catch {
    return false;
  }
}
