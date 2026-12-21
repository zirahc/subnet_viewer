/**
 * The watchlist's add box. Numbers and ranges ("1, 4, 8-12", "sn64") are
 * checked against the subnets that exist while you type; words search subnet
 * names (a combobox with suggestions). Enter adds.
 */
import { useId, useMemo, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { SubnetSummary } from '../../../shared/types';
import { ROOT_NETUID } from '../../../shared/types';
import { fmtPrice } from '../../lib/format';
import { useDebouncedValue, useSubnets, useWatchlist } from '../../lib/hooks';
import { addToWatchlist, getState, selectRoom, useLivePrice } from '../../lib/store';
import { IconAlertTriangle, IconCheckCircle, IconPlus, IconSearch } from '../icons';
import { SubnetChip } from '../SubnetChip';
import { Button, cx, Delta, Input } from '../ui';
import { searchSubnets } from './explorerModel';
import { liveView } from './metrics';
import { describeNetuids, netuidIssueMessage, parseNetuidInput } from './netuidInput';
import type { NetuidIssue } from './netuidInput';
import css from './Watchlist.module.css';

const SUGGESTIONS = 8;
/** Errors wait until typing pauses ("1" may be on its way to "120"). */
const ERROR_DELAY_MS = 700;
const PREVIEW_CHIPS = 10;

/** The input left after adding: only the tokens that failed, so they can be fixed. */
function failedTokens(errors: readonly NetuidIssue[]): string {
  return errors.map((e) => (e.kind === 'unknown' ? String(e.netuid) : e.token)).join(', ');
}

export function AddSubnets({ onMessage }: { onMessage: (text: string) => void }) {
  const subnets = useSubnets();
  const watch = useWatchlist();
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const [open, setOpen] = useState(true);
  const [submitted, setSubmitted] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const settled = useDebouncedValue(text, ERROR_DELAY_MS);
  const id = useId();
  const listId = `${id}-list`;
  const hintId = `${id}-hint`;
  const errorId = `${id}-errors`;

  const exists = useMemo(() => {
    const set = new Set(subnets.map((s) => s.netuid));
    return (n: number): boolean => set.has(n);
  }, [subnets]);
  const isWatched = useMemo(() => {
    const set = new Set(watch.map((w) => w.netuid));
    return (n: number): boolean => set.has(n);
  }, [watch]);

  const parsed = useMemo(() => parseNetuidInput(text, exists, isWatched, { typing: !submitted }), [text, exists, isWatched, submitted]);
  const suggestions = useMemo(() => (parsed.mode === 'search' ? searchSubnets(subnets, parsed.query, SUGGESTIONS) : []), [parsed, subnets]);
  const expanded = open && parsed.mode === 'search';
  const activeIndex = Math.min(active, Math.max(0, suggestions.length - 1));
  const errors = submitted || settled === text ? parsed.errors : [];

  const finish = (message: string, rest = ''): void => {
    setText(rest);
    setSubmitted(rest !== '');
    setActive(0);
    setDone(message);
    onMessage(message);
  };

  const addSubnet = (s: SubnetSummary): void => {
    if (isWatched(s.netuid)) {
      finish(`SN${s.netuid} is already on your watchlist.`);
      return;
    }
    // A full watchlist refuses the add with a toast that says why; the text stays as it is.
    const fits = selectRoom(getState(), 'watchlist') >= 1;
    void addToWatchlist([s.netuid]);
    if (fits) finish(`Added SN${s.netuid}${s.name.trim() ? ` · ${s.name.trim()}` : ''} to the watchlist.`);
  };

  const submit = (): void => {
    if (parsed.mode === 'search') {
      const pick = suggestions[activeIndex];
      if (pick) addSubnet(pick);
      return;
    }
    const final = parseNetuidInput(text, exists, isWatched);
    if (final.mode !== 'list') return;
    if (final.add.length > 0) {
      const fits = final.add.length <= selectRoom(getState(), 'watchlist');
      void addToWatchlist(final.add);
      if (fits) finish(`Added ${describeNetuids(final.add)} to the watchlist.`, failedTokens(final.errors));
    } else if (final.errors.length > 0) {
      setSubmitted(true);
    } else if (final.watched.length > 0) {
      finish(`${describeNetuids(final.watched)} ${final.watched.length === 1 ? 'is' : 'are'} already on your watchlist.`);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && parsed.mode === 'search' && suggestions.length > 0) {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setOpen(true);
      setActive(expanded ? (activeIndex + step + suggestions.length) % suggestions.length : 0);
    } else if (e.key === 'Escape') {
      if (expanded) setOpen(false);
      else if (text) setText('');
      else return;
      e.preventDefault();
    }
  };

  const canAdd = parsed.mode === 'search' ? suggestions.length > 0 : parsed.add.length > 0;
  const optionId = (netuid: number): string => `${id}-opt-${netuid}`;
  return (
    <section className={css.panel} aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} className={css.panelTitle}>
        Add subnets
      </h2>
      <div className={css.addRow}>
        <div className={css.combo}>
          <Input
            className={css.addInput}
            leading={<IconSearch size={16} />}
            value={text}
            placeholder="1, 4, 8-12 or a name"
            aria-label="Subnet numbers, ranges or a name"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={expanded}
            aria-controls={listId}
            aria-activedescendant={expanded && suggestions[activeIndex] ? optionId(suggestions[activeIndex].netuid) : undefined}
            aria-describedby={`${hintId} ${errorId}`}
            invalid={errors.length > 0}
            autoComplete="off"
            spellCheck={false}
            enterKeyHint="done"
            onChange={(e) => {
              setText(e.target.value);
              setActive(0);
              setOpen(true);
              setSubmitted(false);
              setDone(null);
            }}
            onKeyDown={onKeyDown}
            onBlur={() => setOpen(false)}
            onFocus={() => setOpen(true)}
          />
          {expanded && (
            <ul id={listId} role="listbox" aria-label="Matching subnets" className={css.suggest}>
              {suggestions.length === 0 ? (
                <li className={css.suggestEmpty} role="presentation">
                  No subnet name matches “{parsed.query}”.
                </li>
              ) : (
                suggestions.map((s, i) => (
                  <Suggestion
                    key={s.netuid}
                    id={optionId(s.netuid)}
                    s={s}
                    active={i === activeIndex}
                    watched={isWatched(s.netuid)}
                    onHover={() => setActive(i)}
                    onPick={() => addSubnet(s)}
                  />
                ))
              )}
            </ul>
          )}
        </div>
        <Button variant="primary" className={css.addButton} icon={<IconPlus size={16} />} disabled={!canAdd} onClick={submit}>
          {parsed.mode === 'list' && parsed.add.length > 1 ? `Add ${parsed.add.length}` : 'Add'}
        </Button>
      </div>
      <div className={css.feedback}>
        <Preview id={hintId} parsed={parsed} />
        <ul id={errorId} className={css.errors} aria-live="polite">
          {errors.map((e) => (
            <li key={e.kind === 'unknown' ? `u${e.netuid}` : `${e.kind}:${e.token}`} className={css.error}>
              <IconAlertTriangle size={12} className={css.errorIcon} />
              {netuidIssueMessage(e)}
            </li>
          ))}
        </ul>
        {done && !text && (
          <div className={css.done}>
            <IconCheckCircle size={14} className={css.doneIcon} />
            {done}
          </div>
        )}
      </div>
    </section>
  );
}

function Preview({ id, parsed }: { id: string; parsed: ReturnType<typeof parseNetuidInput> }) {
  if (parsed.mode !== 'list' || (parsed.add.length === 0 && parsed.watched.length === 0 && parsed.skipped.length === 0)) {
    return (
      <div id={id} className={css.preview}>
        Numbers and ranges like 1, 4, 8-12 or sn64, separated by commas or spaces. Type a name to search.
      </div>
    );
  }
  const shown = parsed.add.slice(0, PREVIEW_CHIPS);
  return (
    <div id={id} className={css.preview}>
      {shown.length > 0 && <span className={css.previewWord}>Adds</span>}
      {shown.map((n) => (
        <SubnetChip key={n} netuid={n} link={false} size="sm" />
      ))}
      {parsed.add.length > shown.length && <span>and {parsed.add.length - shown.length} more</span>}
      {parsed.watched.length > 0 && <span>· {describeNetuids(parsed.watched)} already watched</span>}
      {parsed.skipped.length > 0 && <span>· skips {describeNetuids(parsed.skipped)} (not registered)</span>}
    </div>
  );
}

function Suggestion({
  id,
  s,
  active,
  watched,
  onHover,
  onPick,
}: {
  id: string;
  s: SubnetSummary;
  active: boolean;
  watched: boolean;
  onHover: () => void;
  onPick: () => void;
}) {
  const live = useLivePrice(s.netuid);
  const v = liveView(s, live);
  const name = s.name.trim() || (s.netuid === ROOT_NETUID ? 'root' : `Subnet ${s.netuid}`);
  const identity = s.identity?.subnetName.trim();
  return (
    <li
      id={id}
      role="option"
      aria-selected={active}
      aria-disabled={watched || undefined}
      className={cx(css.option, active && css.optionActive)}
      // Keep focus in the input while picking with the mouse.
      onMouseDown={(e) => e.preventDefault()}
      onMouseMove={active ? undefined : onHover}
      onClick={onPick}
    >
      <span className={css.optSym} aria-hidden="true">
        {s.symbol || 'α'}
      </span>
      <span className={css.optText}>
        <span className={css.optName}>
          SN{s.netuid} · {name}
        </span>
        {identity && identity.toLowerCase() !== name.toLowerCase() && <span className={css.optDetail}>{identity}</span>}
      </span>
      {watched ? (
        <span className={css.optTag}>Watching</span>
      ) : (
        <span className={css.optMeta}>
          {s.netuid !== ROOT_NETUID && <span>{fmtPrice(v.price, { unit: true })}</span>}
          {s.netuid !== ROOT_NETUID && <Delta value={v.change24h} decimals={1} />}
        </span>
      )}
    </li>
  );
}
