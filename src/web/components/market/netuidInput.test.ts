import { describe, expect, it } from 'vitest';
import { describeNetuids, MAX_RANGE_SPAN, netuidIssueMessage, parseNetuidInput, tokenizeNetuids } from './netuidInput';

// Subnets 0..20 exist except 13 and 15; 4 and 8 are watched.
const existing = new Set(Array.from({ length: 21 }, (_, i) => i).filter((n) => n !== 13 && n !== 15));
const watched = new Set([4, 8]);
const exists = (n: number): boolean => existing.has(n);
const isWatched = (n: number): boolean => watched.has(n);
const parse = (text: string, typing = false) => parseNetuidInput(text, exists, isWatched, { typing });

describe('tokenizeNetuids', () => {
  it('splits on commas, semicolons and spaces and normalizes dashes and sn prefixes', () => {
    expect(tokenizeNetuids('1, 4;8 - 12')).toEqual(['1', '4', '8-12']);
    expect(tokenizeNetuids('SN 4  sn9–sn11')).toEqual(['sn4', 'sn9-sn11']);
    expect(tokenizeNetuids(' 3 — 5 ,, 7 ')).toEqual(['3-5', '7']);
  });
});

describe('parseNetuidInput', () => {
  it('reports blank input as empty', () => {
    expect(parse('   ')).toMatchObject({ mode: 'empty', add: [], errors: [] });
  });

  it('parses singles and ranges, splitting new and already watched netuids', () => {
    const r = parse('1, 4, 8-12');
    expect(r.mode).toBe('list');
    expect(r.add).toEqual([1, 9, 10, 11, 12]);
    expect(r.watched).toEqual([4, 8]);
    expect(r.errors).toEqual([]);
    expect(r.skipped).toEqual([]);
  });

  it('accepts sn and # prefixes, reversed ranges and de-duplicates in input order', () => {
    const r = parse('sn3 #2 SN 3 7-5 6');
    expect(r.add).toEqual([3, 2, 5, 6, 7]);
    expect(r.errors).toEqual([]);
  });

  it('skips missing subnets inside a range but flags a missing single netuid', () => {
    const r = parse('12-16, 13');
    expect(r.add).toEqual([12, 14, 16]);
    expect(r.skipped).toEqual([13, 15]);
    expect(r.errors).toEqual([{ kind: 'unknown', netuid: 13 }]);
  });

  it('flags a range with no existing subnet', () => {
    expect(parse('100-120').errors).toEqual([{ kind: 'emptyRange', token: '100-120' }]);
  });

  it('flags out-of-range numbers, oversized ranges and malformed tokens', () => {
    const r = parse('70000, 1-5000, 1-2-3, 1.5, 0');
    expect(r.add).toEqual([0]);
    expect(r.errors).toEqual([
      { kind: 'outOfRange', token: '70000' },
      { kind: 'rangeTooLarge', token: '1-5000', span: 5000 },
      { kind: 'invalid', token: '1-2-3' },
      { kind: 'invalid', token: '1.5' },
    ]);
    expect(MAX_RANGE_SPAN).toBeLessThan(5000);
  });

  it('switches to name search when the text has words', () => {
    expect(parse('chutes')).toMatchObject({ mode: 'search', query: 'chutes', add: [], errors: [] });
    expect(parse('sn64 targon').mode).toBe('search');
    expect(parse('SN64').mode).toBe('list');
  });

  it('ignores an unfinished trailing range only while typing', () => {
    expect(parse('1, 8-', true)).toMatchObject({ add: [1], errors: [] });
    expect(parse('1, 8-').errors).toEqual([{ kind: 'invalid', token: '8-' }]);
  });
});

describe('messages', () => {
  it('explains every issue in plain words', () => {
    expect(netuidIssueMessage({ kind: 'unknown', netuid: 999 })).toBe('SN999 does not exist.');
    expect(netuidIssueMessage({ kind: 'emptyRange', token: '300-310' })).toBe('No subnet exists in 300-310.');
    expect(netuidIssueMessage({ kind: 'invalid', token: 'x' })).toMatch(/not a subnet number/);
    expect(netuidIssueMessage({ kind: 'outOfRange', token: '70000' })).toMatch(/0 to 65535/);
    expect(netuidIssueMessage({ kind: 'rangeTooLarge', token: '1-999', span: 999 })).toMatch(/at most 256/);
  });

  it('describes short and long lists', () => {
    expect(describeNetuids([])).toBe('no subnets');
    expect(describeNetuids([4])).toBe('SN4');
    expect(describeNetuids([1, 4, 8])).toBe('SN1, SN4 and SN8');
    expect(describeNetuids([1, 2, 3, 4, 5])).toBe('5 subnets');
  });
});
