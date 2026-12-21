/**
 * Market card beside the chart: buy vs sell pressure per window, the alpha
 * supply split (pool, holders, protocol-owned, burned) and pool facts.
 */
import { useId } from 'react';
import type { SubnetSummary, WindowKey } from '../../../shared/types';
import { ROOT_NETUID } from '../../../shared/types';
import { fmtAlpha, fmtBlock, fmtClock, fmtPrice, fmtTimestamp } from '../../lib/format';
import { useLocalStorage, useMoney } from '../../lib/hooks';
import { useStore } from '../../lib/store';
import type { AppState } from '../../lib/store';
import type { LiveView } from '../market/metrics';
import { partialSince, pressureOf } from '../market/metrics';
import { oneOf } from '../market/persist';
import { PressureBar } from '../market/PressureBar';
import { Age, Card, Delta, KeyValue, Segmented } from '../ui';
import type { KeyValueItem } from '../ui';
import { supplyParts } from './model';
import { SegmentedBar } from './SegmentedBar';
import css from './Subnet.module.css';

const WINDOWS: readonly WindowKey[] = ['1h', '24h', '7d'];
const parseWindow = oneOf<WindowKey>(WINDOWS);
const selectNetwork = (st: AppState) => st.network;

/** Root has no pool: its stakes and unstakes are not trades, so it has no trade statistics. */
export const ROOT_NO_TRADES = 'Root has no pool: stakes and unstakes are not trades.';

export function MarketSide({ summary: s, view }: { summary: SubnetSummary; view: LiveView }) {
  const root = s.netuid === ROOT_NETUID;
  return root ? <RootMarketSide summary={s} /> : <PoolMarketSide summary={s} view={view} />;
}

function RootMarketSide({ summary: s }: { summary: SubnetSummary }) {
  const money = useMoney();
  const facts: KeyValueItem[] = [
    { key: 'stake', label: 'Root stake', value: money(s.rootStakeTao ?? s.taoIn, { compact: true }) },
    { key: 'volume', label: 'Stake volume 24h', value: money(s.windows['24h'].volumeTao, { compact: true }), hint: 'chain counters' },
    { key: 'block', label: 'Snapshot', value: fmtBlock(s.updatedBlock) },
  ];
  return (
    <Card title="Market" subtitle="Root is a 1:1 TAO stake ledger" className={css.side}>
      <div className={css.sideStack}>
        <p className="t-muted t-small">{ROOT_NO_TRADES} Every stake and unstake is listed under Stakes.</p>
        <KeyValue items={facts} />
      </div>
    </Card>
  );
}

function PoolMarketSide({ summary: s, view }: { summary: SubnetSummary; view: LiveView }) {
  const money = useMoney();
  const network = useStore(selectNetwork);
  const [win, setWin] = useLocalStorage<WindowKey>('sv.subnet.pressure', '24h', parseWindow);
  const pressure = pressureOf(s.windows[win], partialSince(s.windows[win], s.registeredAt, network));
  const largestSince = partialSince(s.windows['24h'], s.registeredAt, network);
  const symbol = s.symbol.trim() || 'α';
  const id = useId();

  const facts: KeyValueItem[] = [
    { key: 'spot', label: 'Spot', value: fmtPrice(view.price, { unit: true }) },
    { key: 'ema', label: 'Slow EMA', value: fmtPrice(s.emaPrice, { unit: true }), hint: 'sets the emission share' },
    { key: 'fast', label: 'Fast EMA (2h)', value: fmtPrice(s.fastEmaPrice, { unit: true }) },
    { key: 'momentum', label: 'Spot vs slow EMA', value: <Delta value={view.momentum} /> },
    { key: 'exit', label: 'Exit liquidity', value: money(s.exitLiquidityTao, { compact: true }), hint: 'selling all outstanding alpha' },
    {
      key: 'largest',
      label: 'Largest trade 24h',
      value: money(s.windows['24h'].largestTradeTao),
      hint:
        largestSince === null ? undefined : (
          <span title={`The transaction index covers this window from ${fmtTimestamp(largestSince)}`}>indexed since {fmtClock(largestSince)}</span>
        ),
    },
    { key: 'block', label: 'Snapshot', value: fmtBlock(s.updatedBlock) },
  ];

  const parts = supplyParts(s).map((p) => ({ ...p, valueText: fmtAlpha(p.value, symbol, { compact: true }) }));

  return (
    <Card
      title="Market"
      subtitle={
        <>
          Last trade <Age ts={s.lastTradeAt} suffix />
        </>
      }
      className={css.side}
    >
      <div className={css.sideStack}>
        <section className={css.sideSection} aria-labelledby={`${id}-pressure`}>
          <div className={css.sideHead}>
            <h3 id={`${id}-pressure`} className="t-label">
              Buys vs sells
            </h3>
            <Segmented size="sm" ariaLabel="Pressure window" value={win} onChange={setWin} options={WINDOWS.map((w) => ({ value: w, label: w }))} />
          </div>
          {pressure !== null ? (
            <PressureBar pressure={pressure} windowLabel={win} />
          ) : (
            <p className="t-muted t-small">No indexed trades for this window yet.</p>
          )}
        </section>
        <section className={css.sideSection} aria-labelledby={`${id}-supply`}>
          <h3 id={`${id}-supply`} className="t-label">
            Alpha supply
          </h3>
          <SegmentedBar parts={parts} ariaLabel={`Alpha supply: ${parts.map((p) => `${p.label} ${p.valueText}`).join(', ')}`} />
        </section>
        <KeyValue items={facts} />
      </div>
    </Card>
  );
}
