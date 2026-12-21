import { decodeAddress, encodeAddress as polkadotEncode } from '@polkadot/util-crypto';
import { describe, expect, it } from 'vitest';
import type { TrackedWallet } from '../../../shared/types';
import { applyImport, formatAddressList, MAX_LABEL_LENGTH, parseAddressList } from './addressList';

const A = '5FRYKhbmfXPDoHdUUDMx27E3HuMvAzwjzFMMq3rNurUhAyS9';
const B = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const C = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty';
const BAD = `${A.slice(0, -1)}T`;

const notify = { notify: true };

describe('parseAddressList', () => {
  it('reads label:address and the other common layouts', () => {
    const text = [`Big whale: ${A}`, `${B}, Fund "two"`, `\t${C}\t`, `"Quoted, label",${polkadotEncode(decodeAddress(B), 0)}`].join('\n');
    const plan = parseAddressList(text, [], notify);
    expect(plan.lines.map((l) => [l.status, l.label, l.address])).toEqual([
      ['new', 'Big whale', A],
      ['new', 'Fund "two"', B],
      ['new', '', C],
      ['repeat', 'Quoted, label', B],
    ]);
    expect(plan.lines[3].note).toMatch(/earlier line/);
    expect(plan.lines[3].note).toMatch(/prefix 0/);
    expect(plan.add).toEqual([
      { address: A, label: 'Big whale', notify: true },
      { address: B, label: 'Fund "two"', notify: true },
      { address: C, label: '', notify: true },
    ]);
    expect(plan.counts).toEqual({ new: 3, relabel: 0, exists: 0, repeat: 1, invalid: 0 });
  });

  it('keeps labels that contain separators and puts the address anywhere', () => {
    const plan = parseAddressList(`Fund: main:${A}\n${B} cold storage | ops`, [], notify);
    expect(plan.lines.map((l) => l.label)).toEqual(['Fund: main', 'cold storage | ops']);
  });

  it('skips blank and comment lines but keeps line numbers', () => {
    const plan = parseAddressList(`# my wallets\n\n// owners\n${A}\n`, [], notify);
    expect(plan.lines).toHaveLength(1);
    expect(plan.lines[0].line).toBe(4);
  });

  it('flags invalid lines with a reason', () => {
    const plan = parseAddressList([`typo:${BAD}`, 'just a note', `${A} ${B}`, 'x:0x1234'].join('\n'), [], notify);
    expect(plan.lines.map((l) => l.status)).toEqual(['invalid', 'invalid', 'invalid', 'invalid']);
    expect(plan.lines[0].note).toMatch(/checksum/);
    expect(plan.lines[1].note).toMatch(/No address/);
    expect(plan.lines[2].note).toMatch(/More than one/);
    expect(plan.add).toEqual([]);
  });

  it('compares with wallets already tracked', () => {
    const existing: TrackedWallet[] = [
      { address: A, label: 'Old', notify: false },
      { address: B, label: '', notify: true },
    ];
    const plan = parseAddressList(`New name:${A}\n${B}\nLabelled:${C}\nOld:${A}`, existing, { notify: false });
    expect(plan.lines.map((l) => l.status)).toEqual(['relabel', 'exists', 'new', 'repeat']);
    expect(plan.lines[0].note).toMatch(/“Old”/);
    expect(plan.relabel).toEqual([{ address: A, label: 'New name' }]);
    expect(plan.add).toEqual([{ address: C, label: 'Labelled', notify: false }]);
    // An empty label never erases an existing one.
    expect(parseAddressList(A, existing, notify).lines[0].status).toBe('exists');
  });

  it('shortens long labels', () => {
    const long = 'x'.repeat(MAX_LABEL_LENGTH + 10);
    const line = parseAddressList(`${long}:${A}`, [], notify).lines[0];
    expect(line.label).toHaveLength(MAX_LABEL_LENGTH);
    expect(line.note).toMatch(/shortened/);
    // Counted in UTF-16 code units like the server, and never half an emoji.
    const emoji = parseAddressList(JSON.stringify([{ address: A, label: `a${'🙂'.repeat(40)}` }]), [], notify).lines[0];
    expect(emoji.label).toBe(`a${'🙂'.repeat(31)}`);
    expect(emoji.note).toMatch(/shortened/);
    expect(parseAddressList(`${'🙂'.repeat(32)}:${A}`, [], notify).lines[0].note).toBeNull();
  });

  it('accepts JSON: an address array, wallet objects or an exported config', () => {
    expect(parseAddressList(JSON.stringify([A, `Label:${B}`]), [], notify).add).toEqual([
      { address: A, label: '', notify: true },
      { address: B, label: 'Label', notify: true },
    ]);
    const config = { version: 1, wallets: [{ address: A, label: 'Whale', notify: false }, { address: BAD, label: 'bad' }, { foo: 1 }] };
    const plan = parseAddressList(JSON.stringify(config), [], notify);
    expect(plan.lines.map((l) => l.status)).toEqual(['new', 'invalid', 'invalid']);
    expect(plan.add).toEqual([{ address: A, label: 'Whale', notify: false }]);
    // Broken JSON falls back to line parsing.
    expect(parseAddressList(`[${A}`, [], notify).add).toEqual([]);
  });
});

describe('applyImport / formatAddressList', () => {
  const existing: TrackedWallet[] = [{ address: A, label: 'Old', notify: false }];

  it('relabels in place and appends new wallets once', () => {
    const next = applyImport(existing, {
      relabel: [{ address: A, label: 'New' }],
      add: [
        { address: B, label: 'b', notify: true },
        { address: B, label: 'dup', notify: true },
        { address: A, label: 'again', notify: true },
      ],
    });
    expect(next).toEqual([
      { address: A, label: 'New', notify: false },
      { address: B, label: 'b', notify: true },
    ]);
  });

  it('round-trips through the importer', () => {
    const wallets: TrackedWallet[] = [
      { address: A, label: 'Fund: main', notify: true },
      { address: B, label: '', notify: false },
      { address: C, label: 'multi\nline', notify: true },
    ];
    const text = formatAddressList(wallets);
    expect(text).toBe(`Fund: main:${A}\n${B}\nmulti line:${C}`);
    const plan = parseAddressList(text, [], notify);
    expect(plan.add.map((w) => [w.address, w.label])).toEqual([
      [A, 'Fund: main'],
      [B, ''],
      [C, 'multi line'],
    ]);
    expect(parseAddressList(text, wallets.slice(0, 2), notify).counts).toMatchObject({ exists: 2, new: 1 });
  });
});
