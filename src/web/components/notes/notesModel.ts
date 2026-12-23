/**
 * Notes on subnets (the notepad on dashboard cards and the subnet page) and
 * general notes (netuid null, the notes panel on every page). They live in
 * AppConfig.notes, so they are saved like the watchlist: on the server
 * for an account, in this browser for a guest. Pure.
 */
import type { AppConfig, SubnetNote } from '../../../shared/types';
import { NOTE_MAX_CHARS } from '../../../shared/types';
import { notesOf } from '../../lib/configModel';

export { NOTE_MAX_CHARS };

/** Characters as the server counts them (code points). */
export function noteLength(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

/** What the server stores: CRLF/CR become LF, tabs spaces, other control characters dropped, trimmed. */
export function cleanNote(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .trim();
}

/** Why `text` cannot be saved, or null. */
export function noteProblem(text: string): string | null {
  const clean = cleanNote(text);
  if (clean === '') return 'Write something first.';
  const n = noteLength(clean);
  if (n > NOTE_MAX_CHARS) return `Too long: ${n.toLocaleString('en-US')} of ${NOTE_MAX_CHARS.toLocaleString('en-US')} characters.`;
  return null;
}

/** A random id the server accepts (1-64 of A-Z a-z 0-9 _ -); works on plain http, where randomUUID does not. */
export function newNoteId(random: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array = (b) => crypto.getRandomValues(b)): string {
  const bytes = random(new Uint8Array(12));
  let out = 'n';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

const newestFirst = (a: SubnetNote, b: SubnetNote): number => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** The subnet's notes (null: the general notes, on no subnet), newest first. */
export function notesFor(notes: readonly SubnetNote[], netuid: number | null): SubnetNote[] {
  return notes.filter((n) => n.netuid === netuid).sort(newestFirst);
}

/** Every note, general and on subnets, newest first. */
export function allNotes(notes: readonly SubnetNote[]): SubnetNote[] {
  return [...notes].sort(newestFirst);
}

/** "SN64" or "General": what a note is about. */
export function noteScope(netuid: number | null): string {
  return netuid === null ? 'General' : `SN${netuid}`;
}

export function withNoteAdded(c: AppConfig, note: SubnetNote): AppConfig {
  const notes = notesOf(c);
  if (notes.some((n) => n.id === note.id)) return c;
  return { ...c, notes: [...notes, note] };
}

/** `c` itself when the note is gone or its text did not change. */
export function withNoteEdited(c: AppConfig, id: string, text: string, now: number): AppConfig {
  const notes = notesOf(c);
  const i = notes.findIndex((n) => n.id === id);
  const clean = cleanNote(text);
  if (i < 0 || clean === '' || notes[i].text === clean) return c;
  const next = [...notes];
  next[i] = { ...notes[i], text: clean, updatedAt: Math.max(now, notes[i].createdAt) };
  return { ...c, notes: next };
}

export interface RemovedNote {
  note: SubnetNote;
  /** Its position in AppConfig.notes, to restore it there. */
  index: number;
}

export function withNoteRemoved(c: AppConfig, id: string): { config: AppConfig; removed: RemovedNote | null } {
  const notes = notesOf(c);
  const index = notes.findIndex((n) => n.id === id);
  if (index < 0) return { config: c, removed: null };
  return { config: { ...c, notes: notes.filter((n) => n.id !== id) }, removed: { note: notes[index], index } };
}

/** Puts a removed note back at its old position (once). */
export function withNoteRestored(c: AppConfig, removed: RemovedNote): AppConfig {
  const notes = notesOf(c);
  if (notes.some((n) => n.id === removed.note.id)) return c;
  const next = [...notes];
  next.splice(Math.min(Math.max(0, removed.index), next.length), 0, removed.note);
  return { ...c, notes: next };
}
