/**
 * /subnet/:netuid: one subnet in depth. Header with the live price (the page's
 * hero number), key figures, the price chart with its flow pane beside the
 * market card with the notepad under it, and tabs (kept in ?tab=) for
 * transactions, holders, validators, owner, emissions and slippage. Unknown subnets get a friendly not-found state; root
 * (SN0) is a stake ledger: no market cap, owner, emissions or slippage tabs.
 */
import { useId, useMemo } from 'react';
import type { ReactNode } from 'react';
import { Link, useParams, useSearchParams } from 'wouter';
import type { SubnetDetail, SubnetSummary } from '../../shared/types';
import { ROOT_NETUID } from '../../shared/types';
import { IconGrid } from '../components/icons';
import { UndoBar } from '../components/market/bits';
import { liveView } from '../components/market/metrics';
import { EmissionsPanel } from '../components/subnet/EmissionsPanel';
import { NotePad } from '../components/notes/NotePad';
import { MarketSide } from '../components/subnet/MarketSide';
import { HoldersPanel } from '../components/subnet/HoldersPanel';
import { hasOwner } from '../components/subnet/model';
import { OwnerPanel } from '../components/subnet/OwnerPanel';
import { PriceChart } from '../components/subnet/PriceChart';
import { SlippagePanel } from '../components/subnet/SlippagePanel';
import css from '../components/subnet/Subnet.module.css';
import { SubnetHeader } from '../components/subnet/SubnetHeader';
import { SubnetKpis } from '../components/subnet/SubnetKpis';
import { TransactionsPanel } from '../components/subnet/TransactionsPanel';
import { ValidatorsPanel } from '../components/subnet/ValidatorsPanel';
import { Button, Card, EmptyState, Loading, PageHeader, TabPanel, Tabs } from '../components/ui';
import type { TabItem } from '../components/ui';
import { api, ApiError, errorMessage } from '../lib/api';
import { fmtNum, fmtPrice, subnetLabel } from '../lib/format';
import { useDocumentTitle, useFetch, useSubnet } from '../lib/hooks';
import { routes } from '../lib/links';
import { useLivePrice } from '../lib/store';

type TabId = 'txs' | 'holders' | 'validators' | 'owner' | 'emissions' | 'slippage';

const DETAIL_REFRESH_MS = 60_000;

function parseNetuid(raw: string): number | null {
  if (!/^\d{1,5}$/.test(raw)) return null;
  const n = Number(raw);
  return n <= 65_535 ? n : null;
}

export default function SubnetPage() {
  const params = useParams<'/subnet/:netuid'>();
  const netuid = parseNetuid(params.netuid);
  if (netuid === null) {
    return <NotFound heading="Subnet not found" title={`“${params.netuid}” is not a subnet number`} />;
  }
  return <SubnetView key={netuid} netuid={netuid} />;
}

/** The newer of the store's summary (refreshed every snapshot) and the detail's. */
function newest(a: SubnetSummary | undefined, b: SubnetSummary | undefined): SubnetSummary | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return b.updatedBlock > a.updatedBlock ? b : a;
}

function SubnetView({ netuid }: { netuid: number }) {
  const stored = useSubnet(netuid);
  const detail = useFetch(`subnet:${netuid}`, (signal) => api.subnet(netuid, { signal }), { refreshMs: DETAIL_REFRESH_MS });
  const summary = newest(stored, detail.data?.summary);
  const live = useLivePrice(netuid);
  const notFound = detail.error instanceof ApiError && detail.error.status === 404;

  let title = subnetLabel(netuid, summary?.name);
  if (summary === undefined && notFound) title = 'Subnet not found';
  else if (summary !== undefined && netuid !== ROOT_NETUID) title = `${fmtPrice(live ?? summary.price, { unit: true })} · ${title}`;
  useDocumentTitle(title);

  if (summary === undefined) {
    if (notFound) {
      return (
        <NotFound heading={`SN${netuid}`} title={`SN${netuid} does not exist`}>
          It may have been dissolved, or this number has not been registered yet.
        </NotFound>
      );
    }
    if (detail.error !== null && !detail.loading) {
      return (
        <div className="page">
          <PageHeader eyebrow="Subnet" title={`SN${netuid}`} />
          <EmptyState
            title="Could not load this subnet"
            action={
              <Button variant="primary" onClick={detail.reload}>
                Retry
              </Button>
            }
          >
            {errorMessage(detail.error)}
          </EmptyState>
        </div>
      );
    }
    return (
      <div className="page">
        <PageHeader eyebrow="Subnet" title={`SN${netuid}`} />
        <div className={css.loadingBody}>
          <Loading label="Loading subnet…" />
        </div>
      </div>
    );
  }

  return <SubnetContent summary={summary} live={live} detail={detail.data} detailError={detail.error} retryDetail={detail.reload} />;
}

function SubnetContent({
  summary,
  live,
  detail,
  detailError,
  retryDetail,
}: {
  summary: SubnetSummary;
  live: number | null;
  detail: SubnetDetail | undefined;
  detailError: Error | null;
  retryDetail: () => void;
}) {
  const root = summary.netuid === ROOT_NETUID;
  const view = useMemo(() => liveView(summary, live), [summary, live]);
  const idBase = useId();
  const [params, setParams] = useSearchParams();

  const tabs: TabItem<TabId>[] = [
    { id: 'txs', label: root ? 'Stakes' : 'Transactions' },
    { id: 'holders', label: root ? 'Stakers' : 'Holders' },
    { id: 'validators', label: 'Validators', badge: detail !== undefined && detail.validators.length > 0 ? fmtNum(detail.validators.length) : undefined },
  ];
  if (hasOwner(summary)) tabs.push({ id: 'owner', label: 'Owner' });
  if (!root) tabs.push({ id: 'emissions', label: 'Emissions' }, { id: 'slippage', label: 'Slippage' });
  const tab = tabs.find((t) => t.id === params.get('tab'))?.id ?? 'txs';
  const setTab = (id: TabId): void => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (id === 'txs') next.delete('tab');
        else next.set('tab', id);
        return next;
      },
      { replace: true },
    );
  };

  let panel: ReactNode;
  if (tab === 'holders') panel = <HoldersPanel summary={summary} />;
  else if (tab === 'validators') panel = <ValidatorsPanel summary={summary} detail={detail} detailError={detailError} retry={retryDetail} />;
  else if (tab === 'owner') panel = <OwnerPanel summary={summary} detail={detail} />;
  else if (tab === 'emissions') panel = <EmissionsPanel summary={summary} detail={detail} detailError={detailError} retry={retryDetail} />;
  else if (tab === 'slippage') panel = <SlippagePanel summary={summary} />;
  else panel = <TransactionsPanel summary={summary} />;

  return (
    <div className="page">
      <SubnetHeader summary={summary} view={view} />
      <SubnetKpis summary={summary} view={view} detail={detail} />
      <div className={css.main}>
        <Card className={css.chartCard}>
          <PriceChart summary={summary} />
        </Card>
        <div className={css.sideArea}>
          <MarketSide summary={summary} view={view} />
        </div>
        <div className={css.notesArea}>
          <NotePad netuid={summary.netuid} variant="page" />
        </div>
      </div>
      <section className={css.details} aria-label="Subnet details">
        <Tabs items={tabs} value={tab} onChange={setTab} ariaLabel="Subnet details" idBase={idBase} />
        <TabPanel idBase={idBase} id={tab}>
          {panel}
        </TabPanel>
      </section>
      <UndoBar />
    </div>
  );
}

function NotFound({ heading, title, children }: { heading: string; title: string; children?: ReactNode }) {
  useDocumentTitle('Subnet not found');
  return (
    <div className="page">
      <PageHeader eyebrow="Subnet" title={heading} />
      <EmptyState
        icon={<IconGrid size={24} />}
        title={title}
        action={
          <Link href={routes.explorer} className="btn btn-secondary">
            Browse all subnets
          </Link>
        }
      >
        {children}
      </EmptyState>
    </div>
  );
}
