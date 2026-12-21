/** Search and toggles shared by every explorer view, with the match count. */
import { useRef } from 'react';
import { useHotkey } from '../../lib/hooks';
import { IconSearch, IconX } from '../icons';
import { IconButton, Input, Kbd } from '../ui';
import { FilterChip } from './bits';
import css from './Explorer.module.css';
import type { ExplorerFilter } from './explorerModel';

export function ExplorerFilters({
  filter,
  onChange,
  shown,
  total,
}: {
  filter: ExplorerFilter;
  onChange: (next: ExplorerFilter) => void;
  shown: number;
  total: number;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  // A page hotkey: it runs before the command palette's "/", whatever the mount order.
  useHotkey(
    '/',
    (e) => {
      // Keep the "/" itself out of the field (and the palette closed).
      e.preventDefault();
      inputRef.current?.focus();
    },
    { page: true },
  );
  const set = (patch: Partial<ExplorerFilter>): void => onChange({ ...filter, ...patch });
  return (
    <div className={css.filters}>
      <Input
        ref={inputRef}
        className={css.search}
        inputSize="sm"
        enterKeyHint="search"
        autoComplete="off"
        value={filter.query}
        placeholder="Filter by name or number"
        aria-label="Filter subnets by name or number"
        leading={<IconSearch size={14} />}
        trailing={
          filter.query ? (
            <IconButton size="sm" label="Clear filter" icon={<IconX size={12} />} onClick={() => set({ query: '' })} tooltip={false} />
          ) : (
            <Kbd>/</Kbd>
          )
        }
        onChange={(e) => set({ query: e.target.value })}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && filter.query) {
            e.preventDefault();
            set({ query: '' });
          }
        }}
      />
      <div className={css.chips} role="group" aria-label="Filters">
        <FilterChip pressed={filter.startedOnly} onChange={(v) => set({ startedOnly: v })}>
          Started only
        </FilterChip>
        <FilterChip pressed={filter.hideRoot} onChange={(v) => set({ hideRoot: v })}>
          Hide root
        </FilterChip>
        <FilterChip pressed={filter.watchedOnly} onChange={(v) => set({ watchedOnly: v })}>
          Watchlist only
        </FilterChip>
      </div>
      <span className={css.count} aria-live="polite">
        {shown === total ? `${total} subnets` : `${shown} of ${total} subnets`}
      </span>
    </div>
  );
}
