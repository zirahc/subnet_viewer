# Web app (src/web)

React 19 + wouter SPA built by Vite (`root` = `src/web`). It talks to the server only
through `src/shared/types.ts` (the API contract). This file is the map for whoever
builds the pages.

```
main.tsx          boot: theme, prefs, notifications, live stream, <App/>
App.tsx           routes (pages are lazy chunks, prefetched when idle) + 404
components/       shared UI (below)
lib/              state, data, formatting, theming (below)
pages/            one default-exported component per route
styles/           tokens.css (colors, never edit ad hoc) + base.css (all component styles)
public/           favicon
```

Checks: `npx tsc -p tsconfig.json`, `npx vitest run src/web` (node environment, so test
pure functions), and build into a temp dir with `npx vite build --outDir <tmp> --emptyOutDir`.

## Data flow

`main.tsx` calls `startLive()` (lib/stream.ts): it opens `EventSource('/api/stream')` and
`GET /api/bootstrap` together, applies every message to the store, reconnects with
backoff (1 s to 30 s, a 30 s silence watchdog, online/visibility triggers), and on
reconnect re-bootstraps and resyncs the transaction rings. `'snapshot'` messages
refetch `/api/subnets` (debounced). New alerts go to `notifyAlert()` (toast, beep,
desktop notification, per prefs).

Pages never open their own stream. Read the store; fetch extra data with `useFetch`.

## Store (lib/store.ts)

One external store, read with selector hooks (re-render only when the selected value
changes):

```ts
const best = useStore((s) => s.bestBlock);
const conn = useStore((s) => ({ a: s.conn, b: s.retryAt }), shallowEqual); // object selectors need shallowEqual
```

`AppState`: `boot`/`bootError`, `conn` (`connecting | live | reconnecting | offline`),
`connSince`, `retryAt`, `status`, `network`, `config`, `configSaving`,
`subnets` (Map by netuid, netuid order), `live` (tick prices), `taoUsd`, `bestBlock`,
`finalizedBlock`, `txByNetuid` (ring of 200 per subnet), `txGlobal` (ring of 1,000),
`alerts`, `unreadAlerts`, `serverOffsetMs`.

Actions:

| Function | Does |
|---|---|
| `updateConfig(c => next)` | optimistic config edit + `PUT /api/config`; rolls back and toasts on failure; resolves `true` when saved |
| `addToWatchlist(netuids)`, `removeFromWatchlist(netuid)` | watchlist edits through `updateConfig` |
| `loadRecentAlerts(force?)`, `markAlertsRead(ids \| 'all')`, `clearAlerts()` | alerts (toast on error) |
| `ensureSubnetTxs(netuid, force?)`, `ensureGlobalTxs(force?)` | seed tx rings from `/api/txs` (hooks call these for you) |
| `refreshSubnets()` | refetch summaries now |

Transactions are newest first. Rows with `final: false` are pending (fast feed); the
final rows of the same block replace them.

## Hooks (lib/hooks.ts, lib/store.ts)

| Hook | Returns |
|---|---|
| `useSubnet(netuid)`, `useSubnets()` | `SubnetSummary` / all, netuid order |
| `useLivePrice(netuid)` | latest tick price (falls back to the summary) |
| `useTaoUsd()`, `useMoney()` | USD per TAO; a formatter honoring the TAO/USD pref |
| `useWatchlist()`, `useIsWatched(n)`, `useTrackedWallets()`, `useTrackedWallet(addr)` | config slices |
| `useOwnerIndex()` | owner coldkey → netuids it owns (root excluded) |
| `useConnection()` | `{ conn, connSince, retryAt, boot, bootError }` |
| `useSubnetTxs(netuid)`, `useGlobalTxs()` | `{ txs, state, reload }`, history + live merged |
| `useTxContext()` | whale / large thresholds, wallet labels, owner lookup, symbols (used by `TxList`) |
| `useFetch(key, signal => promise, { refreshMs })` | `{ data, error, loading, refreshing, reload }`; keeps the previous data while refetching (render it dimmed), aborts stale requests, polls while visible |
| `useNow(ms)`, `useChainNow(ms)` | shared clock; chain-corrected clock for ages |
| `useChangeFlash(value)` | direction of the last change (for custom flashes; `<Flash>` wraps it) |
| `useDebouncedValue`, `useLocalStorage(key, initial, parse?)`, `useHotkey('mod+k', fn)`, `useMediaQuery`, `useReducedMotion`, `useElementSize`, `useDismiss(ref, fn, enabled)` | utilities |
| `useDocumentTitle(title)` | page title; the layout adds the unread count and app name |

`onStreamMessage(type, fn)` (lib/stream.ts) gives raw messages after the store applied
them, e.g. to append the latest tick to a live chart.

## Other lib modules

- **api.ts**: `api.*` wraps every endpoint (`subnets`, `subnet`, `candles`, `quote`,
  `compare`, `txs`, `txsCsvUrl`, `account`, `config`, `putConfig`, `alerts`,
  `markAlertsRead`, `clearAlerts`, `testNotify`, `status`, `network`, `health`).
  Errors are `ApiError(status, message)` (status 0 = network/timeout);
  `errorMessage(e)` for UI text, `isAbortError(e)` to ignore aborts.
- **format.ts**: `fmtTao` (τ1.23K), `fmtAlpha`, `fmtUsd`, `fmtPrice` (4 significant
  digits), `fmtPct` (fractions), `fmtCompact`, `fmtNum`, `fmtBlock` (#9,768,133),
  `fmtValue` (TAO or USD), `timeAgo`, `fmtDuration`, `fmtTime`, `fmtDateTime`,
  `fmtTimestamp`, `shortAddr`, `looksLikeSs58`, `subnetLabel`, `parseNetuidList`
  ("1, 4, 8-12"), `txLabel` (BUY/SELL/STAKE/UNSTAKE + note), `TX_KIND_LABELS`, `DASH`,
  `MINUS`. Negative numbers use the real minus sign.
- **links.ts**: `routes.*` (in-app paths), `explorer.*` and `txExplorerUrl(tx)` (taostats).
- **theme.ts**: `useThemeMode()`/`setThemeMode()`, `useCvd()`/`setCvd()` (blue/orange
  direction colors), `cssColor('--token', alpha?)` returns `rgb()`/`rgba()` for canvas
  code such as lightweight-charts; re-apply chart colors when `useThemeVersion()`
  changes.
- **prefs.ts**: device-local `usePrefs()`/`setPrefs()`: `currency`, `density`, `sound`,
  `soundMinSeverity`, `desktop`, `toastMinSeverity`, `cardTxCount` (3 to 20), `ticker`.
- **notify.ts**: `toast({ tone, title, body?, href?, ttlMs? })`,
  `requestDesktopPermission()` (call from a click), `desktopPermission()`, `beep()`.

## Components

**ui.tsx**: `Button` (primary, secondary, ghost, danger; `icon`, `loading`),
`IconButton` (`label` is required and becomes the tooltip; `pressed`, `badge`),
`Input` (`leading`/`trailing`), `Field` (label/hint/error), `Select`, `Toggle`,
`Segmented`, `Tabs` + `TabPanel`, `Badge` (buy, sell, neutral, owner, whale, tracked,
pending, info, warning, critical), `Card` (`title`, `subtitle`, `actions`, `footer`,
`flush`, `refreshing`), `PageHeader`, `EmptyState`, `KeyValue`, `Delta` (fraction with
▲/▼), `StatTile` (`value`, `delta`, `trend` slot, `hint`, `info`, `flashValue`),
`Meter`, `Flash` (washes its child when `value` changes), `Age`, `SeverityIcon`, `Kbd`,
`Spinner`, `Loading`, `Tooltip`, `FloatingTip`, `Dialog` (native modal), `cx`.

- **icons.tsx**: 16px stroke icons (`IconSearch`, `IconBell`, `IconStar`, ...), decorative
  unless given `title`.
- **SubnetChip**: `SN64 · Chutes` with the symbol tile, links to the subnet.
- **Address**: label or short mono address, wallet link, copy, OWNER/tracked badges,
  optional explorer link.
- **TxList**: `variant="compact"` (card rows that drop columns as the card narrows) or
  `"table"`; WHALE/OWNER badges, pending marker, new rows animate in. Rows use the
  card padding, so put it in `<Card flush>`.
- **Sparkline**: SVG trend with hover/keyboard crosshair; `tone`, `base`, `pointLabel`.
- **ChartFrame**: wrapper every chart must use: title, actions, table-view toggle
  (`table={() => <table className="tbl">…</table>}`), legend, `refreshing`, `empty`.
- **CommandPalette**: `openCommandPalette(query?)` opens it from anywhere.
- **Layout** (used by App): header, ticker, status banners, error boundary, toasts.

## Page conventions

```tsx
export default function FeedPage() {
  useDocumentTitle('Live feed');
  return (
    <div className="page">
      <PageHeader title="Live feed" subtitle="…" actions={…} />
      …
    </div>
  );
}
```

Layout classes: `.page`, `.stack`, `.row`, `.cluster`, `.spacer`, `.grid-cards`
(auto-fill cards, min 360px), `.grid-stats`, `.hero-value` (one hero number per page).
Text: `.t-label` (uppercase label), `.t-muted`, `.t-faint`, `.t-small`, `.mono`,
`.truncate`, `.nowrap`, `.sr-only`, `.t-up`/`.t-down`. Tables: `.tbl` inside
`.tbl-wrap`, `.num` for right-aligned tabular numbers. Legends: `.legend-item` with a
`.legend-swatch`, `.legend-line` or `.legend-ref` plus `.bg-series-1` to `-8`/`-other`.

Rules the components already follow; keep them in pages:

- Colors only from tokens (`var(--…)` in CSS, `cssColor()` in canvas code).
- Direction is never color alone: ▲/▼, +/−, or BUY/SELL words.
- Tabular figures only in aligned columns (tables, key/values, tickers).
- Text uses text tokens, never a series color; series colors in fixed order
  `--series-1..8`, then `--series-other`.
- Charts: 2px lines, about 10% area fill, one y-axis, a hover layer, and a table view
  through `ChartFrame`. Refetches keep the previous render dimmed, with no skeletons.
- Root (netuid 0) has price 1 and no market cap; label its trades STAKE/UNSTAKE.
- Motion stays at 150ms and is off under `prefers-reduced-motion` (handled in base.css).
