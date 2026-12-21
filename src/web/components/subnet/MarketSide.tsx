/**
 * Market card beside the chart: buy vs sell pressure per window, the alpha
 * supply split (pool, holders, protocol-owned, burned) and pool facts.
 */
import { useId } from 'react';
import type { SubnetSummary, WindowKey } from '../../../shared/types';
import { ROOT_NETUID } from '../../../shared/types';
import { fmtAlpha, fmtBlock, fmtPrice } from '../../lib/format';
import { useLocalStorage, useMoney } from '../../lib/hooks';
import type { LiveView } from '../market/metrics';
import { pressureOf } from '../market/metrics';
import { oneOf } from '../market/persist';
import { PressureBar } from '../market/PressureBar';
import { Age, Card, Delta, KeyValue, Segmented } from '../ui';
import type { KeyValueItem } from '../ui';
import { supplyParts } from './model';
import { SegmentedBar } from './SegmentedBar';
import css from './Subnet.module.css';

const WINDOWS: readonly WindowKey[] = ['1h', '24h', '7d'];
const parseWindow = oneOf<WindowKey>(WINDOWS);

export function MarketSide({ summary: s, view }: { summary: SubnetSummary; view: LiveView }) {
  const money = useMoney();
  const root = s.netuid === ROOT_NETUID;
  const [win, setWin] = useLocalStorage<WindowKey>('sv.subnet.pressure', '24h', parseWindow);
  const pressure = pressureOf(s.windows[win]);
  const symbol = s.symbol.trim() || 'α';
  const id = useId();

  const facts: KeyValueItem[] = root
    ? [
        { key: 'stake', label: 'Root stake', value: money(s.rootStakeTao ?? s.taoIn, { compact: true }) },
        { key: 'largest', label: 'Largest 24h', value: money(s.windows['24h'].largestTradeTao) },
        { key: 'block', label: 'Snapshot', value: fmtBlock(s.updatedBlock) },
      ]
    : [
        { key: 'spot', label: 'Spot', value: fmtPrice(view.price, { unit: true }) },
        { key: 'ema', label: 'Slow EMA', value: fmtPrice(s.emaPrice, { unit: true }), hint: 'sets the emission share' },
        { key: 'fast', label: 'Fast EMA (2h)', value: fmtPrice(s.fastEmaPrice, { unit: true }) },
        { key: 'momentum', label: 'Spot vs slow EMA', value: <Delta value={view.momentum} /> },
        { key: 'exit', label: 'Exit liquidity', value: money(s.exitLiquidityTao, { compact: true }), hint: 'selling all outstanding alpha' },
        { key: 'largest', label: 'Largest trade 24h', value: money(s.windows['24h'].largestTradeTao) },
        { key: 'block', label: 'Snapshot', value: fmtBlock(s.updatedBlock) },
      ];

  const parts = supplyParts(s).map((p) => ({ ...p, valueText: fmtAlpha(p.value, symbol, { compact: true }) }));

  return (
    <Card
      title="Market"
      subtitle={
        <>
          {root ? 'Last stake' : 'Last trade'} <Age ts={s.lastTradeAt} suffix />
        </>
      }
      className={css.side}
    >
      <div className={css.sideStack}>
        <section className={css.sideSection} aria-labelledby={`${id}-pressure`}>
          <div className={css.sideHead}>
            <h3 id={`${id}-pressure`} className="t-label">
              {root ? 'Stake vs unstake' : 'Buys vs sells'}
            </h3>
            <Segmented size="sm" ariaLabel="Pressure window" value={win} onChange={setWin} options={WINDOWS.map((w) => ({ value: w, label: w }))} />
          </div>
          {pressure !== null ? (
            <PressureBar pressure={pressure} root={root} windowLabel={win} />
          ) : (
            <p className="t-muted t-small">No indexed trades for this window yet.</p>
          )}
        </section>
        {!root && (
          <section className={css.sideSection} aria-labelledby={`${id}-supply`}>
            <h3 id={`${id}-supply`} className="t-label">
              Alpha supply
            </h3>
            <SegmentedBar parts={parts} ariaLabel={`Alpha supply: ${parts.map((p) => `${p.label} ${p.valueText}`).join(', ')}`} />
          </section>
        )}
        <KeyValue items={facts} />
      </div>
    </Card>
  );
}
