import { BLOCK_TIME_MS, type IndexGapInfo } from '../../shared/types.js';
import { META } from '../db.js';

/**
 * Ranges of finalized blocks the indexer had to skip (their state could not be read):
 * kept in meta so they survive restarts, retried in the background, and used to tell
 * from when on the index is contiguous inside a window. Pure; the Indexer does the I/O.
 */

/** Meta key of the JSON IndexGap[] (ascending). */
export const INDEX_GAPS_META = META.indexGaps;

const RETRY_FIRST_MS = 60_000;
const RETRY_MAX_MS = 6 * 3_600_000;
/** Beyond this many gaps the two closest are merged (re-indexing the blocks between is idempotent). */
const MAX_GAPS = 200;
const REASON_MAX = 200;

export interface IndexGap {
  from: number;
  to: number;
  /** Time of the last indexed block before the gap (ms); null when unknown. */
  afterTs: number | null;
  /** Time of the first indexed block after the gap (ms); null until one is committed. */
  beforeTs: number | null;
  /** When its first block was skipped (ms). */
  since: number;
  /** Background retries that failed. */
  attempts: number;
  /** Earliest time of the next background retry (ms). */
  retryAt: number;
  /** Why the last block was skipped or the last retry failed. */
  reason: string;
}

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Gaps from their meta JSON; malformed entries are dropped. */
export function parseGaps(raw: string | null): IndexGap[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: IndexGap[] = [];
  for (const v of parsed as unknown[]) {
    if (typeof v !== 'object' || v === null) continue;
    const g = v as Record<string, unknown>;
    if (!isInt(g.from) || !isInt(g.to) || g.from < 0 || g.to < g.from) continue;
    out.push({
      from: g.from,
      to: g.to,
      afterTs: numOrNull(g.afterTs),
      beforeTs: numOrNull(g.beforeTs),
      since: numOrNull(g.since) ?? 0,
      attempts: isInt(g.attempts) && g.attempts >= 0 ? g.attempts : 0,
      retryAt: numOrNull(g.retryAt) ?? 0,
      reason: typeof g.reason === 'string' ? g.reason.slice(0, REASON_MAX) : '',
    });
  }
  return out.sort((a, b) => a.from - b.from);
}

export function serializeGaps(gaps: readonly IndexGap[]): string {
  return JSON.stringify(gaps);
}

/** Wait before the next retry of a gap whose retries failed `attempts` times (1 min doubling to 6 h). */
export function gapRetryMs(attempts: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** Math.min(Math.max(0, attempts), 20));
}

/** Blocks currently missing. */
export function missingBlocks(gaps: readonly IndexGap[]): number {
  return gaps.reduce((sum, g) => sum + g.to - g.from + 1, 0);
}

/**
 * The final feed skipped `block` (the next block after everything committed or skipped
 * so far): extends the newest gap when it ends just below, else opens a new one.
 */
export function addSkip(gaps: readonly IndexGap[], block: number, info: { afterTs: number | null; reason: string; now: number }): IndexGap[] {
  const reason = info.reason.slice(0, REASON_MAX);
  const last = gaps[gaps.length - 1];
  if (last && last.to === block - 1 && last.beforeTs === null) {
    return [...gaps.slice(0, -1), { ...last, to: block, reason }];
  }
  const gap: IndexGap = {
    from: block,
    to: block,
    afterTs: info.afterTs,
    beforeTs: null,
    since: info.now,
    attempts: 0,
    retryAt: info.now + RETRY_FIRST_MS,
    reason,
  };
  return capGaps([...gaps.filter((g) => g.to < block || g.from > block), gap].sort((a, b) => a.from - b.from));
}

/**
 * The history fill (which walks down from the start of the index) skipped `block`:
 * extends the gap it opened just above when that one is still open downward, else
 * opens a new one. `beforeTs` is the time of the indexed block above it.
 */
export function addSkipBelow(gaps: readonly IndexGap[], block: number, info: { beforeTs: number | null; reason: string; now: number }): IndexGap[] {
  const reason = info.reason.slice(0, REASON_MAX);
  const i = gaps.findIndex((g) => g.from === block + 1 && g.afterTs === null);
  if (i >= 0) return gaps.map((g, j) => (j === i ? { ...g, from: block, reason } : g));
  const gap: IndexGap = {
    from: block,
    to: block,
    afterTs: null,
    beforeTs: info.beforeTs,
    since: info.now,
    attempts: 0,
    retryAt: info.now + RETRY_FIRST_MS,
    reason,
  };
  return capGaps([...gaps.filter((g) => g.to < block || g.from > block), gap].sort((a, b) => a.from - b.from));
}

/** The history fill committed `block` at `ts`: a gap starting just above it now has a known start time. */
export function closeGapsBelow(gaps: readonly IndexGap[], block: number, ts: number): IndexGap[] {
  if (!gaps.some((g) => g.from === block + 1 && g.afterTs === null)) return gaps as IndexGap[];
  return gaps.map((g) => (g.from === block + 1 && g.afterTs === null ? { ...g, afterTs: ts } : g));
}

/** The final feed committed `block` at `ts`: open gaps below it end there. */
export function closeGaps(gaps: readonly IndexGap[], block: number, ts: number): IndexGap[] {
  if (!gaps.some((g) => g.beforeTs === null && g.to < block)) return gaps as IndexGap[];
  return gaps.map((g) => (g.beforeTs === null && g.to < block ? { ...g, beforeTs: ts } : g));
}

/** A background retry indexed `block` (time `ts`): it leaves its gap, which shrinks or splits. */
export function fillGapBlock(gaps: readonly IndexGap[], block: number, ts: number): IndexGap[] {
  const i = gaps.findIndex((g) => g.from <= block && block <= g.to);
  if (i < 0) return gaps as IndexGap[];
  const g = gaps[i];
  const parts: IndexGap[] = [];
  if (g.from < block) parts.push({ ...g, to: block - 1, beforeTs: ts });
  if (block < g.to) parts.push({ ...g, from: block + 1, afterTs: ts });
  return [...gaps.slice(0, i), ...parts, ...gaps.slice(i + 1)];
}

/** A background retry of `block` failed: its gap waits longer before the next one. */
export function deferGap(gaps: readonly IndexGap[], block: number, now: number, reason: string): IndexGap[] {
  return gaps.map((g) => {
    if (block < g.from || block > g.to) return g;
    const attempts = g.attempts + 1;
    return { ...g, attempts, retryAt: now + gapRetryMs(attempts), reason: reason.slice(0, REASON_MAX) };
  });
}

/** The block to retry next: the newest block of the newest gap that is due; null when none is. */
export function nextGapBlock(gaps: readonly IndexGap[], now: number): number | null {
  let best: IndexGap | null = null;
  for (const g of gaps) if (g.retryAt <= now && (!best || g.to > best.to)) best = g;
  return best ? best.to : null;
}

/** Time of the first indexed block after the gap: known, else estimated from the block before it; null when neither is known. */
export function gapEndTs(g: IndexGap): number | null {
  if (g.beforeTs !== null) return g.beforeTs;
  return g.afterTs === null ? null : g.afterTs + (g.to - g.from + 2) * BLOCK_TIME_MS;
}

/** Drops gaps that ended before `cutoffTs` (their transactions would be pruned anyway). */
export function pruneGaps(gaps: readonly IndexGap[], cutoffTs: number): IndexGap[] {
  const kept = gaps.filter((g) => {
    const end = gapEndTs(g);
    return end === null || end >= cutoffTs;
  });
  return kept.length === gaps.length ? (gaps as IndexGap[]) : kept;
}

/**
 * Start of the contiguous index coverage of the window [start, end] (ms): the later of
 * `start` and `indexStart`, moved past every gap that reaches into the window. null
 * when there is no index (`indexStart` null). Gaps without any known time are ignored.
 */
export function coveredSince(indexStart: number | null, gaps: readonly IndexGap[], start: number, end: number): number | null {
  if (indexStart === null) return null;
  let from = Math.max(start, indexStart);
  for (const g of [...gaps].sort((a, b) => a.from - b.from)) {
    const gEnd = gapEndTs(g);
    if (gEnd === null) continue;
    const gStart = g.afterTs ?? gEnd - (g.to - g.from + 2) * BLOCK_TIME_MS;
    if (gEnd > from && gStart < end) from = gEnd;
  }
  return Math.min(from, end);
}

/** Status view, newest first. */
export function gapInfo(gaps: readonly IndexGap[]): IndexGapInfo[] {
  return [...gaps]
    .sort((a, b) => b.from - a.from)
    .map((g) => ({ from: g.from, to: g.to, fromTs: g.afterTs, toTs: g.beforeTs, attempts: g.attempts, retryAt: g.retryAt }));
}

/**
 * Gaps from the legacy list of skipped block numbers (meta skippedBlocks), times
 * estimated from a reference block; consecutive blocks form one gap.
 */
export function gapsFromBlocks(blocks: readonly number[], ref: { block: number; ts: number }, now: number): IndexGap[] {
  const sorted = [...new Set(blocks.filter((n) => Number.isSafeInteger(n) && n >= 0))].sort((a, b) => a - b);
  const out: IndexGap[] = [];
  const tsOf = (n: number): number => ref.ts - (ref.block - n) * BLOCK_TIME_MS;
  for (const n of sorted) {
    const last = out[out.length - 1];
    if (last && last.to === n - 1) {
      last.to = n;
      last.beforeTs = tsOf(n + 1);
      continue;
    }
    out.push({ from: n, to: n, afterTs: tsOf(n - 1), beforeTs: tsOf(n + 1), since: now, attempts: 0, retryAt: now, reason: 'skipped before gaps were tracked' });
  }
  return capGaps(out);
}

/** Merges the two closest gaps until at most MAX_GAPS remain. */
function capGaps(gaps: IndexGap[]): IndexGap[] {
  const out = [...gaps];
  while (out.length > MAX_GAPS) {
    let best = 0;
    for (let i = 1; i < out.length - 1; i++) if (out[i + 1].from - out[i].to < out[best + 1].from - out[best].to) best = i;
    const a = out[best];
    const b = out[best + 1];
    out.splice(best, 2, {
      from: a.from,
      to: b.to,
      afterTs: a.afterTs,
      beforeTs: b.beforeTs,
      since: Math.min(a.since, b.since),
      attempts: Math.min(a.attempts, b.attempts),
      retryAt: Math.min(a.retryAt, b.retryAt),
      reason: b.reason,
    });
  }
  return out;
}
