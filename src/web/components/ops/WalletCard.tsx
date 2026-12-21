/**
 * One tracked wallet: label, alerts, and a portfolio summary that loads once
 * the card scrolls into view (GET /api/accounts/:address, refreshed every 90 s).
 */
import { Link } from 'wouter';
import type { AccountDetail, StakePosition, TrackedWallet } from '../../../shared/types';
import { api } from '../../lib/api';
import { windowCoverage } from '../../lib/coverage';
import { fmtClock, fmtPct, fmtTao, fmtUsd, shortAddr } from '../../lib/format';
import { useFetch, useMoney } from '../../lib/hooks';
import { routes } from '../../lib/links';
import { usePrefs } from '../../lib/prefs';
import { useStore, useTaoUsd } from '../../lib/store';
import { CopyButton } from '../Address';
import { IconArrowRight, IconRefresh } from '../icons';
import { SubnetChip } from '../SubnetChip';
import { Age, Button, Card, Loading } from '../ui';
import { useInView } from './useInView';
import { NotifyToggle, UntrackButton } from './WalletActions';
import { WalletLabel } from './WalletLabel';
import css from './Wallets.module.css';

const REFRESH_MS = 90_000;
const TOP_POSITIONS = 3;
const DAY_MS = 86_400_000;

/** "Last active" without any indexed activity: nothing since the index starts (not "never"). */
export function LastSeenNone({ indexOldestTs }: { indexOldestTs: number | null }) {
  return <span className="t-muted">{indexOldestTs === null ? 'None indexed' : `None since ${fmtClock(indexOldestTs)}`}</span>;
}

/** Value per subnet (a wallet can stake on one subnet through several hotkeys). */
function valueBySubnet(positions: readonly StakePosition[]): Array<{ netuid: number; valueTao: number }> {
  const by = new Map<number, number>();
  for (const p of positions) by.set(p.netuid, (by.get(p.netuid) ?? 0) + p.valueTao);
  return [...by.entries()].map(([netuid, valueTao]) => ({ netuid, valueTao })).sort((a, b) => b.valueTao - a.valueTao);
}

/**
 * "▲ BUY τ12.3 · ▼ SELL τ4.5": direction in words and arrows, ink only as a
 * second cue. `since`: the index covers the window only from then, so "no
 * trades" says since when.
 */
export function FlowWords({ buy, sell, since = null }: { buy: number; sell: number; since?: number | null }) {
  if (buy === 0 && sell === 0) {
    return <span className="t-muted">{since === null ? 'No trades' : `No trades since ${fmtClock(since)}`}</span>;
  }
  return (
    <span className={css.flowWords}>
      <span className="t-up">▲ BUY {fmtTao(buy, { compact: true })}</span>
      <span className="t-down">▼ SELL {fmtTao(sell, { compact: true })}</span>
    </span>
  );
}

function Summary({ data }: { data: AccountDetail }) {
  const money = useMoney();
  const { currency } = usePrefs();
  const taoUsd = useTaoUsd();
  const total = data.totalValueTao;
  const other = currency === 'usd' ? fmtTao(total) : taoUsd !== null ? fmtUsd(total * taoUsd) : null;
  const top = valueBySubnet(data.positions).slice(0, TOP_POSITIONS);
  const a = data.activity;
  const indexOldestTs = useStore((st) => st.status?.indexer.oldestTs ?? null);
  const day = windowCoverage({ windowMs: DAY_MS, now: data.fetchedAt, coveredFrom: a.coveredFrom24h, complete: a.complete24h, indexOldestTs });
  return (
    <>
      <div className={css.valueRow}>
        <span className={css.value}>{money(total)}</span>
        {other && <span className="t-muted">{other}</span>}
      </div>
      <div className={css.facts}>
        <div className={css.fact}>
          <span className={css.factLabel}>Free</span>
          <span className={css.factValue}>{fmtTao(data.freeTao)}</span>
        </div>
        <div className={css.fact}>
          <span className={css.factLabel}>Staked</span>
          <span className={css.factValue}>{fmtTao(data.stakedValueTao)}</span>
        </div>
        <div className={css.fact}>
          <span className={css.factLabel}>Last active</span>
          <span className={css.factValue}>{a.lastSeen === null ? <LastSeenNone indexOldestTs={indexOldestTs} /> : <Age ts={a.lastSeen} suffix />}</span>
        </div>
        <div className={css.fact}>
          <span className={css.factLabel}>24h trades</span>
          <span className={css.factValue}>
            <FlowWords buy={a.buyTao24h} sell={a.sellTao24h} since={day.from} />
          </span>
        </div>
      </div>
      {top.length > 0 ? (
        <ol className={css.positions} aria-label="Largest positions">
          {top.map((p) => {
            const share = total > 0 ? p.valueTao / total : 0;
            return (
              <li key={p.netuid} className={css.position}>
                <span className={css.positionName}>
                  <SubnetChip netuid={p.netuid} size="sm" />
                  <span className={css.shareTrack} aria-hidden="true">
                    <span className={css.shareFill} style={{ width: `${Math.min(100, share * 100)}%` }} />
                  </span>
                </span>
                <span className={css.positionValue}>{fmtTao(p.valueTao, { compact: true })}</span>
                <span className={css.positionShare}>{fmtPct(share, { decimals: share < 0.1 ? 1 : 0 })}</span>
              </li>
            );
          })}
        </ol>
      ) : (
        <span className="t-muted t-small">No stake positions.</span>
      )}
      {data.ownerOf.length > 0 && (
        <div className={css.chips} aria-label="Owner of">
          <span className="badge badge-owner">Owner</span>
          {data.ownerOf.map((n) => (
            <SubnetChip key={n} netuid={n} size="sm" />
          ))}
        </div>
      )}
    </>
  );
}

export function WalletCard({ wallet }: { wallet: TrackedWallet }) {
  const [ref, inView] = useInView<HTMLElement>();
  const { data, error, refreshing, reload } = useFetch(
    inView ? `account:${wallet.address}` : null,
    (signal) => api.account(wallet.address, { signal }),
    { refreshMs: REFRESH_MS },
  );

  let body;
  if (data) body = <Summary data={data} />;
  else if (error) {
    body = (
      <div className={css.cardError} role="alert">
        <span>Could not load this wallet: {error.message}</span>
        <Button size="sm" icon={<IconRefresh size={14} />} onClick={reload}>
          Retry
        </Button>
      </div>
    );
  } else body = <Loading label="Loading portfolio…" />;

  return (
    <Card
      ref={ref}
      title={<WalletLabel address={wallet.address} label={wallet.label} />}
      subtitle={
        <span className={css.addrLine}>
          {shortAddr(wallet.address, 6, 6)}
          <CopyButton value={wallet.address} label="Copy address" />
        </span>
      }
      actions={
        <>
          <NotifyToggle wallet={wallet} />
          <UntrackButton wallet={wallet} />
          <Link href={routes.wallet(wallet.address)} className="icon-btn icon-btn-sm" aria-label="Open wallet" title="Open wallet">
            <IconArrowRight size={14} />
          </Link>
        </>
      }
      refreshing={refreshing}
    >
      <div className={css.walletBody}>
        {body}
        {data && error && <span className="t-small t-muted">Refresh failed: showing data from before. {error.message}</span>}
      </div>
    </Card>
  );
}
