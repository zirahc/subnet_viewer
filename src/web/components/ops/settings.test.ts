import { describe, expect, it } from 'vitest';
import type { ServerStatus } from '../../../shared/types';
import { fmtClock } from '../../lib/format';
import { DEFAULT_PREFS, sanitizePrefs } from '../../lib/prefs';
import {
  accessCheck,
  chainCheck,
  historyCheck,
  indexerCheck,
  LAG_BAD_BLOCKS,
  LAG_OK_BLOCKS,
  overallText,
  SNAPSHOT_BAD_MS,
  SNAPSHOT_OK_MS,
  snapshotCheck,
  statusChecks,
  streamCheck,
  worstHealth,
} from './serverStatus';

const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);

function makeStatus(): ServerStatus {
  return {
    version: '1.0.0',
    startedAt: NOW - 3_600_000,
    chain: { connected: true, endpoint: 'wss://entrypoint-finney.opentensor.ai:443', archiveConnected: true, specVersion: 300, bestBlock: 1002, finalizedBlock: 1000 },
    indexer: { lastBlock: 1000, lagBlocks: 0, backfilling: false, backfillRemaining: 0, oldestBlock: 10, oldestTs: NOW - 86_400_000, txCount: 5000 },
    market: { lastSnapshotBlock: 1000, lastSnapshotAt: NOW - 30_000, subnetCount: 129, historyReady: true, historyProgress: 1 },
    notify: { telegram: true, discord: false },
    auth: true,
  };
}

describe('server status checks', () => {
  it('reads the stream and chain connection', () => {
    expect(streamCheck('live')).toEqual({ health: 'good', text: 'Live' });
    expect(streamCheck('reconnecting').health).toBe('warning');
    expect(streamCheck('connecting').text).toBe('Connecting');
    expect(streamCheck('offline').health).toBe('critical');
    expect(chainCheck({ ...makeStatus().chain, connected: false })).toEqual({ health: 'critical', text: 'Disconnected' });
  });

  it('grades indexer lag and catch-up', () => {
    const ix = makeStatus().indexer;
    expect(indexerCheck({ ...ix, lastBlock: null }).text).toBe('Starting');
    expect(indexerCheck({ ...ix, backfilling: true, backfillRemaining: 12_345 })).toEqual({ health: 'warning', text: 'Catching up, 12,345 blocks left' });
    expect(indexerCheck({ ...ix, lagBlocks: null }).health).toBe('warning');
    expect(indexerCheck({ ...ix, lagBlocks: LAG_OK_BLOCKS })).toEqual({ health: 'good', text: 'In sync' });
    expect(indexerCheck({ ...ix, lagBlocks: LAG_OK_BLOCKS + 1 }).health).toBe('warning');
    expect(indexerCheck({ ...ix, lagBlocks: LAG_BAD_BLOCKS }).health).toBe('warning');
    expect(indexerCheck({ ...ix, lagBlocks: LAG_BAD_BLOCKS + 1 })).toEqual({ health: 'critical', text: '51 blocks behind' });
  });

  it('grades the market snapshot age and history bootstrap', () => {
    const m = makeStatus().market;
    expect(snapshotCheck({ ...m, lastSnapshotAt: null }, NOW).health).toBe('warning');
    expect(snapshotCheck(m, NOW)).toEqual({ health: 'good', text: 'Up to date' });
    expect(snapshotCheck({ ...m, lastSnapshotAt: NOW - SNAPSHOT_OK_MS - 60_000 }, NOW)).toEqual({ health: 'warning', text: '4m old' });
    expect(snapshotCheck({ ...m, lastSnapshotAt: NOW - SNAPSHOT_BAD_MS - 60_000 }, NOW).health).toBe('critical');
    // A server clock slightly ahead never shows a negative age.
    expect(snapshotCheck({ ...m, lastSnapshotAt: NOW + 5_000 }, NOW).health).toBe('good');
    expect(historyCheck({ ...m, historyReady: false, historyProgress: 0.42 })).toEqual({ health: 'warning', text: 'Loading, 42%' });
    expect(historyCheck(m).text).toBe('Ready');
  });

  it('summarizes with the worst check', () => {
    expect(accessCheck(false).health).toBe('warning');
    expect(worstHealth([])).toBe('good');
    expect(worstHealth([accessCheck(true), accessCheck(false), streamCheck('offline')])).toBe('critical');
    const ok = statusChecks(makeStatus(), 'live', NOW);
    expect(overallText(ok)).toEqual({ health: 'good', text: 'Everything is running normally' });
    const s = makeStatus();
    const bad = statusChecks({ ...s, auth: false, indexer: { ...s.indexer, lagBlocks: 200 } }, 'live', NOW);
    expect(overallText(bad)).toEqual({ health: 'critical', text: '2 parts need attention' });
    expect(overallText(statusChecks({ ...s, auth: false }, 'live', NOW)).text).toBe('1 part needs attention');
  });
});

describe('time format', () => {
  it('is a sanitized preference that defaults to relative', () => {
    expect(DEFAULT_PREFS.timeFormat).toBe('relative');
    expect(sanitizePrefs({ timeFormat: 'absolute' }).timeFormat).toBe('absolute');
    expect(sanitizePrefs({ timeFormat: 'iso' }).timeFormat).toBe('relative');
    expect(sanitizePrefs(null).timeFormat).toBe('relative');
  });

  it('shows clock times within a day, then dates', () => {
    const now = new Date(2026, 11, 20, 12, 0).getTime();
    const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const day = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
    const month = new Intl.DateTimeFormat(undefined, { month: 'short', year: 'numeric' });
    const earlier = new Date(2026, 11, 20, 9, 5).getTime();
    const lastNight = new Date(2026, 11, 19, 23, 50).getTime();
    const lastWeek = new Date(2026, 11, 13, 8, 0).getTime();
    const lastYear = new Date(2025, 10, 3, 8, 0).getTime();
    expect(fmtClock(earlier, now)).toBe(clock.format(earlier));
    expect(fmtClock(lastNight, now)).toBe(clock.format(lastNight));
    expect(fmtClock(lastWeek, now)).toBe(day.format(lastWeek));
    expect(fmtClock(lastYear, now)).toBe(month.format(lastYear));
    expect(fmtClock(null, now)).toBe('—');
  });
});
