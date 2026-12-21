/**
 * The dashboard's subnet cards, in watchlist order or sorted by a 24h figure.
 * Sorted orders follow the summaries (refreshed about once a minute), never
 * the per-block price ticks, so cards do not jump around while you read them.
 */
import { useId, useMemo } from 'react';
import { Link } from 'wouter';
import type { SubnetSummary } from '../../../shared/types';
import { useLocalStorage, useWatchlist } from '../../lib/hooks';
import { routes } from '../../lib/links';
import { useStore } from '../../lib/store';
import { IconEdit, IconStar } from '../icons';
import { EmptyState, Select } from '../ui';
import type { SelectOption } from '../ui';
import css from './Dashboard.module.css';
import { oneOf } from './persist';
import { QuickAdd } from './QuickAdd';
import { SubnetCard } from './SubnetCard';
import { CARD_SORTS, sortWatchItems } from './watchlistOps';
import type { CardSort } from './watchlistOps';

const SORT_OPTIONS: readonly SelectOption<CardSort>[] = [
  { value: 'watchlist', label: 'Watchlist order' },
  { value: 'change24h', label: '24h change' },
  { value: 'marketCap', label: 'Market cap' },
  { value: 'volume24h', label: '24h volume' },
  { value: 'netFlow24h', label: '24h net flow' },
];
const parseSort = oneOf(CARD_SORTS);

export function WatchGrid() {
  const watch = useWatchlist();
  const [sort, setSort] = useLocalStorage<CardSort>('sv.dashboard.sort', 'watchlist', parseSort);
  const subnets = useStore((s): ReadonlyMap<number, SubnetSummary> | null => (sort === 'watchlist' ? null : s.subnets));
  const ordered = useMemo(() => (subnets ? sortWatchItems(watch, subnets, sort) : watch), [watch, subnets, sort]);
  const titleId = useId();

  if (watch.length === 0) return <EmptyWatchlist />;
  return (
    <section aria-labelledby={titleId}>
      <div className={css.gridHead}>
        <h2 id={titleId} className={css.gridTitle}>
          Watchlist
          <span className={css.gridCount}>{watch.length}</span>
        </h2>
        <div className="cluster">
          <Select selectSize="sm" aria-label="Order cards by" value={sort} onChange={setSort} options={SORT_OPTIONS} />
          <Link href={routes.watchlist} className="btn btn-ghost btn-sm">
            <IconEdit size={14} />
            <span className="btn-label">Edit</span>
          </Link>
        </div>
      </div>
      <div className={css.cards}>
        {ordered.map((w) => (
          <SubnetCard key={w.netuid} netuid={w.netuid} note={w.note} />
        ))}
      </div>
    </section>
  );
}

function EmptyWatchlist() {
  return (
    <section className={css.emptyBox} aria-label="Watchlist">
      <EmptyState
        icon={<IconStar size={24} />}
        title="Your watchlist is empty"
        action={
          <Link href={routes.watchlist} className="btn btn-primary">
            Add subnets
          </Link>
        }
      >
        Add subnets by number, like 1, 4, 8-12, and each one gets a live card here: price, flows, owner moves and trades.
      </EmptyState>
      <QuickAdd perGroup={4} className={css.emptyQuick} />
    </section>
  );
}
