import { useCallback, useId, useState } from 'react';
import { Link } from 'wouter';
import { GuestNotice } from '../components/account/GuestNotice';
import { AddSubnets } from '../components/market/AddSubnets';
import { UndoBar } from '../components/market/bits';
import { QuickAdd } from '../components/market/QuickAdd';
import css from '../components/market/Watchlist.module.css';
import { WatchlistEditor } from '../components/market/WatchlistEditor';
import { Loading, PageHeader } from '../components/ui';
import { useDocumentTitle } from '../lib/hooks';
import { routes } from '../lib/links';
import { useStore } from '../lib/store';

export default function WatchlistPage() {
  useDocumentTitle('Watchlist');
  const ready = useStore((s) => s.config !== null);
  const [message, setMessage] = useState('');
  // A repeated message gets a trailing space so screen readers announce it again.
  const announce = useCallback((text: string) => setMessage((prev) => (prev === text ? `${text}\u00a0` : text)), []);
  const quickId = useId();

  return (
    <div className="page">
      <PageHeader
        title="Watchlist"
        subtitle="The subnets on your dashboard: add them by number or name, reorder, keep notes and set large-trade thresholds per subnet."
        actions={
          <Link href={routes.dashboard} className="btn btn-secondary">
            Open dashboard
          </Link>
        }
      />
      <GuestNotice />
      {ready ? (
        <>
          <div className={css.top}>
            <AddSubnets onMessage={announce} />
            <section className={css.panel} aria-labelledby={quickId}>
              <h2 id={quickId} className={css.panelTitle}>
                Quick add
              </h2>
              <QuickAdd
                onAdded={(netuid) => announce(`Added SN${netuid} to the watchlist.`)}
                fallback={<p className="t-muted t-small">No suggestions right now. They appear once market data has loaded.</p>}
              />
            </section>
          </div>
          <WatchlistEditor onMessage={announce} />
        </>
      ) : (
        <Loading label="Loading watchlist…" />
      )}
      <div className="sr-only" role="status" aria-live="polite">
        {message}
      </div>
      <UndoBar />
    </div>
  );
}
