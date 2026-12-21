/** Portfolio views of an account: position rows, exit totals and ranked exposure per subnet. Pure. */
import type { StakePosition } from '../../../shared/types';
import { ROOT_NETUID } from '../../../shared/types';

export interface PositionRow extends StakePosition {
  /** Exit value: root stake leaves 1:1; other subnets sell into the pool (null when unknown). */
  exit: number | null;
  /** Share of the value lost to slippage and fees on exit, 0..1 (null when unknown). */
  haircut: number | null;
  /** Share of the account's total value, 0..1. */
  share: number;
}

export function positionRows(positions: readonly StakePosition[], totalValueTao: number): PositionRow[] {
  return positions.map((p) => {
    const exit = p.netuid === ROOT_NETUID ? p.valueTao : p.exitTao;
    const haircut = exit !== null && p.valueTao > 0 ? Math.max(0, 1 - exit / p.valueTao) : null;
    return { ...p, exit, haircut, share: totalValueTao > 0 ? p.valueTao / totalValueTao : 0 };
  });
}

export interface ExitTotal {
  /** Free balance plus the exit value of every position. */
  exitTao: number;
  /** Some positions have no exit quote: their spot value is counted instead. */
  approximate: boolean;
}

export function exitTotal(rows: readonly PositionRow[], freeTao: number): ExitTotal {
  let exitTao = freeTao;
  let approximate = false;
  for (const r of rows) {
    if (r.exit === null) {
      approximate = true;
      exitTao += r.valueTao;
    } else {
      exitTao += r.exit;
    }
  }
  return { exitTao, approximate };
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
