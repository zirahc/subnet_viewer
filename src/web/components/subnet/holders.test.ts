import { describe, expect, it } from 'vitest';
import type { HoldersPayload, SubnetHolder } from '../../../shared/types';
import { HOLDERS_PAGE, filterHolders, holderFigures, nextHolderLimit, rankHolders } from './holders';

function holder(coldkey: string, share: number, extra: Partial<SubnetHolder> = {}): SubnetHolder {
  return { coldkey, name: null, protocol: null, alpha: share * 1000, share, ...extra };
}

function payload(holders: SubnetHolder[], extra: Partial<HoldersPayload> = {}): HoldersPayload {
  return {
    netuid: 7,
    scannedAt: 1_000,
    block: 50,
    scanEveryMinutes: 30,
    holderCount: holders.length,
    totalAlpha: 1000,
    holders,
    maxListed: 1000,
    ...extra,
  };
}

describe('holders model', () => {
  const rows = [
    holder('5Burn', 0.3, { protocol: 'Burn' }),
    holder('5Alice', 0.2, { name: 'Alice Labs' }),
    holder('5Owner', 0.1),
    ...Array.from({ length: 10 }, (_, i) => holder(`5Small${i}`, 0.04)),
  ];

  it('ranks holders from 1 in the given order', () => {
    expect(rankHolders(rows.slice(0, 3)).map((h) => [h.coldkey, h.rank])).toEqual([
      ['5Burn', 1],
      ['5Alice', 2],
      ['5Owner', 3],
    ]);
  });

  it('sums the ten largest, finds the owner and the largest non-protocol holder', () => {
    const f = holderFigures(payload(rows), '5Owner');
    expect(f.top10).toBeCloseTo(0.3 + 0.2 + 0.1 + 7 * 0.04);
    expect(f.owner).toBe(0.1);
    expect(f.largest).toBe(0.2);
  });

  it('leaves figures unknown when nothing is listed or the owner holds nothing listed', () => {
    expect(holderFigures(payload([]), '5Owner')).toEqual({ top10: null, owner: null, largest: null });
    expect(holderFigures(payload(rows), '5Nobody').owner).toBeNull();
    expect(holderFigures(payload(rows), null).owner).toBeNull();
    expect(holderFigures(payload([holder('5Burn', 1, { protocol: 'Burn' })]), null).largest).toBeNull();
  });

  it('filters by address, name or protocol label, ignoring case and spaces', () => {
    const ranked = rankHolders(rows);
    expect(filterHolders(ranked, '  ')).toHaveLength(rows.length);
    expect(filterHolders(ranked, 'alice labs').map((h) => h.rank)).toEqual([2]);
    expect(filterHolders(ranked, 'BURN').map((h) => h.coldkey)).toEqual(['5Burn']);
    expect(filterHolders(ranked, '5small1').map((h) => h.coldkey)).toEqual(['5Small1']);
    expect(filterHolders(ranked, 'nope')).toEqual([]);
  });

  it('asks for another page until every kept holder is shown', () => {
    const listed = Array.from({ length: 100 }, (_, i) => holder(`5H${i}`, 0.001));
    expect(nextHolderLimit(payload(listed, { holderCount: 5000 }), 100)).toBe(100 + HOLDERS_PAGE);
    // capped at what the server keeps
    expect(nextHolderLimit(payload(listed, { holderCount: 5000, maxListed: 150 }), 100)).toBe(150);
    // everything shown: all holders, or all the server keeps
    expect(nextHolderLimit(payload(listed, { holderCount: 100 }), 100)).toBeNull();
    expect(nextHolderLimit(payload(listed, { holderCount: 5000, maxListed: 100 }), 100)).toBeNull();
  });
});
