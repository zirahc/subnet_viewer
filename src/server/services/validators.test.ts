import { describe, expect, it } from 'vitest';
import type { ScannedValidator, ValidatorScan } from '../chain/validators.js';
import { Db, type StoredValidator } from '../db.js';
import { buildValidatorsPayload, firstSeenAt, toScanned, ValidatorService, type ValidatorScanner } from './validators.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = 1_700_000_000_000;
const B0 = 7_000_000;

const validator = (hotkey: string, over: Partial<ScannedValidator> = {}): ScannedValidator => ({
  hotkey,
  coldkey: `c${hotkey}`,
  name: null,
  take: 0.18,
  rootStakeTao: 0,
  stakeTao: 1,
  subnets: [{ netuid: 1, uid: 0, stake: 1, stakeWeight: 1, parents: 0, dividends: 0, registeredBlock: 1 }],
  ...over,
});

const scanAt = (minutes: number, validators: ScannedValidator[]): ValidatorScan => ({
  block: B0 + minutes * 5,
  ts: T0 + minutes * MIN,
  subnetCount: 3,
  validators,
});

/** A service over an in-memory database whose scans return `queue` in order. */
function setup(queue: Array<ValidatorScan | Error>) {
  const db = new Db(':memory:');
  let now = T0;
  const scan: ValidatorScanner = async () => {
    const next = queue.shift();
    if (!next) throw new Error('no scan queued');
    if (next instanceof Error) throw next;
    now = next.ts;
    return next;
  };
  const service = new ValidatorService({ ready: true, api: undefined as never }, db, { price: () => 1, getSnapshot: () => null }, { scan, now: () => now });
  return { db, service };
}

const hotkeys = (p: { validators: Array<{ hotkey: string }> }): string[] => p.validators.map((v) => v.hotkey);

describe('ValidatorService', () => {
  it('starts with an empty list, then lists every validator of the first scan as already known', async () => {
    const { db, service } = setup([scanAt(0, [validator('A', { stakeTao: 5 }), validator('B', { stakeTao: 9 })])]);
    try {
      expect(service.payload()).toEqual({ scannedAt: null, block: null, windowHours: 12, scanEveryMinutes: 30, validators: [] });
      await service.scanNow();
      const p = service.payload();
      expect(p).toMatchObject({ scannedAt: T0, block: B0 });
      expect(hotkeys(p)).toEqual(['B', 'A']);
      expect(p.validators.every((v) => v.active && v.firstSeenAt === null && v.lastSeenAt === T0)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('adds validators found by later scans as new and keeps those that lost their permit for the window', async () => {
    const { db, service } = setup([
      scanAt(0, [validator('A'), validator('B')]),
      scanAt(30, [validator('A'), validator('C')]),
      scanAt(12 * 60 + 15, [validator('A'), validator('C')]),
    ]);
    try {
      await service.scanNow();
      await service.scanNow();
      let p = service.payload();
      expect(hotkeys(p).sort()).toEqual(['A', 'B', 'C']);
      const byKey = new Map(p.validators.map((v) => [v.hotkey, v]));
      expect(byKey.get('C')).toMatchObject({ active: true, firstSeenAt: T0 + 30 * MIN });
      expect(byKey.get('B')).toMatchObject({ active: false, firstSeenAt: null, lastSeenAt: T0 });
      expect(byKey.get('A')).toMatchObject({ active: true, firstSeenAt: null });

      // more than 12 hours after B was last seen it drops out; C keeps its first sighting
      await service.scanNow();
      p = service.payload();
      expect(hotkeys(p).sort()).toEqual(['A', 'C']);
      expect(p.validators.find((v) => v.hotkey === 'C')?.firstSeenAt).toBe(T0 + 30 * MIN);
    } finally {
      db.close();
    }
  });

  it('starts over as baseline after a pause longer than the window', async () => {
    const { db, service } = setup([scanAt(0, [validator('A')]), scanAt(13 * 60, [validator('A'), validator('D')])]);
    try {
      await service.scanNow();
      await service.scanNow();
      expect(service.payload().validators.find((v) => v.hotkey === 'D')?.firstSeenAt).toBeNull();
    } finally {
      db.close();
    }
  });

  it('keeps the list after a failed scan and restores it from the database', async () => {
    const { db, service } = setup([scanAt(0, [validator('A')]), new Error('rpc down')]);
    try {
      await service.scanNow();
      const before = service.payload();
      await service.scanNow();
      expect(service.payload()).toBe(before);
      const restarted = new ValidatorService({ ready: false, api: undefined as never }, db, { price: () => null, getSnapshot: () => null });
      expect(restarted.payload()).toEqual(before);
    } finally {
      db.close();
    }
  });
});

describe('firstSeenAt', () => {
  const stored = (over: Partial<StoredValidator>): StoredValidator => ({
    hotkey: 'A',
    coldkey: 'cA',
    firstSeen: T0,
    baseline: true,
    lastSeen: T0 + HOUR,
    lastBlock: B0,
    data: null,
    ...over,
  });
  const subnet = (registeredBlock: number) => ({ netuid: 1, uid: 0, stake: 0, stakeWeight: 0, parents: 0, dividends: 0, registeredBlock });

  it('is the first sighting unless the validator was there when tracking began', () => {
    expect(firstSeenAt(stored({ baseline: false }), [subnet(1)], 0)).toBe(T0);
  });

  it('dates a baseline validator by its earliest registration when that falls within the window', () => {
    // registered 300 blocks (1 hour) before the last sighting
    expect(firstSeenAt(stored({}), [subnet(B0 - 300), subnet(B0 - 100)], T0 - HOUR)).toBe(T0);
    expect(firstSeenAt(stored({}), [subnet(B0 - 300)], T0 + 30 * MIN)).toBeNull();
    expect(firstSeenAt(stored({}), [], 0)).toBeNull();
  });
});

describe('buildValidatorsPayload', () => {
  it('skips rows outside the window or with unreadable data', () => {
    const row = (hotkey: string, lastSeen: number, data: unknown): StoredValidator => ({
      hotkey,
      coldkey: `c${hotkey}`,
      firstSeen: T0,
      baseline: false,
      lastSeen,
      lastBlock: B0,
      data,
    });
    const p = buildValidatorsPayload(
      [row('A', T0, validator('A')), row('B', T0 - 13 * HOUR, validator('B')), row('C', T0, { hotkey: 'C' })],
      T0,
      B0,
      { windowMs: 12 * HOUR, scanEveryMs: 30 * MIN },
    );
    expect(hotkeys(p)).toEqual(['A']);
    expect(toScanned({ ...validator('X'), subnets: [{ netuid: 'x' }] })).toBeNull();
  });
});
