import { useCallback, useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useSearchParams } from 'wouter';
import type { SubnetSummary } from '../../shared/types';
import { IconFilter } from '../components/icons';
import { UndoBar } from '../components/market/bits';
import { EmissionRace } from '../components/market/EmissionRace';
import css from '../components/market/Explorer.module.css';
import { ExplorerFilters } from '../components/market/ExplorerFilters';
import { buildRow, DEFAULT_FILTER, DEFAULT_SORT, nextSort, parseFilter, parseSort, passesFilter, sortRows } from '../components/market/explorerModel';
import type { ExplorerFilter, SortKey, SortState } from '../components/market/explorerModel';
import { ExplorerTable } from '../components/market/ExplorerTable';
import { Heatmap } from '../components/market/Heatmap';
import { Age, Button, cx, EmptyState, Loading, PageHeader, TabPanel, Tabs } from '../components/ui';
import type { TabItem } from '../components/ui';
import { useDocumentTitle, useLocalStorage, useSubnets, useWatchlist } from '../lib/hooks';
import { useStore } from '../lib/store';
import type { AppState } from '../lib/store';

type View = 'table' | 'heatmap' | 'race';

const VIEWS: readonly TabItem<View>[] = [
  { id: 'table', label: 'Table' },
  { id: 'heatmap', label: 'Heatmap' },
  { id: 'race', label: 'Emission race' },
];
const isView = (v: string | null): v is View => v === 'table' || v === 'heatmap' || v === 'race';
const VIEW_TITLE: Record<View, string> = { table: 'Subnets', heatmap: 'Subnet heatmap', race: 'Emission race' };

const selectLivePrices = (s: AppState): ReadonlyMap<number, number> | null => s.live?.prices ?? null;

export default function ExplorerPage() {
  const [params, setParams] = useSearchParams();
  const raw = params.get('view');
  const view: View = isView(raw) ? raw : 'table';
  useDocumentTitle(VIEW_TITLE[view]);
  const setView = (next: View): void =>
    setParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        if (next === 'table') p.delete('view');
        else p.set('view', next);
        return p;
      },
      { replace: true },
    );

  // The toggles persist; the search text is per visit.
  const [toggles, setToggles] = useLocalStorage<ExplorerFilter>('sv.explorer.filter', DEFAULT_FILTER, parseFilter);
  const [query, setQuery] = useState('');
  const filter = useMemo(() => ({ ...toggles, query }), [toggles, query]);
  const onFilter = useCallback(
    (next: ExplorerFilter) => {
      setQuery(next.query);
      setToggles({ ...next, query: '' });
    },
    [setToggles],
  );
  const [sort, setSort] = useLocalStorage<SortState>('sv.explorer.sort', DEFAULT_SORT, parseSort);

  const subnets = useSubnets();
  const watch = useWatchlist();
  const loadedAt = useStore((s) => s.subnetsLoadedAt);
  // The snapshot's own time (server clock): a stalled server shows as an old update.
  const updatedAt = useStore((s) => s.subnetsSnapshotAt ?? s.subnetsLoadedAt);
  const watched = useMemo(() => new Set(watch.map((w) => w.netuid)), [watch]);
  const visible = useMemo(() => subnets.filter((s) => passesFilter(s, filter, (n) => watched.has(n))), [subnets, filter, watched]);
  const idBase = useId();

  let body: ReactNode;
  if (loadedAt === null && subnets.length === 0) {
    body = <Loading label="Loading subnets…" />;
  } else if (visible.length === 0) {
    body = (
      <EmptyState
        icon={<IconFilter size={24} />}
        title="No subnets match the filters"
        action={
          <Button variant="secondary" onClick={() => onFilter(DEFAULT_FILTER)}>
            Reset filters
          </Button>
        }
      />
    );
  } else if (view === 'table') {
    body = (
      <div className={cx(css.view, css.viewFlush)}>
        <TableView subnets={visible} watched={watched} sort={sort} onSort={(key) => setSort((cur) => nextSort(cur, key))} />
      </div>
    );
  } else {
    body = <div className={css.view}>{view === 'heatmap' ? <Heatmap subnets={visible} /> : <EmissionRace subnets={visible} />}</div>;
  }

  return (
    <div className="page">
      <PageHeader
        title="Subnets"
        subtitle={
          <>
            Every subnet by price, market cap, flows and emission.
            {updatedAt !== null && (
              <>
                {' '}
                Updated <Age ts={updatedAt} suffix />.
              </>
            )}
          </>
        }
      />
      <Tabs items={VIEWS} value={view} onChange={setView} ariaLabel="Explorer views" idBase={idBase} />
      <ExplorerFilters filter={filter} onChange={onFilter} shown={visible.length} total={subnets.length} />
      <TabPanel idBase={idBase} id={view}>
        {body}
      </TabPanel>
      <UndoBar />
    </div>
  );
}

/**
 * Live values; the order follows the summaries (refreshed about once a minute)
 * and the sort, so rows do not jump around on every block.
 */
function TableView({
  subnets,
  watched,
  sort,
  onSort,
}: {
  subnets: readonly SubnetSummary[];
  watched: ReadonlySet<number>;
  sort: SortState;
  onSort: (key: SortKey) => void;
}) {
  const live = useStore(selectLivePrices);
  const order = useMemo(() => sortRows(subnets.map((s) => buildRow(s, null, false)), sort).map((r) => r.summary), [subnets, sort]);
  const rows = useMemo(() => order.map((s) => buildRow(s, live?.get(s.netuid), watched.has(s.netuid))), [order, live, watched]);
  return <ExplorerTable rows={rows} sort={sort} onSort={onSort} caption={`${rows.length} subnets, sortable by every column`} />;
}
