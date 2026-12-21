import { useCallback, useMemo } from 'react';
import { Link, useSearchParams } from 'wouter';
import type { TxRecord } from '../../shared/types';
import { IconActivity, IconFilter, IconPause, IconPlay, IconStar, IconWallet } from '../components/icons';
import { FeedExport } from '../components/ops/FeedExport';
import { FeedFilters } from '../components/ops/FeedFilters';
import { feedParams, parseFeedParams } from '../components/ops/feedFilter';
import type { EmptyReason, FeedContext, FeedFilter } from '../components/ops/feedFilter';
import { FeedList } from '../components/ops/FeedList';
import { flowBuckets } from '../components/ops/flow';
import { FlowStrip } from '../components/ops/FlowStrip';
import css from '../components/ops/Feed.module.css';
import { PausedBar } from '../components/ops/PausedBar';
import { useFeed } from '../components/ops/useFeed';
import { usePause } from '../components/ops/usePause';
import { Button, Card, cx, EmptyState, Kbd, PageHeader } from '../components/ui';
import { useChainNow, useConnection, useDocumentTitle, useHotkey, useTrackedWallets, useTxContext, useWatchlist } from '../lib/hooks';
import { routes } from '../lib/links';

function LiveFlow({ rows, coveredFrom, frozenAt, refreshing }: { rows: readonly TxRecord[]; coveredFrom: number; frozenAt: number | null; refreshing: boolean }) {
  const now = useChainNow(5000);
  const at = frozenAt ?? now;
  const summary = useMemo(() => flowBuckets(rows, at, coveredFrom), [rows, at, coveredFrom]);
  return <FlowStrip summary={summary} refreshing={refreshing} />;
}

function StreamState({ paused }: { paused: boolean }) {
  const { conn } = useConnection();
  if (paused) {
    return (
      <span className={css.state}>
        <span className={cx(css.dot, css.dotPaused)} aria-hidden="true" />
        Paused
      </span>
    );
  }
  const live = conn === 'live';
  return (
    <span className={css.state} role="status">
      <span className={cx(css.dot, !live && css.dotOff)} aria-hidden="true" />
      {live ? 'Live' : conn === 'offline' ? 'Offline' : conn === 'connecting' ? 'Connecting…' : 'Reconnecting…'}
    </span>
  );
}

function EmptyPlan({ reason, onClearSubnets }: { reason: EmptyReason; onClearSubnets: () => void }) {
  if (reason === 'watchlist-empty') {
    return (
      <EmptyState
        icon={<IconStar size={24} />}
        title="Your watchlist is empty"
        action={
          <Link href={routes.explorer} className="btn btn-primary">
            Browse subnets
          </Link>
        }
      >
        Add subnets to the watchlist to follow their trades here.
      </EmptyState>
    );
  }
  if (reason === 'watchlist-no-overlap') {
    return (
      <EmptyState
        icon={<IconFilter size={24} />}
        title="None of the chosen subnets is on your watchlist"
        action={<Button onClick={onClearSubnets}>Clear the subnet filter</Button>}
      />
    );
  }
  return (
    <EmptyState
      icon={<IconWallet size={24} />}
      title="No tracked wallets yet"
      action={
        <Link href={routes.wallets} className="btn btn-primary">
          Track a wallet
        </Link>
      }
    >
      Track coldkeys on the Wallets page to see their trades here.
    </EmptyState>
  );
}

export default function FeedPage() {
  useDocumentTitle('Live feed');
  const [params, setParams] = useSearchParams();
  const search = params.toString();
  const filter = useMemo(() => parseFeedParams(new URLSearchParams(search)), [search]);
  const setFilter = useCallback((next: FeedFilter) => setParams(feedParams(next), { replace: true }), [setParams]);

  const watch = useWatchlist();
  const wallets = useTrackedWallets();
  const ctx = useMemo<FeedContext>(
    () => ({ watchlist: new Set(watch.map((w) => w.netuid)), tracked: new Set(wallets.map((w) => w.address)), address: null }),
    [watch, wallets],
  );
  const feed = useFeed(filter, ctx);
  const pause = usePause(feed.rows);
  useHotkey('p', pause.toggle);
  const { whaleTao } = useTxContext();

  return (
    <div className="page">
      <PageHeader
        title="Live feed"
        subtitle="Transactions across subnets as blocks land. Whales, subnet owners and your tracked wallets are marked."
        actions={
          <>
            <StreamState paused={pause.paused} />
            <Button size="sm" icon={pause.paused ? <IconPlay size={14} /> : <IconPause size={14} />} onClick={pause.toggle} title="Pause or resume (P)">
              {pause.paused ? 'Resume' : 'Pause'} <Kbd>P</Kbd>
            </Button>
            <FeedExport plan={feed.plan} rows={pause.visible} name="feed" />
          </>
        }
      />
      <FeedFilters value={filter} onChange={setFilter} whaleTao={whaleTao} />
      {feed.plan.empty !== null ? (
        <Card>
          <EmptyPlan reason={feed.plan.empty} onClearSubnets={() => setFilter({ ...filter, netuids: [] })} />
        </Card>
      ) : (
        <>
          <Card>
            <LiveFlow rows={pause.visible} coveredFrom={feed.coveredFrom} frozenAt={pause.pausedAt} refreshing={feed.stale} />
          </Card>
          <Card title="Transactions" flush>
            <div className={css.feedBody}>
              <FeedList
                feed={feed}
                rows={pause.visible}
                resetKey={search}
                ariaLabel="Live transactions"
                empty={
                  <EmptyState compact icon={<IconActivity size={20} />} title="No matching transactions loaded">
                    Newer ones appear here as blocks land; load older rows below.
                  </EmptyState>
                }
              />
            </div>
          </Card>
        </>
      )}
      <PausedBar pause={pause} />
    </div>
  );
}
