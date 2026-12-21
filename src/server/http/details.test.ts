import { describe, expect, it, vi } from 'vitest';
import { BLOCK_TIME_MS, type SubnetSummary } from '../../shared/types.js';
import { META } from '../db.js';
import { INDEX_GAPS_META, addSkip, closeGaps, serializeGaps } from '../services/indexGaps.js';
import { DetailService, windowCoverage, type DetailDb, type DetailMarket } from './details.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);

describe('windowCoverage', () => {
  it('covers the whole window when the index reaches back far enough', () => {
    expect(windowCoverage(NOW - DAY, NOW, NOW - 14 * DAY, [])).toEqual({ coveredFrom: NOW - DAY, complete: true, windowMs: DAY });
  });

  it('starts at the index start and reports the shorter period (retention below 30 days)', () => {
    expect(windowCoverage(NOW - 30 * DAY, NOW, NOW - 14 * DAY, [])).toEqual({ coveredFrom: NOW - 14 * DAY, complete: false, windowMs: 14 * DAY });
  });

  it('starts after a gap of skipped blocks inside the window', () => {
    const tsOf = (ago: number): number => NOW - ago * BLOCK_TIME_MS;
    // blocks 300 and 299 blocks ago (one hour) were skipped
    const gaps = closeGaps(addSkip(addSkip([], 1_000, { afterTs: tsOf(301), reason: 'x', now: NOW }), 1_001, { afterTs: null, reason: 'x', now: NOW }), 1_002, tsOf(298));
    const cov = windowCoverage(NOW - DAY, NOW, NOW - 14 * DAY, gaps);
    expect(cov).toEqual({ coveredFrom: tsOf(298), complete: false, windowMs: 298 * BLOCK_TIME_MS });
    // the gap is older than a 30-minute window
    expect(windowCoverage(NOW - HOUR / 2, NOW, NOW - 14 * DAY, gaps).complete).toBe(true);
  });

  it('covers nothing without an index, and everything when the database cannot tell', () => {
    expect(windowCoverage(NOW - DAY, NOW, null, [])).toEqual({ coveredFrom: NOW, complete: false, windowMs: 0 });
    expect(windowCoverage(NOW - DAY, NOW, undefined, [])).toEqual({ coveredFrom: NOW - DAY, complete: true, windowMs: DAY });
  });
});

describe('DetailService index coverage', () => {
  const summary = { netuid: 64, ownerColdkey: '5Owner', registeredAt: 1, price: 0.05 } as unknown as SubnetSummary;
  const market = {
    getSummary: () => summary,
    getSnapshot: () => null,
    ownerMap: () => new Map([[64, '5Owner']]),
    price: () => 0.05,
    pool: () => null,
  } as unknown as DetailMarket;

  function service(meta: Record<string, string>) {
    const ownerStats = vi.fn(() => ({ buyTao: 1, sellTao: 2, transfersOut: 3, lastActionAt: NOW - HOUR }));
    const db: DetailDb = {
      ownerStats,
      addressStats: () => ({ buyTao: 0, sellTao: 0, buys: 0, sells: 0, lastSeen: null }),
      getMeta: (key: string) => meta[key] ?? null,
      txCoverage: () => ({ oldestBlock: 1, oldestTs: NOW - 3 * DAY, count: 10 }),
    };
    return { svc: new DetailService({ ready: false, api: null as never }, market, db), ownerStats };
  }

  it('sums owner activity only over the indexed part of the 30 days and says so', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    try {
      const { svc, ownerStats } = service({ [META.indexFromTs]: String(NOW - 14 * DAY) });
      const detail = await svc.subnet(64);
      expect(ownerStats).toHaveBeenCalledWith(64, '5Owner', NOW - 14 * DAY);
      expect(detail.ownerActivity).toEqual({
        sellTao30d: 2,
        buyTao30d: 1,
        transfersOut30d: 3,
        lastActionAt: NOW - HOUR,
        coveredFrom: NOW - 14 * DAY,
        complete: false,
        windowMs: 14 * DAY,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to the oldest stored transaction and honours gaps', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    try {
      const gapEnd = NOW - 2 * DAY;
      const gaps = closeGaps(addSkip([], 500, { afterTs: gapEnd - 2 * BLOCK_TIME_MS, reason: 'x', now: NOW }), 501, gapEnd);
      const { svc, ownerStats } = service({ [INDEX_GAPS_META]: serializeGaps(gaps) });
      const detail = await svc.subnet(64);
      // no indexFromTs: the oldest row (3 days ago) starts the index; the gap 2 days ago moves it on
      expect(ownerStats).toHaveBeenCalledWith(64, '5Owner', gapEnd);
      expect(detail.ownerActivity).toMatchObject({ coveredFrom: gapEnd, complete: false, windowMs: 2 * DAY });
    } finally {
      vi.useRealTimers();
    }
  });
});
