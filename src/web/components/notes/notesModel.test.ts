import { describe, expect, it } from 'vitest';
import type { AppConfig, SubnetNote } from '../../../shared/types';
import { configExtras, countsText, isAppConfig, mergeExtras } from '../../lib/configModel';
import {
  allNotes,
  cleanNote,
  newNoteId,
  noteLength,
  noteProblem,
  noteScope,
  notesFor,
  withNoteAdded,
  withNoteEdited,
  withNoteRemoved,
  withNoteRestored,
} from './notesModel';

const note = (id: string, netuid: number | null, createdAt: number, text = id): SubnetNote => ({ id, netuid, text, createdAt, updatedAt: createdAt });

function config(notes?: SubnetNote[]): AppConfig {
  return {
    version: 1,
    watchlist: [],
    wallets: [],
    alerts: {
      largeTx: { enabled: true, scope: 'watchlist', minTao: 25, minPoolPct: 0.005, push: true },
      whaleTao: 50,
      owner: { enabled: true, scope: 'watchlist', minTao: 1, sellsOnly: false, push: true },
      wallets: { enabled: true, minTao: 0, push: true },
      priceMove: { enabled: true, scope: 'watchlist', pct: 5, window: '1h', push: false },
      liquidity: { enabled: true, scope: 'watchlist', pct: 10, push: true },
      emissionGate: { enabled: true, scope: 'watchlist', push: false },
      priceLevels: [],
      network: { enabled: true, push: false },
    },
    ...(notes ? { notes } : {}),
    updatedAt: 1,
  };
}

describe('note text', () => {
  it('cleans like the server and counts code points', () => {
    expect(cleanNote('  a\r\nb\tc\u0007 ')).toBe('a\nb c');
    expect(noteLength('😀ab')).toBe(3);
    expect(noteProblem('   ')).toBe('Write something first.');
    expect(noteProblem('ok')).toBeNull();
    expect(noteProblem('x'.repeat(1_001))).toBe('Too long: 1,001 of 1,000 characters.');
  });

  it('makes ids the server accepts', () => {
    const id = newNoteId((b) => b.fill(171));
    expect(id).toBe(`n${'ab'.repeat(12)}`);
    expect(newNoteId()).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(newNoteId()).not.toBe(newNoteId());
  });
});

describe('notes in the config', () => {
  it('lists one subnet newest first', () => {
    const notes = [note('a', 64, 1), note('b', 3, 2), note('c', 64, 3)];
    expect(notesFor(notes, 64).map((n) => n.id)).toEqual(['c', 'a']);
    expect(notesFor(notes, 9)).toEqual([]);
  });

  it('keeps general notes apart from subnet notes, and lists all newest first', () => {
    const notes = [note('a', 64, 1), note('g1', null, 2), note('c', 0, 3), note('g2', null, 3)];
    expect(notesFor(notes, null).map((n) => n.id)).toEqual(['g2', 'g1']);
    expect(notesFor(notes, 0).map((n) => n.id)).toEqual(['c']);
    expect(allNotes(notes).map((n) => n.id)).toEqual(['g2', 'c', 'g1', 'a']);
    expect(notes.map((n) => n.id)).toEqual(['a', 'g1', 'c', 'g2']);
    expect(noteScope(null)).toBe('General');
    expect(noteScope(0)).toBe('SN0');
  });

  it('adds, edits, removes and restores', () => {
    const c0 = config();
    const c1 = withNoteAdded(c0, note('a', 64, 1, 'one'));
    expect(c1.notes).toEqual([note('a', 64, 1, 'one')]);
    expect(withNoteAdded(c1, note('a', 64, 5))).toBe(c1);

    const c2 = withNoteEdited(c1, 'a', ' two \r\n', 9);
    expect(c2.notes?.[0]).toMatchObject({ text: 'two', createdAt: 1, updatedAt: 9 });
    expect(withNoteEdited(c2, 'a', 'two', 10)).toBe(c2);
    expect(withNoteEdited(c2, 'a', '  ', 10)).toBe(c2);
    expect(withNoteEdited(c2, 'zz', 'x', 10)).toBe(c2);

    const c3 = withNoteAdded(withNoteAdded(c2, note('b', 3, 2)), note('c', 3, 3));
    const { config: c4, removed } = withNoteRemoved(c3, 'b');
    expect(c4.notes?.map((n) => n.id)).toEqual(['a', 'c']);
    expect(removed).toEqual({ note: note('b', 3, 2), index: 1 });
    expect(withNoteRemoved(c4, 'b').removed).toBeNull();
    const c5 = withNoteRestored(c4, removed!);
    expect(c5.notes?.map((n) => n.id)).toEqual(['a', 'b', 'c']);
    expect(withNoteRestored(c5, removed!)).toBe(c5);
  });

  it('accepts configs with and without notes, and rejects malformed ones', () => {
    expect(isAppConfig(config())).toBe(true);
    expect(isAppConfig(config([note('a', 1, 1)]))).toBe(true);
    expect(isAppConfig(config([note('a', null, 1)]))).toBe(true);
    expect(isAppConfig({ ...config(), notes: [{ ...note('a', 1, 1), netuid: '1' }] })).toBe(false);
    expect(isAppConfig({ ...config(), notes: [{ id: 'a', netuid: 1, text: 'x' }] })).toBe(false);
    expect(isAppConfig({ ...config(), notes: 'x' })).toBe(false);
  });

  it('brings a guest\'s notes into an account on merge, within the limit', () => {
    const account = config([note('a', 1, 1)]);
    const guest = config([note('a', 1, 1), note('g1', 2, 2), note('g2', 3, 3)]);
    const extras = configExtras(account, guest);
    expect(extras.notes.map((n) => n.id)).toEqual(['g1', 'g2']);
    const r = mergeExtras(account, extras, { watchlist: 64, wallets: 50, priceLevels: 50, notes: 2 });
    expect(r.config.notes?.map((n) => n.id)).toEqual(['a', 'g1']);
    expect(r.added.notes).toBe(1);
    expect(r.skipped.notes).toBe(1);
    expect(countsText(2, 1, 3)).toBe('2 subnets, 1 wallet and 3 notes');
    expect(countsText(0, 0, 1)).toBe('1 note');
    expect(countsText(1, 1)).toBe('1 subnet and 1 wallet');
  });
});
