import { u8aToHex } from '@polkadot/util';
import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';
import { describe, expect, it } from 'vitest';
import { bytesToStr, cleanChainText, i96f32, isModl, isValidAddress, perquintill, rao, u64f64, u64Parts, vecCompactU8ToStr } from './codec.js';

// Live finney accounts (A_market.md / B_events.md)
const POOL_135 = '5EYCAe5jLQhn6ofDSwTtFK4UAQ6CBUcoHrtMYXQj9SSmEgDM'; // subnet 135 pool (PalletId "modl...")
const SN64_OWNER = '5FRYKhbmfXPDoHdUUDMx27E3HuMvAzwjzFMMq3rNurUhAyS9';
const SN64_OWNER_HOTKEY = '5CS3g6nVJM6ouns8n9buN9CzFf2C1YDHVcVGRcxoirKs2xbV';

describe('rao', () => {
  it('converts rao to whole units', () => {
    expect(rao(1_000_000_000n)).toBe(1);
    expect(rao(1n)).toBe(1e-9);
    expect(rao(0n)).toBe(0);
    expect(rao(178_881_190_694_614n)).toBeCloseTo(178_881.190694614, 9);
  });

  it('keeps precision above 2^53 rao (total issuance, u128 volume)', () => {
    expect(rao(11_853_034_058_664_508n)).toBeCloseTo(11_853_034.058664508, 7);
    expect(rao(61_610_551_138_089_673n)).toBeCloseTo(61_610_551.138089673, 7);
    expect(rao(2n ** 100n)).toBeCloseTo(2 ** 100 / 1e9, -10);
  });

  it('handles negative i64 values (SubnetTaoFlow)', () => {
    expect(rao(-1_500_000_000n)).toBe(-1.5);
    expect(rao(-80_511_120_000_000n)).toBeCloseTo(-80_511.12, 9);
  });
});

describe('fixed point', () => {
  it('i96f32: moving price bits / 2^32 (SN64 sample)', () => {
    expect(i96f32(228_265_530n)).toBeCloseTo(0.0531472, 7);
    expect(i96f32(3n << 31n)).toBe(1.5);
    expect(i96f32(0n)).toBe(0);
  });

  it('i96f32: negative values (credited flow R, SN1 = -64.08 TAO)', () => {
    expect(i96f32(-(3n << 31n))).toBe(-1.5);
    expect(i96f32(-275_228_223_689_333_356_113n) / 1e9).toBeCloseTo(-64.08, 2);
  });

  it('u64f64: bits / 2^64 (credited flow U, SN1 = 100.96 TAO)', () => {
    expect(u64f64(1n << 64n)).toBe(1);
    expect(u64f64((1n << 64n) / 4n)).toBe(0.25);
    expect(u64f64((3n << 64n) / 2n)).toBe(1.5);
    expect(u64f64(1_862_340_264_341_214_974_712_235_249_807n) / 1e9).toBeCloseTo(100.96, 2);
  });

  it('perquintill: parts per 1e18 (swap balancer weight)', () => {
    expect(perquintill(500_000_000_000_000_000n)).toBe(0.5);
    expect(perquintill(499_999_642_500_000_000n)).toBeCloseTo(0.4999996425, 12);
    expect(perquintill(10n ** 18n)).toBe(1);
  });

  it('u64Parts: parts of u64::MAX (emission weights)', () => {
    expect(u64Parts(2n ** 64n - 1n)).toBe(1);
    expect(u64Parts((2n ** 64n - 1n) / 2n)).toBeCloseTo(0.5, 12);
    expect(u64Parts(0n)).toBe(0);
  });
});

describe('bytes', () => {
  it('vecCompactU8ToStr decodes plain and multi-byte names', () => {
    expect(vecCompactU8ToStr([67, 104, 117, 116, 101, 115])).toBe('Chutes');
    expect(vecCompactU8ToStr([216, 180])).toBe('ش');
    expect(vecCompactU8ToStr([206, 164])).toBe('Τ');
    expect(vecCompactU8ToStr([])).toBe('');
  });

  it('vecCompactU8ToStr accepts Compact<u8> codecs', () => {
    const codecs = [...Buffer.from('Apex')].map((b) => ({ toNumber: () => b }));
    expect(vecCompactU8ToStr(codecs)).toBe('Apex');
  });

  it('bytesToStr reads raw bytes and bare codec bytes', () => {
    expect(bytesToStr(new Uint8Array(Buffer.from('https://chutes.ai')))).toBe('https://chutes.ai');
    const bytes = new Uint8Array(Buffer.from('Gradients'));
    const withPrefix = new Uint8Array([bytes.length << 2, ...bytes]);
    const codec = { toU8a: (isBare?: boolean) => (isBare ? bytes : withPrefix) };
    expect(bytesToStr(codec)).toBe('Gradients');
  });
});

describe('accounts', () => {
  it('isModl detects pallet accounts in every input form', () => {
    expect(isModl(POOL_135)).toBe(true);
    expect(isModl(decodeAddress(POOL_135))).toBe(true);
    expect(isModl({ toU8a: () => decodeAddress(POOL_135) })).toBe(true);
    expect(isModl(new Uint8Array([...Buffer.from('modlsubtensr'), ...new Uint8Array(20)]))).toBe(true);
  });

  it('isModl is false for user accounts and garbage', () => {
    expect(isModl(SN64_OWNER)).toBe(false);
    expect(isModl({ toU8a: () => decodeAddress(SN64_OWNER_HOTKEY) })).toBe(false);
    expect(isModl('not-an-address')).toBe(false);
    expect(isModl(new Uint8Array(0))).toBe(false);
  });

  it('isValidAddress accepts prefix-42 SS58 account ids', () => {
    expect(isValidAddress(SN64_OWNER)).toBe(true);
    expect(isValidAddress(SN64_OWNER_HOTKEY)).toBe(true);
    expect(isValidAddress(POOL_135)).toBe(true);
  });

  it('isValidAddress rejects bad checksums, other prefixes, hex and junk', () => {
    const flipped = SN64_OWNER.slice(0, 10) + (SN64_OWNER[10] === 'a' ? 'b' : 'a') + SN64_OWNER.slice(11);
    expect(isValidAddress(flipped)).toBe(false);
    expect(isValidAddress(encodeAddress(decodeAddress(SN64_OWNER), 0))).toBe(false); // Polkadot prefix
    expect(isValidAddress(encodeAddress(decodeAddress(SN64_OWNER), 2))).toBe(false); // Kusama prefix
    expect(isValidAddress(u8aToHex(decodeAddress(SN64_OWNER)))).toBe(false);
    expect(isValidAddress('')).toBe(false);
    expect(isValidAddress('hello')).toBe(false);
    expect(isValidAddress(`${SN64_OWNER} `)).toBe(false);
    expect(isValidAddress(encodeAddress(new Uint8Array(8).fill(1), 42))).toBe(false); // short account index
  });
});

describe('cleanChainText', () => {
  it('turns newlines, bidi overrides and zero-width characters into single spaces', () => {
    expect(cleanChainText('Foo: OWNER BOUGHT\n\n\n.', 64)).toBe('Foo: OWNER BOUGHT .');
    expect(cleanChainText('a\u202eb\u2066c\u200bd\ufeffe', 64)).toBe('a b c d e');
    expect(cleanChainText('line\u2028para\u2029end\u0085x', 64)).toBe('line para end x');
  });

  it('keeps ordinary Unicode, emoji sequences and normalizes to NFC', () => {
    expect(cleanChainText('  Chutes  τ α 日本 ', 64)).toBe('Chutes τ α 日本');
    expect(cleanChainText('👩\u200d💻 dev', 64)).toBe('👩\u200d💻 dev');
    expect(cleanChainText('e\u0301', 64)).toBe('\u00e9');
  });

  it('caps by code points without splitting a surrogate pair', () => {
    expect(cleanChainText('abcdef', 3)).toBe('abc');
    expect(cleanChainText('😀😀😀', 2)).toBe('😀😀');
    expect(cleanChainText('ab cd', 3)).toBe('ab');
  });
});
