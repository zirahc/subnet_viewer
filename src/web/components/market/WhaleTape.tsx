/**
 * Whale tape: large alpha trades across every subnet, newest first: at least
 * the whale threshold in TAO, or 1% of the pool. History comes from one
 * indexed query, live rows from the global transaction ring.
 */
import { useMemo } from 'react';
import { api } from '../../lib/api';
import { fmtNum, fmtPct } from '../../lib/format';
import { useFetch, useGlobalTxs, useLocalStorage, useTxContext } from '../../lib/hooks';
import { mergeTxPage } from '../../lib/store';
import { IconZap } from '../icons';
import { TxList } from '../TxList';
import { Button, Card, EmptyState, Segmented } from '../ui';
import type { SegmentOption } from '../ui';
import css from './Dashboard.module.css';
import { isTapeTrade, TAPE_POOL_PCT } from './metrics';
import { oneOf } from './persist';

type SideFilter = 'all' | 'buy' | 'sell';

const SIDE_OPTIONS: readonly SegmentOption<SideFilter>[] = [
  { value: 'all', label: 'All' },
  { value: 'buy', label: 'Buys' },
  { value: 'sell', label: 'Sells' },
];
const parseSide = oneOf<SideFilter>(['all', 'buy', 'sell']);

/** Indexed history to start from; live rows are added on top. */
const SEED_LIMIT = 100;
const KEEP = 200;
const SHOWN = 25;

export function WhaleTape() {
  const { whaleTao } = useTxContext();
  const live = useGlobalTxs();
  const seed = useFetch(`whale-tape:${whaleTao}`, (signal) => api.txs({ minTao: whaleTao, limit: SEED_LIMIT }, { signal }));
  const [side, setSide] = useLocalStorage<SideFilter>('sv.dashboard.tapeSide', 'all', parseSide);

  const tape = useMemo(() => {
    const liveRows = live.txs.filter((t) => isTapeTrade(t, whaleTao));
    const seeded = (seed.data?.txs ?? []).filter((t) => isTapeTrade(t, whaleTao));
    return mergeTxPage(liveRows, seeded, KEEP);
  }, [live.txs, seed.data, whaleTao]);
  const rows = useMemo(() => (side === 'all' ? tape : tape.filter((t) => t.side === side)), [tape, side]);

  const loading = rows.length === 0 && (seed.loading || live.state === 'loading');
  return (
    <Card
      title="Whale tape"
      subtitle={`Trades of τ${fmtNum(whaleTao)}+ or ${fmtPct(TAPE_POOL_PCT, { decimals: 0 })}+ of a pool, all subnets`}
      actions={<Segmented size="sm" ariaLabel="Trade side" value={side} onChange={setSide} options={SIDE_OPTIONS} />}
      flush
      refreshing={seed.refreshing}
    >
      <TxList
        txs={rows}
        limit={SHOWN}
        showSubnet
        loading={loading}
        ariaLabel="Whale trades"
        empty={
          <EmptyState compact icon={<IconZap size={20} />} title={side === 'all' ? 'No whale trades yet' : `No whale ${side === 'buy' ? 'buys' : 'sells'} yet`}>
            Large trades on any subnet appear here as they land.
          </EmptyState>
        }
      />
      {seed.error && (
        <div className={css.panelError} role="alert">
          <span>Could not load earlier whale trades.</span>
          <Button size="sm" variant="ghost" onClick={seed.reload}>
            Retry
          </Button>
        </div>
      )}
    </Card>
  );
}
