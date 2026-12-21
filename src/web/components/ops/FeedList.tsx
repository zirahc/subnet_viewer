/**
 * Rows of a feed (the shared transaction table) with load errors, how far back
 * the rows are complete, and paging: first through the loaded rows, then
 * further back in history.
 */
import { useState } from 'react';
import type { ReactNode } from 'react';
import type { TxRecord } from '../../../shared/types';
import { fmtDateTime, fmtNum, timeAgo } from '../../lib/format';
import { useChainNow } from '../../lib/hooks';
import { IconAlertTriangle, IconRefresh } from '../icons';
import { TxList } from '../TxList';
import { Button } from '../ui';
import css from './Feed.module.css';
import type { FeedResult } from './useFeed';

const PAGE = 100;

function FeedError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className={css.banner} role="alert">
      <IconAlertTriangle size={16} className="sev-icon sev-warning" title="Warning" />
      <span className={css.bannerText}>Could not load transactions: {message}</span>
      <Button size="sm" icon={<IconRefresh size={14} />} onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

function CoverageText({ feed }: { feed: FeedResult }) {
  const now = useChainNow(15_000);
  if (feed.stale) return <span>Loading history…</span>;
  if (feed.coveredFrom === -Infinity) return <span>All indexed history loaded</span>;
  if (!Number.isFinite(feed.coveredFrom)) return null;
  return (
    <span title="Every matching transaction since then is listed">
      Complete since {fmtDateTime(feed.coveredFrom)} ({timeAgo(feed.coveredFrom, now, { suffix: true })})
    </span>
  );
}

export function FeedList({
  feed,
  rows,
  resetKey,
  empty,
  ariaLabel,
}: {
  feed: FeedResult;
  /** Rows to list, newest first (the feed's rows, minus any held back while paused). */
  rows: readonly TxRecord[];
  /** A new key (new filters) starts again at the first page. */
  resetKey: string;
  empty: ReactNode;
  ariaLabel: string;
}) {
  const [shown, setShown] = useState(PAGE);
  const [seenKey, setSeenKey] = useState(resetKey);
  if (seenKey !== resetKey) {
    setSeenKey(resetKey);
    setShown(PAGE);
  }

  const hasMore = rows.length > shown;
  const canLoadOlder = !feed.stale && !feed.exhausted && !feed.capped;

  return (
    <div className="stack">
      {feed.error && <FeedError message={feed.error} onRetry={feed.retry} />}
      <div className={css.rows} data-stale={(feed.stale && rows.length > 0) || undefined} aria-busy={feed.stale || undefined}>
        <TxList variant="table" txs={rows} limit={shown} loading={feed.stale && feed.error === null} empty={empty} ariaLabel={ariaLabel} />
      </div>
      <div className={css.more}>
        <span className="cluster">
          {rows.length > 0 && (
            <span>
              {fmtNum(Math.min(shown, rows.length))} of {fmtNum(rows.length)} rows
            </span>
          )}
          <CoverageText feed={feed} />
          {feed.capped && <span>Memory limit reached: use the CSV export for older rows.</span>}
        </span>
        {hasMore ? (
          <Button size="sm" onClick={() => setShown((s) => s + PAGE)}>
            Show {PAGE} more
          </Button>
        ) : canLoadOlder ? (
          <Button
            size="sm"
            loading={feed.loadingMore}
            onClick={() => {
              feed.loadOlder();
              setShown((s) => Math.max(s, rows.length) + PAGE);
            }}
          >
            Load older
          </Button>
        ) : null}
      </div>
    </div>
  );
}
