import { describe, expect, it } from 'vitest';
import type { TxRecord } from '../../shared/types.js';
import { csvCell, csvRow, txsToCsv } from './csv.js';

describe('csvCell', () => {
  it('writes plain values as they are', () => {
    expect(csvCell('buy')).toBe('buy');
    expect(csvCell(12.5)).toBe('12.5');
    expect(csvCell(true)).toBe('true');
    expect(csvCell(null)).toBe('');
    expect(csvCell(Number.NaN)).toBe('');
  });

  it('quotes separators, quotes, line breaks and padding', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('two\nlines')).toBe('"two\nlines"');
    expect(csvCell(' padded')).toBe('" padded"');
  });

  it('neutralizes text a spreadsheet would run as a formula', () => {
    expect(csvCell('=1+2')).toBe("'=1+2");
    expect(csvCell('+SUM(A1)')).toBe("'+SUM(A1)");
    expect(csvCell('-2+3')).toBe("'-2+3");
    expect(csvCell('@cmd')).toBe("'@cmd");
    expect(csvCell('\tx')).toBe("'\tx");
    expect(csvCell('=HYPERLINK("http://evil","x")')).toBe(`"'=HYPERLINK(""http://evil"",""x"")"`);
  });

  it('keeps negative numbers numeric', () => {
    expect(csvCell(-5)).toBe('-5');
  });

  it('joins a row with commas', () => {
    expect(csvRow(['a', 1, null, '=x'])).toBe("a,1,,'=x");
  });
});

describe('txsToCsv', () => {
  const tx: TxRecord = {
    id: '100-5-0',
    block: 100,
    ts: Date.UTC(2026, 0, 2, 3, 4, 5),
    extIndex: 2,
    extHash: '0xabc',
    eventIndex: 5,
    leg: 0,
    kind: 'sell',
    side: 'sell',
    netuid: 64,
    originNetuid: null,
    destNetuid: null,
    coldkey: '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY',
    destColdkey: null,
    hotkey: null,
    destHotkey: null,
    tao: 30,
    alpha: 600,
    fee: 0.01,
    feeUnit: 'tao',
    price: 0.05,
    poolPct: 0.125,
    call: '=cmd()',
    signer: null,
    shielded: true,
    success: true,
    via: null,
    orderType: null,
    isOwner: false,
    final: true,
  };

  it('writes a header and one CRLF-terminated row per transaction', () => {
    const csv = txsToCsv([tx]);
    const lines = csv.split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe('');
    expect(lines[0].split(',')).toHaveLength(27);
    expect(lines[0].startsWith('id,time_utc,block,kind,side,netuid')).toBe(true);
    const row = lines[1].split(',');
    expect(row).toHaveLength(27);
    expect(row.slice(0, 6)).toEqual(['100-5-0', '2026-01-02T03:04:05.000Z', '100', 'sell', 'sell', '64']);
    expect(row[17]).toBe('12.5');
    expect(row).toContain("'=cmd()");
  });

  it('writes only the header for no transactions', () => {
    expect(txsToCsv([]).split('\r\n')).toHaveLength(2);
  });
});
