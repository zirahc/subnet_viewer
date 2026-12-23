/**
 * Notes panel: general notes, about no subnet, beside whatever page is open, like
 * a browser extension's side panel. It opens from the top bar button, the "n" key
 * or the command palette, and stays open across pages (per tab). "All" lists every
 * note, the subnets' too, each with its subnet.
 *
 * From 1280px the page makes room for it (.app.has-notes-panel in base.css);
 * narrower, it covers the right side of the page.
 */
import { useEffect, useMemo, useRef } from 'react';
import type { ReactNode } from 'react';
import type { AppConfig } from '../../../shared/types';
import { notesOf } from '../../lib/configModel';
import { fmtNum } from '../../lib/format';
import { useHotkey } from '../../lib/hooks';
import { selectIsGuest, useStore } from '../../lib/store';
import type { AppState } from '../../lib/store';
import { IconNotes, IconX } from '../icons';
import { IconButton, Segmented } from '../ui';
import { Composer, NoteList, UndoLine, useUndoableDelete } from './NotePad';
import { allNotes, notesFor } from './notesModel';
import { NOTES_PANEL_ID, NOTES_TOGGLE_ID, setNotesPanel, toggleNotesPanel, useNotesPanel } from './notesPanelState';
import type { NotesView } from './notesPanelState';
import css from './NotesPanel.module.css';

const selectConfig = (s: AppState): AppConfig | null => s.config;

/** Mounted once by the layout: the "n" hotkey, and the panel while it is open. */
export function NotesPanel() {
  const { open, view, focusSeq } = useNotesPanel();
  useHotkey('n', (e) => {
    e.preventDefault();
    toggleNotesPanel();
  });
  return open ? <Panel view={view} focusSeq={focusSeq} /> : null;
}

function Panel({ view, focusSeq }: { view: NotesView; focusSeq: number }) {
  const config = useStore(selectConfig);
  const guest = useStore(selectIsGuest);
  const stored = notesOf(config);
  const general = useMemo(() => notesFor(stored, null), [stored]);
  const every = useMemo(() => allNotes(stored), [stored]);
  const del = useUndoableDelete();
  const ref = useRef<HTMLElement>(null);
  const ready = config !== null;
  const shown = view === 'all' ? every : general;

  // Opened from the button, the hotkey or the palette: the cursor goes to the new note (or the panel).
  useEffect(() => {
    if (focusSeq === 0) return;
    const el = ref.current;
    if (!el) return;
    const field = el.querySelector<HTMLTextAreaElement>('textarea:not(:disabled)');
    (field ?? el).focus({ preventScroll: true });
  }, [focusSeq]);

  const close = (): void => {
    const inside = ref.current?.contains(document.activeElement) ?? false;
    setNotesPanel({ open: false });
    if (inside) document.getElementById(NOTES_TOGGLE_ID)?.focus();
  };

  return (
    <aside
      id={NOTES_PANEL_ID}
      ref={ref}
      className={css.panel}
      aria-labelledby={`${NOTES_PANEL_ID}-title`}
      tabIndex={-1}
      onKeyDown={(e) => {
        // Escape that a note editor did not take (it cancels the edit) closes the panel; drafts are kept.
        if (e.key === 'Escape' && !e.defaultPrevented) {
          e.preventDefault();
          close();
        }
      }}
    >
      <div className={css.head}>
        <h2 id={`${NOTES_PANEL_ID}-title`} className={css.title}>
          <IconNotes />
          Notes
        </h2>
        <IconButton label="Close notes" icon={<IconX />} onClick={close} />
      </div>
      <div className={css.bar}>
        <Segmented
          size="sm"
          className={css.seg}
          ariaLabel="Which notes"
          value={view}
          onChange={(v) => setNotesPanel({ view: v })}
          options={[
            { value: 'general', label: <Count label="General" n={ready ? general.length : null} /> },
            { value: 'all', label: <Count label="All" n={ready ? every.length : null} /> },
          ]}
        />
        <p className={css.where}>{guest ? 'Saved in this browser. Sign in to keep them on every device.' : 'Saved to your account, private to you.'}</p>
      </div>
      <div className={css.body}>
        {view === 'general' && <Composer netuid={null} rows={4} disabled={!ready} />}
        <UndoLine removed={del.removed} undo={del.undo} dismiss={del.dismiss} />
        {ready &&
          (shown.length > 0 ? (
            <NoteList notes={shown} onDelete={del.remove} showScope={view === 'all'} />
          ) : (
            <p className={css.empty}>{EMPTY[view]}</p>
          ))}
      </div>
    </aside>
  );
}

const EMPTY: Record<NotesView, ReactNode> = {
  general: 'No general notes yet. They belong to no subnet and stay here on every page.',
  all: 'No notes yet. Write one here, on a dashboard card or on a subnet page.',
};

function Count({ label, n }: { label: string; n: number | null }) {
  return (
    <>
      {label}
      {n !== null && n > 0 && <span className={css.count}>{fmtNum(n)}</span>}
    </>
  );
}
