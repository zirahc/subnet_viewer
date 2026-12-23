/**
 * Top bar: brand, primary navigation, command-palette trigger, TAO/USD, the
 * live block pill (best / finalized and connection state), the notes panel
 * button, the alerts bell with its recent-alerts menu (guests get none: the
 * menu invites them to sign in), the 3-state theme toggle, settings and the
 * account control.
 */
import { useEffect, useRef, useState } from 'react';
import type { ComponentType } from 'react';
import { Link, useLocation } from 'wouter';
import { fmtBlock, fmtDuration, fmtNum, fmtPct, fmtUsd } from '../lib/format';
import { alertTitleText } from '../lib/alertText';
import { MOD_LABEL, useConnection, useDismiss, useNow, useOverflowEdges, useRevealActive } from '../lib/hooks';
import { authHref, routes } from '../lib/links';
import { alertHref } from '../lib/notify';
import { loadRecentAlerts, markAlertsRead, selectIsGuest, useStore, useTaoUsd } from '../lib/store';
import { reconnectNow } from '../lib/stream';
import { cycleThemeMode, useThemeMode } from '../lib/theme';
import type { ThemeMode } from '../lib/theme';
import { AccountControl } from './account/AccountMenu';
import { NOTES_PANEL_ID, NOTES_TOGGLE_ID, toggleNotesPanel, useNotesPanel } from './notes/notesPanelState';
import type { IconProps } from './icons';
import {
  IconActivity,
  IconArrowRight,
  IconBell,
  IconGrid,
  IconList,
  IconMonitor,
  IconMoon,
  IconNotes,
  IconSearch,
  IconSliders,
  IconStar,
  IconSun,
  IconUsers,
  IconWallet,
} from './icons';
import { Age, Button, cx, EmptyState, Flash, IconButton, Kbd, Loading, SeverityIcon, Tooltip } from './ui';

interface NavItem {
  href: string;
  label: string;
  icon: ComponentType<IconProps>;
  match: (path: string) => boolean;
}

const NAV: readonly NavItem[] = [
  { href: routes.dashboard, label: 'Dashboard', icon: IconGrid, match: (p) => p === '/' },
  { href: routes.watchlist, label: 'Watchlist', icon: IconStar, match: (p) => p.startsWith('/watchlist') },
  { href: routes.explorer, label: 'Explorer', icon: IconList, match: (p) => p.startsWith('/subnets') || p.startsWith('/subnet/') },
  { href: routes.validators, label: 'Validators', icon: IconUsers, match: (p) => p.startsWith('/validators') },
  { href: routes.feed, label: 'Feed', icon: IconActivity, match: (p) => p.startsWith('/feed') },
  { href: routes.wallets, label: 'Wallets', icon: IconWallet, match: (p) => p.startsWith('/wallet') },
  { href: routes.alerts, label: 'Alerts', icon: IconBell, match: (p) => p.startsWith('/alerts') },
];

export function TopBar({ onOpenPalette }: { onOpenPalette: () => void }) {
  const [path] = useLocation();
  const nav = useRef<HTMLElement>(null);
  // Narrow screens: the nav row scrolls, fades at the side with more pages and keeps the current page in view.
  useOverflowEdges(nav);
  useRevealActive(nav, '[aria-current="page"]', path);
  return (
    <header className="topbar">
      <div className="topbar-row">
        <Link href={routes.dashboard} className="brand" aria-label="Subnet Viewer, go to the dashboard">
          <span className="brand-mark" aria-hidden="true">
            τ
          </span>
          <span className="brand-text">
            <span className="brand-name">Subnet Viewer</span>
            <span className="brand-sub">Bittensor · finney</span>
          </span>
        </Link>
        <nav ref={nav} className="nav" aria-label="Main">
          {NAV.map((item) => {
            const active = item.match(path);
            return (
              <Link key={item.href} href={item.href} className={cx('nav-link', active && 'is-active')} aria-current={active ? 'page' : undefined}>
                <item.icon />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>
        <div className="topbar-tools">
          <button
            type="button"
            className="search-trigger"
            onClick={onOpenPalette}
            aria-label="Search subnets, wallets and pages"
            aria-keyshortcuts="Control+K Meta+K"
          >
            <IconSearch />
            <span className="search-trigger-text">Search subnets, wallets…</span>
            <span className="search-trigger-keys" aria-hidden="true">
              <Kbd>{MOD_LABEL}</Kbd>
              <Kbd>K</Kbd>
            </span>
          </button>
          <TaoPrice />
          <BlockPill />
          <NotesToggle />
          <AlertsBell />
          <span className="topbar-theme">
            <ThemeToggle />
          </span>
          <Tooltip content="Settings" describe={false}>
            <Link href={routes.settings} className={cx('icon-btn', path.startsWith('/settings') && 'is-active')} aria-label="Settings">
              <IconSliders />
            </Link>
          </Tooltip>
          <AccountControl />
        </div>
      </div>
    </header>
  );
}

const USD_SOURCE: Record<'chain' | 'coingecko', string> = { chain: ' (on-chain oracle)', coingecko: ' (CoinGecko)' };

function TaoPrice() {
  const usd = useTaoUsd();
  const source = useStore((s) => s.network?.taoUsdSource ?? null);
  if (usd === null) return null;
  return (
    <div className="tao-price" title={`TAO price in USD${source ? USD_SOURCE[source] : ''}`}>
      <span className="tao-price-label">TAO</span>
      <Flash value={usd}>
        <span className="tao-price-value">{fmtUsd(usd)}</span>
      </Flash>
    </div>
  );
}

type PillState = 'live' | 'connecting' | 'reconnecting' | 'offline' | 'chain-down';

const PILL_LABEL: Record<PillState, string> = {
  live: 'Live',
  connecting: 'Connecting',
  reconnecting: 'Reconnecting',
  offline: 'Offline',
  'chain-down': 'Chain offline',
};

function BlockPill() {
  const [, navigate] = useLocation();
  const { conn, retryAt } = useConnection();
  const best = useStore((s) => s.bestBlock);
  const finalized = useStore((s) => s.finalizedBlock);
  const status = useStore((s) => s.status);
  const now = useNow(1000);
  const state: PillState = conn !== 'live' ? conn : status !== null && !status.chain.connected ? 'chain-down' : 'live';
  const lag = best !== null && finalized !== null ? Math.max(0, best - finalized) : null;
  const retryIn = retryAt !== null ? Math.max(0, retryAt - now) : null;

  const details = (
    <div className="pill-tip">
      <div className="pill-tip-title">{PILL_LABEL[state]}</div>
      {retryIn !== null && conn === 'reconnecting' && <div>Next attempt in {fmtDuration(retryIn)}. Click to retry now.</div>}
      <dl className="pill-tip-grid">
        <dt>Best block</dt>
        <dd>{fmtBlock(best)}</dd>
        <dt>Finalized</dt>
        <dd>
          {fmtBlock(finalized)}
          {lag !== null && ` (−${lag})`}
        </dd>
        {status && (
          <>
            <dt>Indexed to</dt>
            <dd>
              {fmtBlock(status.indexer.lastBlock)}
              {status.indexer.backfilling && ` · backfilling ${fmtNum(status.indexer.backfillRemaining)}`}
            </dd>
            <dt>RPC</dt>
            <dd>{status.chain.connected ? (status.chain.endpoint ?? 'connected') : 'disconnected'}</dd>
            {!status.market.historyReady && (
              <>
                <dt>Price history</dt>
                <dd>{fmtPct(status.market.historyProgress, { decimals: 0 })}</dd>
              </>
            )}
          </>
        )}
      </dl>
    </div>
  );

  const offline = conn !== 'live';
  return (
    <Tooltip content={details} placement="bottom">
      <button
        type="button"
        className="pill"
        data-state={state}
        onClick={() => (offline ? reconnectNow() : navigate(routes.settings))}
        aria-label={`${PILL_LABEL[state]}. Best block ${fmtBlock(best)}, finalized ${fmtBlock(finalized)}. ${
          offline ? 'Reconnect now.' : 'Open server status.'
        }`}
      >
        <span className="pill-dot" key={best ?? 0} aria-hidden="true" />
        <span className="pill-label">{PILL_LABEL[state]}</span>
        <span className="pill-block">{fmtBlock(best)}</span>
        {lag !== null && <span className="pill-fin">fin −{lag}</span>}
      </button>
    </Tooltip>
  );
}

/** Opens and closes the notes panel (also the "n" key). */
function NotesToggle() {
  const open = useNotesPanel().open;
  return (
    <IconButton
      id={NOTES_TOGGLE_ID}
      label="Notes"
      icon={<IconNotes />}
      pressed={open}
      aria-controls={open ? NOTES_PANEL_ID : undefined}
      aria-keyshortcuts="N"
      onClick={toggleNotesPanel}
    />
  );
}

function AlertsBell() {
  const guest = useStore(selectIsGuest);
  const unread = useStore((s) => (selectIsGuest(s) ? 0 : s.unreadAlerts));
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useDismiss(
    wrap,
    () => {
      // Escape from inside the menu: hand focus back to the bell instead of losing it.
      if (wrap.current?.contains(document.activeElement)) button.current?.focus();
      setOpen(false);
    },
    open,
  );
  useEffect(() => {
    if (open) void loadRecentAlerts(true);
  }, [open]);
  const count = unread > 99 ? '99+' : String(unread);
  return (
    <div className="bell" ref={wrap}>
      <IconButton
        ref={button}
        label={unread > 0 ? `Alerts, ${unread} unread` : 'Alerts'}
        icon={<IconBell />}
        badge={
          unread > 0 ? (
            <span className="bell-count" aria-hidden="true">
              {count}
            </span>
          ) : undefined
        }
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((o) => !o)}
      />
      {open && (guest ? <GuestAlertsMenu onClose={() => setOpen(false)} /> : <AlertsMenu onClose={() => setOpen(false)} />)}
    </div>
  );
}

/** Guests get no alerts: alerts run on the server for an account. */
function GuestAlertsMenu({ onClose }: { onClose: () => void }) {
  const [path] = useLocation();
  const signupOpen = useStore((s) => s.account?.signupOpen ?? false);
  return (
    <div className="menu bell-menu" role="dialog" aria-label="Alerts">
      <div className="menu-head">
        <span className="menu-title">Alerts</span>
      </div>
      <EmptyState compact title="Sign in to get alerts">
        Alerts run on the server for your account: in the app, on Telegram or on Discord.
      </EmptyState>
      <div className="menu-foot cluster">
        <Link href={authHref('signin', path)} className="menu-link" onClick={onClose}>
          Sign in
          <IconArrowRight size={14} />
        </Link>
        {signupOpen && (
          <Link href={authHref('signup', path)} className="menu-link" onClick={onClose}>
            Create an account
          </Link>
        )}
      </div>
    </div>
  );
}

function AlertsMenu({ onClose }: { onClose: () => void }) {
  const alerts = useStore((s) => s.alerts);
  const seed = useStore((s) => s.alertsSeed);
  const unread = useStore((s) => s.unreadAlerts);
  const recent = alerts.slice(0, 8);
  return (
    <div className="menu bell-menu" role="dialog" aria-label="Recent alerts">
      <div className="menu-head">
        <span className="menu-title">Alerts</span>
        {unread > 0 && (
          <Button size="sm" variant="ghost" onClick={() => void markAlertsRead('all')}>
            Mark all read
          </Button>
        )}
      </div>
      {recent.length === 0 ? (
        seed === 'loading' || seed === 'idle' ? (
          <Loading label="Loading alerts…" />
        ) : (
          <EmptyState compact title={seed === 'error' ? 'Could not load alerts' : 'No alerts yet'}>
            Alert rules live on the Alerts page.
          </EmptyState>
        )
      ) : (
        <ul className="menu-list">
          {recent.map((a) => (
            <li key={a.id}>
              <Link href={alertHref(a)} className={cx('alert-item', !a.read && 'is-unread')} onClick={onClose}>
                <SeverityIcon severity={a.severity} />
                <span className="alert-item-text">
                  <span className="alert-item-title">{alertTitleText(a.title)}</span>
                  <span className="alert-item-meta">
                    <Age ts={a.ts} suffix />
                    {!a.read && <span className="sr-only">, unread</span>}
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <div className="menu-foot">
        <Link href={routes.alerts} className="menu-link" onClick={onClose}>
          View all alerts
          <IconArrowRight size={14} />
        </Link>
      </div>
    </div>
  );
}

const THEME_NAMES: Record<ThemeMode, string> = { system: 'System', light: 'Light', dark: 'Dark' };
const THEME_NEXT: Record<ThemeMode, ThemeMode> = { system: 'light', light: 'dark', dark: 'system' };
const THEME_ICON: Record<ThemeMode, ComponentType<IconProps>> = { system: IconMonitor, light: IconSun, dark: IconMoon };

function ThemeToggle() {
  const mode = useThemeMode();
  const Icon = THEME_ICON[mode];
  return (
    <IconButton
      label={`Theme: ${THEME_NAMES[mode]} (switch to ${THEME_NAMES[THEME_NEXT[mode]]})`}
      icon={<Icon />}
      onClick={() => cycleThemeMode()}
    />
  );
}
