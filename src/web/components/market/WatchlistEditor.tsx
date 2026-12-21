/**
 * The editable watchlist. Rows move by dragging the grip, with the arrow keys
 * (and Home/End) on the grip, or with the up/down buttons; the note and the
 * large-trade threshold are edited in place; remove has an undo. Every edit is
 * saved right away. Moves are applied by netuid, so they stay correct when
 * the list changed in the meantime.
 */
import { memo, useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import type { DragEvent, KeyboardEvent } from 'react';
import type { WatchItem } from '../../../shared/types';
import { ROOT_NETUID } from '../../../shared/types';
import { fmtNum, fmtPrice } from '../../lib/format';
import { useMoney, useSubnet, useTxContext, useWatchlist } from '../../lib/hooks';
import { updateConfig, useLivePrice, useStore } from '../../lib/store';
import { IconCheck, IconChevronDown, IconChevronUp, IconGrip, IconStar, IconTrash } from '../icons';
import { decimalText } from '../ops/rules';
import { SubnetChip } from '../SubnetChip';
import { Card, cx, Delta, EmptyState, IconButton, Input, Spinner } from '../ui';
import { StateBadge } from './bits';
import { liveView } from './metrics';
import { removeWatchItem } from './undo';
import css from './Watchlist.module.css';
import { dropIndex, moveItem, parseThreshold, patchItem } from './watchlistOps';

type FocusTarget = 'grip' | 'up' | 'down';
type Announce = (text: string) => void;

const NOTE_MAX = 140;

function moveNetuid(netuid: number, target: (list: readonly WatchItem[], from: number) => number): void {
  void updateConfig((c) => {
    const from = c.watchlist.findIndex((w) => w.netuid === netuid);
    if (from < 0) return c;
    const list = moveItem(c.watchlist, from, target(c.watchlist, from));
    return list === c.watchlist ? c : { ...c, watchlist: [...list] };
  });
}

function patchNetuid(netuid: number, patch: Partial<Omit<WatchItem, 'netuid'>>): void {
  void updateConfig((c) => {
    const list = patchItem(c.watchlist, netuid, patch);
    return list === c.watchlist ? c : { ...c, watchlist: [...list] };
  });
}

export function WatchlistEditor({ onMessage }: { onMessage: Announce }) {
  const watch = useWatchlist();
  const saving = useStore((s) => s.configSaving);
  const listRef = useRef<HTMLOListElement>(null);
  const pendingFocus = useRef<{ netuid: number; target: FocusTarget } | null>(null);
  const dragged = useRef<number | null>(null);
  const [dragging, setDragging] = useState<number | null>(null);
  const [drop, setDrop] = useState<{ netuid: number; after: boolean } | null>(null);
  const hintId = useId();

  // Keep keyboard focus on the moved row (moving a focused node drops focus).
  useLayoutEffect(() => {
    const p = pendingFocus.current;
    if (!p) return;
    pendingFocus.current = null;
    const root = listRef.current;
    const want = root?.querySelector<HTMLElement>(`[data-focus="${p.netuid}:${p.target}"]`);
    const el = want && !want.matches(':disabled') ? want : root?.querySelector<HTMLElement>(`[data-focus="${p.netuid}:grip"]`);
    el?.focus();
  }, [watch]);

  const move = useCallback(
    (netuid: number, to: 'up' | 'down' | 'top' | 'bottom', focus: FocusTarget) => {
      const from = watch.findIndex((w) => w.netuid === netuid);
      if (from < 0) return;
      const index = to === 'up' ? from - 1 : to === 'down' ? from + 1 : to === 'top' ? 0 : watch.length - 1;
      if (index < 0 || index >= watch.length || index === from) return;
      pendingFocus.current = { netuid, target: focus };
      moveNetuid(netuid, () => index);
      onMessage(`SN${netuid} moved to position ${index + 1} of ${watch.length}.`);
    },
    [watch, onMessage],
  );

  const onDragStart = useCallback((netuid: number, e: DragEvent<HTMLElement>) => {
    dragged.current = netuid;
    setDragging(netuid);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', `SN${netuid}`);
    const row = e.currentTarget.closest('li');
    if (row) e.dataTransfer.setDragImage(row, 16, row.offsetHeight / 2);
  }, []);

  const onDragOver = useCallback((netuid: number, e: DragEvent<HTMLElement>) => {
    if (dragged.current === null) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const r = e.currentTarget.getBoundingClientRect();
    const after = e.clientY > r.top + r.height / 2;
    setDrop((cur) => (cur?.netuid === netuid && cur.after === after ? cur : { netuid, after }));
  }, []);

  const endDrag = useCallback(() => {
    dragged.current = null;
    setDragging(null);
    setDrop(null);
  }, []);

  const onDrop = useCallback(
    (netuid: number, e: DragEvent<HTMLElement>) => {
      const from = dragged.current;
      endDrag();
      if (from === null) return;
      e.preventDefault();
      const r = e.currentTarget.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      const fromIndex = watch.findIndex((w) => w.netuid === from);
      const overIndex = watch.findIndex((w) => w.netuid === netuid);
      if (fromIndex < 0 || overIndex < 0) return;
      const index = dropIndex(fromIndex, overIndex, after);
      if (index === fromIndex) return;
      moveNetuid(from, (list, cur) => {
        const over = list.findIndex((w) => w.netuid === netuid);
        return over < 0 ? cur : dropIndex(cur, over, after);
      });
      onMessage(`SN${from} moved to position ${index + 1} of ${watch.length}.`);
    },
    [watch, endDrag, onMessage],
  );

  return (
    <Card
      className={css.listCard}
      title="Your watchlist"
      subtitle={
        watch.length > 0
          ? `${watch.length} ${watch.length === 1 ? 'subnet' : 'subnets'}, in dashboard order. Drag the grip or use the arrows to reorder.`
          : undefined
      }
      actions={<SaveState saving={saving} />}
      flush
    >
      {watch.length === 0 ? (
        <EmptyState compact icon={<IconStar size={20} />} title="No subnets yet">
          Add subnet numbers above, or pick from the suggestions.
        </EmptyState>
      ) : (
        <>
          <div className={css.columns} aria-hidden="true">
            <span className={css.colSubnet}>Subnet</span>
            <span className={css.colMarket}>Price · 24h</span>
            <span className={css.colNote}>Note</span>
            <span className={css.colThreshold}>Large trade from</span>
          </div>
          <p id={hintId} className="sr-only">
            Press the up and down arrow keys on a grip to move that subnet; Home and End move it to the top or the bottom.
          </p>
          <ol
            ref={listRef}
            className={css.list}
            aria-label="Watchlist order"
            onDragLeave={(e) => {
              if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setDrop(null);
            }}
          >
            {watch.map((item, i) => (
              <WatchRow
                key={item.netuid}
                item={item}
                index={i}
                count={watch.length}
                hintId={hintId}
                dragging={dragging === item.netuid}
                dropSide={drop?.netuid === item.netuid && dragging !== item.netuid ? (drop.after ? 'after' : 'before') : null}
                onMove={move}
                onDragStart={onDragStart}
                onDragOver={onDragOver}
                onDrop={onDrop}
                onDragEnd={endDrag}
              />
            ))}
          </ol>
        </>
      )}
    </Card>
  );
}

function SaveState({ saving }: { saving: boolean }) {
  return (
    <span className={css.saveState} aria-live="polite">
      {saving ? <Spinner size={12} /> : <IconCheck size={12} />}
      {saving ? 'Saving…' : 'All changes saved'}
    </span>
  );
}

interface WatchRowProps {
  item: WatchItem;
  index: number;
  count: number;
  hintId: string;
  dragging: boolean;
  dropSide: 'before' | 'after' | null;
  onMove: (netuid: number, to: 'up' | 'down' | 'top' | 'bottom', focus: FocusTarget) => void;
  onDragStart: (netuid: number, e: DragEvent<HTMLElement>) => void;
  onDragOver: (netuid: number, e: DragEvent<HTMLElement>) => void;
  onDrop: (netuid: number, e: DragEvent<HTMLElement>) => void;
  onDragEnd: () => void;
}

const GRIP_KEYS: Record<string, 'up' | 'down' | 'top' | 'bottom'> = { ArrowUp: 'up', ArrowDown: 'down', Home: 'top', End: 'bottom' };

const WatchRow = memo(function WatchRow({
  item,
  index,
  count,
  hintId,
  dragging,
  dropSide,
  onMove,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}: WatchRowProps) {
  const { netuid } = item;
  const s = useSubnet(netuid);
  const label = `SN${netuid}${s?.name.trim() ? ` ${s.name.trim()}` : ''}`;
  return (
    <li
      className={cx(css.row, dragging && css.rowDragging, dropSide === 'before' && css.dropBefore, dropSide === 'after' && css.dropAfter)}
      onDragOver={(e) => onDragOver(netuid, e)}
      onDrop={(e) => onDrop(netuid, e)}
    >
      <button
        type="button"
        className={css.grip}
        draggable
        data-focus={`${netuid}:grip`}
        aria-label={`Move ${label}, position ${index + 1} of ${count}`}
        aria-describedby={hintId}
        onDragStart={(e) => onDragStart(netuid, e)}
        onDragEnd={onDragEnd}
        onKeyDown={(e: KeyboardEvent<HTMLButtonElement>) => {
          const to = GRIP_KEYS[e.key];
          if (!to) return;
          e.preventDefault();
          onMove(netuid, to, 'grip');
        }}
      >
        <IconGrip size={16} />
      </button>
      <span className={css.pos} aria-hidden="true">
        {index + 1}
      </span>
      <div className={css.subnet}>
        <SubnetChip netuid={netuid} />
        <RowMeta netuid={netuid} />
      </div>
      <RowMarket netuid={netuid} />
      <div className={css.note}>
        <NoteField netuid={netuid} value={item.note} label={label} />
      </div>
      <div className={css.threshold}>
        <ThresholdField netuid={netuid} value={item.largeTxTao} label={label} />
      </div>
      <div className={css.actions}>
        <IconButton
          size="sm"
          label={`Move ${label} up`}
          icon={<IconChevronUp size={14} />}
          data-focus={`${netuid}:up`}
          disabled={index === 0}
          onClick={() => onMove(netuid, 'up', 'up')}
        />
        <IconButton
          size="sm"
          label={`Move ${label} down`}
          icon={<IconChevronDown size={14} />}
          data-focus={`${netuid}:down`}
          disabled={index === count - 1}
          onClick={() => onMove(netuid, 'down', 'down')}
        />
        <IconButton size="sm" label={`Remove ${label}`} icon={<IconTrash size={14} />} onClick={() => void removeWatchItem(netuid)} />
      </div>
    </li>
  );
});

function RowMeta({ netuid }: { netuid: number }) {
  const s = useSubnet(netuid);
  const live = useLivePrice(netuid);
  const money = useMoney();
  if (!s) return <span className={css.subnetMeta}>Not an active subnet</span>;
  const cap = liveView(s, live).marketCap;
  return (
    <span className={css.subnetMeta}>
      <StateBadge s={s} />
      {cap !== null && <span>MC {money(cap, { compact: true })}</span>}
      {s.netuid === ROOT_NETUID && <span>Root network</span>}
    </span>
  );
}

function RowMarket({ netuid }: { netuid: number }) {
  const s = useSubnet(netuid);
  const live = useLivePrice(netuid);
  if (!s || s.netuid === ROOT_NETUID) return <span className={css.market} />;
  const v = liveView(s, live);
  return (
    <span className={css.market}>
      <span className={css.marketPrice}>{fmtPrice(v.price, { unit: true })}</span>
      <Delta value={v.change24h} decimals={1} suffix={<span className="sr-only"> in 24 hours</span>} />
    </span>
  );
}

/** Text field that saves on blur or Enter; Escape restores the saved value. */
function NoteField({ netuid, value, label }: { netuid: number; value: string; label: string }) {
  const [draft, setDraft] = useState(value);
  const [saved, setSaved] = useState(value);
  if (saved !== value) {
    setSaved(value);
    setDraft(value);
  }
  const commit = (): void => {
    const next = draft.trim();
    if (next !== value) patchNetuid(netuid, { note: next });
    else if (draft !== value) setDraft(value);
  };
  return (
    <Input
      inputSize="sm"
      value={draft}
      maxLength={NOTE_MAX}
      placeholder="Add a note"
      aria-label={`Note for ${label}`}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
        } else if (e.key === 'Escape' && draft !== value) {
          e.preventDefault();
          setDraft(value);
        }
      }}
    />
  );
}

/** Per-subnet large-trade threshold (TAO); empty = the global alert setting. */
function ThresholdField({ netuid, value, label }: { netuid: number; value: number | null; label: string }) {
  const ctx = useTxContext();
  const text = value === null ? '' : decimalText(value);
  const [draft, setDraft] = useState(text);
  const [saved, setSaved] = useState(text);
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  if (saved !== text) {
    setSaved(text);
    setDraft(text);
    setError(null);
  }
  const globalDefault = ctx.largeTao(null);
  const commit = (): void => {
    const r = parseThreshold(draft);
    if ('error' in r) {
      setError(r.error);
      return;
    }
    setError(null);
    if (r.value !== value) patchNetuid(netuid, { largeTxTao: r.value });
    else setDraft(text);
  };
  return (
    <>
      <span className={css.thresholdLabel} aria-hidden="true">
        Large trade from
      </span>
      <Input
        inputSize="sm"
        value={draft}
        inputMode="decimal"
        leading={<span aria-hidden="true">τ</span>}
        placeholder={`${fmtNum(globalDefault)} (default)`}
        aria-label={`Large-trade threshold for ${label}, in TAO. Empty uses the default of ${fmtNum(globalDefault)}.`}
        aria-describedby={error ? errorId : undefined}
        invalid={error !== null}
        onChange={(e) => {
          setDraft(e.target.value);
          if (error) setError(null);
        }}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            setDraft(text);
            setError(null);
          }
        }}
      />
      {error && (
        <span id={errorId} className={css.fieldError} role="alert">
          {error}
        </span>
      )}
    </>
  );
}
