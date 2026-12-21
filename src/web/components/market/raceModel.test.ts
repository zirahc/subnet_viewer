import { describe, expect, it } from 'vitest';
import type { SubnetGate } from '../../../shared/types';
import { barIndex, fmtDistance, gatePosition, gateZone, isNearBar, raceRows } from './raceModel';
import { summary } from './fixtures';

function gate(gateDistance: number | null, effectivePrice: number): SubnetGate {
  return { effectivePrice, maturityDiscount: 1, priceGateMult: 0.9, flowRank: 0, unmaturedTao: 0, gateDistance };
}

describe('gateZone', () => {
  it('classifies distance to the bar with a ±25% band', () => {
    expect(gateZone(2)).toBe('in');
    expect(gateZone(1.25)).toBe('in');
    expect(gateZone(1.2499)).toBe('atRisk');
    expect(gateZone(1)).toBe('atRisk');
    expect(gateZone(0.9999)).toBe('nearEntry');
    expect(gateZone(0.75)).toBe('nearEntry');
    expect(gateZone(0.7499)).toBe('out');
    expect(gateZone(null)).toBe('unknown');
    expect(isNearBar('atRisk') && isNearBar('nearEntry') && !isNearBar('in') && !isNearBar('out')).toBe(true);
  });
});

describe('gatePosition', () => {
  it('puts the bar in the middle of a log scale and clamps the ends', () => {
    expect(gatePosition(1)).toBe(0.5);
    expect(gatePosition(16)).toBe(1);
    expect(gatePosition(1 / 16)).toBe(0);
    expect(gatePosition(4)).toBe(0.75);
    expect(gatePosition(1000)).toBe(1);
    expect(gatePosition(0)).toBe(0);
  });
});

describe('fmtDistance', () => {
  it('formats with precision that fits the magnitude', () => {
    expect(fmtDistance(1.1234)).toBe('1.12×');
    expect(fmtDistance(23.44)).toBe('23.4×');
    expect(fmtDistance(0.031)).toBe('0.031×');
    expect(fmtDistance(null)).toBe('—');
  });
});

describe('raceRows', () => {
  const subnets = [
    summary(0, { gate: null }),
    summary(1, { emissionShare: 0.05, gate: gate(3, 0.04) }),
    summary(2, { emissionShare: 0.001, gate: gate(0.8, 0.01) }),
    summary(3, { emissionShare: 0.02, gate: gate(1.1, 0.02) }),
    summary(4, { emissionShare: 0, gate: null }),
    summary(5, { emissionShare: 0.0001, gate: gate(0.2, 0.002) }),
  ];

  it('ranks eligible subnets by emission share and skips root and ungated subnets', () => {
    const rows = raceRows(subnets, 'share');
    expect(rows.map((r) => r.netuid)).toEqual([1, 3, 2, 5]);
    expect(rows.map((r) => r.rank)).toEqual([1, 2, 3, 4]);
    expect(rows.map((r) => r.zone)).toEqual(['in', 'atRisk', 'nearEntry', 'out']);
  });

  it('ranks by effective price and finds where the bar falls', () => {
    const rows = raceRows(subnets, 'effectivePrice');
    expect(rows.map((r) => r.netuid)).toEqual([1, 3, 2, 5]);
    expect(barIndex(rows)).toBe(2);
    expect(barIndex([{ gateDistance: 2 }, { gateDistance: null }])).toBe(-1);
  });
});
