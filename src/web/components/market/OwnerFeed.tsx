/**
 * Subnet-owner activity: every transaction signed by a subnet's owner coldkey
 * (sells, stakes, moves, transfers), on the watched subnets or all of them.
 * Indexed history from the shared owner store, live rows from the global ring.
 */
import { useMemo } from 'react';
import { Link } from 'wouter';
import { useGlobalTxs, useLocalStorage, useWatchlist } from '../../lib/hooks';
import { routes } from '../../lib/links';
import { mergeTxPage } from '../../lib/store';
import { IconCrown } from '../icons';
import { TxList } from '../TxList';
import { Button, Card, EmptyState, Segmented } from '../ui';
import type { SegmentOption } from '../ui';
import css from './Dashboard.module.css';
import { loadOwnerActivity, useOwnerRows } from './ownerActivity';
import { oneOf } from './persist';

type Scope = 'watchlist' | 'all';

const SCOPE_OPTIONS: readonly SegmentOption<Scope>[] = [
  { value: 'watchlist', label: 'Watchlist' },
  { value: 'all', label: 'All subnets' },
];
const parseScope = oneOf<Scope>(['watchlist', 'all']);

const KEEP = 300;
const SHOWN = 15;

export function OwnerFeed() {
  const { rows: history, status } = useOwnerRows();
  const live = useGlobalTxs();
  const watch = useWatchlist();
  const [scope, setScope] = useLocalStorage<Scope>('sv.dashboard.ownerScope', 'watchlist', parseScope);

  const merged = useMemo(
    () =>
      mergeTxPage(
        live.txs.filter((t) => t.isOwner),
        history,
        KEEP,
      ),
    [live.txs, history],
  );
  const rows = useMemo(() => {
    if (scope === 'all') return merged;
    const watched = new Set(watch.map((w) => w.netuid));
    return merged.filter((t) => t.netuid !== null && watched.has(t.netuid));
  }, [merged, scope, watch]);

  return (
    <Card
      title="Owner activity"
      subtitle="Transactions by subnet owner coldkeys"
      actions={<Segmented size="sm" ariaLabel="Subnets" value={scope} onChange={setScope} options={SCOPE_OPTIONS} />}
      flush
      footer={
        <div className={css.railFoot}>
          <Link href={`${routes.feed}?scope=owners`} className={css.railFootLink}>
            All owner activity in the feed
          </Link>
        </div>
      }
    >
      <TxList
        txs={rows}
        limit={SHOWN}
        showSubnet
        loading={rows.length === 0 && status === 'loading'}
        ariaLabel="Subnet owner transactions"
        empty={
          <EmptyState compact icon={<IconCrown size={20} />} title={scope === 'watchlist' ? 'No owner activity on your watchlist' : 'No owner activity indexed'}>
            Owner sells, stakes and moves show up here as they land.
          </EmptyState>
        }
      />
      {status === 'error' && (
        <div className={css.panelError} role="alert">
          <span>Could not load earlier owner transactions.</span>
          <Button size="sm" variant="ghost" onClick={() => void loadOwnerActivity(true)}>
            Retry
          </Button>
        </div>
      )}
    </Card>
  );
}
