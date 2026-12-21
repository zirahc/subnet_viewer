/**
 * Validators: every hotkey holding a validator permit on any subnet, from the
 * server's chain scans (Taostats lists only part of them). Anyone who held a
 * permit within the window (12 hours) is listed; new ones and those that lost
 * their permit are marked.
 */
import { useCallback, useMemo, useRef, useState } from 'react';
import { IconFilter, IconRefresh, IconSearch, IconUsers, IconX } from '../components/icons';
import { FilterChip } from '../components/market/bits';
import ex from '../components/market/Explorer.module.css';
import css from '../components/validators/Validators.module.css';
import {
  countValidators,
  DEFAULT_VALIDATOR_FILTER,
  DEFAULT_VALIDATOR_SORT,
  nextValidatorSort,
  parseValidatorFilter,
  parseValidatorSort,
  passesValidatorFilter,
  sortValidators,
} from '../components/validators/validatorsModel';
import type { ValidatorFilter, ValidatorSort } from '../components/validators/validatorsModel';
import { ValidatorsTable } from '../components/validators/ValidatorsTable';
import { Age, Button, cx, EmptyState, IconButton, Input, Kbd, Loading, PageHeader, StatTile } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { fmtNum } from '../lib/format';
import { useDocumentTitle, useFetch, useHotkey, useLocalStorage } from '../lib/hooks';

const REFRESH_MS = 60_000;
const PAGE = 200;

export default function ValidatorsPage() {
  useDocumentTitle('Validators');
  const { data, error, reload } = useFetch('validators', (signal) => api.validators({ signal }), { refreshMs: REFRESH_MS });

  // The toggles persist; the search text is per visit.
  const [toggles, setToggles] = useLocalStorage<ValidatorFilter>('sv.validators.filter', DEFAULT_VALIDATOR_FILTER, parseValidatorFilter);
  const [query, setQuery] = useState('');
  const filter = useMemo(() => ({ ...toggles, query }), [toggles, query]);
  const [sort, setSort] = useLocalStorage<ValidatorSort>('sv.validators.sort', DEFAULT_VALIDATOR_SORT, parseValidatorSort);
  const [limit, setLimit] = useState(PAGE);
  const onFilter = useCallback(
    (next: ValidatorFilter) => {
      setQuery(next.query);
      setToggles({ ...next, query: '' });
      setLimit(PAGE);
    },
    [setToggles],
  );

  const counts = useMemo(() => (data ? countValidators(data) : null), [data]);
  const rows = useMemo(() => {
    if (!data) return [];
    return sortValidators(
      data.validators.filter((v) => passesValidatorFilter(v, filter, data)),
      sort,
    );
  }, [data, filter, sort]);

  let body;
  if (data === undefined) {
    body = error ? (
      <EmptyState
        icon={<IconUsers size={24} />}
        title="Could not load the validators"
        action={
          <Button variant="secondary" icon={<IconRefresh size={14} />} onClick={reload}>
            Retry
          </Button>
        }
      >
        {errorMessage(error)}
      </EmptyState>
    ) : (
      <Loading label="Loading validators…" />
    );
  } else if (data.scannedAt === null) {
    body = (
      <EmptyState
        icon={<IconUsers size={24} />}
        title="The first scan of the chain has not finished yet"
        action={
          <Button variant="secondary" icon={<IconRefresh size={14} />} onClick={reload}>
            Check again
          </Button>
        }
      >
        The server reads every subnet&apos;s validators shortly after it connects to the chain and has market prices.
      </EmptyState>
    );
  } else {
    const shown = rows.slice(0, limit);
    body = (
      <>
        {counts && (
          <div className={css.tiles}>
            <StatTile label="Validators" value={fmtNum(counts.active)} hint="with a permit now" info="Hotkeys holding a validator permit on at least one subnet, root included, in the latest scan." />
            <StatTile label="New" value={fmtNum(counts.fresh)} hint={`in the last ${data.windowHours} h`} info="Validators first seen with a permit within the window." />
            <StatTile
              label="Lost permit"
              value={fmtNum(counts.lost)}
              hint={`in the last ${data.windowHours} h`}
              info="Held a permit within the window but not in the latest scan; listed with the values they last had."
            />
            <StatTile label="Permits" value={fmtNum(counts.permits)} hint="subnet slots held now" />
          </div>
        )}
        <Filters filter={filter} onChange={onFilter} shown={rows.length} total={data.validators.length} />
        {rows.length === 0 ? (
          <EmptyState
            icon={<IconFilter size={24} />}
            title="No validators match the filters"
            action={
              <Button variant="secondary" onClick={() => onFilter(DEFAULT_VALIDATOR_FILTER)}>
                Reset filters
              </Button>
            }
          />
        ) : (
          <div className={cx(ex.view, ex.viewFlush)}>
            <ValidatorsTable
              rows={shown}
              payload={data}
              sort={sort}
              onSort={(key) => {
                setSort((cur) => nextValidatorSort(cur, key));
                setLimit(PAGE);
              }}
            />
            {rows.length > shown.length && (
              <div className={css.pager}>
                <span>
                  Showing {fmtNum(shown.length)} of {fmtNum(rows.length)}
                </span>
                <Button size="sm" variant="secondary" onClick={() => setLimit((n) => n + PAGE)}>
                  Show {fmtNum(Math.min(PAGE, rows.length - shown.length))} more
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setLimit(rows.length)}>
                  Show all
                </Button>
              </div>
            )}
          </div>
        )}
      </>
    );
  }

  return (
    <div className="page">
      <PageHeader
        title="Validators"
        subtitle={
          <>
            Every hotkey holding a validator permit on any subnet, read from the chain.
            {data && (
              <>
                {' '}
                Checked every {data.scanEveryMinutes} minutes; anyone holding a permit in the last {data.windowHours} hours is listed.
              </>
            )}
            {data?.scannedAt != null && (
              <>
                {' '}
                Updated <Age ts={data.scannedAt} suffix />.
              </>
            )}
          </>
        }
      />
      {body}
    </div>
  );
}

function Filters({ filter, onChange, shown, total }: { filter: ValidatorFilter; onChange: (next: ValidatorFilter) => void; shown: number; total: number }) {
  const inputRef = useRef<HTMLInputElement>(null);
  // A page hotkey: it runs before the command palette's "/", whatever the mount order.
  useHotkey(
    '/',
    (e) => {
      e.preventDefault();
      inputRef.current?.focus();
    },
    { page: true },
  );
  const set = (patch: Partial<ValidatorFilter>): void => onChange({ ...filter, ...patch });
  return (
    <div className={ex.filters}>
      <Input
        ref={inputRef}
        className={ex.search}
        inputSize="sm"
        enterKeyHint="search"
        autoComplete="off"
        value={filter.query}
        placeholder="Name, hotkey, coldkey or subnet"
        aria-label="Filter validators by name, hotkey, coldkey or subnet number"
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
      <div className={ex.chips} role="group" aria-label="Filters">
        <FilterChip pressed={filter.newOnly} onChange={(v) => set({ newOnly: v })}>
          New
        </FilterChip>
        <FilterChip pressed={filter.activeOnly} onChange={(v) => set({ activeOnly: v })}>
          Permit now
        </FilterChip>
      </div>
      <span className={ex.count} aria-live="polite">
        {shown === total ? `${fmtNum(total)} validators` : `${fmtNum(shown)} of ${fmtNum(total)} validators`}
      </span>
    </div>
  );
}
