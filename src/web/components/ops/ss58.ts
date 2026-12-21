/**
 * SS58 account addresses in the browser: base58, the blake2b-512 checksum and
 * re-encoding to the Bittensor prefix (42). This gives forms and imports exact,
 * instant validation; the server validates again on save.
 *
 * Only 32-byte account ids are accepted (1- or 2-byte network prefix + 32-byte
 * key + 2-byte checksum). Addresses of other networks (e.g. Polkadot, prefix 0)
 * carry the same key and are converted to prefix 42.
 */

export const SS58_PREFIX = 42;

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const DIGIT = new Int8Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) DIGIT[ALPHABET.charCodeAt(i)] = i;

/** "SS58PRE": the checksum preimage prefix. */
const SS58_PRE = new Uint8Array([0x53, 0x53, 0x35, 0x38, 0x50, 0x52, 0x45]);
const KEY_BYTES = 32;
const CHECKSUM_BYTES = 2;

// ---------------------------------------------------------------------------
// Base58 (Bitcoin alphabet)
// ---------------------------------------------------------------------------

/** Decodes base58; null when a character is outside the alphabet. */
export function base58Decode(text: string): Uint8Array | null {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const digit = code < 128 ? DIGIT[code] : -1;
    if (digit < 0) return null;
    let carry = digit;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (let i = 0; i < text.length && text[i] === '1'; i++) bytes.push(0);
  return Uint8Array.from(bytes.reverse());
}

export function base58Encode(bytes: Uint8Array): string {
  const digits: number[] = [];
  for (const byte of bytes) {
    let carry = byte;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let out = '';
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) out += '1';
  for (let i = digits.length - 1; i >= 0; i--) out += ALPHABET[digits[i]];
  return out;
}

// ---------------------------------------------------------------------------
// BLAKE2b-512 (RFC 7693, unkeyed). 64-bit words are (low, high) 32-bit pairs.
// ---------------------------------------------------------------------------

const IV = new Uint32Array([
  0xf3bcc908, 0x6a09e667, 0x84caa73b, 0xbb67ae85, 0xfe94f82b, 0x3c6ef372, 0x5f1d36f1, 0xa54ff53a, 0xade682d1, 0x510e527f,
  0x2b3e6c1f, 0x9b05688c, 0xfb41bd6b, 0x1f83d9ab, 0x137e2179, 0x5be0cd19,
]);

// prettier-ignore
const SIGMA = new Uint8Array([
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3,
  11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4,
  7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8,
  9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13,
  2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9,
  12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11,
  13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10,
  6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5,
  10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0,
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3,
]);

/** v[a] += v[b] (64-bit). */
function add64(v: Uint32Array, a: number, b: number): void {
  const lo = v[a] + v[b];
  v[a + 1] = v[a + 1] + v[b + 1] + (lo >= 0x100000000 ? 1 : 0);
  v[a] = lo;
}

/** v[a] += (lo, hi) (64-bit). */
function add64c(v: Uint32Array, a: number, lo: number, hi: number): void {
  const sum = v[a] + lo;
  v[a + 1] = v[a + 1] + hi + (sum >= 0x100000000 ? 1 : 0);
  v[a] = sum;
}

function mix(v: Uint32Array, m: Uint32Array, a: number, b: number, c: number, d: number, x: number, y: number): void {
  add64(v, a, b);
  add64c(v, a, m[x], m[x + 1]);
  // d = rotr64(d ^ a, 32)
  let lo = v[d] ^ v[a];
  let hi = v[d + 1] ^ v[a + 1];
  v[d] = hi;
  v[d + 1] = lo;
  add64(v, c, d);
  // b = rotr64(b ^ c, 24)
  lo = v[b] ^ v[c];
  hi = v[b + 1] ^ v[c + 1];
  v[b] = (lo >>> 24) ^ (hi << 8);
  v[b + 1] = (hi >>> 24) ^ (lo << 8);
  add64(v, a, b);
  add64c(v, a, m[y], m[y + 1]);
  // d = rotr64(d ^ a, 16)
  lo = v[d] ^ v[a];
  hi = v[d + 1] ^ v[a + 1];
  v[d] = (lo >>> 16) ^ (hi << 16);
  v[d + 1] = (hi >>> 16) ^ (lo << 16);
  add64(v, c, d);
  // b = rotr64(b ^ c, 63)
  lo = v[b] ^ v[c];
  hi = v[b + 1] ^ v[c + 1];
  v[b] = (hi >>> 31) ^ (lo << 1);
  v[b + 1] = (lo >>> 31) ^ (hi << 1);
}

function compress(h: Uint32Array, block: Uint8Array, counter: number, last: boolean): void {
  const v = new Uint32Array(32);
  const m = new Uint32Array(32);
  for (let i = 0; i < 16; i++) {
    v[i] = h[i];
    v[i + 16] = IV[i];
  }
  v[24] ^= counter >>> 0;
  v[25] ^= Math.floor(counter / 0x100000000);
  if (last) {
    v[28] = ~v[28];
    v[29] = ~v[29];
  }
  for (let i = 0; i < 32; i++) {
    const o = i * 4;
    m[i] = block[o] | (block[o + 1] << 8) | (block[o + 2] << 16) | (block[o + 3] << 24);
  }
  for (let r = 0; r < 12; r++) {
    const s = r * 16;
    mix(v, m, 0, 8, 16, 24, SIGMA[s] * 2, SIGMA[s + 1] * 2);
    mix(v, m, 2, 10, 18, 26, SIGMA[s + 2] * 2, SIGMA[s + 3] * 2);
    mix(v, m, 4, 12, 20, 28, SIGMA[s + 4] * 2, SIGMA[s + 5] * 2);
    mix(v, m, 6, 14, 22, 30, SIGMA[s + 6] * 2, SIGMA[s + 7] * 2);
    mix(v, m, 0, 10, 20, 30, SIGMA[s + 8] * 2, SIGMA[s + 9] * 2);
    mix(v, m, 2, 12, 22, 24, SIGMA[s + 10] * 2, SIGMA[s + 11] * 2);
    mix(v, m, 4, 14, 16, 26, SIGMA[s + 12] * 2, SIGMA[s + 13] * 2);
    mix(v, m, 6, 8, 18, 28, SIGMA[s + 14] * 2, SIGMA[s + 15] * 2);
  }
  for (let i = 0; i < 16; i++) h[i] = h[i] ^ v[i] ^ v[i + 16];
}

/** Unkeyed BLAKE2b with a 64-byte digest. */
export function blake2b512(input: Uint8Array): Uint8Array {
  const h = Uint32Array.from(IV);
  h[0] ^= 0x01010000 ^ 64; // depth 1, fanout 1, no key, 64-byte digest
  const block = new Uint8Array(128);
  let offset = 0;
  // Every full block except the last one is compressed as "not last".
  while (input.length - offset > 128) {
    block.set(input.subarray(offset, offset + 128));
    offset += 128;
    compress(h, block, offset, false);
  }
  block.fill(0);
  block.set(input.subarray(offset));
  compress(h, block, input.length, true);
  const out = new Uint8Array(64);
  for (let i = 0; i < 64; i++) out[i] = h[i >> 2] >>> (8 * (i & 3));
  return out;
}

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

export type AddressProblem = 'empty' | 'characters' | 'length' | 'checksum';

export type AddressCheck =
  | {
      ok: true;
      /** The address encoded with the Bittensor prefix (42). */
      address: string;
      /** Network prefix of the input. */
      prefix: number;
      /** True when the input used another prefix and was re-encoded. */
      converted: boolean;
    }
  | { ok: false; problem: AddressProblem };

const PROBLEM_TEXT: Record<AddressProblem, string> = {
  empty: 'Enter an SS58 address.',
  characters: 'Addresses use base58 characters only (no 0, O, I or l, no spaces).',
  length: 'That is not the length of an SS58 account address.',
  checksum: 'The checksum does not match: check the address for a typo.',
};

export function addressProblemText(problem: AddressProblem): string {
  return PROBLEM_TEXT[problem];
}

function checksum(payload: Uint8Array): Uint8Array {
  const pre = new Uint8Array(SS58_PRE.length + payload.length);
  pre.set(SS58_PRE);
  pre.set(payload, SS58_PRE.length);
  return blake2b512(pre).subarray(0, CHECKSUM_BYTES);
}

/** Encodes a 32-byte account id with a 1-byte prefix (0..63). */
export function encodeAddress(key: Uint8Array, prefix = SS58_PREFIX): string {
  if (key.length !== KEY_BYTES || !Number.isInteger(prefix) || prefix < 0 || prefix > 63) throw new RangeError('Invalid key or prefix');
  const payload = new Uint8Array(1 + KEY_BYTES);
  payload[0] = prefix;
  payload.set(key, 1);
  const sum = checksum(payload);
  const full = new Uint8Array(payload.length + CHECKSUM_BYTES);
  full.set(payload);
  full.set(sum, payload.length);
  return base58Encode(full);
}

/** Validates an SS58 account address of any network and returns it with prefix 42. */
export function checkAddress(input: string): AddressCheck {
  const text = input.trim();
  if (text === '') return { ok: false, problem: 'empty' };
  if (text.length > 60) return { ok: false, problem: 'length' };
  const data = base58Decode(text);
  if (data === null) return { ok: false, problem: 'characters' };
  if (data.length < 1) return { ok: false, problem: 'length' };

  let prefix: number;
  let prefixLen: number;
  if (data[0] < 64) {
    prefix = data[0];
    prefixLen = 1;
  } else if (data[0] < 128 && data.length > 1) {
    prefix = ((data[0] & 0x3f) << 2) | (data[1] >> 6) | ((data[1] & 0x3f) << 8);
    prefixLen = 2;
  } else {
    return { ok: false, problem: 'length' };
  }
  if (data.length !== prefixLen + KEY_BYTES + CHECKSUM_BYTES) return { ok: false, problem: 'length' };

  const payload = data.subarray(0, prefixLen + KEY_BYTES);
  const sum = checksum(payload);
  if (sum[0] !== data[prefixLen + KEY_BYTES] || sum[1] !== data[prefixLen + KEY_BYTES + 1]) return { ok: false, problem: 'checksum' };

  if (prefix === SS58_PREFIX) return { ok: true, address: text, prefix, converted: false };
  return { ok: true, address: encodeAddress(payload.subarray(prefixLen), SS58_PREFIX), prefix, converted: true };
}
