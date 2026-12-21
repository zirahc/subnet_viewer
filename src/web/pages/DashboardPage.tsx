import { DashboardKpis } from '../components/market/DashboardKpis';
import css from '../components/market/Dashboard.module.css';
import { UndoBar } from '../components/market/bits';
import { useOwnerActivityLoader } from '../components/market/ownerActivity';
import { OwnerFeed } from '../components/market/OwnerFeed';
import { WatchGrid } from '../components/market/WatchGrid';
import { WhaleTape } from '../components/market/WhaleTape';
import { Loading, PageHeader } from '../components/ui';
import { useDocumentTitle } from '../lib/hooks';
import { useStore } from '../lib/store';

export default function DashboardPage() {
  useDocumentTitle('Dashboard');
  useOwnerActivityLoader();
  const ready = useStore((s) => s.config !== null);
  return (
    <div className="page">
      <PageHeader title="Dashboard" subtitle="Your watched subnets live: prices, flows, owner moves and large trades." />
      <DashboardKpis />
      <div className={css.layout}>
        {ready ? <WatchGrid /> : <Loading label="Loading watchlist…" />}
        <aside className={css.rail} aria-label="Live activity">
          <WhaleTape />
          <OwnerFeed />
        </aside>
      </div>
      <UndoBar />
    </div>
  );
}
