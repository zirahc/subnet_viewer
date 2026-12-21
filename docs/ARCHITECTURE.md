# Subnet Viewer: architecture and module contracts

A single Node.js service watches the Bittensor chain (finney) in real time. It serves a React app and a JSON/SSE API, and the whole thing deploys as one Render web service.

```
              Subtensor RPC (wss entrypoint)        Archive node (wss)
                 │ best heads   │ finalized heads        │ history: pruned state, backfill, price history
                 ▼              ▼                        ▼
            ┌──────────────── ChainClient (chain/client.ts) ───────────────┐
            │ bus: 'head' (best)        bus: 'finalized'                    │
            └───────┬──────────────────────────┬───────────────────────────┘
                    │                          │
      MarketService (services/market.ts)   Indexer (services/indexer.ts)
      - prices every best head → 'ticks'   - fast feed: parse best block → 'txs' final=false
      - takeSnapshot every ~5 blocks      - final: parse finalized blocks in order,
        → summaries, windows → 'snapshot'    persist to SQLite → 'txs' final=true, 'notices'
      - 5m candles (OHLC + counters)       - backfill gaps on start (archive)
      - history bootstrap (archive)
                    │                          │
                    └──────────┬───────────────┘
                               ▼
                 AlertEngine (services/alerts.ts) ── Notifier (Telegram / Discord)
                               │ 'alert'
                               ▼
           HTTP (http/app.ts): REST /api/*, SSE /api/stream, static SPA, Basic auth
                               │
                               ▼
                  Web app (src/web, React + Vite)
```

## Conventions (everyone)

- **TypeScript ESM.** Server relative imports end in `.js` (for example `import { Db } from './db.js'`) because the build uses tsc with NodeNext. Web imports are extensionless (Vite).
- **The shared contract is `src/shared/types.ts`.** Do not change it without a strong reason. If you must, keep it additive and say so in your final report.
- **Numbers.** Chain integers are u64/u128. Never call `.toNumber()` on them (it throws above 2^53), and `.toJSON()` returns hex for large values. Use `.toBigInt()`, then convert with `codec.ts` helpers. Amounts in the API are floats in whole TAO or alpha.
- **Logging.** Use `createLogger('scope')` from `src/server/log.ts`. Never log secrets.
- **Errors.** Services must never crash the process. Catch, log, retry with backoff, and expose the state in status. An unhandled rejection is a bug.
- **Dependencies.** Use what is already in `package.json`: `@polkadot/api`, `@polkadot/util`, `@polkadot/util-crypto`, `express`, `react`, `react-dom`, `wouter`, `lightweight-charts`. Use `node:sqlite` (built in) for the database. Do not add a package without a clear need. Use no CSS framework, no state library and no icon font; inline SVG icons are fine.
- **Node.** Node ≥ 22.13 (Render will run 24 LTS). Local dev runs Node 26.

## Research references (read these; they were verified on the live chain)

The probe scripts and their outputs are in `C:/Users/Administrator/AppData/Local/Temp/2/claude/s/480798674204/scratchpad/` (`probe/*.mjs`, `research/*.md`). The reports below are kept in the repo under `docs/research/`.

| Report | Covers |
|---|---|
| `A_market.md` | Market data, the snapshot reference (`takeSnapshot`), prices, slippage math, emissions and gate, market-cap formulas, TAO/USD |
| `B_events.md` | Event semantics, the reference `parseBlock`, history availability, thresholds |
| `C_accounts.md` | Coldkey portfolios, identities, metagraph, owners |
| `D_web.md` | Render hosting, explorer URLs, ecosystem conventions |

## Directory layout and ownership

```
src/shared/types.ts                 API contract (fixed)
src/server/index.ts                 boot + wiring + graceful shutdown
src/server/config.ts                env config (done)
src/server/log.ts                   logger (done)
src/server/bus.ts                   typed event bus (done)
src/server/db.ts                    SQLite schema + queries
src/server/chain/codec.ts           rao/fixed-point/bytes helpers
src/server/chain/client.ts          ChainClient (connections, heads, archive fallback)
src/server/chain/snapshot.ts        takeSnapshot / takeLightSnapshot / fetchPrices / lending
src/server/chain/parseBlock.ts      block → TxRecord[] + ChainNotice[]
src/server/chain/quote.ts           offline Balancer quotes + chain simSwap quotes
src/server/chain/accounts.ts        portfolios, identities, validators, owner stake
src/server/services/market.ts       MarketService
src/server/services/indexer.ts      Indexer
src/server/services/configStore.ts  ConfigStore
src/server/services/alerts.ts       AlertEngine
src/server/services/notifier.ts     Notifier (done)
src/server/http/app.ts              express app + routes
src/server/http/sse.ts              SSE hub (done)
src/server/http/auth.ts             Basic auth (done)
src/web/...                         React app (see "Web app")
```

## Server module contracts

### chain/codec.ts
`RAO = 1e9`; `rao(v: bigint): number`; `i96f32(bits: bigint)` (÷2^32); `u64f64(bits: bigint)` (÷2^64); `perquintill(v: bigint)` (÷1e18); `u64Parts(v: bigint)` (÷(2^64−1)); `vecCompactU8ToStr(v)`; `bytesToStr(b)`; `isModl(accountId)` (true when the AccountId32 starts with the bytes "modl", which marks a pallet account); `isValidAddress(s)` (SS58 decode check, prefix 42).

### chain/client.ts: `class ChainClient`
- `constructor({ endpoints, archiveEndpoint }, bus)`
- `start(): Promise<void>`. Connects to the main RPC (`WsProvider` with the endpoint list, auto-reconnect) and subscribes to **new heads** (emit `bus 'head'`) and **finalized heads** (emit `bus 'finalized'`). It re-subscribes after reconnects. A watchdog forces a reconnect when no head has arrived for 90 s. It never throws: failures are logged and retried.
- `api: ApiPromise` (getter; throws if not connected) and `ready: boolean`.
- `archive(): Promise<ApiPromise | null>` connects to the archive node lazily and returns null if it is disabled or unreachable.
- `withHistory<T>(fn: (api) => Promise<T>): Promise<T>` runs on the main API. On pruned-state errors ("State already discarded", "UnknownBlock", 4003, or a `getBlock` failure for an old block), it retries on the archive.
- `status: ServerStatus['chain']`; `stop()`.

### chain/snapshot.ts
- `export interface SubnetSnapshotRow`: every field of the A_market.md §7.3 reference row, typed. That covers identity, state, owner, price, EMA prices, reserves and supply, valuation, emissions, gate, flow and impact. It must also include `quoteWeight`, `feeRate`, `cumVolumeTao` and `cumNetUserFlowTao`.
- `export interface MarketSnapshot { block; hash; ts; taoUsd; taoUsdAccepted; blockEmission; dailyEmission; totalIssuance; subnetCount; sumSpotPrices; sumEmaPrices; rootSellActive; emissionGate: {…} | null; subnets: SubnetSnapshotRow[] }`
- `takeSnapshot(api, blockHash?)` is the full snapshot (about 0.5 s). It is a port of `a_snapshot.mjs`. It must tolerate a missing runtime API or storage item: degrade that field to null or 0 rather than throwing.
- `takeLightSnapshot(api, blockHash)` is for history bootstrap at old blocks, possibly older runtimes. It reads only `getAllDynamicInfo`, prices and `subnetTaoFlow`. Price comes from `currentAlphaPriceAll`, falling back to `tao_in/alpha_in` when that call does not exist. It returns `{ block, ts, rows: [{ netuid, price, taoIn, alphaIn, alphaOut, cumVolumeTao, cumNetUserFlowTao, registeredAt }] }`.
- `fetchPrices(api, blockHash?): Promise<Map<number, number>>`
- `fetchLending(api, netuids)` returns `Map<netuid, { shortInterestAlpha, borrowRateBps, stakerYieldBps }>` via `lendingRuntimeApi.marketV2`.
- `fetchRegistrationCost(api): Promise<number | null>`

### chain/parseBlock.ts
- `export interface ChainNotice { block; kind: 'network_added' | 'network_removed' | 'owner_changed' | 'dissolve_scheduled' | 'registration_queued'; netuid: number | null; data: Record<string, string | number | null> }`
- `parseBlock(api, blockNumber, ctx: { owners: Map<number, string>; poolTao: Map<number, number>; final: boolean }): Promise<{ number, hash, ts, specVersion, txs: TxRecord[], notices: ChainNotice[] }>` is a TypeScript port of `b_parse.mjs` (B_events.md §8), followed by leg splitting.

**Leg splitting:**

- **Composites across subnets.** A `move`, `swap` or `transfer` with origin ≠ dest becomes **two rows**:
  - leg 0 on the origin: `side: 'sell'`, tao = sell-leg TAO received, alpha = sell-leg alpha, fee in alpha;
  - leg 1 on the destination: `side: 'buy'`, tao = buy-leg gross TAO, alpha = alpha received, fee in TAO.
- **Composites on one subnet** become one `side: 'neutral'` row.
- **`basket_swap`** becomes two legs the same way: sell `tao_mid` on the origin, buy `tao_mid` on the destination.
- **Side mapping for single rows:**

  | side | kinds |
  |---|---|
  | buy | buy, root_stake, buy_burn, gamma_mint, short_close, long_open |
  | sell | sell, root_unstake, fee_sell, short_open, long_close |
  | neutral | burn, recycle, tao_transfer, limit_order |

- **`price`** is (tao − fee)/alpha for buys and tao/alpha for sells; null otherwise.
- **`poolPct`** = tao / `ctx.poolTao.get(netuid)`; null for root or when unknown.
- **`isOwner`** is true when `coldkey` (or `destColdkey` on an incoming transfer leg) equals `ctx.owners.get(netuid)`.
- **`id`** = `${block}-${eventIndex}-${leg}`. `final` = `ctx.final`. `ts` is the block timestamp in ms.
- **Notices.** Collect `NetworkAdded`, `NetworkRemoved`, `SubnetOwnerChanged`, `DissolveNetworkScheduled` and `NetworkRegistrationQueued` as notices.
- **Decode with `api.at(hash)`**, because runtime upgrades are frequent.

### chain/quote.ts
- `quoteOffline(pool: { taoIn, alphaIn, quoteWeight, feeRate }, side: 'buy' | 'sell', amount): Quote` uses the Balancer formula (A_market.md §3.3). Its result includes `priceAfter`.
- `quoteChain(api, netuid, side, amount): Promise<Quote | null>` calls `simSwapTaoForAlpha` / `simSwapAlphaForTao` and returns null when the output is 0.

### chain/accounts.ts (see C_accounts.md)
- `fetchAccount(api, address, market: { price(netuid), pool(netuid) }): Promise<Omit<AccountDetail, 'activity' | 'ownerOf'>>` returns positions valued at spot, with `exitTao` computed by an offline sell quote.
- `fetchValidators(api, netuid, limit): Promise<{ validators: ValidatorInfo[]; neurons: SubnetDetail['neurons'] }>`
- `fetchEmissionSplit(api, netuid): Promise<SubnetDetail['emissionSplit']>`
- `fetchOwnerStake(api, ownerColdkey, netuid, price): Promise<SubnetDetail['ownerStake']>`
- Identity lookups are cached for 1 h.

### db.ts: `class Db` (node:sqlite `DatabaseSync`, WAL, `busy_timeout`)
```sql
meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)
txs(id TEXT PRIMARY KEY, block INTEGER NOT NULL, ts INTEGER NOT NULL, ext_index INTEGER, ext_hash TEXT,
    event_index INTEGER NOT NULL, leg INTEGER NOT NULL, kind TEXT NOT NULL, side TEXT NOT NULL,
    netuid INTEGER, origin_netuid INTEGER, dest_netuid INTEGER, coldkey TEXT, dest_coldkey TEXT,
    hotkey TEXT, dest_hotkey TEXT, tao REAL NOT NULL, alpha REAL, fee REAL, fee_unit TEXT, price REAL,
    pool_pct REAL, call TEXT, signer TEXT, shielded INTEGER NOT NULL, success INTEGER NOT NULL,
    via TEXT, order_type TEXT, is_owner INTEGER NOT NULL)
  indexes: (netuid, block DESC, event_index DESC), (coldkey, block DESC), (dest_coldkey, block DESC), (ts), (block)
candles(netuid INTEGER, t INTEGER, o REAL, h REAL, l REAL, c REAL, tao_in REAL, alpha_in REAL, alpha_out REAL,
        cum_vol REAL, cum_flow REAL, mcap REAL, buy_tao REAL DEFAULT 0, sell_tao REAL DEFAULT 0,
        buys INTEGER DEFAULT 0, sells INTEGER DEFAULT 0, PRIMARY KEY (netuid, t)) WITHOUT ROWID
  index: (t)
alerts(id INTEGER PRIMARY KEY AUTOINCREMENT, ts, block, kind, severity, netuid, address, title, body, tx_id, read INTEGER DEFAULT 0)
settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)      -- 'config' → AppConfig JSON; alert cooldown state
```

**Methods:**

| Group | Methods |
|---|---|
| Meta | `getMeta`, `setMeta` |
| Transactions | `insertTxs(rows)` (one transaction, `INSERT OR REPLACE`); `queryTxs(q: TxQuery): TxPage` (keyset pagination by block, event_index, leg); `txStatsSince(sinceTs)` → per netuid `{ buyTao, sellTao, buys, sells, largestTradeTao, lastTradeAt }`, excluding netuid 0, neutral rows and `fee_sell`; `addressStats(address, sinceTs)`; `ownerStats(netuid, owner, sinceTs)`; `txCoverage()` → `{ oldestBlock, oldestTs, count }`; `pruneTxs(beforeTs)` |
| Candles | `upsertCandles(rows)`; `candlesAtOrBefore(ts)` → latest row per netuid with t ≤ ts; `candleRange(netuid, from, to)`; `highLowSince(ts)` → per netuid; `closesSince(ts)` (for sparklines); `candleCoverage()`; `pruneCandles(beforeTs)` |
| Config | `getSetting(key)`, `setSetting(key, json)` |
| Alerts | `insertAlert`; `listAlerts(limit, beforeId?)`; `markAlertsRead(ids \| 'all')`; `unreadCount()`; `clearAlerts()` |

### services/market.ts: `class MarketService`
- `constructor(chain, db, bus, cfg)`; `start()`.
- **On each `head`:** call `fetchPrices` (skip if the previous call is still running), update the live price map and the in-memory 5-minute candle OHLC, and emit `ticks`.
- **Every 5 heads or 60 s:** run `takeSnapshot` on the head hash, then rebuild `SubnetSummary[]` and `NetworkInfo` and emit `snapshot`. Write the closing candle fields: reserves, `cum_vol`, `cum_flow` and mcap.
- **On final `txs`:** add buy/sell TAO and counts into the candle bucket of each tx's timestamp. Persist the touched candles when the bucket rolls over and after every snapshot.
- **Window stats** (1h / 24h / 7d):
  - Compare against `candlesAtOrBefore(now − W)`: priceChange, volumeTao = cumVol diff, netFlowTao = cumFlow diff.
  - Use `highLowSince` for high and low.
  - Use `db.txStatsSince` for the buy/sell split. Set `indexedFrom` when the index starts later than now − W.
  - Every value is null when no history exists yet.
- **`spark24h`:** hourly closes for the last 24 h.
- **Lending:** refresh every 300 blocks for all subnets (sequential, about 50 ms each).
- **History bootstrap.** If the candles do not cover the past `historyBootstrapHours`, it fills them in the background from the archive. It takes `takeLightSnapshot` hourly across the range and every 15 min across the last 24 h (concurrency 3), and writes candles with o=h=l=c=price plus the counters. It reports progress in status, and is idempotent and resumable.
- **Getters:** `getSummaries()`, `getSummary(netuid)`, `getNetwork()`, `getSnapshot()`, `ownerMap()`, `poolTaoMap()`, `price(netuid)`, `pool(netuid)`.
- **Charts and quotes:** `getCandles(netuid, tf, from?, to?)` aggregates the 5-minute rows into 1h, 4h and 1d buckets. `compare(netuids, range)` returns series indexed to 100. `quote(netuid, side, amount)` tries the chain and falls back to offline.
- **`status`.**

### services/indexer.ts: `class Indexer`
- `constructor(chain, db, bus, market, cfg)`; `start()`.
- **Fast feed.** On `head`, parse only the newest best block (drop stale ones; one in flight at a time) with `final=false`, then emit `txs` (`final: false`).
- **Final feed.** On `finalized`, catch up sequentially from `meta.lastBlock + 1` to the finalized number. Use `chain.withHistory` so the archive covers anything pruned. For each block: insert txs, store `meta.lastBlock`, emit `txs` (`final: true`) and `notices`. Errors are retried with backoff and never skip a block silently. A block that fails 5 times is logged and skipped, and the skip is recorded in meta.
- **Start.** If `lastBlock` is missing or older than `finalized − backfillBlocks`, start from `finalized − backfillBlocks`. Live blocks stay real-time during the backfill: process the backfill from the oldest block forward with concurrency 4 for fetching and in-order commits, while the fast feed keeps running.
- **Retention.** Prune txs older than `txRetentionDays` every hour.
- **`status`.**

### services/configStore.ts: `class ConfigStore`
- `get(): AppConfig`.
- `replace(input: unknown): AppConfig` validates and normalizes a whole AppConfig. It clamps numbers, de-duplicates the watchlist, validates SS58 addresses and caps list sizes. It throws a `ValidationError` with a message on bad input, persists the result and emits `config`.
- **Defaults on an empty DB:**
  - watchlist from `DEFAULT_WATCHLIST`, or `[64, 51, 4, 8, 120, 3]` when unset; wallets from `DEFAULT_WALLETS`.
  - largeTx: `{ enabled: true, scope: 'watchlist', minTao: 25, minPoolPct: 0.005, push: true }`; whaleTao: 50.
  - owner: `{ enabled: true, scope: 'watchlist', minTao: 1, sellsOnly: false, push: true }`.
  - wallets: `{ enabled: true, minTao: 0, push: true }`.
  - priceMove: `{ enabled: true, scope: 'watchlist', pct: 5, window: '1h', push: false }`.
  - liquidity: `{ enabled: true, scope: 'watchlist', pct: 10, push: true }`.
  - emissionGate: `{ enabled: true, scope: 'watchlist', push: false }`; network: `{ enabled: true, push: false }`.

### services/alerts.ts: `class AlertEngine`
- **Sources.**
  - `txs`: evaluate fast and final rows and dedupe by tx id, so a fast-feed alert does not fire again when the row becomes final. The dedupe set is bounded.
  - `snapshot`: price move, liquidity drop, emission-gate crossing, price levels, and new subnets or owner changes found by diffing against the previous snapshot.
  - `notices`: dissolve scheduled and registration queued.
- **Rules** follow `AlertSettings`. Scope `watchlist` limits a rule to watched netuids; wallet alerts apply to any netuid.
- **Cooldowns.**
  - price_move: one per subnet per window length.
  - liquidity: one per subnet per hour.
  - price_level: fires on crossing and re-arms after the price moves back past the level by 1%; when `once` is set, the rule is disabled.
  - Cooldown state lives in settings, so it survives a restart.
- **Severity.** Owner sells and liquidity drops are `critical`. Trades of at least `whaleTao` or at least 1% of the pool are `critical`. Other large trades are `warning`. Everything else is `info`.
- **Output.** Insert into the DB and emit `alert`. When the rule has `push` set, call `notifier.send({ title, body, url: publicUrl + '/subnet/<n>', severity })`.
- **Message style.** Titles are short, for example "SN64 Chutes: OWNER SOLD 1,234 α (64.5 τ)". The body adds price, impact, coldkey (short form) and a link.

### http/app.ts: `createApp(deps)` (Express 5)

**Middleware and serving:**
- Basic auth (when `APP_PASSWORD` is set) on everything except `GET /api/health`.
- JSON body limit of 256 kb.
- Static SPA from `cfg.webDir`, with an `index.html` fallback for non-`/api` GET routes. Assets are cached immutable; `index.html` is served with `no-cache`.
- Security headers: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, and a CSP that allows self, data: images and https: images (subnet logos).
- Errors are returned as `{ error: string }` with a proper status code.

**Endpoints:**

| Method | Path | Response |
|---|---|---|
| GET | /api/health | `{ ok: true }` (no auth) |
| GET | /api/bootstrap | `BootstrapPayload` |
| GET | /api/status | `ServerStatus` |
| GET | /api/network | `NetworkInfo \| null` |
| GET | /api/subnets | `SubnetSummary[]` (sorted by netuid) |
| GET | /api/subnets/:netuid | `SubnetDetail` (validators, owner stake, split: cached 60 s) |
| GET | /api/subnets/:netuid/candles?tf=5m\|1h\|4h\|1d&from&to | `Candle[]` |
| GET | /api/subnets/:netuid/quote?side=buy\|sell&amount=N | `Quote` |
| GET | /api/compare?netuids=1,2,3&range=24h\|7d\|30d | `CompareSeries[]` |
| GET | /api/txs?netuid&address&kinds&side&minTao&ownerOnly&before&limit | `TxPage` (limit ≤ 500, default 100) |
| GET | /api/txs.csv?(same filters) | CSV download (limit ≤ 10,000) |
| GET | /api/accounts/:address | `AccountDetail` (cached 30 s) |
| GET | /api/config | `AppConfig` |
| PUT | /api/config | `AppConfig` (body: full AppConfig; 400 on validation error) |
| GET | /api/alerts?limit&before | `AlertRecord[]` |
| POST | /api/alerts/read | body `{ ids: number[] } \| { all: true }`, returns `{ unread }` |
| DELETE | /api/alerts | `{ ok: true }` |
| POST | /api/notify/test | body `{ channel: 'telegram' \| 'discord' }`, returns `{ ok, error? }` |
| GET | /api/stream | SSE of `StreamMessage`: hello on connect; forwards bus `ticks`, `snapshot`, `txs`, `alert`, `config`, `status`; `block` on head/finalized |

Validate every parameter: netuid is an integer from 0 to 65535, address is valid SS58, amount is finite and positive. Unknown netuid returns 404.

### index.ts
1. Boot in order: `loadConfig`, `Db`, `Bus`, `ChainClient.start()` (in the background), `MarketService`, `Indexer`, `ConfigStore`, `Notifier`, `AlertEngine`, `SseHub`, `createApp`, `listen`.
2. Wire bus events to SSE.
3. Broadcast `status` every 10 s.
4. On SIGTERM or SIGINT, close the HTTP server, SSE, chain and DB, then exit.
5. The version comes from package.json.

## Web app (src/web)

**Stack.** React 19, wouter (routing), lightweight-charts v5 (`chart.addSeries(LineSeries | AreaSeries | CandlestickSeries | HistogramSeries, opts, paneIndex)`), and plain CSS with the tokens in `styles/tokens.css`.

**Libraries (`lib/`):**

| File | Contents |
|---|---|
| `api.ts` | typed fetch wrappers for every endpoint |
| `stream.ts` | EventSource client: auto-reconnect, dispatch into the store, connection state |
| `store.ts` | an external store with `useSyncExternalStore` and selector hooks. It holds status, network, config, subnets map, live prices, best/finalized block, txs per netuid (ring of 200), the global tx ring (1,000), alerts and unread count, and connection state. Fast rows are replaced by final rows of the same block. |
| `format.ts` | fmtTao, fmtAlpha, fmtUsd, fmtPrice (adaptive decimals), fmtPct, fmtCompact, fmtNum, timeAgo, shortAddr |
| `theme.ts` | theme mode (system / light / dark) stored in localStorage and applied as `html[data-theme]`; colorblind mode (`html[data-cvd]`); `cssColor('--token')` resolves a token to an rgb() string for canvas charts; `useThemeVersion()` re-renders charts when the theme changes |
| `prefs.ts` | client-only preferences: currency display (TAO or USD), density, sound, desktop notifications, card tx count |
| `notify.ts` | toasts, desktop Notification API, short WebAudio sound |
| `links.ts` | explorer deep links (see D_web.md) |
| `hooks.ts` | `useSubnet(netuid)`, `useSubnetTxs(netuid)`, `useNow(intervalMs)`, `useLocalStorage`, `useHotkey` |

**Routes and pages:**

| Route | Page | Contents |
|---|---|---|
| `/` | Dashboard | KPI row; a grid of watchlist subnet cards (each card shows the summary plus live transactions); a whale tape panel |
| `/watchlist` | Watchlist | add netuids (supports `1, 4, 8-12`), search by name, reorder, notes, per-subnet threshold, remove |
| `/subnets` | Explorer | sortable and filterable table of all subnets; heatmap (treemap) view; "Emission race" view (gate distance around rank 48) |
| `/subnet/:netuid` | Subnet detail | hero price; KPI row; price chart with a flow pane; tabs for Transactions, Validators, Owner, Emissions, Slippage |
| `/feed` | Live feed | global transaction tape with filters, pause and CSV export |
| `/wallets` and `/wallet/:address` | Wallets | tracked wallets and owner wallets; portfolio and activity |
| `/alerts` | Alerts | history, rules editor, price levels, channel status and test |
| `/settings` | Settings | theme, colors, currency, density, export/import config, server status |

**Global UI.** A top bar with the brand, navigation, a command-palette trigger (Ctrl/⌘+K: jump to a subnet by number or name, or open an address), a live block and connection pill, TAO/USD, an alerts bell with an unread count, and a theme toggle. Under it, a ticker tape of the watchlist prices; it is static when `prefers-reduced-motion` is set. Toasts show alerts.

**Dataviz rules.** These are mandatory. They come from the dataviz skill; the reference files are under the skill's base directory.

- **Color.** Use only `tokens.css`. Direction (up/down, buy/sell, inflow/outflow) uses the `--up-*` / `--down-*` tokens and is never color alone: always pair it with ▲▼, +/−, or a BUY/SELL word.
- **Text color.** Text uses the text tokens (`--text-1/2`, `--up-ink`, `--down-ink`, `--owner-ink`, `--whale-ink`). It never uses `--series-*` or the mark colors.
- **Mark specs.**
  - Lines are 2 px with round joins.
  - Area fills are the line hue at about 10% opacity.
  - Bars are at most 24 px thick, with 4 px rounded data-ends, a square baseline, and 2 px gaps.
  - Gridlines are solid 1 px hairlines in `--grid`, never dashed.
  - Reference lines (thresholds, the gate bar) are 1.5 px, dashed, in `--text-2`, and labeled with name and value.
- **One axis.** Never use dual y-axes. Volume and flow go in a separate pane or chart.
- **Interaction.**
  - Every chart has a hover layer: a crosshair with a tooltip for line charts, and a per-mark tooltip for bars and heatmap cells.
  - Every chart has a table-view toggle.
  - Insert values into the DOM as text, never as HTML.
- **Typography.** Use tabular figures only in aligned columns (tables, axes, transaction rows). Hero and stat-tile values use proportional figures. Use one hero number per page.
- **Refetch.** On refetch, keep the previous render at reduced opacity. Show no skeleton flash.
- **Heatmap.** It is diverging: `--down-mark` ↔ `--div-neutral` ↔ `--up-mark`, with a scale legend, and each cell prints its label and % change when it fits.
- **Categorical colors.** For example, compare lines use `--series-1..8` in fixed order, and color follows the entity (never re-assigned when the selection changes).

**Accessibility.** Keyboard reachable, visible `:focus-visible` (`--focus-ring`), labeled controls, `aria-live="polite"` for new alerts, contrast ≥ 4.5:1 for text (the tokens are already checked), and `prefers-reduced-motion` respected.

**Responsive.** The card grid uses `repeat(auto-fill, minmax(340px, 1fr))`, and the layout works at a 360 px width (phones).
