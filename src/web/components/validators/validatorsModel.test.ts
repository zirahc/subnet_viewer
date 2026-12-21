import { describe, expect, it } from 'vitest';
import type { ValidatorEntry, ValidatorsPayload } from '../../../shared/types';
import {
  countValidators,
  isChildKey,
  isNew,
  matchesValidator,
  nextValidatorSort,
  parseValidatorFilter,
  parseValidatorSort,
  passesValidatorFilter,
  sortValidators,
} from './validatorsModel';

const T = 1_700_000_000_000;
const HOUR = 3_600_000;

const v = (hotkey: string, over: Partial<ValidatorEntry> = {}): ValidatorEntry => ({
  hotkey,
  coldkey: `C${hotkey}`,
  name: null,
  take: 0.18,
  rootStakeTao: 0,
  stakeTao: 0,
  subnets: [{ netuid: 1, uid: 0, stake: 0, stakeWeight: 0, parents: 0, dividends: 0, registeredBlock: 0 }],
  active: true,
  firstSeenAt: null,
  lastSeenAt: T,
  ...over,
});

const payload = (validators: ValidatorEntry[]): ValidatorsPayload => ({ scannedAt: T, block: 1, windowHours: 12, scanEveryMinutes: 30, validators });

describe('isNew and counts', () => {
  it('counts a validator as new when first seen within the window of the latest scan', () => {
    const p = payload([]);
    expect(isNew(v('A', { firstSeenAt: T - 11 * HOUR }), p)).toBe(true);
    expect(isNew(v('A', { firstSeenAt: T - 13 * HOUR }), p)).toBe(false);
    expect(isNew(v('A'), p)).toBe(false);
    expect(isNew(v('A', { firstSeenAt: T }), { scannedAt: null, windowHours: 12 })).toBe(false);
  });

  it('counts active, new, lost and permits', () => {
    const p = payload([
      v('A', { subnets: [...v('A').subnets, { ...v('A').subnets[0]!, netuid: 2 }] }),
      v('B', { firstSeenAt: T - HOUR }),
      v('C', { active: false }),
    ]);
    expect(countValidators(p)).toEqual({ active: 2, fresh: 1, lost: 1, permits: 3 });
  });

  it('tells child keys by parents on every permitted subnet', () => {
    const s = v('A').subnets[0]!;
    expect(isChildKey(v('A'))).toBe(false);
    expect(isChildKey(v('A', { subnets: [{ ...s, parents: 3 }] }))).toBe(true);
    expect(isChildKey(v('A', { subnets: [{ ...s, netuid: 0 }, { ...s, parents: 3 }] }))).toBe(false);
    expect(isChildKey(v('A', { subnets: [] }))).toBe(false);
  });
});

describe('filters', () => {
  const a = v('5HotA', { name: 'Kraken', coldkey: '5ColdA', subnets: [{ ...v('x').subnets[0]!, netuid: 64 }] });

  it('matches a subnet number, or text in the name, hotkey or coldkey', () => {
    for (const q of ['64', 'sn64', 'SN 64', '#64', 'krak', '5hota', 'cold', '']) expect(matchesValidator(a, q)).toBe(true);
    for (const q of ['65', 'sn6', 'yuma']) expect(matchesValidator(a, q)).toBe(false);
  });

  it('applies the new and permit-now toggles', () => {
    const p = payload([]);
    const lost = v('L', { active: false, firstSeenAt: T - HOUR });
    expect(passesValidatorFilter(lost, { query: '', newOnly: true, activeOnly: false }, p)).toBe(true);
    expect(passesValidatorFilter(lost, { query: '', newOnly: false, activeOnly: true }, p)).toBe(false);
    expect(passesValidatorFilter(v('O'), { query: '', newOnly: true, activeOnly: false }, p)).toBe(false);
  });

  it('restores stored toggles but never the search text', () => {
    expect(parseValidatorFilter({ query: 'x', newOnly: true, activeOnly: 'yes' })).toEqual({ query: '', newOnly: true, activeOnly: false });
    expect(parseValidatorFilter(null)).toBeUndefined();
  });
});

describe('sorting', () => {
  const rows = [
    v('A', { name: 'beta', stakeTao: 10, take: null, firstSeenAt: T - 2 * HOUR }),
    v('B', { name: null, stakeTao: 30, take: 0.09 }),
    v('C', { name: 'Alpha', stakeTao: 20, take: 0.18, firstSeenAt: T - HOUR }),
  ];
  const keys = (key: Parameters<typeof sortValidators>[1]) => sortValidators(rows, key).map((r) => r.hotkey);

  it('sorts by each column with missing values last in both directions', () => {
    expect(keys({ key: 'stake', dir: 'desc' })).toEqual(['B', 'C', 'A']);
    expect(keys({ key: 'stake', dir: 'asc' })).toEqual(['A', 'C', 'B']);
    expect(keys({ key: 'name', dir: 'asc' })).toEqual(['C', 'A', 'B']);
    expect(keys({ key: 'name', dir: 'desc' })).toEqual(['A', 'C', 'B']);
    expect(keys({ key: 'take', dir: 'asc' })).toEqual(['B', 'C', 'A']);
    expect(keys({ key: 'firstSeen', dir: 'desc' })).toEqual(['C', 'A', 'B']);
  });

  it('flips the same column and starts others at their natural direction', () => {
    expect(nextValidatorSort({ key: 'stake', dir: 'desc' }, 'stake')).toEqual({ key: 'stake', dir: 'asc' });
    expect(nextValidatorSort({ key: 'stake', dir: 'desc' }, 'name')).toEqual({ key: 'name', dir: 'asc' });
    expect(nextValidatorSort({ key: 'name', dir: 'asc' }, 'subnets')).toEqual({ key: 'subnets', dir: 'desc' });
    expect(parseValidatorSort({ key: 'take', dir: 'asc' })).toEqual({ key: 'take', dir: 'asc' });
    expect(parseValidatorSort({ key: 'bogus', dir: 'asc' })).toBeUndefined();
  });
});
