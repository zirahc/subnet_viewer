import { describe, expect, it } from 'vitest';
import { alertBodyLines, alertBodyParts, alertFinality, alertLinkLabel, alertTitleText, alertToastText, fixMinus } from './alertText';

const M = '\u2212';

/** A trade alert body as the server writes it (alertFormat.txAlertText). */
const TRADE_BODY = [
  'Price 0.05234 τ/α · impact ≈-0.12% · 1.02% of pool',
  'Coldkey 5FRYKh…AyS9 (Fund) → 5GrwvaE…utQY',
  'Block #9,769,425 (unconfirmed) · 2 trades',
  'https://taostats.io/extrinsic/9769425-0012',
].join('\n');

describe('fixMinus', () => {
  it('turns hyphens that start a number into minus signs', () => {
    expect(fixMinus('impact ≈-0.12%')).toBe(`impact ≈${M}0.12%`);
    expect(fixMinus('Pool TAO 1,234 τ → 1,000 τ (-234 τ)')).toBe(`Pool TAO 1,234 τ → 1,000 τ (${M}234 τ)`);
    expect(fixMinus('-5% then -.5')).toBe(`${M}5% then ${M}.5`);
    expect(alertTitleText('SN64 Chutes: LIQUIDITY -5.0% IN 1H')).toBe(`SN64 Chutes: LIQUIDITY ${M}5.0% IN 1H`);
  });

  it('leaves hyphens inside words, ids and ranges alone', () => {
    expect(fixMinus('9769425-0012 SN4-SN8 re-arms well-known')).toBe('9769425-0012 SN4-SN8 re-arms well-known');
  });
});

describe('alertBodyParts', () => {
  it('turns URLs into labelled links and drops the stored finality note', () => {
    const parts = alertBodyParts(TRADE_BODY);
    expect(parts).toEqual([
      {
        kind: 'text',
        text: `Price 0.05234 τ/α · impact ≈${M}0.12% · 1.02% of pool\nColdkey 5FRYKh…AyS9 (Fund) → 5GrwvaE…utQY\nBlock #9,769,425 · 2 trades\n`,
      },
      { kind: 'link', href: 'https://taostats.io/extrinsic/9769425-0012', label: 'Open in taostats' },
    ]);
    // No raw URL text anywhere.
    expect(parts.filter((p) => p.kind === 'text').some((p) => p.text.includes('http'))).toBe(false);
  });

  it('keeps sentence punctuation out of a URL and text after it', () => {
    expect(alertBodyParts('See https://taostats.io/block/5/extrinsics. Then wait.')).toEqual([
      { kind: 'text', text: 'See ' },
      { kind: 'link', href: 'https://taostats.io/block/5/extrinsics', label: 'Open in taostats' },
      { kind: 'text', text: '. Then wait.' },
    ]);
  });

  it('returns plain bodies unchanged and nothing for an empty body', () => {
    expect(alertBodyParts('Gate distance 0.912. Below 1 the gate suppresses emission.')).toEqual([
      { kind: 'text', text: 'Gate distance 0.912. Below 1 the gate suppresses emission.' },
    ]);
    expect(alertBodyParts('')).toEqual([]);
    expect(alertBodyParts('\n')).toEqual([]);
  });

  it('labels links by host', () => {
    expect(alertLinkLabel('https://taostats.io/extrinsic/1-0001')).toBe('Open in taostats');
    expect(alertLinkLabel('https://www.taomarketcap.com/subnets/4')).toBe('Open taomarketcap.com');
    expect(alertLinkLabel('https://')).toBe('Open link');
  });
});

describe('plain alert text', () => {
  it('drops URLs and joins lines for a toast', () => {
    expect(alertBodyLines(TRADE_BODY)).toEqual([
      `Price 0.05234 τ/α · impact ≈${M}0.12% · 1.02% of pool`,
      'Coldkey 5FRYKh…AyS9 (Fund) → 5GrwvaE…utQY',
      'Block #9,769,425 · 2 trades',
    ]);
    expect(alertToastText(TRADE_BODY, { keepFinality: true })).toBe(
      `Price 0.05234 τ/α · impact ≈${M}0.12% · 1.02% of pool · Coldkey 5FRYKh…AyS9 (Fund) → 5GrwvaE…utQY · Block #9,769,425 (unconfirmed) · 2 trades`,
    );
  });

  it('joins sentences with a space', () => {
    expect(alertToastText('Spot 0.05 τ/α crossed above your level.\nIt re-arms after the price moves back.')).toBe(
      'Spot 0.05 τ/α crossed above your level. It re-arms after the price moves back.',
    );
    expect(alertToastText('https://taostats.io/x')).toBe('');
  });
});

describe('alertFinality', () => {
  const trade = { body: TRADE_BODY };

  it('compares the block with the finalized head', () => {
    expect(alertFinality(trade, 9_769_425, 9_769_424)).toBe('unconfirmed');
    expect(alertFinality(trade, 9_769_425, 9_769_425)).toBe('final');
    expect(alertFinality(trade, 9_769_425, 9_769_755)).toBe('final');
  });

  it('falls back to the stored note without a head, and needs a block', () => {
    expect(alertFinality(trade, 9_769_425, null)).toBe('unconfirmed');
    expect(alertFinality({ body: 'Block #1' }, 1, null)).toBeNull();
    expect(alertFinality(trade, null, 10)).toBeNull();
  });

  it('applies to any alert with a block, not only trades', () => {
    expect(alertFinality({ body: 'x' }, 11, 10)).toBe('unconfirmed');
    expect(alertFinality({ body: 'x' }, 5, 10)).toBe('final');
  });
});
