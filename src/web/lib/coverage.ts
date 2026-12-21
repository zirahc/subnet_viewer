/**
 * How much of a trailing window an index-derived figure covers (owner 30d
 * sums, a wallet's 24h / 7d trades): from the server's coverage fields when
 * it sends them, else estimated from the index's oldest block. Pure.
 */
import { fmtClock } from './format';

export interface Coverage {
  /** The figure covers the whole window. */
  complete: boolean;
  /** Start of the covered period (ms) when it is partial; null when unknown. */
  from: number | null;
}

const FULL: Coverage = Object.freeze({ complete: true, from: null });

export interface CoverageInput {
  /** Length of the window, ms (30 days, 24 hours…). */
  windowMs: number;
  /** Server time the figure was computed at, ms. */
  now: number;
  /** Server field: start of the covered period. */
  coveredFrom?: number | null;
  /** Server field: the figure covers the whole window. */
  complete?: boolean;
  /** status.indexer.oldestTs, for servers that send no coverage fields. */
  indexOldestTs?: number | null;
}

const finite = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

export function windowCoverage(i: CoverageInput): Coverage {
  const start = i.now - i.windowMs;
  if (finite(i.coveredFrom)) return (i.complete ?? i.coveredFrom <= start) ? FULL : { complete: false, from: i.coveredFrom };
  if (i.complete === true) return FULL;
  if (finite(i.indexOldestTs) && i.indexOldestTs > start) return { complete: false, from: i.indexOldestTs };
  return i.complete === false ? { complete: false, from: null } : FULL;
}

/** The window's name when complete ("30d"), else "since 20:44" / "since Dec 19" (or "30d, partial"). */
export function coverageLabel(full: string, c: Coverage, now?: number): string {
  if (c.complete) return full;
  return c.from === null ? `${full}, partial` : `since ${fmtClock(c.from, now)}`;
}

/**
 * Two windows the index covers from the same moment (both partial): their sums
 * are over the same period, so a view shows one figure instead of two equal ones.
 */
export function sameCoverage(a: Coverage, b: Coverage): boolean {
  return !a.complete && !b.complete && a.from !== null && a.from === b.from;
}

/** "Nothing" for a window: "None in 30d", "None since Dec 19" when partial. */
export function noneSince(full: string, c: Coverage, now?: number): string {
  if (c.complete) return `None in ${full}`;
  return c.from === null ? 'None indexed' : `None since ${fmtClock(c.from, now)}`;
}
