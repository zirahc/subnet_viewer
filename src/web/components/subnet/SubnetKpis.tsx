/**
 * Key figures of a subnet as stat tiles: valuation, liquidity, 24h activity,
 * emission and the protocol's buy pressure against emitted alpha, staking
 * yield and short interest. Root shows its stake flows and the root-sell state.
 */
import type { NetworkInfo, SubnetDetail, SubnetSummary } from '../../../shared/types';
import { ALPHA_MAX_SUPPLY, ROOT_NETUID } from '../../../shared/types';
import { DASH, fmtAlpha, fmtClock, fmtCompact, fmtNum, fmtPct, fmtTao, isFiniteNum } from '../../lib/format';
import { useMoney } from '../../lib/hooks';
import { useStore } from '../../lib/store';
import type { AppState } from '../../lib/store';
import { IconAlertTriangle, IconCheckCircle } from '../icons';
import { SignedValue } from '../market/bits';
import type { LiveView } from '../market/metrics';
import { partialSince } from '../market/metrics';
import { StatTile } from '../ui';
import { ratio } from './model';
import css from './Subnet.module.css';

const selectNetwork = (s: AppState): NetworkInfo | null => s.network;

/** "123 indexed trades", with "since 20:44" when the index covers only part of the window. */
function tradesText(buys: number | null, sells: number | null, since: number | null = null): string | undefined {
  if (buys === null && sells === null) return undefined;
  const n = (buys ?? 0) + (sells ?? 0);
  return `${fmtCompact(n)} indexed ${n === 1 ? 'trade' : 'trades'}${since === null ? '' : ` since ${fmtClock(since)}`}`;
}

export function SubnetKpis({ summary, view, detail }: { summary: SubnetSummary; view: LiveView; detail: SubnetDetail | undefined }) {
  return summary.netuid === ROOT_NETUID ? <RootKpis summary={summary} detail={detail} /> : <PoolKpis summary={summary} view={view} />;
}

function PoolKpis({ summary: s, view }: { summary: SubnetSummary; view: LiveView }) {
  const money = useMoney();
  const network = useStore(selectNetwork);
  const symbol = s.symbol.trim() || 'α';
  const w24 = s.windows['24h'];
  const w7d = s.windows['7d'];
  const coverage = ratio(s.chainBuyTaoPerDay, s.emittedAlphaValuePerDay);
  const shortShare = ratio(s.shortInterestAlpha, s.alphaOut);
  const fdv = s.fdv === null ? null : view.price * ALPHA_MAX_SUPPLY;

  return (
    <section className={css.kpis} aria-label="Key figures">
      <StatTile
        label="Market cap"
        value={money(view.marketCap, { compact: true })}
        hint={`circulating ${money(view.circMarketCap, { compact: true })}`}
        info="Price × all alpha issued (pool + outstanding), the btcli convention. Circulating counts only alpha held by holders."
      />
      <StatTile label="FDV" value={money(fdv, { compact: true })} hint={`at ${fmtCompact(ALPHA_MAX_SUPPLY)} ${symbol}`} info="Fully diluted value: price × the 21M alpha cap." />
      <StatTile
        label="Liquidity"
        value={money(s.taoIn, { compact: true })}
        hint={`pool TVL ${money(s.poolTvlTao, { compact: true })}`}
        info="TAO in the pool. Pool TVL adds the pool's alpha at the spot price."
      />
      <StatTile
        label="Volume 24h"
        value={money(w24.volumeTao, { compact: true })}
        hint={tradesText(w24.buys, w24.sells, partialSince(w24, s.registeredAt, network))}
        info="All pool swaps over 24 hours in TAO, both directions, including the protocol's chain buys (chain counters). The trade count comes from the transaction index, which may cover less of the window."
      />
      <StatTile
        label="Net flow 24h"
        value={<SignedValue tao={w24.netFlowTao} />}
        hint={
          <>
            7d <SignedValue tao={w7d.netFlowTao} />
          </>
        }
        info="User TAO staked into the pool minus TAO unstaked out of it (chain counters)."
      />
      <StatTile
        label="Emission"
        value={fmtPct(s.emissionShare)}
        hint={`${fmtTao(s.taoEmissionPerDay, { compact: true })}/day`}
        info="This subnet's share of the network's TAO emission, set by its slow EMA price, and the TAO it receives per day."
      />
      <StatTile
        label="Chain buys"
        value={`${fmtTao(s.chainBuyTaoPerDay, { compact: true })}/day`}
        hint={`vs ${fmtTao(s.emittedAlphaValuePerDay, { compact: true })}/day emitted${coverage !== null ? ` · ${fmtNum(coverage, { decimals: 2 })}×` : ''}`}
        info="TAO the protocol buys into the pool every day (steady buy pressure) against the TAO value of the alpha emitted per day (potential sell overhang). Above 1× the protocol buys more than it emits."
      />
      <StatTile
        label="Staker APR"
        value={s.stakerApr === null ? DASH : fmtPct(s.stakerApr, { decimals: 1 })}
        hint="measured, in alpha"
        info="Yearly staking yield measured from recent alpha dividends, before price moves."
      />
      {s.shortInterestAlpha !== null && (
        <StatTile
          label="Short interest"
          value={fmtAlpha(s.shortInterestAlpha, symbol, { compact: true })}
          hint={[
            shortShare !== null ? `${fmtPct(shortShare)} of alpha out` : null,
            isFiniteNum(s.borrowRateBps) ? `borrow ${fmtPct(s.borrowRateBps / 10_000)}` : null,
          ]
            .filter(Boolean)
            .join(' · ')}
          info="Alpha borrowed and sold short through the lending market (refreshed about every 300 blocks)."
        />
      )}
    </section>
  );
}

function RootKpis({ summary: s, detail }: { summary: SubnetSummary; detail: SubnetDetail | undefined }) {
  const money = useMoney();
  const network = useStore(selectNetwork);
  const w24 = s.windows['24h'];
  const w7d = s.windows['7d'];
  return (
    <section className={css.kpis} aria-label="Key figures">
      <StatTile
        label="Net stake 24h"
        value={<SignedValue tao={w24.netFlowTao} upWord="net staked" downWord="net unstaked" />}
        hint={
          <>
            7d <SignedValue tao={w7d.netFlowTao} upWord="net staked" downWord="net unstaked" />
          </>
        }
        info="TAO staked on root minus TAO unstaked (chain counters)."
      />
      <StatTile label="Stake volume 24h" value={money(w24.volumeTao, { compact: true })} hint={tradesText(w24.buys, w24.sells)} />
      <StatTile label="Root APR" value={s.stakerApr === null ? DASH : fmtPct(s.stakerApr, { decimals: 1 })} hint="measured" />
      <StatTile
        label="Root sell"
        value={network === null ? DASH : network.rootSellActive ? 'Active' : 'Off'}
        hint={
          network === null ? undefined : (
            <span className={css.status}>
              {network.rootSellActive ? <IconAlertTriangle size={12} className={css.statusWarn} /> : <IconCheckCircle size={12} className={css.statusOk} />}
              Σ EMA {fmtNum(network.sumEmaPrices, { decimals: 3 })}
            </span>
          )
        }
        info="When the sum of all subnets' EMA prices is above 1, root's alpha dividends are sold every block: steady sell pressure on every subnet."
      />
      {detail?.neurons && (
        <StatTile label="Validators" value={fmtNum(detail.neurons.validators)} hint={`${fmtNum(detail.neurons.total)} neurons`} />
      )}
    </section>
  );
}
