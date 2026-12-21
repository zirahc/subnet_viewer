/**
 * A filtered transaction table in a flush card: live rows on top, "Load older"
 * keyset paging, CSV export of the same filter, and load and error states.
 */
import type { ReactNode } from 'react';
import { api } from '../../lib/api';
import { fmtNum } from '../../lib/format';
import { IconAlertTriangle, IconDownload } from '../icons';
import { TxList } from '../TxList';
import { Button, Card, EmptyState } from '../ui';
import css from './Panels.module.css';
import { filterQuery } from './txFeed';
import type { FeedFilter } from './txFeed';
import { useTxFeed } from './useTxFeed';

export interface TxFeedTableProps {
  netuid: number;
  /** Memoize it: a new object per render recomputes the merge. */
  filter: FeedFilter;
  showPending: boolean;
  title: ReactNode;
  /** Extra header controls before the CSV link. */
  actions?: ReactNode;
  ariaLabel: string;
  emptyTitle: string;
  emptyBody?: ReactNode;
}

export function TxFeedTable({ netuid, filter, showPending, title, actions, ariaLabel, emptyTitle, emptyBody }: TxFeedTableProps) {
  const feed = useTxFeed(netuid, filter, showPending);
  const count = feed.rows.length;
  const subtitle = feed.loading ? 'Loading…' : `${fmtNum(count)} ${count === 1 ? 'row' : 'rows'}${feed.hasMore ? ' · older rows on request' : ''} · live`;

  return (
    <Card
      flush
      title={title}
      subtitle={subtitle}
      refreshing={feed.refreshing}
      actions={
        <>
          {actions}
          <a className="btn btn-secondary btn-sm" href={api.txsCsvUrl(filterQuery(netuid, filter))} download title="Download these filters as CSV (up to 10,000 rows)">
            <IconDownload size={14} />
            <span className="btn-label">CSV</span>
          </a>
        </>
      }
      footer={
        feed.hasMore ? (
          <div className={css.feedFoot}>
            <Button size="sm" onClick={feed.loadMore} loading={feed.loadingMore}>
              Load older
            </Button>
          </div>
        ) : undefined
      }
    >
      {feed.error !== null && (
        <div className={css.feedError} role="alert">
          <IconAlertTriangle size={14} className={css.feedErrorIcon} />
          <span>Could not load transactions: {feed.error}</span>
          <Button size="sm" variant="ghost" onClick={feed.retry}>
            Retry
          </Button>
        </div>
      )}
      <TxList
        variant="table"
        hideSubnet
        txs={feed.rows}
        limit={count}
        loading={feed.loading}
        ariaLabel={ariaLabel}
        empty={
          <EmptyState compact title={emptyTitle}>
            {emptyBody}
          </EmptyState>
        }
      />
    </Card>
  );
}
