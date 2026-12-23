/**
 * Command palette (Ctrl/⌘+K or "/"): jump to a subnet by number, name or
 * symbol, open any SS58 address, reach tracked wallets and pages, and run quick
 * actions (watchlist, wallet tracking, notes panel, theme, currency, ticker, density).
 * Anything can open it, prefilled, with openCommandPalette(query).
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ComponentType, KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from 'react';
import { useLocation } from 'wouter';
import type { SubnetSummary, TrackedWallet, WatchItem } from '../../shared/types';
import { ROOT_NETUID } from '../../shared/types';
import { fmtPrice, looksLikeSs58, parseNetuidList, shortAddr } from '../lib/format';
import { useHotkey, useOwnerIndex, useSubnets, useTrackedWallets, useWatchlist } from '../lib/hooks';
import { routes } from '../lib/links';
import { toast } from '../lib/notify';
import { setPrefs, usePrefs } from '../lib/prefs';
import type { Prefs } from '../lib/prefs';
import { addToWatchlist, markAlertsRead, removeFromWatchlist, updateConfig, useStore } from '../lib/store';
import { setThemeMode, useThemeMode } from '../lib/theme';
import type { ThemeMode } from '../lib/theme';
import type { IconProps } from './icons';
import { openNotesPanel, setNotesPanel, useNotesPanel } from './notes/notesPanelState';
import {
  IconActivity,
  IconBell,
  IconCheck,
  IconEye,
  IconGlobe,
  IconGrid,
  IconList,
  IconMonitor,
  IconMoon,
  IconNotes,
  IconPlus,
  IconSearch,
  IconSliders,
  IconStar,
  IconSun,
  IconTrash,
  IconUsers,
  IconWallet,
} from './icons';
import { cx, Delta, Dialog, Kbd } from './ui';

const OPEN_EVENT = 'sv:command-palette';

/** Opens the palette, optionally prefilled with a query. */
export function openCommandPalette(query = ''): void {
  window.dispatchEvent(new CustomEvent<string>(OPEN_EVENT, { detail: query }));
}

/** Mounted once by the layout. */
export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onOpen = (e: Event): void => {
      setQuery(e instanceof CustomEvent && typeof e.detail === 'string' ? e.detail : '');
      setOpen(true);
    };
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_EVENT, onOpen);
  }, []);

  useHotkey(
    'mod+k',
    (e) => {
      e.preventDefault();
      if (!open) setQuery('');
      setOpen(!open);
    },
    { allowInInputs: true },
  );
  useHotkey(
    '/',
    (e) => {
      e.preventDefault();
      setQuery('');
      setOpen(true);
    },
    { enabled: !open },
  );

  return (
    <Dialog open={open} onClose={() => setOpen(false)} placement="top" ariaLabel="Command palette" initialFocus={input} className="palette">
      <PaletteBody query={query} onQuery={setQuery} onDone={() => setOpen(false)} inputRef={input} />
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

interface Command {
  /** Stable within its group (React key). */
  id: string;
  icon: ReactNode;
  label: ReactNode;
  detail?: ReactNode;
  meta?: ReactNode;
  run: () => void;
}

interface CommandGroup {
  id: string;
  label: string;
  items: Command[];
}

interface PaletteData {
  query: string;
  subnets: readonly SubnetSummary[];
  watchlist: readonly WatchItem[];
  wallets: readonly TrackedWallet[];
  owners: ReadonlyMap<string, readonly number[]>;
  prefs: Prefs;
  theme: ThemeMode;
  unread: number;
  notesOpen: boolean;
  navigate: (to: string) => void;
}

/** How well `text` matches the lowercase query: exact > prefix > word start > substring. */
function textScore(text: string, q: string): number {
  if (!q || !text) return 0;
  const t = text.toLowerCase();
  if (t === q) return 100;
  if (t.startsWith(q)) return 80;
  const i = t.indexOf(q);
  if (i < 0) return 0;
  return /[\s\-_./·]/.test(t.charAt(i - 1)) ? 60 : 40;
}

function keywordScore(label: string, keywords: string, q: string): number {
  if (!q) return 1;
  const words = keywords.split(' ');
  return Math.max(textScore(label, q), words.some((w) => w.startsWith(q)) ? 30 : 0);
}

const SINGLE_NETUID = /^(?:sn\s*)?(\d{1,5})$/i;
const NETUID_TOKEN = /^(?:sn)?\d{1,5}(?:-(?:sn)?\d{1,5})?$/i;

/** Netuids of a query made only of netuids and ranges ("4", "sn4", "1, 4, 8-12"); [] otherwise. */
function queryNetuids(q: string): number[] {
  const tokens = q
    .replace(/\bsn\s+(?=\d)/gi, 'sn')
    .split(/[\s,;]+/)
    .filter(Boolean);
  if (tokens.length === 0 || !tokens.every((t) => NETUID_TOKEN.test(t))) return [];
  return parseNetuidList(tokens.join(','));
}

function rankSubnets(subnets: readonly SubnetSummary[], q: string, limit: number): SubnetSummary[] {
  const digits = SINGLE_NETUID.exec(q)?.[1] ?? null;
  const exact = digits === null ? null : String(Number(digits));
  const scored: Array<{ s: SubnetSummary; score: number }> = [];
  for (const s of subnets) {
    const id = String(s.netuid);
    let score = 0;
    if (exact !== null && digits !== null) {
      if (id === exact) score = 200;
      else if (id.startsWith(digits)) score = 120 - id.length;
    }
    score = Math.max(score, textScore(s.name, q), textScore(s.symbol, q) - 5, textScore(s.identity?.subnetName ?? '', q) - 10);
    if (score > 0) scored.push({ s, score });
  }
  scored.sort((a, b) => b.score - a.score || a.s.netuid - b.s.netuid);
  return scored.slice(0, limit).map((x) => x.s);
}

function SymbolIcon({ symbol }: { symbol: string }) {
  return (
    <span className="palette-sym" aria-hidden="true">
      {symbol}
    </span>
  );
}

function subnetCommand(s: SubnetSummary, d: PaletteData): Command {
  const root = s.netuid === ROOT_NETUID;
  return {
    id: `sn-${s.netuid}`,
    icon: <SymbolIcon symbol={s.symbol.trim() || (root ? 'τ' : 'α')} />,
    label: (
      <>
        <span className="palette-strong">SN{s.netuid}</span> {s.name.trim() || (root ? 'root' : '')}
      </>
    ),
    meta: root ? undefined : (
      <>
        <span className="palette-price">{fmtPrice(s.price)}</span>
        <Delta value={s.windows['24h'].priceChange} />
      </>
    ),
    run: () => d.navigate(routes.subnet(s.netuid)),
  };
}

function listNetuids(netuids: readonly number[]): string {
  return netuids.length <= 4 ? netuids.map((n) => `SN${n}`).join(', ') : `${netuids.length} subnets`;
}

function watchlistCommands(netuids: readonly number[], d: PaletteData): Command[] {
  const watched = new Set(d.watchlist.map((w) => w.netuid));
  const known = d.subnets.length > 0 ? new Set(d.subnets.map((s) => s.netuid)) : null;
  const add = netuids.filter((n) => !watched.has(n) && (known === null || known.has(n)));
  const out: Command[] = [];
  if (add.length > 0) {
    const what = listNetuids(add);
    out.push({
      id: 'watch-add',
      icon: <IconPlus />,
      label: `Add ${what} to the watchlist`,
      run: () => {
        void addToWatchlist(add).then((ok) => {
          if (ok) toast({ tone: 'success', title: `Added ${what} to the watchlist`, href: routes.watchlist });
        });
      },
    });
  }
  const only = netuids.length === 1 ? netuids[0] : undefined;
  if (only !== undefined && watched.has(only)) {
    out.push({
      id: 'watch-remove',
      icon: <IconTrash />,
      label: `Remove SN${only} from the watchlist`,
      run: () => {
        void removeFromWatchlist(only).then((ok) => {
          if (ok) toast({ tone: 'success', title: `Removed SN${only} from the watchlist` });
        });
      },
    });
  }
  return out;
}

function trackWallet(address: string): void {
  void updateConfig((c) =>
    c.wallets.some((w) => w.address === address) ? c : { ...c, wallets: [...c.wallets, { address, label: '', notify: true }] },
  ).then((ok) => {
    if (ok) toast({ tone: 'success', title: `Tracking ${shortAddr(address)}`, body: 'Add a label on the Wallets page.', href: routes.wallets });
  });
}

function addressCommands(address: string, d: PaletteData): Command[] {
  const tracked = d.wallets.find((w) => w.address === address);
  const owned = d.owners.get(address);
  const notes = [tracked && (tracked.label || 'Tracked'), owned && `Owner of ${listNetuids(owned)}`].filter(Boolean).join(' · ');
  const out: Command[] = [
    {
      id: 'wallet-open',
      icon: <IconWallet />,
      label: (
        <>
          Open wallet <span className="mono">{shortAddr(address, 6, 6)}</span>
        </>
      ),
      detail: notes || undefined,
      run: () => d.navigate(routes.wallet(address)),
    },
  ];
  if (!tracked) {
    out.push({ id: 'wallet-track', icon: <IconEye />, label: 'Track this wallet', detail: 'Alerts on its activity', run: () => trackWallet(address) });
  }
  return out;
}

function trackedWalletCommands(q: string, d: PaletteData): Command[] {
  if (!q) return [];
  return d.wallets
    .map((w) => ({ w, score: Math.max(textScore(w.label, q), w.address.toLowerCase().startsWith(q) ? 70 : 0) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map(({ w }) => ({
      id: `w-${w.address}`,
      icon: <IconEye />,
      label: w.label || shortAddr(w.address),
      detail: <span className="mono">{shortAddr(w.address, 6, 6)}</span>,
      run: () => d.navigate(routes.wallet(w.address)),
    }));
}

interface PageDef {
  id: string;
  label: string;
  href: string;
  icon: ComponentType<IconProps>;
  keywords: string;
}

const PAGES: readonly PageDef[] = [
  { id: 'dashboard', label: 'Dashboard', href: routes.dashboard, icon: IconGrid, keywords: 'home overview market cap' },
  { id: 'watchlist', label: 'Watchlist', href: routes.watchlist, icon: IconStar, keywords: 'favorites favourites tracked subnets' },
  { id: 'explorer', label: 'Subnet explorer', href: routes.explorer, icon: IconList, keywords: 'all subnets table screener compare' },
  { id: 'validators', label: 'Validators', href: routes.validators, icon: IconUsers, keywords: 'validator hotkeys permits delegates stake take new' },
  { id: 'feed', label: 'Live feed', href: routes.feed, icon: IconActivity, keywords: 'transactions trades whales large buys sells' },
  { id: 'wallets', label: 'Wallets', href: routes.wallets, icon: IconWallet, keywords: 'coldkeys tracked owners accounts' },
  { id: 'alerts', label: 'Alerts', href: routes.alerts, icon: IconBell, keywords: 'notifications rules telegram discord' },
  { id: 'settings', label: 'Settings', href: routes.settings, icon: IconSliders, keywords: 'preferences status server sound' },
];

const THEME_ITEMS: ReadonlyArray<{ mode: ThemeMode; label: string; icon: ComponentType<IconProps> }> = [
  { mode: 'system', label: 'Theme: match the system', icon: IconMonitor },
  { mode: 'light', label: 'Theme: light', icon: IconSun },
  { mode: 'dark', label: 'Theme: dark', icon: IconMoon },
];

function preferenceCommands(q: string, d: PaletteData): Command[] {
  const defs: Array<{ id: string; label: string; keywords: string; icon: ReactNode; meta?: ReactNode; run: () => void }> = [
    {
      id: 'notes',
      label: d.notesOpen ? 'Close the notes panel' : 'Open notes',
      keywords: 'notes notepad memo write scratchpad general panel',
      icon: <IconNotes />,
      meta: <Kbd>N</Kbd>,
      // After the palette has closed: a modal dialog keeps focus from reaching the panel while it is open.
      run: () => (d.notesOpen ? setNotesPanel({ open: false }) : void window.setTimeout(() => openNotesPanel(), 0)),
    },
    ...THEME_ITEMS.map((t) => ({
      id: `theme-${t.mode}`,
      label: t.label,
      keywords: 'theme appearance mode color colour dark light system',
      icon: <t.icon />,
      meta: d.theme === t.mode ? <IconCheck title="Current" /> : undefined,
      run: () => setThemeMode(t.mode),
    })),
    {
      id: 'currency',
      label: d.prefs.currency === 'tao' ? 'Show values in USD' : 'Show values in TAO',
      keywords: 'currency usd tao dollar values',
      icon: <IconGlobe />,
      run: () => setPrefs({ currency: d.prefs.currency === 'tao' ? 'usd' : 'tao' }),
    },
    {
      id: 'ticker',
      label: d.prefs.ticker ? 'Hide the ticker' : 'Show the ticker',
      keywords: 'ticker tape marquee watchlist prices',
      icon: <IconActivity />,
      run: () => setPrefs({ ticker: !d.prefs.ticker }),
    },
    {
      id: 'density',
      label: d.prefs.density === 'compact' ? 'Comfortable density' : 'Compact density',
      keywords: 'density compact comfortable spacing rows layout',
      icon: <IconList />,
      run: () => setPrefs({ density: d.prefs.density === 'compact' ? 'comfortable' : 'compact' }),
    },
  ];
  if (d.unread > 0) {
    defs.push({
      id: 'alerts-read',
      label: 'Mark all alerts read',
      keywords: 'alerts notifications read clear unread',
      icon: <IconBell />,
      meta: `${d.unread} unread`,
      run: () => void markAlertsRead('all'),
    });
  }
  return defs
    .filter((x) => keywordScore(x.label, x.keywords, q) > 0)
    .map((x) => ({ id: x.id, label: x.label, icon: x.icon, meta: x.meta, run: x.run }));
}

function buildGroups(d: PaletteData): CommandGroup[] {
  const raw = d.query.trim();
  const q = raw.toLowerCase();
  const groups: CommandGroup[] = [];
  const push = (id: string, label: string, items: Command[]): void => {
    if (items.length > 0) groups.push({ id, label, items });
  };

  if (looksLikeSs58(raw)) push('address', 'Wallet', addressCommands(raw, d));

  if (!q) {
    const bySubnet = new Map(d.subnets.map((s) => [s.netuid, s]));
    const watched = d.watchlist.flatMap((w) => bySubnet.get(w.netuid) ?? []).slice(0, 8);
    if (watched.length > 0) {
      push('subnets', 'Watchlist', watched.map((s) => subnetCommand(s, d)));
    } else {
      const top = [...d.subnets].filter((s) => s.marketCap !== null).sort((a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0));
      push('subnets', 'Top by market cap', top.slice(0, 5).map((s) => subnetCommand(s, d)));
    }
  } else if (!looksLikeSs58(raw)) {
    push('subnets', 'Subnets', rankSubnets(d.subnets, q, 8).map((s) => subnetCommand(s, d)));
    const netuids = queryNetuids(q);
    if (netuids.length > 0) push('watch', 'Watchlist', watchlistCommands(netuids, d));
    push('wallets', 'Tracked wallets', trackedWalletCommands(q, d));
  }

  const pages = PAGES.filter((p) => keywordScore(p.label, p.keywords, q) > 0).map((p) => ({
    id: p.id,
    icon: <p.icon />,
    label: p.label,
    run: () => d.navigate(p.href),
  }));
  push('pages', 'Pages', pages);
  push('prefs', 'Preferences', preferenceCommands(q, d));
  return groups;
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

function PaletteBody({
  query,
  onQuery,
  onDone,
  inputRef,
}: {
  query: string;
  onQuery: (q: string) => void;
  onDone: () => void;
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const [, navigate] = useLocation();
  const subnets = useSubnets();
  const watchlist = useWatchlist();
  const wallets = useTrackedWallets();
  const owners = useOwnerIndex();
  const prefs = usePrefs();
  const theme = useThemeMode();
  const unread = useStore((s) => s.unreadAlerts);
  const notesOpen = useNotesPanel().open;
  const baseId = useId();
  const listRef = useRef<HTMLDivElement>(null);

  const groups = useMemo(
    () => buildGroups({ query, subnets, watchlist, wallets, owners, prefs, theme, unread, notesOpen, navigate }),
    [query, subnets, watchlist, wallets, owners, prefs, theme, unread, notesOpen, navigate],
  );
  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups]);

  const [active, setActive] = useState(0);
  const [activeQuery, setActiveQuery] = useState(query);
  if (activeQuery !== query) {
    setActiveQuery(query);
    setActive(0);
  }
  const current = flat.length === 0 ? -1 : Math.min(active, flat.length - 1);
  const optionId = (i: number): string => `${baseId}-opt-${i}`;

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [current, flat]);

  const run = (cmd: Command): void => {
    onDone();
    cmd.run();
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (e.nativeEvent.isComposing || flat.length === 0) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive((current + step + flat.length) % flat.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const hit = flat[current];
      if (hit) run(hit);
    }
  };

  let index = 0;
  return (
    <div className="palette-body">
      <div className="palette-input">
        <IconSearch size={18} />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-label="Search subnets, wallets, pages and actions"
          aria-expanded={flat.length > 0}
          aria-controls={`${baseId}-list`}
          aria-autocomplete="list"
          aria-activedescendant={current >= 0 ? optionId(current) : undefined}
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          placeholder="Subnet number or name, SS58 address, page…"
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          onKeyDown={onKeyDown}
        />
      </div>
      <div ref={listRef} id={`${baseId}-list`} role="listbox" aria-label="Results" className="palette-list">
        {groups.map((g) => (
          <div key={g.id} role="group" aria-labelledby={`${baseId}-g-${g.id}`} className="palette-group">
            <div id={`${baseId}-g-${g.id}`} className="palette-group-label" role="presentation">
              {g.label}
            </div>
            {g.items.map((item) => {
              const i = index++;
              return (
                <div
                  key={item.id}
                  id={optionId(i)}
                  role="option"
                  aria-selected={i === current}
                  className={cx('palette-item', i === current && 'is-active')}
                  onPointerMove={() => {
                    if (i !== current) setActive(i);
                  }}
                  onClick={() => run(item)}
                >
                  <span className="palette-icon">{item.icon}</span>
                  <span className="palette-text">
                    <span className="palette-label">{item.label}</span>
                    {item.detail && <span className="palette-detail">{item.detail}</span>}
                  </span>
                  {item.meta && <span className="palette-meta">{item.meta}</span>}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      {flat.length === 0 && (
        <div className="palette-empty" role="status">
          <p className="palette-empty-title">No matches for “{query.trim()}”</p>
          <p>Try a subnet number (64, sn4, 1-8), a name or symbol, or paste an SS58 address.</p>
        </div>
      )}
      <footer className="palette-foot" aria-hidden="true">
        <span>
          <Kbd>↑</Kbd>
          <Kbd>↓</Kbd> move
        </span>
        <span>
          <Kbd>Enter</Kbd> open
        </span>
        <span>
          <Kbd>Esc</Kbd> close
        </span>
      </footer>
    </div>
  );
}
