/**
 * Notepad of one subnet: write a note, save it (button or Ctrl/⌘+Enter), edit or
 * delete it later (delete has a 10 s undo). Notes are saved with the user's config:
 * to the account when signed in, in this browser for a guest.
 *
 * - variant "card": a section of the dashboard card. Closed, it shows the latest
 *   note; "Write" opens the editor and every note.
 * - variant "page": a card on the subnet page, always open.
 *
 * The parts (Composer, NoteList, UndoLine, useNotes, useUndoableDelete) also make
 * the notes panel, where netuid null means a general note.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { AppConfig, SubnetNote } from '../../../shared/types';
import { notesOf } from '../../lib/configModel';
import { fmtNum, fmtTimestamp } from '../../lib/format';
import { selectIsGuest, updateConfig, useStore } from '../../lib/store';
import type { AppState } from '../../lib/store';
import { IconEdit, IconPlus, IconTrash, IconX } from '../icons';
import { SubnetChip } from '../SubnetChip';
import { Age, Button, Card, cx, IconButton, Kbd } from '../ui';
import css from './NotePad.module.css';
import {
  cleanNote,
  newNoteId,
  NOTE_MAX_CHARS,
  noteLength,
  noteProblem,
  notesFor,
  withNoteAdded,
  withNoteEdited,
  withNoteRemoved,
  withNoteRestored,
} from './notesModel';
import type { RemovedNote } from './notesModel';

const UNDO_MS = 10_000;
/** The counter shows from this share of the limit on. */
const COUNTER_FROM = 0.8;

const selectConfig = (s: AppState): AppConfig | null => s.config;

/** Unsaved text per subnet (null: a general note), kept while the page is open (a closed card or panel keeps it). */
const drafts = new Map<number | null, string>();

export function addNote(netuid: number | null, text: string): Promise<boolean> {
  const now = Date.now();
  const note: SubnetNote = { id: newNoteId(), netuid, text: cleanNote(text), createdAt: now, updatedAt: now };
  return updateConfig((c) => withNoteAdded(c, note));
}

export function editNote(id: string, text: string): Promise<boolean> {
  return updateConfig((c) => withNoteEdited(c, id, text, Date.now()));
}

/** The notes of one subnet, or the general ones (null), newest first; ready once the config is loaded. */
export function useNotes(netuid: number | null): { notes: SubnetNote[]; ready: boolean } {
  const config = useStore(selectConfig);
  const all = notesOf(config);
  const notes = useMemo(() => notesFor(all, netuid), [all, netuid]);
  return { notes, ready: config !== null };
}

/** Deleted note with an undo window. */
export function useUndoableDelete(): { removed: RemovedNote | null; remove: (id: string) => void; undo: () => void; dismiss: () => void } {
  const [removed, setRemoved] = useState<RemovedNote | null>(null);
  useEffect(() => {
    if (removed === null) return;
    const t = setTimeout(() => setRemoved(null), UNDO_MS);
    return () => clearTimeout(t);
  }, [removed]);
  return {
    removed,
    remove: (id) => {
      let gone: RemovedNote | null = null;
      void updateConfig((c) => {
        const r = withNoteRemoved(c, id);
        gone = r.removed;
        return r.config;
      }).then((ok) => {
        if (ok && gone) setRemoved(gone);
      });
    },
    undo: () => {
      const r = removed;
      setRemoved(null);
      if (r) void updateConfig((c) => withNoteRestored(c, r));
    },
    dismiss: () => setRemoved(null),
  };
}

export function NotePad({ netuid, variant }: { netuid: number; variant: 'card' | 'page' }) {
  return variant === 'card' ? <CardNotes netuid={netuid} /> : <PageNotes netuid={netuid} />;
}

function PageNotes({ netuid }: { netuid: number }) {
  const { notes, ready } = useNotes(netuid);
  const guest = useStore(selectIsGuest);
  const del = useUndoableDelete();
  return (
    <Card
      title="Notes"
      subtitle={guest ? 'Saved in this browser. Sign in to keep them on every device.' : 'Saved to your account, private to you.'}
      className={css.pageCard}
    >
      <div className={css.pad}>
        <Composer netuid={netuid} disabled={!ready} rows={3} />
        <UndoLine removed={del.removed} undo={del.undo} dismiss={del.dismiss} />
        {notes.length > 0 ? (
          <NoteList notes={notes} onDelete={del.remove} className={css.pageList} />
        ) : (
          <p className={css.empty}>No notes on SN{netuid} yet.</p>
        )}
      </div>
    </Card>
  );
}

function CardNotes({ netuid }: { netuid: number }) {
  const { notes, ready } = useNotes(netuid);
  const [open, setOpen] = useState(false);
  const del = useUndoableDelete();
  const bodyId = useId();
  const latest = notes[0];
  if (!ready) return null;
  return (
    <section className={css.cardSection} aria-label={`Notes on SN${netuid}`}>
      <div className={css.head}>
        <span className={css.title}>
          Notes{notes.length > 0 && <span className={css.count}>{fmtNum(notes.length)}</span>}
        </span>
        <Button
          size="sm"
          variant="ghost"
          icon={open ? <IconX size={14} /> : <IconPlus size={14} />}
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? 'Close' : 'Write'}
        </Button>
      </div>
      <div id={bodyId} className={css.cardBody}>
        {open && <Composer netuid={netuid} rows={2} autoFocus />}
        <UndoLine removed={del.removed} undo={del.undo} dismiss={del.dismiss} />
        {open ? (
          notes.length > 0 && <NoteList notes={notes} onDelete={del.remove} className={css.cardList} />
        ) : (
          latest && (
            <button type="button" className={css.preview} onClick={() => setOpen(true)} title="Open the notes">
              <span className={css.previewText}>{latest.text}</span>
              <span className={css.previewMeta}>
                <Age ts={latest.createdAt} suffix />
                {notes.length > 1 && ` · ${fmtNum(notes.length - 1)} more`}
              </span>
            </button>
          )
        )}
      </div>
    </section>
  );
}

export function Composer({ netuid, rows, autoFocus, disabled }: { netuid: number | null; rows: number; autoFocus?: boolean; disabled?: boolean }) {
  const [text, setTextState] = useState(() => drafts.get(netuid) ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const hintId = useId();
  const setText = (v: string): void => {
    setTextState(v);
    setError(null);
    if (v === '') drafts.delete(netuid);
    else drafts.set(netuid, v);
  };
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);

  const length = noteLength(cleanNote(text));
  const empty = cleanNote(text) === '';
  const save = async (): Promise<void> => {
    if (busy || disabled) return;
    const problem = noteProblem(text);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    const ok = await addNote(netuid, text);
    setBusy(false);
    if (ok) {
      setText('');
      ref.current?.focus();
    }
  };
  return (
    <form
      className={css.composer}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <textarea
        ref={ref}
        className={cx(css.textarea, (error !== null || length > NOTE_MAX_CHARS) && css.invalid)}
        rows={rows}
        value={text}
        placeholder={netuid === null ? 'Write a note…' : `Write a note about SN${netuid}…`}
        aria-label={netuid === null ? 'New note' : `New note on SN${netuid}`}
        aria-describedby={hintId}
        aria-invalid={error !== null || length > NOTE_MAX_CHARS || undefined}
        disabled={disabled}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => submitOnModEnter(e, () => void save())}
      />
      <div className={css.composerFoot}>
        <span id={hintId} className={cx(css.hint, error !== null && css.hintError)} aria-live="polite">
          {error ?? (
            <>
              <Kbd>Ctrl</Kbd>+<Kbd>Enter</Kbd> saves
            </>
          )}
        </span>
        {length >= NOTE_MAX_CHARS * COUNTER_FROM && (
          <span className={cx(css.counter, length > NOTE_MAX_CHARS && css.hintError)}>
            {fmtNum(length)} / {fmtNum(NOTE_MAX_CHARS)}
          </span>
        )}
        <Button type="submit" size="sm" variant="primary" loading={busy} disabled={disabled || empty}>
          Save
        </Button>
      </div>
    </form>
  );
}

function submitOnModEnter(e: ReactKeyboardEvent<HTMLTextAreaElement>, run: () => void): void {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
    e.preventDefault();
    run();
  }
}

/** `showScope`: each note says what it is about (its subnet, or "General"). */
export function NoteList({
  notes,
  onDelete,
  showScope = false,
  className,
}: {
  notes: readonly SubnetNote[];
  onDelete: (id: string) => void;
  showScope?: boolean;
  className?: string;
}) {
  return (
    <ul className={cx(css.list, className)}>
      {notes.map((n) => (
        <NoteItem key={n.id} note={n} onDelete={onDelete} showScope={showScope} />
      ))}
    </ul>
  );
}

function NoteItem({ note, onDelete, showScope }: { note: SubnetNote; onDelete: (id: string) => void; showScope: boolean }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(note.text);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!editing) return;
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [editing]);

  const start = (): void => {
    setText(note.text);
    setError(null);
    setEditing(true);
  };
  const save = async (): Promise<void> => {
    if (busy) return;
    const problem = noteProblem(text);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    const ok = await editNote(note.id, text);
    setBusy(false);
    if (ok) setEditing(false);
  };
  const edited = note.updatedAt > note.createdAt;
  return (
    <li className={css.item}>
      {editing ? (
        <form
          className={css.composer}
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <textarea
            ref={ref}
            className={cx(css.textarea, error !== null && css.invalid)}
            rows={Math.min(8, Math.max(2, note.text.split('\n').length))}
            value={text}
            aria-label="Edit note"
            aria-invalid={error !== null || undefined}
            onChange={(e) => {
              setText(e.target.value);
              setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                setEditing(false);
              } else submitOnModEnter(e, () => void save());
            }}
          />
          <div className={css.composerFoot}>
            <span className={cx(css.hint, error !== null && css.hintError)} aria-live="polite">
              {error ?? (
                <>
                  <Kbd>Esc</Kbd> cancels
                </>
              )}
            </span>
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" variant="primary" loading={busy}>
              Save
            </Button>
          </div>
        </form>
      ) : (
        <p className={css.text}>{note.text}</p>
      )}
      {!editing && (
        <div className={css.meta}>
          {showScope &&
            (note.netuid === null ? <span className={css.scope}>General</span> : <SubnetChip netuid={note.netuid} size="sm" className={css.scopeChip} />)}
          <Age ts={note.createdAt} suffix />
          {edited && <span title={`Edited ${fmtTimestamp(note.updatedAt)}`}>· edited</span>}
          <span className={css.actions}>
            <IconButton size="sm" label="Edit note" icon={<IconEdit size={14} />} onClick={start} />
            <IconButton size="sm" label="Delete note" icon={<IconTrash size={14} />} onClick={() => onDelete(note.id)} />
          </span>
        </div>
      )}
    </li>
  );
}

export function UndoLine({ removed, undo, dismiss }: { removed: RemovedNote | null; undo: () => void; dismiss: () => void }) {
  if (removed === null) return null;
  return (
    <div className={css.undo} role="status">
      <span>Note deleted.</span>
      <Button size="sm" variant="ghost" onClick={undo}>
        Undo
      </Button>
      <IconButton size="sm" label="Dismiss" icon={<IconX size={14} />} onClick={dismiss} />
    </div>
  );
}
