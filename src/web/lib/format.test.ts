import { describe, expect, it } from 'vitest';
import type { TxRecord } from '../../shared/types';
import {
  fmtAlpha,
  fmtBlock,
  fmtCompact,
  fmtDuration,
  fmtNum,
  fmtPct,
  fmtPrice,
  fmtShareCell,
  fmtTao,
  fmtTaoCell,
  fmtTaoExact,
  fmtUsd,
  fmtValue,
  initialsOf,
  looksLikeSs58,
  parseNetuidList,
  plural,
  shortAddr,
  subnetLabel,
  timeAgo,
  txAmountCell,
  txLabel,
} from './format';

const NB = '\u00a0';

describe('fmtTao', () => {
  it('shows two decimals below 10K', () => {
    expect(fmtTao(1234.56)).toBe('τ1,234.56');
    expect(fmtTao(12.3)).toBe('τ12.30');
  });
  it('drops decimals from 10K and abbreviates from 1M (or 10K when compact)', () => {
    expect(fmtTao(12_345.6)).toBe('τ12,346');
    expect(fmtTao(1_234_567)).toBe('τ1.23M');
    expect(fmtTao(12_345, { compact: true })).toBe('τ12.3K');
    expect(fmtTao(1234.56, { compact: true })).toBe('τ1.23K');
    expect(fmtTao(999, { compact: true })).toBe('τ999.00');
  });
  it('keeps small amounts readable', () => {
    expect(fmtTao(0.5)).toBe('τ0.50');
    expect(fmtTao(0.0123)).toBe('τ0.0123');
    expect(fmtTao(0.00012)).toBe('τ0.00012');
    expect(fmtTao(0)).toBe('τ0');
  });
  it('uses a true minus and optional plus; zero after rounding has no sign', () => {
    expect(fmtTao(-12.3)).toBe('−τ12.30');
    expect(fmtTao(12.3, { sign: true })).toBe('+τ12.30');
    expect(fmtTao(0, { sign: true })).toBe('τ0');
    expect(fmtTao(-0.000001, { decimals: 2 })).toBe('τ0.00');
  });
  it('renders missing values as a dash', () => {
    expect(fmtTao(null)).toBe('—');
    expect(fmtTao(undefined)).toBe('—');
    expect(fmtTao(Number.NaN)).toBe('—');
    expect(fmtTao(Number.POSITIVE_INFINITY)).toBe('—');
  });
});

describe('fmtAlpha', () => {
  it('suffixes the subnet symbol with a no-break space', () => {
    expect(fmtAlpha(1234.5)).toBe(`1,235${NB}α`);
    expect(fmtAlpha(12.5, 'β')).toBe(`12.50${NB}β`);
    expect(fmtAlpha(2_500_000)).toBe(`2.5M${NB}α`);
    expect(fmtAlpha(0.1234)).toBe(`0.123${NB}α`);
  });
  it('falls back to α for an empty symbol and signs like fmtTao', () => {
    expect(fmtAlpha(5, '')).toBe(`5.00${NB}α`);
    expect(fmtAlpha(-5, 'γ')).toBe(`−5.00${NB}γ`);
    expect(fmtAlpha(null)).toBe('—');
  });
});

describe('fmtUsd', () => {
  it('formats dollars adaptively', () => {
    expect(fmtUsd(168.75)).toBe('$168.75');
    expect(fmtUsd(12_345.4)).toBe('$12,345');
    expect(fmtUsd(61_600_000)).toBe('$61.6M');
    expect(fmtUsd(0.0523)).toBe('$0.0523');
    expect(fmtUsd(0)).toBe('$0.00');
    expect(fmtUsd(-5, { sign: true })).toBe('−$5.00');
  });
});

describe('fmtPrice', () => {
  it('keeps four significant digits for tiny prices', () => {
    expect(fmtPrice(0.004865)).toBe('0.004865');
    expect(fmtPrice(0.052331)).toBe('0.05233');
    expect(fmtPrice(0.1234567)).toBe('0.1235');
    expect(fmtPrice(1)).toBe('1.000');
    expect(fmtPrice(0)).toBe('0');
  });
  it('supports a unit prefix and custom significance', () => {
    expect(fmtPrice(0.052331, { unit: true })).toBe('τ0.05233');
    expect(fmtPrice(0.052331, { sig: 3 })).toBe('0.0523');
    expect(fmtPrice(null)).toBe('—');
  });
});

describe('fmtPct', () => {
  it('formats fractions with adaptive decimals', () => {
    expect(fmtPct(0.0523, { sign: true })).toBe('+5.23%');
    expect(fmtPct(-0.012)).toBe('−1.20%');
    expect(fmtPct(0.1234)).toBe('12.3%');
    expect(fmtPct(1.5, { sign: true })).toBe('+150%');
    expect(fmtPct(0.05, { decimals: 0 })).toBe('5%');
  });
  it('shows zero without a sign', () => {
    expect(fmtPct(0)).toBe('0.00%');
    expect(fmtPct(0, { sign: true })).toBe('0.00%');
    expect(fmtPct(-0.00001, { sign: true })).toBe('0.00%');
    expect(fmtPct(undefined)).toBe('—');
  });
});

describe('fmtCompact / fmtNum / fmtBlock', () => {
  it('abbreviates from 1,000', () => {
    expect(fmtCompact(999)).toBe('999');
    expect(fmtCompact(12.5)).toBe('12.5');
    expect(fmtCompact(1234)).toBe('1.23K');
    expect(fmtCompact(1_500_000)).toBe('1.5M');
    expect(fmtCompact(-2500, { sign: true })).toBe('−2.5K');
  });
  it('groups numbers', () => {
    expect(fmtNum(1234.567)).toBe('1,234.57');
    expect(fmtNum(5, { decimals: 2 })).toBe('5.00');
    expect(fmtNum(-3)).toBe('−3');
    expect(fmtNum(3, { sign: true })).toBe('+3');
  });
  it('prefixes blocks with #', () => {
    expect(fmtBlock(9_768_133)).toBe('#9,768,133');
    expect(fmtBlock(null)).toBe('—');
  });
  it('pairs counts with singular or plural nouns', () => {
    expect(plural(1, 'wallet')).toBe('1 wallet');
    expect(plural(0, 'subnet')).toBe('0 subnets');
    expect(plural(1200, 'subnet')).toBe('1,200 subnets');
    expect(plural(2, 'entry', 'entries')).toBe('2 entries');
  });
});

describe('fmtValue', () => {
  it('converts to USD only when a rate is known', () => {
    expect(fmtValue(10, 'usd', 168.75)).toBe('$1,688');
    expect(fmtValue(10, 'usd', null)).toBe('τ10.00');
    expect(fmtValue(10, 'tao', 168.75)).toBe('τ10.00');
  });
});

describe('timeAgo / fmtDuration', () => {
  const now = 1_700_000_000_000;
  it('uses s/m/h/d units', () => {
    expect(timeAgo(now - 500, now)).toBe('now');
    expect(timeAgo(now - 12_000, now)).toBe('12s');
    expect(timeAgo(now - 5 * 60_000, now)).toBe('5m');
    expect(timeAgo(now - 3 * 3_600_000, now)).toBe('3h');
    expect(timeAgo(now - 2 * 86_400_000, now)).toBe('2d');
    expect(timeAgo(now - 5 * 60_000, now, { suffix: true })).toBe('5m ago');
  });
  it('clamps future timestamps (clock skew) to now', () => {
    expect(timeAgo(now + 5_000, now)).toBe('now');
    expect(timeAgo(null, now)).toBe('—');
  });
  it('formats durations with two units', () => {
    expect(fmtDuration(45_000)).toBe('45s');
    expect(fmtDuration(200_000)).toBe('3m 20s');
    expect(fmtDuration(7_500_000)).toBe('2h 5m');
    expect(fmtDuration(3_600_000)).toBe('1h');
    expect(fmtDuration(3 * 86_400_000 + 4 * 3_600_000)).toBe('3d 4h');
  });
});

describe('identifiers', () => {
  const addr = '5F3sa2TJAWMqDhXG6jhV4N8ko9SxwGy8TpaNS1repo5EYjQX';
  it('shortens addresses', () => {
    expect(shortAddr(addr)).toBe('5F3s…YjQX');
    expect(shortAddr(addr, 6, 6)).toBe('5F3sa2…5EYjQX');
    expect(shortAddr('abc')).toBe('abc');
    expect(shortAddr(null)).toBe('—');
  });
  it('recognizes SS58-shaped strings', () => {
    expect(looksLikeSs58(addr)).toBe(true);
    expect(looksLikeSs58(` ${addr} `)).toBe(true);
    expect(looksLikeSs58(addr.replace('F', '0'))).toBe(false);
    expect(looksLikeSs58('5F3s')).toBe(false);
  });
  it('labels subnets', () => {
    expect(subnetLabel(64, 'Chutes')).toBe('SN64 · Chutes');
    expect(subnetLabel(3, '  ')).toBe('SN3');
  });
  it('parses netuid lists with ranges', () => {
    expect(parseNetuidList('1, 4, 8-12')).toEqual([1, 4, 8, 9, 10, 11, 12]);
    expect(parseNetuidList('sn64 SN3; 3')).toEqual([64, 3]);
    expect(parseNetuidList('12-10')).toEqual([10, 11, 12]);
    expect(parseNetuidList('abc, 70000')).toEqual([]);
  });
});

describe('txLabel', () => {
  const base: Pick<TxRecord, 'kind' | 'side' | 'netuid' | 'originNetuid' | 'destNetuid'> = {
    kind: 'buy',
    side: 'buy',
    netuid: 64,
    originNetuid: null,
    destNetuid: null,
  };
  it('labels plain trades by direction', () => {
    expect(txLabel(base)).toEqual({ text: 'BUY', variant: 'buy', note: null });
    expect(txLabel({ ...base, kind: 'sell', side: 'sell' })).toEqual({ text: 'SELL', variant: 'sell', note: null });
  });
  it('reads STAKE / UNSTAKE on root', () => {
    expect(txLabel({ ...base, kind: 'root_unstake', side: 'sell', netuid: 0 })).toEqual({
      text: 'UNSTAKE',
      variant: 'sell',
      note: null,
    });
    expect(txLabel({ ...base, kind: 'move', side: 'buy', netuid: 0, originNetuid: 64, destNetuid: 0 }).text).toBe('STAKE');
  });
  it('notes the other end of cross-subnet legs', () => {
    expect(txLabel({ ...base, kind: 'move', side: 'buy', originNetuid: 4, destNetuid: 64 })).toEqual({
      text: 'BUY',
      variant: 'buy',
      note: 'stake move from SN4',
    });
    expect(txLabel({ ...base, kind: 'swap', side: 'sell', netuid: 4, originNetuid: 4, destNetuid: 64 }).note).toBe(
      'stake swap to SN64',
    );
  });
  it('keeps the kind as a note for special trades', () => {
    expect(txLabel({ ...base, kind: 'fee_sell', side: 'sell' })).toEqual({ text: 'SELL', variant: 'sell', note: 'fee' });
    expect(txLabel({ ...base, kind: 'short_open', side: 'sell' }).note).toBe('short open');
  });
  it('uses the kind word for neutral rows', () => {
    expect(txLabel({ ...base, kind: 'burn', side: 'neutral' })).toEqual({ text: 'BURN', variant: 'neutral', note: null });
    expect(txLabel({ ...base, kind: 'move', side: 'neutral', netuid: 5 })).toEqual({
      text: 'MOVE',
      variant: 'neutral',
      note: 'stake move on SN5',
    });
    expect(txLabel({ ...base, kind: 'tao_transfer', side: 'neutral', netuid: null }).text).toBe('TAO XFER');
  });
});

describe('list cells', () => {
  it('floors TAO dust and keeps the exact amount for the tooltip', () => {
    expect(fmtTaoCell(0.000000003)).toEqual({ text: '<τ0.0001', title: 'τ0.000000003' });
    expect(fmtTaoCell(0.00012)).toEqual({ text: 'τ0.00012', title: null });
    expect(fmtTaoCell(0)).toEqual({ text: 'τ0', title: null });
    expect(fmtTaoCell(1234.5, { compact: true })).toEqual({ text: 'τ1.23K', title: null });
    expect(fmtTaoCell(null)).toEqual({ text: '—', title: null });
  });

  it('prints exact TAO to the rao', () => {
    expect(fmtTaoExact(0.000000003)).toBe('τ0.000000003');
    expect(fmtTaoExact(1234.5)).toBe('τ1,234.5');
    expect(fmtTaoExact(2)).toBe('τ2');
    expect(fmtTaoExact(-0.25)).toBe('−τ0.25');
  });

  it('floors tiny pool shares at <0.01%', () => {
    expect(fmtShareCell(0.0000034)).toEqual({ text: '<0.01%', title: '0.000340%' });
    expect(fmtShareCell(0.0123)).toEqual({ text: '1.23%', title: null });
    expect(fmtShareCell(0)).toEqual({ text: '—', title: 'No TAO went through the pool' });
    expect(fmtShareCell(null)).toEqual({ text: '—', title: null });
  });

  it('shows the alpha of rows that move no TAO', () => {
    const burn = txAmountCell({ tao: 0, alpha: 1234.5, kind: 'burn' }, 'α');
    expect(burn.text).toBe('1,235\u00a0α burned');
    expect(burn.unit).toBe('alpha');
    expect(burn.title).toBe('No TAO moved: 1,234.5000\u00a0α burned');
    expect(txAmountCell({ tao: 0, alpha: 12_345, kind: 'recycle' }, 'ב', { compact: true }).text).toBe('12.3K\u00a0ב recycled');
    expect(txAmountCell({ tao: 0, alpha: 5, kind: 'transfer' }, 'α').text).toBe('5.00\u00a0α');
    expect(txAmountCell({ tao: 0, alpha: 1234.5, kind: 'burn' }, 'α', { verb: false }).text).toBe('1,235\u00a0α');
  });

  it('keeps TAO for rows that move TAO, flooring dust', () => {
    expect(txAmountCell({ tao: 12.3, alpha: 200, kind: 'buy' }, 'α')).toEqual({ text: 'τ12.30', title: null, unit: 'tao' });
    expect(txAmountCell({ tao: 0.000000003, alpha: null, kind: 'tao_transfer' }, 'τ')).toEqual({
      text: '<τ0.0001',
      title: 'τ0.000000003',
      unit: 'tao',
    });
    expect(txAmountCell({ tao: 0, alpha: null, kind: 'burn' }, 'α').text).toBe('τ0');
  });
});

describe('initialsOf', () => {
  it('takes the first letter of up to two words', () => {
    expect(initialsOf('Opentensor Foundation')).toBe('OF');
    expect(initialsOf('  rizzo  ')).toBe('R');
    expect(initialsOf('tao.bot validator three')).toBe('TB');
    expect(initialsOf('élan vital')).toBe('ÉV');
    expect(initialsOf('🙂 — !')).toBeNull();
    expect(initialsOf(null)).toBeNull();
  });
});
