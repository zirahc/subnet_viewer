import { describe, expect, it } from 'vitest';
import { BLOCK_TIME_MS } from '../../shared/types.js';
import {
  addSkip,
  closeGaps,
  coveredSince,
  deferGap,
  fillGapBlock,
  gapInfo,
  gapRetryMs,
  gapsFromBlocks,
  missingBlocks,
  nextGapBlock,
  parseGaps,
  pruneGaps,
  serializeGaps,
  type IndexGap,
} from './indexGaps.js';

const NOW = 1_750_000_000_000;
const MIN = 60_000;
const HOUR = 3_600_000;
/** Block n was produced at tsOf(n); block 10_000 at NOW. */
const tsOf = (n: number): number => NOW - (10_000 - n) * BLOCK_TIME_MS;

/** The final feed skipping `blocks` in order (each after the block before it was committed at tsOf). */
function skipped(blocks: number[], gaps: IndexGap[] = []): IndexGap[] {
  let out = gaps;
  for (const n of blocks) out = addSkip(out, n, { afterTs: tsOf(n - 1), reason: 'state pruned and archive unavailable', now: NOW });
  return out;
}

describe('gap bookkeeping', () => {
  it('extends the open gap and closes it at the next indexed block', () => {
    let gaps = skipped([100, 101, 102]);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ from: 100, to: 102, afterTs: tsOf(99), beforeTs: null, attempts: 0, retryAt: NOW + MIN });
    gaps = closeGaps(gaps, 103, tsOf(103));
    expect(gaps[0].beforeTs).toBe(tsOf(103));
    // a skip after an indexed block opens a new gap
    gaps = skipped([105], closeGaps(gaps, 104, tsOf(104)));
    expect(gaps.map((g) => [g.from, g.to])).toEqual([
      [100, 102],
      [105, 105],
    ]);
    expect(missingBlocks(gaps)).toBe(4);
  });

  it('survives a round trip through meta and ignores malformed entries', () => {
    const gaps = skipped([7, 8, 20]);
    expect(parseGaps(serializeGaps(gaps))).toEqual(gaps);
    expect(parseGaps(null)).toEqual([]);
    expect(parseGaps('not json')).toEqual([]);
    expect(parseGaps('{"from":1}')).toEqual([]);
    expect(parseGaps('[{"from":5,"to":3},{"from":"x","to":4},{"from":9,"to":9}]')).toEqual([
      { from: 9, to: 9, afterTs: null, beforeTs: null, since: 0, attempts: 0, retryAt: 0, reason: '' },
    ]);
  });

  it('retries the newest due gap from its newest block, and backs off after failures', () => {
    let gaps = closeGaps(skipped([100, 101]), 102, tsOf(102));
    gaps = closeGaps(skipped([200, 201, 202], gaps), 203, tsOf(203));
    expect(nextGapBlock(gaps, NOW)).toBeNull(); // first retry after a minute
    expect(nextGapBlock(gaps, NOW + MIN)).toBe(202);

    gaps = deferGap(gaps, 202, NOW + MIN, 'rate limited');
    expect(gaps[1]).toMatchObject({ attempts: 1, retryAt: NOW + MIN + gapRetryMs(1), reason: 'rate limited' });
    expect(nextGapBlock(gaps, NOW + MIN)).toBe(101); // the older gap is due meanwhile
    expect([1, 2, 3, 9, 30].map(gapRetryMs)).toEqual([2 * MIN, 4 * MIN, 8 * MIN, 6 * HOUR, 6 * HOUR]);
  });

  it('shrinks a gap from either end and splits it around a block filled in the middle', () => {
    let gaps = closeGaps(skipped([200, 201, 202, 203, 204]), 205, tsOf(205));
    gaps = fillGapBlock(gaps, 204, tsOf(204));
    expect(gaps).toEqual([expect.objectContaining({ from: 200, to: 203, beforeTs: tsOf(204) })]);
    gaps = fillGapBlock(gaps, 201, tsOf(201));
    expect(gaps).toEqual([
      expect.objectContaining({ from: 200, to: 200, afterTs: tsOf(199), beforeTs: tsOf(201) }),
      expect.objectContaining({ from: 202, to: 203, afterTs: tsOf(201), beforeTs: tsOf(204) }),
    ]);
    gaps = fillGapBlock(fillGapBlock(fillGapBlock(gaps, 200, tsOf(200)), 203, tsOf(203)), 202, tsOf(202));
    expect(gaps).toEqual([]);
    expect(fillGapBlock(gaps, 999, NOW)).toEqual([]);
  });

  it('drops gaps older than the retention, keeps those it cannot date', () => {
    const old = closeGaps(skipped([100]), 101, tsOf(101));
    const gaps = [...old, { ...skipped([9_000])[0] }, { from: 9_500, to: 9_500, afterTs: null, beforeTs: null, since: 0, attempts: 0, retryAt: 0, reason: '' }];
    expect(pruneGaps(gaps, tsOf(5_000)).map((g) => g.from)).toEqual([9_000, 9_500]);
    expect(pruneGaps(gaps, tsOf(50))).toBe(gaps);
  });

  it('turns the legacy skipped-block list into gaps', () => {
    const gaps = gapsFromBlocks([105, 103, 104, 107, 107], { block: 10_000, ts: NOW }, NOW);
    expect(gaps.map((g) => [g.from, g.to, g.afterTs, g.beforeTs])).toEqual([
      [103, 105, tsOf(102), tsOf(106)],
      [107, 107, tsOf(106), tsOf(108)],
    ]);
    expect(nextGapBlock(gaps, NOW)).toBe(107);
  });

  it('merges the closest gaps beyond 200', () => {
    let gaps: IndexGap[] = [];
    for (let i = 0; i < 205; i++) gaps = closeGaps(skipped([1_000 + i * 10 + (i === 50 ? 9 : 0)], gaps), 1_001 + i * 10 + (i === 50 ? 9 : 0), NOW);
    expect(gaps.length).toBe(200);
    expect(gaps.every((g, i) => i === 0 || g.from > gaps[i - 1].to)).toBe(true);
  });

  it('lists gaps newest first for the status', () => {
    const gaps = closeGaps(skipped([100, 101, 300]), 301, tsOf(301));
    expect(gapInfo(gaps)).toEqual([
      { from: 300, to: 300, fromTs: tsOf(299), toTs: tsOf(301), attempts: 0, retryAt: NOW + MIN },
      { from: 100, to: 101, fromTs: tsOf(99), toTs: tsOf(301), attempts: 0, retryAt: NOW + MIN },
    ]);
  });
});

describe('coveredSince', () => {
  const DAY = 24 * HOUR;

  it('is the window start when the index reaches back far enough and has no gaps', () => {
    expect(coveredSince(NOW - 10 * DAY, [], NOW - DAY, NOW)).toBe(NOW - DAY);
  });

  it('starts at the index start when the window reaches further back', () => {
    expect(coveredSince(NOW - 2 * HOUR, [], NOW - DAY, NOW)).toBe(NOW - 2 * HOUR);
    expect(coveredSince(null, [], NOW - DAY, NOW)).toBeNull();
  });

  it('starts after the last gap inside the window', () => {
    const hourAgo = 10_000 - 300; // 300 blocks = 1 h
    const gaps = closeGaps(skipped([hourAgo, hourAgo + 1]), hourAgo + 2, tsOf(hourAgo + 2));
    expect(coveredSince(NOW - 10 * DAY, gaps, NOW - DAY, NOW)).toBe(tsOf(hourAgo + 2));
    // a gap before the window does not matter
    expect(coveredSince(NOW - 10 * DAY, gaps, NOW - 30 * MIN, NOW)).toBe(NOW - 30 * MIN);
    // an open gap at the tail: estimated from the block before it
    const open = skipped([9_990]);
    expect(coveredSince(NOW - 10 * DAY, open, NOW - DAY, NOW)).toBe(tsOf(9_991));
  });

  it('never starts after the end of the window', () => {
    const gaps = skipped([10_000, 10_001]);
    expect(coveredSince(NOW - DAY, gaps, NOW - HOUR, NOW)).toBe(NOW);
  });
});
