import type { INumber } from '@polkadot/types/types';
import { describe, expect, it } from 'vitest';
import { burnRateOf } from './snapshot.js';

/** A codec number stand-in: burnRateOf only calls toBigInt. */
const n = (v: bigint): INumber => ({ toBigInt: () => v }) as unknown as INumber;
/** `[burn, recycle, owner, validator, miner]` as u64::MAX parts. */
const weights = (...fractions: number[]): INumber[] => fractions.map((f) => n(BigInt(Math.round(f * 2 ** 64))));
/** MinerBurned is U96F32: 1.0 is 2^32. */
const withheld = (f: number): { bits: INumber } => ({ bits: n(BigInt(Math.round(f * 2 ** 32))) });

describe('burnRateOf', () => {
  it('counts the miner slot the owner withholds', () => {
    expect(burnRateOf(weights(0, 0, 0.18, 0.41, 0.41), withheld(1))).toBeCloseTo(0.41, 9);
    expect(burnRateOf(weights(0, 0, 0.18, 0.41, 0.41), withheld(0.5))).toBeCloseTo(0.205, 9);
  });

  it('adds the burn and recycle slots of the emission split', () => {
    expect(burnRateOf(weights(0.6961, 0, 0, 0.0539, 0.25), withheld(0))).toBeCloseTo(0.6961, 9);
    expect(burnRateOf(weights(0.25, 0.25, 0, 0, 0.5), withheld(0.5))).toBeCloseTo(0.75, 9);
  });

  it('reads no MinerBurned row as nothing withheld', () => {
    expect(burnRateOf(weights(0.07, 0, 0.18, 0.41, 0.34), undefined)).toBeCloseTo(0.07, 9);
    expect(burnRateOf(weights(0, 0, 0.18, 0.41, 0.41), undefined)).toBe(0);
  });

  it('stays within 0..1', () => {
    expect(burnRateOf(weights(0.5, 0, 0, 0, 0.5), withheld(3))).toBe(1);
    expect(burnRateOf(weights(0.9, 0.2, 0, 0, 0), undefined)).toBe(1);
  });

  it('is null without an emission-weights row', () => {
    expect(burnRateOf(undefined, withheld(1))).toBeNull();
    expect(burnRateOf(weights(0, 0, 1), withheld(1))).toBeNull();
  });
});
