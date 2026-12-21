/**
 * The subnet "block": live price, 24h trend, market stats, emission gate,
 * buy/sell pressure, owner activity, the latest trades, the user's notes and
 * quick actions.
 *
 * Built for ~20 live cards: the card itself only re-renders when its summary
 * changes (each market snapshot); the price parts subscribe to their own tick
 * price and the trade list to its own transaction ring, so a new block only
 * re-renders what changed on that subnet.
 */
import { memo, useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'wouter';
import type { SubnetGate, SubnetSummary, WindowKey } from '../../../shared/types';
import { ROOT_NETUID } from '../../../shared/types';
import { fmtAlpha, fmtBlock, fmtClock, fmtNum, fmtPct, fmtPrice, fmtTao, fmtTimestamp, fmtUsd, isFiniteNum } from '../../lib/format';
import { useMoney, useSubnet, useSubnetTxs, useTxContext } from '../../lib/hooks';
import { EXPLORER_NAME, explorer, routes } from '../../lib/links';
import { usePrefs } from '../../lib/prefs';
import { useLivePrice, useStore, useTaoUsd } from '../../lib/store';
import type { AppState } from '../../lib/store';
import { Address } from '../Address';
import { IconAlertTriangle, IconArrowRight, IconCheckCircle, IconCrown, IconExternal, IconRefresh } from '../icons';
import { NotePad } from '../notes/NotePad';
import { Sparkline } from '../Sparkline';
import { TxList } from '../TxList';
import { Age, Button, cx, Delta, EmptyState, Flash, Loading, Meter, Segmented } from '../ui';
import { SignedValue, StarToggle, StateBadge } from './bits';
import { fmtDistance, gateZone } from './raceModel';
import { liveView, ownerActionText, partialSince, pressureOf, QUOTE_SIZES, quickBuyQuote, shownPrice } from './metrics';
import type { QuoteSize } from './metrics';
import { newerTx, useLatestOwnerTx } from './ownerActivity';
import { PressureBar } from './PressureBar';
import css from './SubnetCard.module.css';
import { removeWatchItem } from './undo';

export interface SubnetCardProps {
  netuid: number;
  /** Watchlist note shown under the title. */
  note: string;
}

export const SubnetCard = memo(function SubnetCard({ netuid, note }: SubnetCardProps) {
  const s = useSubnet(netuid);
  const titleId = useId();
  if (!s) return <MissingCard netuid={netuid} />;
  const root = netuid === ROOT_NETUID;
  return (
    <article className={css.card} aria-labelledby={titleId}>
      <CardHeader s={s} titleId={titleId} note={note} />
      {root ? <RootFigures s={s} /> : <CardPrice s={s} />}
      <CardStats s={s} />
      {!root && <CardGate gate={s.gate} />}
      {!root && <CardPressure s={s} />}
      <CardActivity s={s} />
      <NotePad netuid={netuid} variant="card" />
      <CardFooter s={s} />
    </article>
  );
});

function CardHeader({ s, titleId, note }: { s: SubnetSummary; titleId: string; note: string }) {
  const root = s.netuid === ROOT_NETUID;
  const name = s.name.trim() || (root ? 'root' : '');
  return (
    <header className={css.head}>
      <div className={css.headRow}>
        <Link href={routes.subnet(s.netuid)} className={css.title} id={titleId}>
          <span className={css.sym} aria-hidden="true">
            {s.symbol.trim() || (root ? 'τ' : 'α')}
          </span>
          <span className={css.id}>SN{s.netuid}</span>
          {name && <span className={css.name}>{name}</span>}
        </Link>
        <StateBadge s={s} />
        <span className={css.headActions}>
          <StarToggle netuid={s.netuid} />
        </span>
      </div>
      {note && (
        <p className={css.note} title={note}>
          {note}
        </p>
      )}
    </header>
  );
}

function sparkLabel(n: number): (i: number) => string {
  return (i) => (i === n - 1 ? 'Latest hourly close' : `${n - 1 - i}h ago`);
}

function CardPrice({ s }: { s: SubnetSummary }) {
  const live = useLivePrice(s.netuid);
  const taoUsd = useTaoUsd();
  const v = liveView(s, live);
  const w24 = s.windows['24h'];
  const open24 = isFiniteNum(w24.priceChange) && w24.priceChange > -1 ? s.price / (1 + w24.priceChange) : null;
  const label = useMemo(() => sparkLabel(s.spark24h.length), [s.spark24h.length]);
  return (
    <div className={css.priceBlock}>
      <div className={css.priceRow}>
        <Flash value={shownPrice(v.price)}>
          <span className={css.price}>{fmtPrice(v.price, { unit: true })}</span>
        </Flash>
        {taoUsd !== null && <span className={css.usd}>{fmtUsd(v.price * taoUsd)}</span>}
        <span className={css.deltas}>
          <Delta value={v.change24h} suffix={<span className={css.deltaWin}> 24h</span>} title="Price change over 24 hours" />
          <Delta value={v.change1h} suffix={<span className={css.deltaWin}> 1h</span>} title="Price change over 1 hour" />
        </span>
      </div>
      <Sparkline
        values={s.spark24h}
        base={open24}
        height={40}
        pointLabel={label}
        className={css.spark}
        ariaLabel={s.spark24h.length >= 2 ? undefined : 'No 24h price history yet'}
      />
      <div className={css.range}>
        <span>
          24h low <span className={css.rangeValue}>{fmtPrice(w24.low)}</span>
        </span>
        <span>
          high <span className={css.rangeValue}>{fmtPrice(w24.high)}</span>
        </span>
      </div>
    </div>
  );
}

/** Root is a 1:1 stake ledger: its headline is the total stake, not a price. */
function RootFigures({ s }: { s: SubnetSummary }) {
  const money = useMoney();
  return (
    <div className={css.priceBlock}>
      <div className={css.priceRow}>
        <span className={css.price}>{money(s.rootStakeTao, { compact: true })}</span>
        <span className={css.usd}>total root stake</span>
      </div>
      <p className={css.rootNote}>Root is a 1:1 TAO stake ledger: no alpha price or market cap. Trades read STAKE / UNSTAKE.</p>
    </div>
  );
}

interface StatItem {
  key: string;
  label: string;
  value: ReactNode;
  hint?: ReactNode;
}

const selectNetwork = (st: AppState) => st.network;

/** "123 trades", or "123 trades since 20:44" when the index covers only part of the window. */
function TradeCount({ n, since }: { n: number; since: number | null }) {
  const text = `${fmtNum(n)} ${n === 1 ? 'trade' : 'trades'}`;
  if (since === null) return <>{text}</>;
  return (
    <span title={`Indexed trades only: the transaction index covers this window from ${fmtTimestamp(since)}`}>
      {text} since {fmtClock(since)}
    </span>
  );
}

function CardStats({ s }: { s: SubnetSummary }) {
  const live = useLivePrice(s.netuid);
  const money = useMoney();
  const network = useStore(selectNetwork);
  const v = liveView(s, live);
  const w24 = s.windows['24h'];
  const trades =
    isFiniteNum(w24.buys) && isFiniteNum(w24.sells) ? (
      <TradeCount n={w24.buys + w24.sells} since={partialSince(w24, s.registeredAt, network)} />
    ) : undefined;
  const items: StatItem[] =
    s.netuid === ROOT_NETUID
      ? [
          { key: 'flow', label: 'Stake flow 24h', value: <SignedValue tao={w24.netFlowTao} /> },
          { key: 'vol', label: 'Volume 24h', value: money(w24.volumeTao, { compact: true }), hint: trades },
          { key: 'apr', label: 'Staker APR', value: fmtPct(s.stakerApr) },
        ]
      : [
          {
            key: 'mcap',
            label: 'Market cap',
            value: money(v.marketCap, { compact: true }),
            hint: `circ. ${money(v.circMarketCap, { compact: true })}`,
          },
          { key: 'liq', label: 'Liquidity', value: money(s.taoIn, { compact: true }), hint: 'TAO in pool' },
          { key: 'vol', label: 'Vol 24h', value: money(w24.volumeTao, { compact: true }), hint: trades },
          { key: 'flow', label: 'Net flow 24h', value: <SignedValue tao={w24.netFlowTao} />, hint: 'user stake in − out' },
          { key: 'emission', label: 'Emission', value: fmtPct(s.emissionShare), hint: `${fmtTao(s.taoEmissionPerDay, { compact: true })}/day` },
          {
            key: 'momentum',
            label: 'Momentum',
            value: <Delta value={v.momentum} title="Spot price vs the slow EMA price that drives emission share" />,
            hint: 'price vs EMA',
          },
        ];
  return (
    <dl className={css.stats}>
      {items.map((it) => (
        <div key={it.key} className={css.stat}>
          <dt className={css.statLabel}>{it.label}</dt>
          <dd className={css.statValue}>
            {it.value}
            {it.hint && <span className={css.statHint}>{it.hint}</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Emission gate: a meter while the gate suppresses the subnet (distance < 1), a status line otherwise. */
function CardGate({ gate }: { gate: SubnetGate | null }) {
  const d = gate?.gateDistance ?? null;
  if (gate === null || d === null) {
    return (
      <div className={css.gate}>
        <span className={css.gateLabel}>Emission gate</span>
        <span className={css.gateText}>Not emission-eligible</span>
      </div>
    );
  }
  const zone = gateZone(d);
  const mult = `emission ×${gate.priceGateMult.toFixed(2)}`;
  if (d < 1) {
    return (
      <div className={css.gate}>
        <Meter
          className={css.gateMeter}
          value={d}
          min={0}
          max={1}
          label="Below emission bar"
          valueText={`${fmtDistance(d)} of bar · ${mult}`}
          tone={zone === 'nearEntry' ? 'warning' : 'critical'}
        />
      </div>
    );
  }
  return (
    <div className={css.gate}>
      <span className={css.gateLabel}>Emission gate</span>
      <span className={css.gateText}>
        {zone === 'atRisk' ? (
          <IconAlertTriangle size={14} className={css.gateWarn} title="Near the bar" />
        ) : (
          <IconCheckCircle size={14} className={css.gateOk} title="In the emission set" />
        )}
        {zone === 'atRisk' ? 'Near the bar' : 'Above the bar'} · {fmtDistance(d)}
      </span>
    </div>
  );
}

const PRESSURE_WINDOWS = [
  { value: '1h', label: '1h' },
  { value: '24h', label: '24h' },
] as const satisfies ReadonlyArray<{ value: WindowKey; label: string }>;

/** Buy vs sell pressure of an alpha subnet (root has no pool, so no trades to weigh). */
function CardPressure({ s }: { s: SubnetSummary }) {
  const [win, setWin] = useState<'1h' | '24h'>('24h');
  const network = useStore(selectNetwork);
  const w = s.windows[win];
  const p = pressureOf(w, partialSince(w, s.registeredAt, network));
  return (
    <section className={css.section} aria-label={`SN${s.netuid} buy and sell pressure`}>
      <div className={css.sectionHead}>
        <span className={css.sectionTitle}>Pressure</span>
        <Segmented size="sm" ariaLabel={`SN${s.netuid} pressure window`} value={win} onChange={setWin} options={PRESSURE_WINDOWS} />
      </div>
      {p ? (
        <PressureBar pressure={p} windowLabel={win} />
      ) : (
        <p className={css.muted}>Waiting for the transaction index to cover this window.</p>
      )}
    </section>
  );
}

function CardActivity({ s }: { s: SubnetSummary }) {
  const { txs, state, reload } = useSubnetTxs(s.netuid);
  const { cardTxCount } = usePrefs();
  const ctx = useTxContext();
  const fetchedOwnerTx = useLatestOwnerTx(s.netuid);
  const liveOwnerTx = useMemo(() => txs.find((t) => t.isOwner) ?? null, [txs]);
  const lastOwnerTx = newerTx(liveOwnerTx, fetchedOwnerTx);
  const root = s.netuid === ROOT_NETUID;
  return (
    <>
      {!root && s.ownerColdkey && (
        <div className={css.owner}>
          <span className={css.ownerLabel}>Owner</span>
          <Address address={s.ownerColdkey} netuid={s.netuid} compact copy={false} />
          <span className={css.ownerAction}>
            {lastOwnerTx ? (
              <>
                <IconCrown size={12} className={css.ownerIcon} />
                <span className="t-owner">{ownerActionText(lastOwnerTx, s.symbol)}</span>
                <span className={css.ownerAge}>
                  · <Age ts={lastOwnerTx.ts} suffix />
                </span>
              </>
            ) : (
              <span className={css.muted}>No owner activity indexed</span>
            )}
          </span>
        </div>
      )}
      <section className={css.txs} aria-label={`Latest transactions on SN${s.netuid}`}>
        <div className={css.sectionHead}>
          <span className={css.sectionTitle}>{root ? 'Live stakes' : 'Live trades'}</span>
          {!root && <span className={css.muted}>large ≥ τ{fmtNum(ctx.largeTao(s.netuid))}</span>}
        </div>
        {state === 'error' && txs.length === 0 ? (
          <EmptyState
            compact
            title="Could not load transactions"
            action={
              <Button size="sm" icon={<IconRefresh size={14} />} onClick={reload}>
                Retry
              </Button>
            }
          />
        ) : (
          <TxList
            txs={txs}
            limit={cardTxCount}
            loading={state === 'idle' || state === 'loading'}
            ariaLabel={`Latest transactions on SN${s.netuid}`}
            empty={<EmptyState compact title={root ? 'No stakes indexed yet' : 'No trades indexed yet'} />}
          />
        )}
      </section>
    </>
  );
}

function QuickQuote({ s }: { s: SubnetSummary }) {
  const [size, setSize] = useState<QuoteSize>(100);
  const q = quickBuyQuote(s, size);
  if (!q) return null;
  const next = QUOTE_SIZES[(QUOTE_SIZES.indexOf(size) + 1) % QUOTE_SIZES.length];
  const source =
    q.source === 'impact' ? `Snapshot quote at block ${fmtBlock(s.updatedBlock)}` : 'Estimated from the pool reserves at the last snapshot';
  return (
    <span className={css.quote}>
      <button
        type="button"
        className={css.quoteSize}
        onClick={() => setSize(next)}
        aria-label={`Buy τ${size}: quote for buying ${size} TAO on SN${s.netuid}; activate for ${next} TAO`}
        title={`Switch to τ${next}`}
      >
        Buy τ{size}
      </button>
      <span className={css.quoteText} title={source}>
        → {fmtAlpha(q.alphaOut, s.symbol, { compact: true })} · impact {fmtPct(q.impactPct / 100, { sign: true })}
      </span>
    </span>
  );
}

function CardFooter({ s }: { s: SubnetSummary }) {
  return (
    <footer className={css.foot}>
      <Link href={routes.subnet(s.netuid)} className={css.footLink}>
        Details
        <IconArrowRight size={14} />
      </Link>
      <a className={css.footLink} href={explorer.subnet(s.netuid)} target="_blank" rel="noopener noreferrer">
        {EXPLORER_NAME}
        <IconExternal size={14} />
      </a>
      <QuickQuote s={s} />
    </footer>
  );
}

/** A watched netuid without a summary: still loading, or no longer an active subnet. */
function MissingCard({ netuid }: { netuid: number }) {
  const loaded = useStore((st) => st.subnetsLoadedAt !== null);
  return (
    <article className={cx(css.card, css.missing)} aria-label={`SN${netuid}`}>
      <header className={css.head}>
        <div className={css.headRow}>
          <span className={css.title}>
            <span className={css.id}>SN{netuid}</span>
          </span>
        </div>
      </header>
      {loaded ? (
        <EmptyState
          compact
          title={`SN${netuid} is not an active subnet`}
          action={
            <Button size="sm" variant="secondary" onClick={() => void removeWatchItem(netuid)}>
              Remove from watchlist
            </Button>
          }
        >
          It may have been dissolved.
        </EmptyState>
      ) : (
        <Loading label={`Loading SN${netuid}…`} />
      )}
    </article>
  );
}
