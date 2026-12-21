import { useCallback, useMemo, useState } from 'react';
import { Link, Redirect, useParams, useSearchParams } from 'wouter';
import type { AccountDetail, AccountIdentity } from '../../shared/types';
import { CopyButton } from '../components/Address';
import { IconActivity, IconExternal, IconPlus, IconRefresh, IconWallet } from '../components/icons';
import { ExposureBars } from '../components/ops/ExposureBars';
import { FeedExport } from '../components/ops/FeedExport';
import { FeedFilters } from '../components/ops/FeedFilters';
import { feedParams, parseFeedParams, WALLET_FEED_FILTER } from '../components/ops/feedFilter';
import type { FeedContext, FeedFilter } from '../components/ops/feedFilter';
import { FeedList } from '../components/ops/FeedList';
import feedCss from '../components/ops/Feed.module.css';
import { exitTotal, exposureBars, positionRows } from '../components/ops/portfolio';
import { PositionsTable } from '../components/ops/PositionsTable';
import { addressProblemText, checkAddress } from '../components/ops/ss58';
import { useFeed } from '../components/ops/useFeed';
import { NotifyToggle, UntrackButton } from '../components/ops/WalletActions';
import { FlowWords, LastSeenNone } from '../components/ops/WalletCard';
import { WalletLabel } from '../components/ops/WalletLabel';
import { trackWallets } from '../components/ops/walletOps';
import css from '../components/ops/Wallets.module.css';
import { SubnetChip } from '../components/SubnetChip';
import { Age, Badge, Button, Card, cx, EmptyState, Loading, PageHeader, StatTile } from '../components/ui';
import { api } from '../lib/api';
import { coverageLabel, sameCoverage, windowCoverage } from '../lib/coverage';
import { fmtPct, fmtTao, fmtUsd, initialsOf, shortAddr } from '../lib/format';
import { useDocumentTitle, useFetch, useMoney, useTrackedWallet, useTrackedWallets, useTxContext } from '../lib/hooks';
import { explorer, EXPLORER_NAME, routes, SECOND_EXPLORER_NAME, secondExplorer } from '../lib/links';
import { toast } from '../lib/notify';
import { usePrefs } from '../lib/prefs';
import { updateConfig, useStore, useTaoUsd } from '../lib/store';

const REFRESH_MS = 60_000;
const DAY_MS = 86_400_000;

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** http(s) links only (identities are free text set by anyone on chain). */
function safeLink(raw: string | null, host?: string): string | null {
  const text = raw?.trim();
  if (!text) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${host && !text.includes('.') ? `${host}/` : ''}${text}`;
  try {
    const url = new URL(withScheme);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

function Identity({ identity }: { identity: AccountIdentity }) {
  const { walletImages } = usePrefs();
  const [imageOk, setImageOk] = useState(true);
  const image = identity.image && /^https:\/\//i.test(identity.image.trim()) ? identity.image.trim() : null;
  const site = safeLink(identity.url);
  const github = safeLink(identity.github, 'github.com');
  // The image's host is chosen by the wallet's owner: initials unless the viewer allows other sites.
  const initials = initialsOf(identity.name);
  return (
    <div className={css.identity}>
      {image && imageOk && walletImages ? (
        <img className={css.avatar} src={image} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setImageOk(false)} />
      ) : (
        initials !== null && (
          <span
            className={cx(css.avatar, css.avatarInitials)}
            aria-hidden="true"
            title={image && !walletImages ? 'Identity image not loaded (Settings → Display → Load images from other sites)' : undefined}
          >
            {initials}
          </span>
        )
      )}
      <div className={css.identityText}>
        {identity.name && <strong>{identity.name}</strong>}
        {identity.description && <p className="t-muted">{identity.description}</p>}
        <div className={css.identityLinks}>
          {site && (
            <a href={site} target="_blank" rel="noopener noreferrer nofollow">
              {new URL(site).host}
            </a>
          )}
          {github && (
            <a href={github} target="_blank" rel="noopener noreferrer nofollow">
              GitHub
            </a>
          )}
          {identity.discord && <span className="t-muted">Discord: {identity.discord}</span>}
        </div>
      </div>
    </div>
  );
}

function Overview({ data, refreshing }: { data: AccountDetail; refreshing: boolean }) {
  const money = useMoney();
  const { currency } = usePrefs();
  const taoUsd = useTaoUsd();
  const rows = useMemo(() => positionRows(data.positions, data.totalValueTao), [data]);
  const exit = useMemo(() => exitTotal(rows, data), [rows, data]);
  const bars = useMemo(() => exposureBars(data.positions), [data.positions]);
  const total = data.totalValueTao;
  const other = currency === 'usd' ? fmtTao(total) : taoUsd !== null ? fmtUsd(total * taoUsd) : null;
  const a = data.activity;
  // The index may not reach back the whole window: label what the sums cover.
  const indexOldestTs = useStore((st) => st.status?.indexer.oldestTs ?? null);
  const day = windowCoverage({ windowMs: DAY_MS, now: data.fetchedAt, coveredFrom: a.coveredFrom24h, complete: a.complete24h, indexOldestTs });
  const week = windowCoverage({ windowMs: 7 * DAY_MS, now: data.fetchedAt, coveredFrom: a.coveredFrom7d, complete: a.complete7d, indexOldestTs });

  return (
    <>
      <Card refreshing={refreshing}>
        <div className="stack">
          <div className={css.hero}>
            <div className={css.heroMain}>
              <span className="t-label">Total value</span>
              <span className="hero-value">{money(total)}</span>
            </div>
            <div className={css.heroSub}>
              {other && <span>{other}</span>}
              <span
                title={`Free balance plus what selling every position now would return, after slippage and fees. Reserved TAO${
                  exit.lockedValueTao > 0 ? ' and locked alpha are' : ' is'
                } not included and not counted as a loss.${exit.approximate ? ' Approximate: some pools are valued at the spot price.' : ''}`}
              >
                Exit now {exit.approximate ? '≈ ' : ''}
                {fmtTao(exit.exitTao)} ({fmtPct(exit.haircut)} haircut)
              </span>
              {exit.lockedValueTao > 0 && (
                <span title="Locked alpha and lending collateral cannot be sold now; valued at the spot price">
                  Locked {fmtTao(exit.lockedValueTao)} (not sellable now)
                </span>
              )}
            </div>
          </div>
          <div className="grid-stats">
            <StatTile label="Free" value={fmtTao(data.freeTao)} />
            <StatTile label="Reserved" value={fmtTao(data.reservedTao)} />
            <StatTile label="Staked" value={fmtTao(data.stakedValueTao)} hint={`${data.positions.length} position${data.positions.length === 1 ? '' : 's'}`} />
            {/* While the index is younger than a day both windows cover the same period: one figure. */}
            {!sameCoverage(day, week) && <StatTile label={`Trades ${coverageLabel('24h', day)}`} value={<FlowWords buy={a.buyTao24h} sell={a.sellTao24h} />} />}
            <StatTile label={`Trades ${coverageLabel('7d', week)}`} value={<FlowWords buy={a.buyTao7d} sell={a.sellTao7d} />} />
            <StatTile label="Last active" value={a.lastSeen === null ? <LastSeenNone indexOldestTs={indexOldestTs} /> : <Age ts={a.lastSeen} suffix />} />
          </div>
          {(data.identity || data.ownerOf.length > 0) && (
            <div className={css.identityRow}>
              {data.identity && <Identity identity={data.identity} />}
              {data.ownerOf.length > 0 && (
                <div className={css.chips} aria-label="Subnet owner of">
                  <Badge variant="owner">Owner</Badge>
                  {data.ownerOf.map((n) => (
                    <SubnetChip key={n} netuid={n} size="sm" />
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </Card>
      <div className={css.columns}>
        <Card title="Positions" subtitle="Exit is what selling the position's sellable alpha would return now" flush refreshing={refreshing}>
          {rows.length > 0 ? <PositionsTable rows={rows} /> : <EmptyState compact title="No stake positions" />}
        </Card>
        <Card>
          <ExposureBars bars={bars} refreshing={refreshing} />
        </Card>
      </div>
    </>
  );
}

function Activity({ address }: { address: string }) {
  const [params, setParams] = useSearchParams();
  const search = params.toString();
  const filter = useMemo<FeedFilter>(() => ({ ...parseFeedParams(new URLSearchParams(search), WALLET_FEED_FILTER), scope: 'all' }), [search]);
  const setFilter = useCallback(
    (next: FeedFilter) => setParams(feedParams({ ...next, scope: 'all' }, WALLET_FEED_FILTER), { replace: true }),
    [setParams],
  );
  const wallets = useTrackedWallets();
  const ctx = useMemo<FeedContext>(() => ({ watchlist: new Set(), tracked: new Set(wallets.map((w) => w.address)), address }), [wallets, address]);
  const feed = useFeed(filter, ctx);
  const { whaleTao } = useTxContext();
  return (
    <Card title="Activity" subtitle="Transactions where this coldkey acts or receives" flush actions={<FeedExport plan={feed.plan} rows={feed.rows} name={`wallet ${shortAddr(address, 6, 4)}`} />}>
      <div className={feedCss.feedBody}>
        <div className="stack">
          <div className={css.activityFilters}>
            <FeedFilters value={filter} onChange={setFilter} scopes={false} defaults={WALLET_FEED_FILTER} whaleTao={whaleTao} />
          </div>
          <FeedList
            feed={feed}
            rows={feed.rows}
            resetKey={search}
            ariaLabel="Wallet transactions"
            empty={<EmptyState compact icon={<IconActivity size={20} />} title="No matching transactions in the index" />}
          />
        </div>
      </div>
    </Card>
  );
}

function WalletView({ address }: { address: string }) {
  const tracked = useTrackedWallet(address);
  const { data, error, refreshing, reload } = useFetch(`account:${address}`, (signal) => api.account(address, { signal }), { refreshMs: REFRESH_MS });
  const name = tracked?.label || data?.identity?.name || null;
  useDocumentTitle(name ?? shortAddr(address));
  const [busy, setBusy] = useState(false);

  const track = async (): Promise<void> => {
    setBusy(true);
    const ok = await updateConfig((c) => trackWallets(c, [{ address, label: data?.identity?.name ?? '', notify: true }]));
    setBusy(false);
    if (ok) toast({ tone: 'success', title: 'Wallet tracked', body: name ?? shortAddr(address) });
  };

  return (
    <div className="page">
      <PageHeader
        eyebrow={
          <span className="cluster">
            Wallet
            {tracked && <Badge variant="tracked">Tracked</Badge>}
          </span>
        }
        title={tracked ? <WalletLabel address={address} label={tracked.label} /> : (name ?? shortAddr(address, 6, 6))}
        subtitle={
          <span className="cluster">
            <span className="mono t-small">{address}</span>
            <CopyButton value={address} label="Copy address" />
            <span className={css.explorerLinks}>
              <a href={explorer.account(address)} target="_blank" rel="noopener noreferrer">
                {EXPLORER_NAME} <IconExternal size={12} />
              </a>
              <a href={secondExplorer.coldkey(address)} target="_blank" rel="noopener noreferrer">
                {SECOND_EXPLORER_NAME} <IconExternal size={12} />
              </a>
            </span>
          </span>
        }
        actions={
          tracked ? (
            <>
              <NotifyToggle wallet={tracked} size="md" />
              <UntrackButton wallet={tracked} asButton />
            </>
          ) : (
            <Button variant="primary" icon={<IconPlus size={14} />} loading={busy} onClick={() => void track()}>
              Track wallet
            </Button>
          )
        }
      />
      {data ? (
        <Overview data={data} refreshing={refreshing} />
      ) : error ? (
        <Card>
          <EmptyState
            icon={<IconWallet size={24} />}
            title="Could not load this wallet"
            action={
              <Button icon={<IconRefresh size={14} />} onClick={reload}>
                Retry
              </Button>
            }
          >
            {error.message}
          </EmptyState>
        </Card>
      ) : (
        // About the height of the overview, so the activity below does not jump when it arrives.
        <Card className={css.overviewLoading}>
          <Loading label="Loading balances and positions…" />
        </Card>
      )}
      {data && error && <p className="t-small t-muted">Refresh failed ({error.message}); showing the last loaded values.</p>}
      <Activity address={address} />
    </div>
  );
}

function InvalidAddress({ text, problem }: { text: string; problem: string }) {
  useDocumentTitle('Invalid address');
  return (
    <div className="page">
      <PageHeader eyebrow="Wallet" title="Not a valid address" />
      <Card>
        <EmptyState
          icon={<IconWallet size={24} />}
          title={problem}
          action={
            <Link href={routes.wallets} className="btn btn-primary">
              Go to Wallets
            </Link>
          }
        >
          <span className="mono t-small">{text || '(empty)'}</span>
        </EmptyState>
      </Card>
    </div>
  );
}

export default function WalletPage() {
  const { address: raw = '' } = useParams<'/wallet/:address'>();
  const param = safeDecode(raw).trim();
  const check = useMemo(() => checkAddress(param), [param]);

  if (!check.ok) return <InvalidAddress text={param} problem={addressProblemText(check.problem)} />;
  if (check.converted) return <Redirect to={routes.wallet(check.address)} replace />;
  return <WalletView key={check.address} address={check.address} />;
}
