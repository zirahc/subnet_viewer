/**
 * Owner tab: the owner coldkey and hotkey, the owner's stake and share of the
 * circulating alpha, 30-day activity (sold, bought, transfers out) and every
 * indexed owner transaction on this subnet, live.
 */
import { useMemo, useState } from 'react';
import type { SubnetDetail, SubnetSummary } from '../../../shared/types';
import { DASH, fmtAlpha, fmtNum, fmtPct, shortAddr } from '../../lib/format';
import { useMoney } from '../../lib/hooks';
import { Address, CopyButton } from '../Address';
import { SignedValue } from '../market/bits';
import { Age, KeyValue, Segmented, StatTile } from '../ui';
import { ratio } from './model';
import css from './Panels.module.css';
import { DEFAULT_FILTER } from './txFeed';
import type { FeedFilter, SideFilter } from './txFeed';
import { TxFeedTable } from './TxFeedTable';

export function OwnerPanel({ summary: s, detail }: { summary: SubnetSummary; detail: SubnetDetail | undefined }) {
  const money = useMoney();
  const [side, setSide] = useState<SideFilter>('all');
  const filter = useMemo<FeedFilter>(() => ({ ...DEFAULT_FILTER, side, address: s.ownerColdkey }), [side, s.ownerColdkey]);
  const symbol = s.symbol.trim() || 'α';
  const stake = detail?.ownerStake ?? null;
  const act = detail?.ownerActivity;
  const float = ratio(stake?.alpha, s.alphaCirculating);

  return (
    <div className={css.panel}>
      <KeyValue
        columns={2}
        items={[
          { key: 'cold', label: 'Owner coldkey', value: <Address address={s.ownerColdkey} netuid={s.netuid} owner explorer /> },
          {
            key: 'hot',
            label: 'Owner hotkey',
            value: s.ownerHotkey ? (
              <span className={css.hotkey} title={s.ownerHotkey}>
                <span className="mono">{shortAddr(s.ownerHotkey, 6, 6)}</span>
                <CopyButton value={s.ownerHotkey} label="Copy hotkey" />
              </span>
            ) : (
              DASH
            ),
          },
        ]}
      />
      <div className={css.tiles}>
        <StatTile
          label="Owner stake"
          value={stake === null ? DASH : fmtAlpha(stake.alpha, symbol, { compact: true })}
          hint={stake === null ? (detail === undefined ? 'loading…' : 'not available') : `worth ${money(stake.valueTao, { compact: true })}`}
          info="Alpha held by the owner coldkey on this subnet, across all hotkeys, valued at the spot price."
        />
        <StatTile
          label="Of circulating"
          value={fmtPct(float)}
          info="Owner stake as a share of the alpha held by holders: how much an owner exit could move the market."
        />
        <StatTile label="Sold 30d" value={act ? money(act.sellTao30d, { compact: true }) : DASH} info="Owner sells on this subnet over 30 days (index)." />
        <StatTile label="Bought 30d" value={act ? money(act.buyTao30d, { compact: true }) : DASH} />
        <StatTile
          label="Net 30d"
          value={act ? <SignedValue tao={act.buyTao30d - act.sellTao30d} upWord="net bought" downWord="net sold" /> : DASH}
        />
        <StatTile
          label="Transfers out 30d"
          value={act ? fmtNum(act.transfersOut30d) : DASH}
          info="Stake transfers from the owner to other coldkeys: alpha that can be sold from another wallet."
        />
        <StatTile label="Last owner action" value={act ? <Age ts={act.lastActionAt} suffix /> : DASH} />
      </div>
      <TxFeedTable
        netuid={s.netuid}
        filter={filter}
        showPending
        title="Owner transactions"
        actions={
          <Segmented
            size="sm"
            ariaLabel="Direction"
            value={side}
            onChange={setSide}
            options={[
              { value: 'all', label: 'All' },
              { value: 'buy', label: 'Buys' },
              { value: 'sell', label: 'Sells' },
            ]}
          />
        }
        ariaLabel={`Owner transactions on SN${s.netuid}`}
        emptyTitle="No owner activity indexed"
        emptyBody={`Trades and transfers by ${shortAddr(s.ownerColdkey)} on this subnet appear here live.`}
      />
    </div>
  );
}
