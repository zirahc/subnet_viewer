/** Portfolio views of an account: position rows, exit totals and ranked exposure per subnet. Pure. */
import type { AccountDetail, StakePosition } from '../../../shared/types';
import { ROOT_NETUID } from '../../../shared/types';

export interface PositionRow extends StakePosition {
  /** Exit value: root stake leaves 1:1; other subnets sell into the pool (null when unknown). */
  exit: number | null;
  /** Share of the sellable value lost to slippage and fees on exit, 0..1 (null when unknown). */
  haircut: number | null;
  /** Share of the account's total value, 0..1. */
  share: number;
}

/** Spot value of the part of a position that can be sold now (servers that send sellableAlpha). */
function sellableValue(p: StakePosition): number {
  if (p.sellableAlpha === undefined || p.sellableAlpha === null || !(p.alpha > 0)) return p.valueTao;
  return p.valueTao * Math.min(1, Math.max(0, p.sellableAlpha / p.alpha));
}

export function positionRows(positions: readonly StakePosition[], totalValueTao: number): PositionRow[] {
  return positions.map((p) => {
    const exit = p.netuid === ROOT_NETUID ? p.valueTao : p.exitTao;
    // Locked alpha is not sold, so it is no part of the loss: compare with the sellable value.
    const base = p.netuid === ROOT_NETUID ? p.valueTao : sellableValue(p);
    const haircut = exit !== null && base > 0 ? Math.max(0, 1 - exit / base) : null;
    return { ...p, exit, haircut, share: totalValueTao > 0 ? p.valueTao / totalValueTao : 0 };
  });
}

export interface ExitTotal {
  /** Free balance plus what selling every position (its sellable alpha) would return now. */
  exitTao: number;
  /** Some positions have no exit quote: their spot value is counted instead. */
  approximate: boolean;
  /** Spot value of alpha that cannot be sold now (locked, or lending collateral); not in exitTao. */
  lockedValueTao: number;
  /**
   * What selling loses to slippage and fees, as a share of the spot value of
   * what is sold: reserved TAO and locked alpha are left out of the base, as
   * the position rows leave locked alpha out of theirs, 0..1.
   */
  haircut: number;
}

type ExitInput = Pick<AccountDetail, 'freeTao' | 'reservedTao' | 'totalValueTao' | 'exitTao' | 'exits' | 'exitApproximate'>;

/**
 * Exit now: the server's account exit when it sends one (each subnet quoted
 * once for all its positions, locked alpha left out), else the sum of the
 * positions' quotes.
 */
export function exitTotal(rows: readonly PositionRow[], d: ExitInput): ExitTotal {
  let exitTao = d.freeTao;
  let approximate = false;
  let lockedValueTao = 0;
  if (typeof d.exitTao === 'number' && Number.isFinite(d.exitTao)) {
    exitTao += d.exitTao;
    approximate = d.exitApproximate ?? false;
    for (const e of d.exits ?? []) {
      const held = e.lockedAlpha + e.collateralAlpha;
      if (e.alpha > 0 && held > 0) lockedValueTao += e.valueTao * Math.min(1, held / e.alpha);
    }
  } else {
    for (const r of rows) {
      if (r.exit === null) {
        approximate = true;
        exitTao += r.valueTao;
      } else {
        exitTao += r.exit;
      }
    }
  }
  // A share of the whole account would make a mostly locked position look free to sell.
  const sold = d.totalValueTao - d.reservedTao - lockedValueTao;
  const haircut = sold > 0 ? Math.max(0, 1 - exitTao / sold) : 0;
  return { exitTao, approximate, lockedValueTao, haircut };
}

export type PositionSortKey = 'netuid' | 'hotkey' | 'alpha' | 'valueTao' | 'exit' | 'haircut' | 'share';

/** Sorted copy; missing values always go last. */
export function sortPositions(rows: readonly PositionRow[], key: PositionSortKey, dir: 'asc' | 'desc'): PositionRow[] {
  const sign = dir === 'asc' ? 1 : -1;
  const pick = (r: PositionRow): number | string | null => (key === 'hotkey' ? (r.hotkeyName ?? r.hotkey).toLowerCase() : r[key]);
  return [...rows].sort((a, b) => {
    const x = pick(a);
    const y = pick(b);
    if (x === null || y === null) return x === y ? b.valueTao - a.valueTao : x === null ? 1 : -1;
    const c = typeof x === 'string' || typeof y === 'string' ? String(x).localeCompare(String(y)) : x - y;
    return c !== 0 ? sign * c : b.valueTao - a.valueTao;
  });
}

export interface ExposureBar {
  /** null for the folded "Other" bar. */
  netuid: number | null;
  valueTao: number;
  share: number;
  /** Subnets folded into "Other". */
  count: number;
}

/** Value per subnet, largest first; past `maxBars` the tail folds into one "Other" bar. */
export function exposureBars(positions: readonly StakePosition[], maxBars = 8): ExposureBar[] {
  const by = new Map<number, number>();
  for (const p of positions) by.set(p.netuid, (by.get(p.netuid) ?? 0) + p.valueTao);
  const total = [...by.values()].reduce((a, b) => a + b, 0);
  const share = (v: number): number => (total > 0 ? v / total : 0);
  const ranked = [...by.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  const bars: ExposureBar[] = ranked.map(([netuid, valueTao]) => ({ netuid, valueTao, share: share(valueTao), count: 1 }));
  if (bars.length <= maxBars) return bars;
  const head = bars.slice(0, maxBars - 1);
  const tail = bars.slice(maxBars - 1);
  const rest = tail.reduce((a, b) => a + b.valueTao, 0);
  return [...head, { netuid: null, valueTao: rest, share: share(rest), count: tail.length }];
}
