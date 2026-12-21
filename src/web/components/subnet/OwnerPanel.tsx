/**
 * Owner tab: the owner coldkey and hotkey, the owner's stake and share of the
 * circulating alpha, 30-day activity (sold, bought, transfers out) and every
 * indexed owner transaction on this subnet, live.
 */
import { useMemo, useState } from 'react';
import type { SubnetDetail, SubnetSummary } from '../../../shared/types';
import { coverageLabel, noneSince, windowCoverage } from '../../lib/coverage';
import { DASH, fmtAlpha, fmtNum, fmtPct, fmtTimestamp, shortAddr } from '../../lib/format';
import { useMoney } from '../../lib/hooks';
import { useStore } from '../../lib/store';
import { Address, CopyButton } from '../Address';
import { SignedValue } from '../market/bits';
import { Age, KeyValue, Segmented, StatTile } from '../ui';
import { ratio } from './model';
import css from './Panels.module.css';
import { DEFAULT_FILTER } from './txFeed';
import type { FeedFilter, SideFilter } from './txFeed';
import { TxFeedTable } from './TxFeedTable';

const OWNER_WINDOW_MS = 30 * 86_400_000;

export function OwnerPanel({ summary: s, detail }: { summary: SubnetSummary; detail: SubnetDetail | undefined }) {
  const money = useMoney();
  const indexOldestTs = useStore((st) => st.status?.indexer.oldestTs ?? null);
  const [side, setSide] = useState<SideFilter>('all');
  const filter = useMemo<FeedFilter>(() => ({ ...DEFAULT_FILTER, side, address: s.ownerColdkey }), [side, s.ownerColdkey]);
  const symbol = s.symbol.trim() || 'α';
  const stake = detail?.ownerStake ?? null;
  const act = detail?.ownerActivity;
  const float = ratio(stake?.alpha, s.alphaCirculating);
  // The index may not reach back 30 days (retention, a fresh start, gaps): name what the sums cover.
  const cover = act
    ? windowCoverage({ windowMs: OWNER_WINDOW_MS, now: detail?.fetchedAt ?? Date.now(), coveredFrom: act.coveredFrom, complete: act.complete, indexOldestTs })
    : null;
  const per = cover ? coverageLabel('30d', cover) : '30d';
  const coverNote =
    cover && !cover.complete && cover.from !== null ? `Indexed owner transactions from ${fmtTimestamp(cover.from)} on: the index does not reach back 30 days.` : null;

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
        <StatTile
          label={`Sold ${per}`}
          value={act ? money(act.sellTao30d, { compact: true }) : DASH}
          info={coverNote ?? 'Owner sells on this subnet over 30 days (transaction index).'}
        />
        <StatTile label={`Bought ${per}`} value={act ? money(act.buyTao30d, { compact: true }) : DASH} />
        <StatTile
          label={`Net ${per}`}
          value={act ? <SignedValue tao={act.buyTao30d - act.sellTao30d} upWord="net bought" downWord="net sold" /> : DASH}
        />
        <StatTile
          label={`Transfers out ${per}`}
          value={act ? fmtNum(act.transfersOut30d) : DASH}
          info="Stake transfers from the owner to other coldkeys: alpha that can be sold from another wallet."
        />
        <StatTile
          label="Last owner action"
          value={!act ? DASH : act.lastActionAt === null ? <span className="t-muted">{noneSince('30d', cover ?? { complete: true, from: null })}</span> : <Age ts={act.lastActionAt} suffix />}
        />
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
