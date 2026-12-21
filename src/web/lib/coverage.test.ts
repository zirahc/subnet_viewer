import { describe, expect, it } from 'vitest';
import { coverageLabel, noneSince, sameCoverage, windowCoverage } from './coverage';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);

describe('windowCoverage', () => {
  it('uses the server fields when present', () => {
    expect(windowCoverage({ windowMs: 30 * DAY, now: NOW, coveredFrom: NOW - 30 * DAY, complete: true })).toEqual({ complete: true, from: null });
    expect(windowCoverage({ windowMs: 30 * DAY, now: NOW, coveredFrom: NOW - 3 * DAY, complete: false })).toEqual({ complete: false, from: NOW - 3 * DAY });
    // complete missing: decided by the covered start.
    expect(windowCoverage({ windowMs: DAY, now: NOW, coveredFrom: NOW - 2 * 3_600_000 }).complete).toBe(false);
    expect(windowCoverage({ windowMs: DAY, now: NOW, coveredFrom: NOW - DAY }).complete).toBe(true);
  });

  it('falls back to the index start for servers without coverage fields', () => {
    expect(windowCoverage({ windowMs: 30 * DAY, now: NOW, indexOldestTs: NOW - 14 * DAY })).toEqual({ complete: false, from: NOW - 14 * DAY });
    expect(windowCoverage({ windowMs: DAY, now: NOW, indexOldestTs: NOW - 14 * DAY })).toEqual({ complete: true, from: null });
    expect(windowCoverage({ windowMs: DAY, now: NOW, indexOldestTs: null })).toEqual({ complete: true, from: null });
    expect(windowCoverage({ windowMs: DAY, now: NOW, complete: false })).toEqual({ complete: false, from: null });
  });
});

describe('coverage labels', () => {
  it('names the window, or since when it starts', () => {
    const at = NOW - 3 * 3_600_000;
    expect(coverageLabel('30d', { complete: true, from: null })).toBe('30d');
    expect(coverageLabel('30d', { complete: false, from: at }, NOW)).toMatch(/^since \d\d:\d\d$/);
    expect(coverageLabel('30d', { complete: false, from: NOW - 5 * DAY }, NOW)).toMatch(/^since [A-Z][a-z]{2} \d{1,2}$/);
    expect(coverageLabel('30d', { complete: false, from: null })).toBe('30d, partial');
  });

  it('spots two windows that cover the same period', () => {
    const from = NOW - 3 * 3_600_000;
    expect(sameCoverage({ complete: false, from }, { complete: false, from })).toBe(true);
    expect(sameCoverage({ complete: true, from: null }, { complete: false, from })).toBe(false);
    expect(sameCoverage({ complete: false, from: null }, { complete: false, from: null })).toBe(false);
    expect(sameCoverage({ complete: false, from }, { complete: false, from: from - DAY })).toBe(false);
  });

  it('says what "nothing" means', () => {
    expect(noneSince('30d', { complete: true, from: null })).toBe('None in 30d');
    expect(noneSince('30d', { complete: false, from: NOW - 5 * DAY }, NOW)).toMatch(/^None since [A-Z][a-z]{2} \d{1,2}$/);
    expect(noneSince('30d', { complete: false, from: null })).toBe('None indexed');
  });
});
