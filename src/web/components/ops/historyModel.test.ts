import { describe, expect, it } from 'vitest';
import type { HistoryStatus } from '../../../shared/types';
import { coverage, historyEtaMs, hoursLabel, progressText, reachText } from './historyModel';

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;

function status(extra: Partial<HistoryStatus> = {}): HistoryStatus {
  return {
    hours: 24,
    options: [2, 6, 12, 24, 72, 168],
    targetTs: NOW - 24 * HOUR,
    fromTs: NOW - 6 * HOUR,
    remainingBlocks: 5400,
    state: 'filling',
    waitingFor: null,
    rate: 900,
    problem: null,
    ...extra,
  };
}

describe('history wording', () => {
  it('labels periods like the server log', () => {
    expect(hoursLabel(0.5)).toBe('30 min');
    expect(hoursLabel(1)).toBe('1 hour');
    expect(hoursLabel(6)).toBe('6 hours');
    expect(hoursLabel(24)).toBe('1 day');
    expect(hoursLabel(168)).toBe('7 days');
    expect(hoursLabel(36)).toBe('36 hours');
  });

  it('estimates the time left from the recent rate', () => {
    expect(historyEtaMs(status())).toBe(6 * 60_000);
    expect(historyEtaMs(status({ rate: null }))).toBeNull();
    expect(historyEtaMs(status({ rate: 0 }))).toBeNull();
    expect(historyEtaMs(status({ remainingBlocks: 0 }))).toBeNull();
  });

  it('says how far back the index reaches', () => {
    expect(reachText(status(), NOW)).toMatch(/\(6 hours back\)$/);
    expect(reachText(status({ fromTs: NOW - 20 * 60_000 }), NOW)).toMatch(/\(20m back\)$/);
    expect(reachText(status({ fromTs: null }), NOW)).toBe('Nothing indexed yet');
  });

  it('describes the fill: done, loading, waiting or stuck', () => {
    expect(progressText(status({ remainingBlocks: 0, state: 'idle' }))).toEqual({ tone: 'good', text: 'Covers the full 1 day.' });
    expect(progressText(status())).toEqual({ tone: 'busy', text: 'Loading: 5,400 older blocks to go, about 6m left.' });
    expect(progressText(status({ rate: null, remainingBlocks: 1 }))).toEqual({ tone: 'busy', text: 'Loading: 1 older block to go.' });
    expect(progressText(status({ state: 'waiting', waitingFor: 'live' })).text).toBe('5,400 older blocks to go; starts once the live index has caught up.');
    expect(progressText(status({ state: 'waiting', waitingFor: 'archive' })).text).toBe(
      '5,400 older blocks to go; the archive node is limiting reads, so this resumes in a moment.',
    );
    expect(progressText(status({ state: 'waiting', problem: 'No archive node is reachable.' }))).toEqual({
      tone: 'problem',
      text: '5,400 older blocks to go. No archive node is reachable.',
    });
  });

  it('measures the share of the period covered', () => {
    expect(coverage(status(), NOW)).toBeCloseTo(0.25);
    expect(coverage(status({ fromTs: NOW - 48 * HOUR }), NOW)).toBe(1);
    expect(coverage(status({ fromTs: null }), NOW)).toBeNull();
  });
});
