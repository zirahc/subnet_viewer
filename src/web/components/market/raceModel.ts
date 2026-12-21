/**
 * Emission race: subnets ranked by emission share (or by the maturity-
 * discounted EMA price that decides it), with their distance to the emission
 * gate bar. gateDistance = stage-1 share / θ, where θ is the share of the
 * bar-rank (~48th) subnet: at 1.0 a subnet sits exactly on the bar, below it
 * the Hill gate suppresses its emission with the cube of the distance.
 * Pure functions.
 */
import type { SubnetSummary } from '../../../shared/types';
import { ROOT_NETUID } from '../../../shared/types';
import { momentumOf } from './metrics';

export type RaceMetric = 'share' | 'effectivePrice';

/** "Near the bar": within ±25% of it. */
export const NEAR_BAR = 0.25;
/** The meter spans 2^-SPAN … 2^SPAN around the bar (1/16× … 16×). */
export const GATE_LOG_SPAN = 4;

/**
 * - in: comfortably above the bar;
 * - atRisk: above the bar by less than 25% (could leave the emission set);
 * - nearEntry: below the bar by less than 25% (could enter it);
 * - out: suppressed by the gate;
 * - unknown: no gate distance reported.
 */
export type GateZone = 'in' | 'atRisk' | 'nearEntry' | 'out' | 'unknown';

export function gateZone(distance: number | null | undefined): GateZone {
  if (typeof distance !== 'number' || !Number.isFinite(distance)) return 'unknown';
  if (distance >= 1 + NEAR_BAR) return 'in';
  if (distance >= 1) return 'atRisk';
  if (distance >= 1 - NEAR_BAR) return 'nearEntry';
  return 'out';
}

export const isNearBar = (z: GateZone): boolean => z === 'atRisk' || z === 'nearEntry';

/** Position of a distance on the log meter: 0 … 0.5 (the bar) … 1, clamped. */
export function gatePosition(distance: number, span = GATE_LOG_SPAN): number {
  if (!(distance > 0)) return 0;
  const p = 0.5 + Math.log2(distance) / (2 * span);
  return Math.max(0, Math.min(1, p));
}

/** "1.12×", "23.4×", "0.031×". */
export function fmtDistance(distance: number | null | undefined): string {
  if (typeof distance !== 'number' || !Number.isFinite(distance)) return '—';
  if (distance >= 10) return `${distance.toFixed(1)}×`;
  if (distance >= 0.1) return `${distance.toFixed(2)}×`;
  return `${distance.toPrecision(2)}×`;
}

export interface RaceRow {
  netuid: number;
  name: string;
  symbol: string;
  rank: number;
  gateDistance: number | null;
  zone: GateZone;
  share: number;
  taoPerDay: number;
  effectivePrice: number | null;
  priceGateMult: number | null;
  maturityDiscount: number | null;
  unmaturedTao: number | null;
  momentum: number | null;
  emissionEnabled: boolean;
}

/** Emission-eligible subnets (they have gate data), ranked by `metric`, best first. */
export function raceRows(subnets: Iterable<SubnetSummary>, metric: RaceMetric): RaceRow[] {
  const rows: Omit<RaceRow, 'rank'>[] = [];
  for (const s of subnets) {
    if (s.netuid === ROOT_NETUID || s.gate === null) continue;
    rows.push({
      netuid: s.netuid,
      name: s.name.trim(),
      symbol: s.symbol,
      gateDistance: s.gate.gateDistance,
      zone: gateZone(s.gate.gateDistance),
      share: s.emissionShare,
      taoPerDay: s.taoEmissionPerDay,
      effectivePrice: Number.isFinite(s.gate.effectivePrice) ? s.gate.effectivePrice : null,
      priceGateMult: Number.isFinite(s.gate.priceGateMult) ? s.gate.priceGateMult : null,
      maturityDiscount: s.gate.maturityDiscount,
      unmaturedTao: Number.isFinite(s.gate.unmaturedTao) ? s.gate.unmaturedTao : null,
      momentum: momentumOf(s.price, s.emaPrice),
      emissionEnabled: s.emissionEnabled,
    });
  }
  const key = (r: Omit<RaceRow, 'rank'>): number | null => (metric === 'share' ? r.share : r.effectivePrice);
  rows.sort((a, b) => {
    const va = key(a);
    const vb = key(b);
    if (va === null || vb === null) return va === vb ? a.netuid - b.netuid : va === null ? 1 : -1;
    return vb - va || (b.gateDistance ?? -1) - (a.gateDistance ?? -1) || a.netuid - b.netuid;
  });
  return rows.map((r, i) => ({ ...r, rank: i + 1 }));
}

/** Index of the first row below the bar (where the "gate bar" divider goes); -1 when none is. */
export function barIndex(rows: readonly Pick<RaceRow, 'gateDistance'>[]): number {
  return rows.findIndex((r) => r.gateDistance !== null && r.gateDistance < 1);
}
