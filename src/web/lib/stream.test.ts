import { describe, expect, it } from 'vitest';
import { isLiveAlert, LIVE_ALERT_MAX_AGE_MS } from './stream';

describe('isLiveAlert', () => {
  const NOW = 1_800_000_000_000;

  it('notifies only live alerts younger than 10 minutes', () => {
    expect(isLiveAlert({ live: true, alert: { ts: NOW - 5_000 } }, NOW)).toBe(true);
    expect(isLiveAlert({ live: true, alert: { ts: NOW - LIVE_ALERT_MAX_AGE_MS + 1 } }, NOW)).toBe(true);
    expect(isLiveAlert({ live: true, alert: { ts: NOW - LIVE_ALERT_MAX_AGE_MS } }, NOW)).toBe(false);
    expect(isLiveAlert({ live: false, alert: { ts: NOW } }, NOW)).toBe(false);
    // A server clock slightly ahead is still live.
    expect(isLiveAlert({ live: true, alert: { ts: NOW + 2_000 } }, NOW)).toBe(true);
  });

  it('treats a message without the flag as history', () => {
    expect(isLiveAlert({ alert: { ts: NOW } } as unknown as { live: boolean; alert: { ts: number } }, NOW)).toBe(false);
  });
});
