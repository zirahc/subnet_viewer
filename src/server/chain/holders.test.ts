import { compactToU8a, u8aConcat } from '@polkadot/util';
import { encodeAddress } from '@polkadot/util-crypto';
import { describe, expect, it } from 'vitest';
import { accountCache, decodeDelegates, HolderLedger, protocolLabel, readCompact } from './holders.js';

const acct = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);
const ss58 = (fill: number): string => encodeAddress(acct(fill), 42);
const c = (v: number | bigint): Uint8Array => compactToU8a(v);

/** SCALE of one DelegateInfo. */
function delegate(hot: number, nominators: Array<[number, Array<[number, bigint]>]>, owner = 99): Uint8Array {
  return u8aConcat(
    acct(hot),
    c(1_000), // take
    c(nominators.length),
    ...nominators.map(([cold, positions]) => u8aConcat(acct(cold), c(positions.length), ...positions.map(([n, a]) => u8aConcat(c(n), c(a))))),
    acct(owner),
    c(2),
    c(1),
    c(64), // registrations
    c(1),
    c(64), // validator permits
    c(123), // return per 1000
    c(456_789), // total daily return
  );
}

describe('readCompact', () => {
  it('reads every compact mode, including values with the top bit of a u32 set', () => {
    const values = [0n, 63n, 64n, 16_383n, 16_384n, 2n ** 30n - 1n, 2n ** 30n, 2n ** 32n - 1n, 2n ** 53n + 7n, 2n ** 64n - 1n];
    for (const v of values) {
      const bytes = c(v);
      expect(readCompact(bytes, 0)).toEqual([v, bytes.length]);
    }
    // the largest 4-byte form has its top bit set (a signed 32-bit OR would turn it negative)
    const top = c(2n ** 30n - 1n);
    expect(top).toHaveLength(4);
    expect(top[3]).toBeGreaterThanOrEqual(0x80);
    expect(() => readCompact(new Uint8Array([0b01]), 0)).toThrow(RangeError);
    expect(() => readCompact(new Uint8Array([]), 0)).toThrow(RangeError);
  });
});

describe('decodeDelegates', () => {
  it('reports every nominator position and the delegate hotkeys', () => {
    const bytes = u8aConcat(
      c(2),
      delegate(1, [
        [10, [[64, 5_000_000_000n], [0, 2n ** 40n]]],
        [11, [[64, 0n]]],
      ]),
      delegate(2, [[10, [[3, 7n]]]]),
    );
    const seen: Array<[number, string, bigint]> = [];
    const delegates = decodeDelegates(bytes, accountCache(), (n, ck, a) => seen.push([n, ck, a]));
    expect(delegates).toEqual([ss58(1), ss58(2)]);
    // zero positions are skipped
    expect(seen).toEqual([
      [64, ss58(10), 5_000_000_000n],
      [0, ss58(10), 2n ** 40n],
      [3, ss58(10), 7n],
    ]);
  });

  it('refuses bytes that do not match the layout', () => {
    const one = u8aConcat(c(1), delegate(1, [[10, [[64, 1n]]]]));
    expect(() => decodeDelegates(u8aConcat(one, new Uint8Array([0])), accountCache(), () => undefined)).toThrow(/layout/);
    expect(() => decodeDelegates(one.subarray(0, one.length - 3), accountCache(), () => undefined)).toThrow(RangeError);
  });

  it('encodes each account once', () => {
    let calls = 0;
    const cache = accountCache();
    const counted = (b: Uint8Array): string => {
      calls++;
      return cache(b);
    };
    expect(counted(acct(5))).toBe(counted(acct(5)));
    expect(calls).toBe(2);
    expect(cache(acct(5))).toBe(ss58(5));
  });
});

describe('HolderLedger', () => {
  it('sums positions per subnet and coldkey and keeps the largest holders', () => {
    const l = new HolderLedger();
    l.add(64, 'A', 3_000_000_000n);
    l.add(64, 'B', 5_000_000_000n);
    l.add(64, 'A', 4_000_000_000n);
    l.add(64, 'C', 1_000_000_000n);
    l.add(64, 'D', 0n);
    l.add(3, 'A', 1n);
    expect(l.positions).toBe(4);
    const s = l.summarize(2);
    expect(s.get(64)).toEqual({
      netuid: 64,
      count: 3,
      total: 13,
      top: [
        { coldkey: 'A', alpha: 7 },
        { coldkey: 'B', alpha: 5 },
      ],
    });
    expect(s.get(3)?.count).toBe(1);
  });
});

describe('protocolLabel', () => {
  it('names known protocol accounts and other pallet accounts', () => {
    expect(protocolLabel('5EYCAe5fvqwE4eNE7ddxEfasPGZe11e6SWKvos7FUXP2LUrp')).toBe('Burn');
    // "modl" + anything: a pallet account
    const modl = encodeAddress(u8aConcat(new TextEncoder().encode('modl'), new Uint8Array(28).fill(7)), 42);
    expect(protocolLabel(modl)).toBe('Protocol account');
    expect(protocolLabel(ss58(1))).toBeNull();
  });
});
