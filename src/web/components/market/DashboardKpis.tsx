/**
 * Dashboard figures: the page's one hero number (the watchlist's live market
 * cap, its cap-weighted 24h change and trend) and the KPI tiles: TAO/USD,
 * watchlist net flow, network emission with the root-sell state, chain head.
 */
import { useId, useMemo } from 'react';
import { Link } from 'wouter';
import type { NetworkInfo } from '../../../shared/types';
import { DASH, fmtBlock, fmtClock, fmtPct, fmtTao, fmtTimestamp, fmtUsd } from '../../lib/format';
import { useMoney } from '../../lib/hooks';
import { routes } from '../../lib/links';
import { selectWatchlist, useStore, useTaoUsd } from '../../lib/store';
import type { AppState } from '../../lib/store';
import { IconAlertTriangle, IconCheckCircle } from '../icons';
import { Sparkline } from '../Sparkline';
import { Delta, StatTile } from '../ui';
import { SignedValue } from './bits';
import css from './Dashboard.module.css';
import { watchlistTotals } from './metrics';

const selectSubnets = (s: AppState): AppState['subnets'] => s.subnets;
const selectLive = (s: AppState): AppState['live'] => s.live;
const selectNetwork = (s: AppState): NetworkInfo | null => s.network;

const USD_SOURCE = { chain: 'On-chain oracle', coingecko: 'CoinGecko' } as const;

export function DashboardKpis() {
  return (
    <section className={css.kpis} aria-label="Key figures">
      <WatchlistHero />
      <div className={css.tiles}>
        <TaoUsdTile />
        <FlowTile />
        <EmissionTile />
        <ChainTile />
      </div>
    </section>
  );
}

function useWatchTotals() {
  const watch = useStore(selectWatchlist);
  const subnets = useStore(selectSubnets);
  const live = useStore(selectLive);
  const network = useStore(selectNetwork);
  return useMemo(() => watchlistTotals(subnets, watch, live?.prices ?? null, network), [subnets, watch, live, network]);
}

function WatchlistHero() {
  const t = useWatchTotals();
  const money = useMoney();
  const labelId = useId();
  const n = t.spark.length;
  const pointLabel = (i: number): string => (i === n - 1 ? 'Latest hourly close' : `${n - 1 - i}h ago`);
  return (
    <div className={css.hero} role="group" aria-labelledby={labelId}>
      <div className={css.heroText}>
        <h2 id={labelId} className={css.heroLabel}>
          Watchlist market cap
        </h2>
        <div className="hero-value">{t.marketCap === null ? DASH : money(t.marketCap, { compact: true })}</div>
        {t.count > 0 ? (
          <div className={css.heroMeta}>
            <Delta
              value={t.change24h}
              suffix={<span className={css.metaMuted}> 24h</span>}
              title="Cap-weighted price change of the watched subnets over 24 hours"
            />
            <span className={css.metaMuted}>
              {t.count} {t.count === 1 ? 'subnet' : 'subnets'} · emission {fmtTao(t.taoPerDay, { compact: true })}/day ({fmtPct(t.emissionShare)} of
              the network)
            </span>
          </div>
        ) : (
          <div className={css.heroMeta}>
            <Link href={routes.watchlist}>Add subnets to your watchlist</Link>
          </div>
        )}
      </div>
      {n >= 2 && (
        <Sparkline
          className={css.heroSpark}
          values={t.spark}
          tone="muted"
          height={56}
          format={(v) => money(v, { compact: true })}
          pointLabel={pointLabel}
          ariaLabel={`Watchlist market cap over 24 hours: ${money(t.spark[0], { compact: true })} to ${money(t.spark[n - 1], { compact: true })}`}
        />
      )}
    </div>
  );
}

function TaoUsdTile() {
  const usd = useTaoUsd();
  const source = useStore((s) => s.network?.taoUsdSource ?? null);
  return <StatTile label="TAO / USD" value={fmtUsd(usd)} flashValue={usd} hint={source ? USD_SOURCE[source] : 'No price feed yet'} />;
}

function FlowTile() {
  const t = useWatchTotals();
  const money = useMoney();
  const buys = money(t.buyTao24h ?? 0, { compact: true });
  const sells = money(t.sellTao24h ?? 0, { compact: true });
  // The value covers the full 24 hours (chain counters); indexed buys and sells may cover less.
  const hint =
    t.buyTao24h === null && t.sellTao24h === null ? (
      'Across the watched pools'
    ) : t.partialSince24h !== null ? (
      <span title={`The transaction index covers these windows from ${fmtTimestamp(t.partialSince24h)}`}>
        Indexed since {fmtClock(t.partialSince24h)}: buys {buys} · sells {sells}
      </span>
    ) : (
      `Buys ${buys} · sells ${sells}`
    );
  return (
    <StatTile
      label="Watchlist net flow 24h"
      value={<SignedValue tao={t.netFlow24h} />}
      hint={hint}
      info="Net user TAO staked into the watched pools minus TAO unstaked out of them over the full 24 hours (chain counters). Buys and sells come from the transaction index, which may cover less of the window: then the line below says since when."
    />
  );
}

function EmissionTile() {
  const network = useStore(selectNetwork);
  return (
    <StatTile
      label="Network emission"
      value={network ? `${fmtTao(network.dailyEmission, { compact: true })}/day` : DASH}
      hint={network ? <RootSellStatus network={network} /> : undefined}
      info="TAO emitted per day across all subnets. When the sum of EMA prices is above 1, root's alpha dividends are sold every block: steady sell pressure on every subnet."
    />
  );
}

function RootSellStatus({ network }: { network: NetworkInfo }) {
  const sum = Number.isFinite(network.sumEmaPrices) ? ` · Σ EMA ${network.sumEmaPrices.toFixed(3)}` : '';
  return network.rootSellActive ? (
    <span className={css.status}>
      <IconAlertTriangle size={12} className={css.statusWarn} />
      Root sell on{sum}
    </span>
  ) : (
    <span className={css.status}>
      <IconCheckCircle size={12} className={css.statusOk} />
      Root sell off{sum}
    </span>
  );
}

function ChainTile() {
  const best = useStore((s) => s.bestBlock);
  const finalized = useStore((s) => s.finalizedBlock);
  const indexLag = useStore((s) => s.status?.indexer.lagBlocks ?? null);
  const lag = best !== null && finalized !== null ? Math.max(0, best - finalized) : null;
  const parts = [finalized !== null ? `Finalized ${fmtBlock(finalized)}${lag !== null ? ` (−${lag})` : ''}` : null];
  if (indexLag !== null && indexLag > 2) parts.push(`index −${indexLag}`);
  return <StatTile label="Best block" value={fmtBlock(best)} hint={parts.filter(Boolean).join(' · ') || undefined} />;
}
