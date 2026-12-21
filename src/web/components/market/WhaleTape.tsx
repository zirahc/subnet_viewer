/**
 * Whale tape: large alpha trades across every subnet, newest first: at least
 * the whale threshold in TAO, or 1% of the pool. The rows live in the store's
 * tape (live whale rows that other activity cannot push out), seeded from the
 * index and seeded again after a reconnect or a new whale size.
 */
import { useMemo } from 'react';
import { Link } from 'wouter';
import { fmtNum, fmtPct } from '../../lib/format';
import { useLocalStorage, useTxContext, useWhaleTape } from '../../lib/hooks';
import { routes } from '../../lib/links';
import { isWhaleTrade, WHALE_POOL_PCT } from '../../lib/whale';
import { IconZap } from '../icons';
import { TxList } from '../TxList';
import { Button, Card, EmptyState, Segmented } from '../ui';
import type { SegmentOption } from '../ui';
import css from './Dashboard.module.css';
import { oneOf } from './persist';

type SideFilter = 'all' | 'buy' | 'sell';

const SIDE_OPTIONS: readonly SegmentOption<SideFilter>[] = [
  { value: 'all', label: 'All' },
  { value: 'buy', label: 'Buys' },
  { value: 'sell', label: 'Sells' },
];
const parseSide = oneOf<SideFilter>(['all', 'buy', 'sell']);

/** Rows on the dashboard; the live feed has the rest. */
const SHOWN = 12;

/** The live feed filtered to trades of at least the whale size (the 1%-of-pool rule has no feed filter). */
export function whaleFeedHref(whaleTao: number, side: SideFilter): string {
  const p = new URLSearchParams({ kind: 'trades', min: String(whaleTao) });
  if (side !== 'all') p.set('side', side);
  return `${routes.feed}?${p.toString()}`;
}

export function WhaleTape() {
  const { whaleTao } = useTxContext();
  const tape = useWhaleTape(whaleTao);
  const [side, setSide] = useLocalStorage<SideFilter>('sv.dashboard.tapeSide', 'all', parseSide);

  const rows = useMemo(
    () => tape.txs.filter((t) => isWhaleTrade(t, whaleTao) && (side === 'all' || t.side === side)),
    [tape.txs, whaleTao, side],
  );

  const loading = rows.length === 0 && (tape.state === 'idle' || tape.state === 'loading');
  return (
    <Card
      title="Whale tape"
      subtitle={`Trades of τ${fmtNum(whaleTao)}+ or ${fmtPct(WHALE_POOL_PCT, { decimals: 0 })}+ of a pool, all subnets`}
      actions={<Segmented size="sm" ariaLabel="Trade side" value={side} onChange={setSide} options={SIDE_OPTIONS} />}
      flush
      refreshing={tape.state === 'loading' && rows.length > 0}
      footer={
        <div className={css.railFoot}>
          <Link href={whaleFeedHref(whaleTao, side)} className={css.railFootLink}>
            Trades of τ{fmtNum(whaleTao)}+ in the feed
          </Link>
        </div>
      }
    >
      <TxList
        txs={rows}
        limit={SHOWN}
        showSubnet
        hideWhaleBadge
        loading={loading}
        ariaLabel="Whale trades"
        empty={
          <EmptyState compact icon={<IconZap size={20} />} title={side === 'all' ? 'No whale trades yet' : `No whale ${side === 'buy' ? 'buys' : 'sells'} yet`}>
            Large trades on any subnet appear here as they land.
          </EmptyState>
        }
      />
      {tape.state === 'error' && (
        <div className={css.panelError} role="alert">
          <span>Could not load earlier whale trades.</span>
          <Button size="sm" variant="ghost" onClick={tape.reload}>
            Retry
          </Button>
        </div>
      )}
    </Card>
  );
}
