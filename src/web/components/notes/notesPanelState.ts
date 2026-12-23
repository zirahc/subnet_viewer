/**
 * Whether the notes panel is open and which notes it shows. Kept per tab
 * (sessionStorage), so a reload or a page change leaves it as it was. The top
 * bar button, the "n" hotkey, the command palette and the panel share it.
 */
import { useSyncExternalStore } from 'react';

export type NotesView = 'general' | 'all';

export interface NotesPanelState {
  open: boolean;
  view: NotesView;
  /** Bumped by openNotesPanel/toggleNotesPanel: the panel then moves focus into itself. Not stored. */
  focusSeq: number;
}

export const NOTES_PANEL_KEY = 'sv.notesPanel';
/** The top bar button: focus goes back to it when the panel closes from the inside. */
export const NOTES_TOGGLE_ID = 'notes-toggle';
export const NOTES_PANEL_ID = 'notes-panel';

const CLOSED: NotesPanelState = Object.freeze({ open: false, view: 'general', focusSeq: 0 });

/** The stored state ({"open":true,"view":"all"}); anything else reads as closed on "general". */
export function parseNotesPanel(raw: string | null): NotesPanelState {
  if (raw === null) return CLOSED;
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v !== 'object' || v === null) return CLOSED;
    const o = v as Record<string, unknown>;
    return { open: o.open === true, view: o.view === 'all' ? 'all' : 'general', focusSeq: 0 };
  } catch {
    return CLOSED;
  }
}

function read(): NotesPanelState {
  try {
    return parseNotesPanel(sessionStorage.getItem(NOTES_PANEL_KEY));
  } catch {
    return CLOSED;
  }
}

let state: NotesPanelState | null = null;
const listeners = new Set<() => void>();

/** The panel's state now (outside React; components use useNotesPanel). */
export function getNotesPanel(): NotesPanelState {
  state ??= read();
  return state;
}

const current = getNotesPanel;

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function setNotesPanel(patch: Partial<Omit<NotesPanelState, 'focusSeq'>>, opts: { focus?: boolean } = {}): void {
  const prev = current();
  const next: NotesPanelState = { ...prev, ...patch, focusSeq: opts.focus ? prev.focusSeq + 1 : prev.focusSeq };
  if (next.open === prev.open && next.view === prev.view && next.focusSeq === prev.focusSeq) return;
  state = next;
  try {
    sessionStorage.setItem(NOTES_PANEL_KEY, JSON.stringify({ open: next.open, view: next.view }));
  } catch {
    // Storage disabled: the panel still works for this page view.
  }
  for (const cb of listeners) cb();
}

/** Opens the panel (on `view` when given) and puts the cursor in it. */
export function openNotesPanel(view?: NotesView): void {
  setNotesPanel(view ? { open: true, view } : { open: true }, { focus: true });
}

export function toggleNotesPanel(): void {
  if (current().open) setNotesPanel({ open: false });
  else openNotesPanel();
}

export function useNotesPanel(): NotesPanelState {
  return useSyncExternalStore(subscribe, current, () => CLOSED);
}
