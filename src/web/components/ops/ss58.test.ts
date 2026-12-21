import { blake2AsU8a, checkAddress as polkadotCheck, decodeAddress, encodeAddress as polkadotEncode } from '@polkadot/util-crypto';
import { describe, expect, it } from 'vitest';
import { addressProblemText, base58Decode, base58Encode, blake2b512, checkAddress, encodeAddress, SS58_PREFIX } from './ss58';

/** Deterministic PRNG (mulberry32) so failures reproduce. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomBytes(next: () => number, n: number): Uint8Array {
  return Uint8Array.from({ length: n }, () => Math.floor(next() * 256));
}

const OWNER_64 = '5FRYKhbmfXPDoHdUUDMx27E3HuMvAzwjzFMMq3rNurUhAyS9';

describe('blake2b512', () => {
  it('matches the reference implementation for inputs of many lengths (multi-block included)', () => {
    const next = rng(1);
    for (const n of [0, 1, 7, 40, 41, 64, 127, 128, 129, 255, 256, 257, 300]) {
      const data = randomBytes(next, n);
      expect(Array.from(blake2b512(data)), `length ${n}`).toEqual(Array.from(blake2AsU8a(data, 512)));
    }
  });
});

describe('base58', () => {
  it('round-trips bytes, keeping leading zeros', () => {
    const next = rng(2);
    for (let i = 0; i < 50; i++) {
      const bytes = randomBytes(next, 1 + Math.floor(next() * 40));
      if (i % 5 === 0) bytes[0] = 0;
      const text = base58Encode(bytes);
      expect(Array.from(base58Decode(text) ?? [])).toEqual(Array.from(bytes));
    }
    expect(base58Encode(new Uint8Array([0, 0, 1]))).toBe('112');
  });

  it('rejects characters outside the alphabet', () => {
    expect(base58Decode('0abc')).toBeNull();
    expect(base58Decode('OIl')).toBeNull();
    expect(base58Decode('abc def')).toBeNull();
    expect(base58Decode('é')).toBeNull();
  });
});

describe('checkAddress', () => {
  it('accepts a known Bittensor coldkey as is', () => {
    expect(checkAddress(OWNER_64)).toEqual({ ok: true, address: OWNER_64, prefix: 42, converted: false });
    expect(checkAddress(`  ${OWNER_64}\n`)).toMatchObject({ ok: true, address: OWNER_64 });
  });

  it('agrees with @polkadot/util-crypto on random keys', () => {
    const next = rng(3);
    for (let i = 0; i < 200; i++) {
      const key = randomBytes(next, 32);
      const reference = polkadotEncode(key, SS58_PREFIX);
      expect(encodeAddress(key)).toBe(reference);
      const res = checkAddress(reference);
      expect(res).toEqual({ ok: true, address: reference, prefix: 42, converted: false });
    }
  });

  it('converts addresses of other networks to prefix 42', () => {
    const key = decodeAddress(OWNER_64);
    for (const prefix of [0, 2, 5, 63, 64, 255, 1000]) {
      const other = polkadotEncode(key, prefix);
      const res = checkAddress(other);
      expect(res, `prefix ${prefix}`).toEqual({ ok: true, address: OWNER_64, prefix, converted: true });
    }
  });

  it('rejects single-character typos exactly like the reference', () => {
    const next = rng(4);
    let rejected = 0;
    for (let i = 0; i < 300; i++) {
      const pos = Math.floor(next() * OWNER_64.length);
      const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
      const ch = alphabet[Math.floor(next() * alphabet.length)];
      if (ch === OWNER_64[pos]) continue;
      const typo = OWNER_64.slice(0, pos) + ch + OWNER_64.slice(pos + 1);
      const ours = checkAddress(typo);
      let theirs: boolean;
      try {
        theirs = decodeAddress(typo).length === 32;
      } catch {
        theirs = false;
      }
      expect(ours.ok, typo).toBe(theirs);
      if (!ours.ok) rejected++;
    }
    expect(rejected).toBeGreaterThan(250);
  });

  it('explains each kind of problem', () => {
    expect(checkAddress('')).toEqual({ ok: false, problem: 'empty' });
    expect(checkAddress('0x1234')).toEqual({ ok: false, problem: 'characters' });
    expect(checkAddress('5FRYKhbmfXPDoHdUUDMx27E3')).toEqual({ ok: false, problem: 'length' });
    expect(checkAddress(`${OWNER_64}${OWNER_64}`)).toEqual({ ok: false, problem: 'length' });
    expect(checkAddress(`${OWNER_64.slice(0, -1)}T`)).toEqual({ ok: false, problem: 'checksum' });
    expect(polkadotCheck(`${OWNER_64.slice(0, -1)}T`, 42)[0]).toBe(false);
    for (const p of ['empty', 'characters', 'length', 'checksum'] as const) expect(addressProblemText(p)).toMatch(/\.$/);
  });
});
