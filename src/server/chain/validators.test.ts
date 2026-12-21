import { describe, expect, it } from 'vitest';
import { assembleValidators, type PermitRow } from './validators.js';

const row = (over: Partial<PermitRow>): PermitRow => ({
  netuid: 1,
  uid: 0,
  hotkey: 'HK',
  coldkey: 'CK',
  stake: 0,
  stakeWeight: 0,
  parents: 0,
  dividends: 0,
  registeredBlock: 100,
  ...over,
});

describe('assembleValidators', () => {
  const prices = new Map([
    [1, 0.5],
    [64, 0.1],
  ]);
  const price = (n: number): number | null => prices.get(n) ?? null;

  it('groups permits by hotkey and values its own stake as root TAO plus alpha at spot', () => {
    const out = assembleValidators(
      [
        row({ hotkey: 'A', coldkey: 'cA', netuid: 64, uid: 3, stake: 1_000, stakeWeight: 9_000, parents: 2, dividends: 32_767, registeredBlock: 200 }),
        row({ hotkey: 'A', coldkey: 'cA', netuid: 0, uid: 1, stake: 50, dividends: 65_535 }),
        row({ hotkey: 'A', coldkey: 'cA', netuid: 1, uid: 7, stake: 10 }),
        row({ hotkey: 'B', coldkey: 'cB', netuid: 1, stake: 400 }),
      ],
      new Map([
        ['A', 50],
        ['B', 0],
      ]),
      new Map([['cA', 'Alpha Validator']]),
      new Map([['A', 0.09]]),
      price,
    );
    expect(out.map((v) => v.hotkey)).toEqual(['B', 'A']); // 200 τ vs 50 + 100 + 5 = 155 τ
    const a = out[1]!;
    expect(a).toMatchObject({ coldkey: 'cA', name: 'Alpha Validator', take: 0.09, rootStakeTao: 50, stakeTao: 155 });
    expect(a.subnets.map((s) => s.netuid)).toEqual([0, 1, 64]);
    expect(a.subnets[2]).toEqual({ netuid: 64, uid: 3, stake: 1_000, stakeWeight: 9_000, parents: 2, dividends: 32_767 / 65_535, registeredBlock: 200 });
    expect(out[0]).toMatchObject({ name: null, take: null, stakeTao: 200 });
  });

  it('adds nothing for a subnet without a price, and falls back to the root permit for root stake', () => {
    const [v] = assembleValidators([row({ netuid: 99, stake: 1_000 }), row({ netuid: 0, stake: 3 })], new Map(), new Map(), new Map(), price);
    expect(v!.stakeTao).toBe(3);
  });

  it('breaks stake ties by hotkey', () => {
    const out = assembleValidators([row({ hotkey: 'Z' }), row({ hotkey: 'M' })], new Map(), new Map(), new Map(), price);
    expect(out.map((v) => v.hotkey)).toEqual(['M', 'Z']);
  });
});
