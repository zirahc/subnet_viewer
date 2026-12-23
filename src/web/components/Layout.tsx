/**
 * App shell: skip link, top bar, ticker, connection and warm-up banners, the
 * offer to bring a guest's browser setup into the account after a sign-in,
 * the routed page inside an error boundary, the notes panel, toasts, the
 * command palette and the document title ("(3) SN64 · Subnet Viewer").
 */
import { Component, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { Link, useLocation } from 'wouter';
import { acceptMergeOffer, dismissMergeOffer, mergeOfferText, useMergeOffer } from '../lib/auth';
import { fmtDuration, fmtNum, fmtPct } from '../lib/format';
import { useConnection, useNow, usePageTitle } from '../lib/hooks';
import { routes } from '../lib/links';
import type { ToastTone } from '../lib/notify';
import { selectUser, useStore } from '../lib/store';
import { reconnectNow } from '../lib/stream';
import { CommandPalette, openCommandPalette } from './CommandPalette';
import { IconX } from './icons';
import { NotesPanel } from './notes/NotesPanel';
import { useNotesPanel } from './notes/notesPanelState';
import { TickerTape } from './TickerTape';
import { Toasts } from './Toasts';
import { TopBar } from './TopBar';
import { Button, IconButton, SeverityIcon } from './ui';

const APP_NAME = 'Subnet Viewer';
/** Reconnects shorter than this stay quiet (the block pill already shows them). */
const RECONNECT_BANNER_AFTER_MS = 8000;

export function Layout({ children }: { children: ReactNode }) {
  const [path] = useLocation();
  const main = useRef<HTMLElement>(null);
  const head = useRef<HTMLDivElement>(null);
  const shownPath = useRef(path);
  useAppHeadHeight(head);
  const notesOpen = useNotesPanel().open;

  useEffect(() => {
    if (path === shownPath.current) return;
    shownPath.current = path;
    window.scrollTo(0, 0);
    // Put keyboard and screen-reader users at the start of the new page.
    main.current?.focus({ preventScroll: true });
  }, [path]);

  return (
    <div className={notesOpen ? 'app has-notes-panel' : 'app'}>
      <a
        href="#main"
        className="skip-link"
        onClick={(e) => {
          e.preventDefault();
          main.current?.focus();
        }}
      >
        Skip to content
      </a>
      <div ref={head} className="app-head">
        <TopBar onOpenPalette={() => openCommandPalette()} />
        <TickerTape />
      </div>
      {/* Banners and page: they make room for the notes panel on wide screens (base.css). */}
      <div className="app-body">
        <StatusBanner />
        <MergeBanner />
        <main id="main" ref={main} className="main" tabIndex={-1}>
          <ErrorBoundary resetKey={path}>{children}</ErrorBoundary>
        </main>
      </div>
      <NotesPanel />
      <Toasts />
      <CommandPalette />
      <TitleSync />
    </div>
  );
}

/**
 * Publishes the app header's height as --app-head-measured on <html>: base.css
 * turns it into --app-head-h, the offset of everything sticky under the header
 * (it changes when the ticker row appears, wraps or is turned off).
 */
function useAppHeadHeight(ref: RefObject<HTMLDivElement | null>): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const root = document.documentElement;
    const publish = (): void => root.style.setProperty('--app-head-measured', `${Math.round(el.getBoundingClientRect().height)}px`);
    publish();
    const ro = new ResizeObserver(publish);
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty('--app-head-measured');
    };
  }, [ref]);
}

function TitleSync() {
  const page = usePageTitle();
  const unread = useStore((s) => s.unreadAlerts);
  useEffect(() => {
    const base = page ? `${page} · ${APP_NAME}` : APP_NAME;
    document.title = unread > 0 ? `(${unread > 99 ? '99+' : unread}) ${base}` : base;
  }, [page, unread]);
  return null;
}

// ---------------------------------------------------------------------------
// Banners
// ---------------------------------------------------------------------------

/** Connection problems are announced (alert / status); informational notices are not. */
const BANNER_ROLE: Partial<Record<ToastTone, 'alert' | 'status'>> = { critical: 'alert', error: 'alert', warning: 'status' };

function Banner({
  tone,
  children,
  actions,
  role = BANNER_ROLE[tone],
}: {
  tone: ToastTone;
  children: ReactNode;
  actions?: ReactNode;
  role?: 'alert' | 'status';
}) {
  return (
    <div className={`banner banner-${tone}`} role={role}>
      <SeverityIcon severity={tone} />
      <div className="banner-text">{children}</div>
      {actions && <div className="banner-actions">{actions}</div>}
    </div>
  );
}

/** The single most important connection or warm-up notice, if any. */
function StatusBanner() {
  const { conn, connSince, retryAt, boot, bootError } = useConnection();
  const status = useStore((s) => s.status);
  const [warmupHidden, setWarmupHidden] = useState(false);
  const now = useNow(1000);

  if (boot === 'error' && bootError) {
    return (
      <Banner
        tone="critical"
        actions={
          <Button size="sm" onClick={reconnectNow}>
            Retry now
          </Button>
        }
      >
        <strong>Could not load data.</strong> {bootError}
        {retryAt !== null && retryAt > now && <span aria-hidden="true"> Retrying in {fmtDuration(retryAt - now)}.</span>}
      </Banner>
    );
  }
  if (conn === 'offline') {
    return (
      <Banner tone="warning">
        <strong>You are offline.</strong> Prices and transactions resume when the connection is back.
      </Banner>
    );
  }
  if (conn === 'reconnecting' && now - connSince > RECONNECT_BANNER_AFTER_MS) {
    return (
      <Banner
        tone="warning"
        actions={
          <Button size="sm" onClick={reconnectNow}>
            Retry now
          </Button>
        }
      >
        <strong>Live updates paused.</strong> Reconnecting to the server
        {/* The countdown ticks every second: keep it out of the live region's announcements. */}
        <span aria-hidden="true">{retryAt !== null && retryAt > now ? ` in ${fmtDuration(retryAt - now)}.` : '…'}</span>
      </Banner>
    );
  }
  if (conn === 'live' && status !== null && !status.chain.connected) {
    return (
      <Banner tone="warning">
        <strong>The server lost its chain connection.</strong> Prices and transactions may be stale until it reconnects.
      </Banner>
    );
  }
  const backfilling = status?.indexer.backfilling === true;
  const historyPending = status !== null && !status.market.historyReady;
  if (!warmupHidden && (backfilling || historyPending)) {
    return (
      <Banner
        tone="info"
        actions={<IconButton size="sm" label="Hide this notice" icon={<IconX size={14} />} onClick={() => setWarmupHidden(true)} />}
      >
        <strong>Warming up.</strong>
        {backfilling && status && <> Indexing recent blocks, {fmtNum(status.indexer.backfillRemaining)} to go.</>}
        {historyPending && status && <> Building price history ({fmtPct(status.market.historyProgress, { decimals: 0 })}); charts and changes fill in as it completes.</>}
      </Banner>
    );
  }
  return null;
}

/** After a sign-in: offers the subnets and wallets this browser has as a guest that the account lacks. */
function MergeBanner() {
  const offer = useMergeOffer();
  const user = useStore(selectUser);
  const [busy, setBusy] = useState(false);
  if (offer === null || user === null || offer.userId !== user.id) return null;
  const accept = async (): Promise<void> => {
    setBusy(true);
    try {
      await acceptMergeOffer();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Banner
      tone="info"
      role="status"
      actions={
        <>
          <Button size="sm" variant="primary" loading={busy} onClick={() => void accept()}>
            Add to account
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={dismissMergeOffer}>
            Not now
          </Button>
        </>
      }
    >
      {mergeOfferText(offer.extras)}
    </Banner>
  );
}

// ---------------------------------------------------------------------------
// Error boundary
// ---------------------------------------------------------------------------

interface BoundaryProps {
  /** A change (the route) clears the error. */
  resetKey: string;
  children: ReactNode;
}

interface BoundaryState {
  error: Error | null;
  key: string;
}

class ErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { error: null, key: this.props.resetKey };

  static getDerivedStateFromError(error: unknown): Partial<BoundaryState> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  static getDerivedStateFromProps(props: BoundaryProps, state: BoundaryState): Partial<BoundaryState> | null {
    return props.resetKey === state.key ? null : { key: props.resetKey, error: null };
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return <PageError error={error} onRetry={() => this.setState({ error: null })} />;
  }
}

const CHUNK_ERROR = /dynamically imported module|Importing a module script failed|Unable to preload/i;

function PageError({ error, onRetry }: { error: Error; onRetry: () => void }) {
  const stale = CHUNK_ERROR.test(error.message);
  return (
    <div className="page">
      <div className="page-error" role="alert">
        <SeverityIcon severity="error" size={20} />
        <h1 className="page-title">{stale ? 'A newer version is available' : 'This page failed to render'}</h1>
        <p className="t-muted">
          {stale ? 'The app was updated since this tab was opened. Reload to get the latest version.' : error.message || 'Unexpected error.'}
        </p>
        <div className="cluster">
          {stale ? (
            <Button variant="primary" onClick={() => window.location.reload()}>
              Reload
            </Button>
          ) : (
            <>
              <Button variant="primary" onClick={onRetry}>
                Try again
              </Button>
              <Button onClick={() => window.location.reload()}>Reload page</Button>
            </>
          )}
          <Link href={routes.dashboard} className="btn btn-ghost">
            Go to the dashboard
          </Link>
        </div>
      </div>
    </div>
  );
}
