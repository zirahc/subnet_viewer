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
src/server/chain/validators.ts      scanValidators: every permit holder on the network
src/server/chain/holders.ts         scanHolders: every coldkey's stake per subnet (raw SCALE delegate decode)
src/server/services/market.ts       MarketService
src/server/services/indexer.ts      Indexer
src/server/services/configStore.ts  ConfigStore
src/server/services/alerts.ts       AlertEngine
src/server/services/validators.ts   ValidatorService (scan schedule, registry, served list)
src/server/services/holders.ts      HolderService (scan schedule, served top holders)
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
  indexes: (netuid, block DESC, event_index DESC), (coldkey, block DESC), (dest_coldkey, block DESC), (ts), (block),
           txs_owner_block (block DESC, event_index DESC, leg DESC) WHERE is_owner = 1   -- schema v3, owner feeds
candles(netuid INTEGER, t INTEGER, o REAL, h REAL, l REAL, c REAL, tao_in REAL, alpha_in REAL, alpha_out REAL,
        cum_vol REAL, cum_flow REAL, mcap REAL, buy_tao REAL DEFAULT 0, sell_tao REAL DEFAULT 0,
        buys INTEGER DEFAULT 0, sells INTEGER DEFAULT 0, PRIMARY KEY (netuid, t)) WITHOUT ROWID
  index: (t)
alerts(id INTEGER PRIMARY KEY AUTOINCREMENT, ts, block, kind, severity, netuid, address, title, body, tx_id, read INTEGER DEFAULT 0)
settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)      -- 'config' → AppConfig JSON; alert cooldown state
validators(hotkey TEXT PRIMARY KEY, coldkey, first_seen, baseline, last_seen, last_block, data TEXT) WITHOUT ROWID
  index: (last_seen)                                     -- schema v4, see services/validators.ts
```

**Methods:**

| Group | Methods |
|---|---|
| Meta | `getMeta`, `setMeta` |
| Transactions | `insertTxs(rows)` (one transaction, `INSERT OR REPLACE`); `queryTxs(q: TxQuery): TxPage` (keyset pagination by block, event_index, leg; owner-only pages use the partial index `txs_owner_block`); `txStatsSince(sinceTs)` → per netuid `{ buyTao, sellTao, buys, sells, largestTradeTao, lastTradeAt }`, excluding netuid 0, neutral rows and `fee_sell`; `addressStats(address, sinceTs)`; `ownerStats(netuid, owner, sinceTs)`; `txCoverage()` → `{ oldestBlock, oldestTs, count }`; `newestTxTs()`; `pruneTxs(beforeTs)` |
| Candles | `upsertCandles(rows)`; `candlesAtOrBefore(ts)` → latest row per netuid with t ≤ ts; `candleRange(netuid, from, to)`; `highLowSince(ts)` → per netuid; `closesSince(ts)` (for sparklines); `candleCoverage()`; `pruneCandles(beforeTs)`; trade counters from the index per bucket of any length: `tradeCountersByBucket(from, to, stepMs)` (all subnets), `tradeCounters(netuid, from, to, stepMs)`; for compaction: `firstCandleAt(ts)`, `candlesBetween(from, to)`, `deleteCandles(netuid, from, to)` |
| Config | `getSetting(key)`, `setSetting(key, json)` |
| Alerts | `insertAlert`; `listAlerts(limit, beforeId?)`; `markAlertsRead(ids \| 'all')`; `unreadCount()`; `clearAlerts()`; `recentTxAlerts(sinceTs)` → `{ userId, txId, kind }` (restart dedupe) |

Meta keys include `lastBlock`, `indexFromBlock` / `indexFromTs` (where the contiguous index starts), `indexGaps` (JSON list of skipped block ranges), `candlesCompactedTo` (the compaction frontier, an hour boundary), and `validatorsScannedAt` / `validatorsBlock` (the latest validator scan). Validators: `recordValidators(rows, seenAt, block, baseline)`, `validatorsSeenSince(ts)`, `pruneValidators(beforeTs)`.

### services/market.ts: `class MarketService`
- `constructor(chain, db, bus, cfg)`; `start()`.
- **On each `head`:** call `fetchPrices` (skip if the previous call is still running), update the live price map and the in-memory 5-minute candle OHLC, and emit `ticks`.
- **Every 5 heads or 60 s:** run `takeSnapshot` on the head hash, then rebuild `SubnetSummary[]` and `NetworkInfo` and emit `snapshot`. Write the closing candle fields: reserves, `cum_vol`, `cum_flow` and mcap.
- **On final `txs`:** refresh the buy/sell TAO and counts of the touched candle buckets from the index. Persist the live candles when the bucket rolls over and after every snapshot. A bucket that is already compacted (older than the frontier) is not overwritten: its hour is reopened, and the next compaction pass merges it again.
- **Window stats** (1h / 24h / 7d):
  - Compare against `candlesAtOrBefore(now − W)`: priceChange, volumeTao = cumVol diff, netFlowTao = cumFlow diff.
  - Use `highLowSince` for high and low.
  - Use `db.txStatsSince` for the buy/sell split. Set `indexedFrom` when the index starts later than now − W.
  - Every value is null when no history exists yet.
- **`spark24h`:** hourly closes for the last 24 h.
- **Lending:** refresh every 300 blocks for all subnets (sequential, about 50 ms each).
- **History bootstrap.** If the candles do not cover the past `historyBootstrapHours`, it fills them in the background from the archive. It takes `takeLightSnapshot` hourly across the range and every 15 min across the last 24 h (concurrency 3), and writes candles with o=h=l=c=price plus the counters. It reports progress in status, and is idempotent and resumable.
- **Getters:** `getSummaries()`, `getSummary(netuid)`, `getNetwork()`, `getSnapshot()`, `ownerMap()`, `poolTaoMap()`, `price(netuid)`, `pool(netuid)`.
- **Charts and quotes:** `getCandles(netuid, tf, from?, to?)` aggregates the 5-minute rows into 1h, 4h and 1d buckets (a 5m chart shows hourly candles where only compacted rows exist). Buy/sell TAO and counts of each chart bucket are read from the transaction index at request time (one indexed `GROUP BY` for the subnet, from the compaction frontier on) and replace the stored counters when they are more complete, so trades in buckets that had no candle row when they were indexed (backfill, downtime, gap retries) still count. Older buckets use the counters baked in by compaction. `compare(netuids, range)` returns series indexed to 100. `quote(netuid, side, amount)` tries the chain and falls back to offline.
- **Candle compaction** (`services/compaction.ts`, hourly, first run 2 min after start). 5-minute candles older than 8 days (from the hour boundary) are merged into one row per subnet and hour: `t` of the hour's last row, `o` first, `c` last, `h` max, `l` min, reserves (`tao_in`, `alpha_in`, `alpha_out`), `cum_vol`, `cum_flow` and `mcap` from the last row that has them, buy/sell TAO and counts summed (or the index's counts for that hour, when more complete). Each batch of 2 hours is one transaction, with a yield to the event loop between batches; the frontier is stored in meta `candlesCompactedTo`, so a pass resumes after a restart and a second pass is a no-op. Readers need no change: `candlesAtOrBefore`, `highLowSince`, `closesSince` and the 1h/4h/1d aggregates give the same answers before and after.
- **`status`.**

### chain/validators.ts and services/validators.ts: validators

- **`scanValidators(api, price)`** reads every subnet at the finalized head: `getSelectiveMetagraph(netuid, [52 hotkeys, 53 coldkeys, 57 validatorPermit, 61 dividends, 66 blockAtRegistration, 69 totalStake])` at concurrency 4. It then reads `TotalHotkeyAlpha` for each permitted (hotkey, netuid) and for (hotkey, root), `ParentKeys` for each permit, `Delegates` (take) and `IdentitiesV2` of the owner coldkeys. That is about 3 s and 985 hotkeys on 142 subnets (December 2026). A subnet that cannot be read after a retry fails the whole scan, because a partial scan would make its validators look gone.
- **Stake.** The metagraph's stake fields are stake *weight*: a child hotkey inherits weight from its parents, so summing them counts the same TAO many times over. A validator's `stakeTao` is its own: `TotalHotkeyAlpha(hk, 0)` plus its own alpha on each permitted subnet at spot. The weight and the number of parents are kept per subnet.
- **`ValidatorService`.** Scans once the chain is ready and the market has a snapshot, then every 30 minutes; a failure is retried after 2 minutes. Each scan upserts the registry in one transaction: a new hotkey gets `first_seen` = the scan's block time; `baseline` = 1 when no scan happened within the window before (the first scan, or after a long pause), because then nobody can be told apart as new. Rows not seen for 30 days are pruned.
- **Served list** (`GET /api/validators`, `ValidatorsPayload`): every row last seen within 12 hours of the latest scan, by stake. `active` = seen by the latest scan. `firstSeenAt` = `first_seen` unless the row is baseline; a baseline row is dated by its earliest permitted UID's registration when that falls within the window, else null. The list is rebuilt once per scan and loaded from the database on start.

### chain/holders.ts and services/holders.ts: holders

- **`scanHolders(api, owners)`** reads at the finalized head (see C_accounts.md §5). First `DelegateInfoRuntimeApi_get_delegates` through `state.call`, decoded by hand (`decodeDelegates`; the codec decode of the 5.6 MB answer needs about 230 MB of heap, the hand decoder about 70 MB, and leftover bytes throw), which gives each nominator's alpha per subnet exactly. Then `TotalHotkeyAlpha.entriesPaged` (1,000 per page) for hotkeys that are not delegates, credited to `Owner(hotkey)` (cached 24 h, read with `owner.multi` in batches of 1,000). Last, the `IdentitiesV2` names of the listed coldkeys only. About 35–40 s for about 246,000 positions on 139 subnets; coverage of each subnet's staked alpha is at least 99.999% (December 2026).
- **`HolderLedger`** sums positions per (subnet, coldkey) in rao and keeps the 1,000 largest per subnet (`HOLDERS_KEPT`), with the count and total of all holders. `protocolLabel(coldkey)` names known protocol accounts (burn, lending, limit orders, crowdloan, the subtensor pallet) and labels any other `modl` account "Protocol account".
- **`HolderService`.** First scan 1 minute after the chain is ready and the market has a snapshot, then every 30 minutes; a failure is retried after 3 minutes, and the last good tally stays served. Nothing is stored in the database.
- **Served list** (`GET /api/subnets/:netuid/holders?limit`, `HoldersPayload`): the `limit` largest (default 100, at most 1,000) with their share of the subnet's staked alpha; `scannedAt` is null until the first scan.

### services/indexer.ts: `class Indexer`
- `constructor(chain, db, bus, market, cfg)`; `start()`.
- **Fast feed.** On `head`, parse only the newest best block (drop stale ones; one in flight at a time) with `final=false`, then emit `txs` (`final: false`).
- **Final feed.** On `finalized`, catch up sequentially from `meta.lastBlock + 1` to the finalized number. Use `chain.withHistory` so the archive covers anything pruned. For each block: insert txs, store `meta.lastBlock`, emit `txs` (`final: true`) and `notices`. Errors are retried with backoff and never skip a block silently. A block that fails 5 times is logged and skipped, and the skip is recorded in meta.
- **Start.** If `lastBlock` is missing or older than `finalized − backfillBlocks`, start from `finalized − backfillBlocks`. Live blocks stay real-time during the backfill: process the backfill from the oldest block forward with concurrency 4 for fetching and in-order commits, while the fast feed keeps running.
- **Retention.** Prune txs older than `txRetentionDays` every hour.
- **History.** The index should reach `hours` back.
  - Setting `history` (`{ hours }`), changed by any signed-in user with `PUT /api/history`: one of `HISTORY_HOURS_OPTIONS` (2, 6, 12, 24, 72, 168) within `txRetentionDays`; default `backfillBlocks / 300`.
  - Every 15 s, while the final feed is caught up, older blocks are read below `meta.indexFromBlock`, newest first, in batches of 4, as background archive reads (`withHistory(…, { background: true })`, which wait for foreground ones).
  - Each committed block moves `indexFromBlock` / `indexFromTs` down. Its rows go to the bus as `history`, which only refreshes candle trade counters: no SSE, no alerts.
  - A block that cannot be read is recorded as a gap (`addSkipBelow`) and retried with the other gaps. A rate limit ends the pass; an unreachable archive pauses it for 10 minutes with a `problem` in status.
  - At start the resume window is the longer of `backfillBlocks` and the history period, so a restart within the period catches up instead of starting over. A shorter period deletes nothing.
  - Progress (`HistoryStatus`: period, options, reach, blocks left, rate per minute, state) is in `status.indexer.history`.
- **`status`.**

### services/configStore.ts: `class ConfigStore`
- `get(): AppConfig`.
- `replace(input: unknown): AppConfig` validates and normalizes a whole AppConfig. It clamps numbers, de-duplicates the watchlist, validates SS58 addresses and caps list sizes. It throws a `ValidationError` with a message on bad input, persists the result and emits `config`.
- **Notes** (`AppConfig.notes`, `SubnetNote { id, netuid, text, createdAt, updatedAt }`). `netuid` is null for a general note (the notes panel); anything else must be a netuid. Text is cleaned by `cleanNoteText`: line breaks are kept, other control characters dropped, the text trimmed and cut to `NOTE_MAX_CHARS` (1,000 code points). Empty notes are dropped and duplicate ids replaced. The server always returns `notes`; a PUT without the field keeps the stored notes, so a client that does not know about notes cannot erase them.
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
  - `txs`: evaluate fast and final rows and dedupe by tx id, so a fast-feed alert does not fire again when the row becomes final. The dedupe set is bounded. On start, the transaction alerts stored in the last 2 hours (or since the newest indexed transaction, if older) are loaded as `(user, tx id, kind)` keys, so the final feed does not alert again on blocks the fast feed alerted on before a restart.
  - `snapshot`: price move, liquidity drop, emission-gate crossing, price levels, and new subnets or owner changes found by diffing against the previous snapshot.
  - `notices`: dissolve scheduled and registration queued.
- **Rules** follow `AlertSettings`. Scope `watchlist` limits a rule to watched netuids; wallet alerts apply to any netuid.
- **Cooldowns.**
  - price_move: one per subnet per window length.
  - liquidity: one per subnet per hour.
  - price_level: fires on crossing and re-arms after the price moves back past the level by 1%; when `once` is set, the rule is disabled.
  - Cooldown state lives in settings, so it survives a restart.
- **Severity.**
  - `critical`: owner sells, owner transfers out and other owner exits; liquidity drops; subnet dissolution or deregistration (`dissolve_scheduled`, a removed subnet).
  - `warning`: whale trades (at least `whaleTao` or at least 1% of the pool); owner buys; price moves; price levels; emission-gate crossings; owner changes; tracked-wallet trades of at least `whaleTao`.
  - `info`: everything else, including other large trades, other tracked-wallet activity and new registrations.
- **Output.** Insert into the DB and emit `alert`. When the rule has `push` set, call `notifier.send({ title, body, url: publicUrl + '/subnet/<n>', severity, links })`.
- **Message style.** Titles are short, for example "SN64 Chutes: OWNER SOLD 1,234 α (64.5 τ)". The stored body adds price, impact (negative values with a real minus sign, −), pool share, coldkey (short form) and block. It holds no URL and nothing that goes stale, such as "unconfirmed". Links are added when a push is composed: the transaction (or block) on Taostats, then "Open in Subnet Viewer"; a push for a block that is not finalized yet adds the line "Unconfirmed: the block is not finalized yet.".

### http/app.ts: `createApp(deps)` (Express 5)

**Middleware and serving:**
- Basic auth (when `APP_PASSWORD` is set) on everything except `GET /api/health`.
- JSON body limit of 1 MB (room for a full config with 200 notes of 1,000 characters).
- Static SPA from `cfg.webDir`, with an `index.html` fallback for non-`/api` GET routes. Assets are cached immutable; `index.html` is served with `no-cache`.
- Security headers: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, and a CSP that allows self, data: images and https: images (subnet logos).
- Errors are returned as `{ error: string }` with a proper status code. Logging: an `HttpError` of 500 or more is an answer the code chose (503 not connected, loading or busy: debug; 502 a chain read failed: warn), logged without a stack; any other error is logged at error with its stack.
- **Caching and compression** (node:zlib, `http/compress.ts`). API responses are `Cache-Control: no-store`, except `/api/subnets`: its JSON is serialized once per market snapshot and compressed once per coding, with a strong ETag (`"<snapshot block>-<SHA-256 prefix>"`, plus `-gz` / `-br` for the compressed variants), `Cache-Control: no-cache` and `Vary: Accept-Encoding`; `If-None-Match` naming it in any coding answers 304. Other JSON bodies of at least 8 KB (bootstrap, transaction pages) and the CSV export are compressed per response (br preferred over gzip at equal q-value) with `Vary: Accept-Encoding`. The SSE stream is never compressed or buffered.
- **In-flight limits** (`http/inflight.ts`). Chain-backed reads run at most 2 at a time per route family: quotes, subnet details whose chain part is not cached, accounts that are not cached. Up to 16 more wait for at most 2 s; the rest, and those that time out, get 503 `{ error: 'busy, try again in a moment' }` with `Retry-After: 2`.

**Endpoints:**

| Method | Path | Response |
|---|---|---|
| GET | /api/health | `{ ok: true }` (no auth) |
| GET | /api/bootstrap | `BootstrapPayload` |
| GET | /api/status | `ServerStatus` |
| GET | /api/network | `NetworkInfo \| null` |
| GET | /api/subnets | `SubnetSummary[]` (sorted by netuid; ETag per snapshot, 304 on revalidation) |
| GET | /api/subnets/:netuid | `SubnetDetail` (validators, owner stake, split: cached 60 s) |
| GET | /api/validators | `ValidatorsPayload` (every validator seen within 12 h of the latest scan; ETag per scan, 304 on revalidation) |
| GET | /api/subnets/:netuid/holders?limit | `HoldersPayload` (the `limit` largest holders, default 100, at most 1,000; 404 for an unknown subnet) |
| GET | /api/subnets/:netuid/candles?tf=5m\|1h\|4h\|1d&from&to | `Candle[]` |
| GET | /api/subnets/:netuid/quote?side=buy\|sell&amount=N | `Quote` |
| GET | /api/compare?netuids=1,2,3&range=24h\|7d\|30d | `CompareSeries[]` |
| GET | /api/txs?netuid&address&kinds&side&minTao&minPoolPct&ownerOnly&before&limit | `TxPage` (limit ≤ 500, default 100); minPoolPct is a fraction of the pool (0.01 = 1%), and with minTao a row matches either |
| GET | /api/txs.csv?(same filters) | CSV download (limit ≤ 10,000) |
| GET | /api/accounts/:address | `AccountDetail` (cached 30 s) |
| GET | /api/config | `AppConfig`: the user's own, or the guest default |
| PUT | /api/config | user: `AppConfig` (body: full AppConfig; 400 on validation error) |
| PUT | /api/history | user: body `HistoryRequest { hours }`, returns `HistoryStatus`; 400 unless hours is one of `status.indexer.history.options`. One setting for the whole server |
| GET | /api/alerts?limit&before | user: `AlertRecord[]` (own alerts only) |
| POST | /api/alerts/read | user: body `{ ids: number[] } \| { all: true }`, returns `{ unread }` |
| DELETE | /api/alerts | user: `{ ok: true }` (own alerts only) |
| POST | /api/notify/test | user: body `{ channel: 'telegram' \| 'discord' }`, returns `{ ok, error? }` (own channel) |
| GET | /api/auth/me | `AccountInfo` |
| POST | /api/auth/signup | body `SignUpRequest`, returns `AuthResult` + session cookie (201) |
| POST | /api/auth/signin | body `SignInRequest`, returns `AuthResult` + session cookie |
| POST | /api/auth/signout | `{ ok: true }`; clears the cookie and ends this session |
| POST | /api/auth/password | user: body `{ current, next }`, returns `{ ok: true }`; ends the user's other sessions |
| DELETE | /api/account | user: body `{ password }`; deletes the account, its config, alerts and sessions |
| GET | /api/account/channels | user: `ChannelSettings` |
| PUT | /api/account/channels | user: body `ChannelSettingsUpdate`, returns `ChannelSettings` |
| POST | /api/account/telegram/link | user: `TelegramLink` (409 when the server has no bot or linking is unavailable) |
| GET | /api/stream | SSE of `StreamMessage`: hello on connect; forwards bus `ticks`, `snapshot`, `txs`, `status` to everyone, and `alert`, `config` only to the owner's connections; `block` on head/finalized |

"user:" routes answer 401 `{ error: 'sign in first' }` to guests. Other status codes of the account routes:
- 401: wrong username or password on sign-in.
- 403:
  - a wrong current password (password change, account deletion), so the web does not mistake it for a lost session;
  - sign-up closed, or the account cap reached;
  - a POST, PUT or DELETE from another origin ('cross-origin request refused').
- 409: the username is taken; Telegram is not set up, or link-based linking is unavailable.
- 429: rate limited, always with `Retry-After` in whole seconds.
- 503: the password-hash queue is full (2 hashes run at a time, 32 wait), or Telegram cannot be reached when creating a link. Chain-backed reads (quotes, subnet details, accounts) answer 503 with `Retry-After` when their in-flight limit is reached.

Validate every parameter: netuid is an integer from 0 to 65535, address is valid SS58, amount is finite and positive. Unknown netuid returns 404.

### Accounts

Decided by the owner (do not change): no mandatory site password; guests browse everything and keep their watchlist and settings in their own browser; anyone can sign up with a username and password (no email, no OAuth, no reset email); a signed-in user's config is stored on the server and drives their own alerts, including their own Telegram chat and Discord webhook.

- **Tables (schema v2).**
  - `users(id, username, username_key UNIQUE, pass_hash, created_at, last_login_at, telegram_chat_id, discord_webhook)`. `username_key` is the lowercased username.
  - `sessions(token_hash PRIMARY KEY, user_id, created_at, expires_at, last_seen_at)`. Only the SHA-256 of the token is stored.
  - `user_configs(user_id PRIMARY KEY, config, updated_at)`.
  - `alerts` gains `user_id`. Alerts from before accounts are deleted by the migration, since no one could see them.
- **Passwords.** scrypt (N=16384, r=8, p=1, 16-byte salt, 32-byte key), async, stored as `scrypt$N$r$p$salt$hash`. 8 to 128 characters; must not equal the username. Sign-in with an unknown username still runs scrypt, so timing does not reveal which usernames exist.
- **Usernames.** 3 to 32 of `A-Z a-z 0-9 _ . -`, starting with a letter or digit, unique ignoring case. Reserved: admin, administrator, root, system, guest, api, support, moderator, owner, null, undefined.
- **Sessions.** The cookie `sv_session` holds 32 random bytes (base64url), with HttpOnly, SameSite=Lax, Path=/, and Secure when the request is https. It lasts 30 days and slides, renewed at most once a day. Each user has at most 20 sessions; the oldest is dropped. A password change ends every other session; sign-out ends this one. Expired sessions are pruned hourly.
- **CSRF.** SameSite=Lax, plus: a POST, PUT or DELETE under /api whose `Origin` header names another host (or is `null`) gets 403. Requests without an `Origin` header (curl, server-to-server) pass. Outside production a loopback origin is accepted on a loopback host, for the Vite dev proxy.
- **Proxy.** When `RENDER` (or `TRUST_PROXY=1`) is set, `trust proxy` is 1, so `req.ip` and `req.secure` come from Render's proxy. HSTS (`max-age=31536000`) is sent on https responses.
- **Rate limits** (in memory, per IP unless noted):
  - failed sign-ins: 10 per 15 minutes per IP, and 20 per 15 minutes per username. Over the limit: 429 with `Retry-After`. An IP over the limit also gets 429 on sign-up.
  - sign-ups: 5 accounts created per hour per IP, and 50 per hour in total. A sign-up with a taken username counts as a failed attempt, so usernames cannot be probed faster than passwords.
  - the optional site password (APP_PASSWORD): 10 wrong attempts per 15 minutes per IP; then every route except /api/health answers 429. A request without credentials does not count.
  - All limits are in memory and reset on restart.
  - password checks on the password-change and delete routes count as sign-in failures.
  - SSE: at most 10 connections per IP and 500 in total; over that, 429.
- **Limits per account** (`ConfigLimits`): watchlist 64, wallets 50, price levels 50, notes 200. `MAX_USERS` (default 1000, 0 to 1,000,000) caps accounts; `SIGNUP_OPEN=false` closes sign-up. User ids are never reused, so per-user alert state cannot carry over to a new account.
- **Retention.** Alerts are kept 90 days and at most 2,000 per user, pruned hourly together with expired sessions.
- **Upgrade from the single-user version.** Migration v2 deletes the old alerts. The old settings key `config` is no longer read; to keep that setup, export it (Settings → Backup) before upgrading and import it after signing up.
- **Guests.** `GET /api/config` and the bootstrap return the guest default (built from `DEFAULT_WATCHLIST` and `DEFAULT_WALLETS`). The web keeps a guest's own copy in localStorage. Guests get no alerts.
- **Per-user alerts.** `AlertEngine` evaluates every account's rules:
  - Cooldowns and level arming are keyed per user.
  - Gate sides and the subnet diff are computed once and shared.
  - Each user has a push budget of 20 per minute.
  - The `notices` bus event carries the block `ts`, so notices from a backfill are recorded with `live: false` like old trades.
  - `bus` `alert` carries `{ userId, alert, live }`, and `config` carries `{ userId, config }`.
- **Notifier.**
  - Each delivery goes to a destination: a Telegram chat through the shared bot (`TELEGRAM_BOT_TOKEN`), or a Discord webhook.
  - Pacing is per destination: Telegram 1.1 s per chat, 3.1 s per group chat (id starting with "-"), 40 ms across the whole bot; Discord 0.5 s per webhook.
  - A 429 waits for its `retry_after`. A 5xx or network error is retried 3 times with backoff. Any other 4xx is dropped and recorded as `lastError` for that user and channel.
  - Error text never contains the bot token or a webhook URL.
  - Queues are bounded at 50 per destination and 2,000 in total.
  - On shutdown, `flush()` waits up to 5 s.
  - Telegram `@channel` ids are paced like groups. Test messages are not retried on 5xx, and a 429 asking for more than 10 s is reported to the user instead of waited out.
  - `TELEGRAM_CHAT_ID` and `DISCORD_WEBHOOK_URL` are no longer used; the server logs a note at startup if they are set.
- **Telegram linking.**
  - `POST /api/account/telegram/link` makes a 10-minute code and returns `https://t.me/<bot>?start=<code>`.
  - While any code is pending, the server long-polls `getUpdates`. A `/start <code>` message links that chat to the code's user, and the bot replies with a confirmation.
  - If Telegram answers 409 (a webhook or another poller owns the bot), linking is reported as unsupported, and users enter a chat id by hand instead.
  - The bot's username comes from `getMe`.

### index.ts
1. Boot in order: the console filter, `loadConfig`, `Db`, `Bus`, `ChainClient.start()` (in the background), `MarketService`, `Indexer`, `ConfigStore`, `Notifier`, `AlertEngine`, `SseHub`, `createApp`, `listen`. The console filter (`consoleFilter.ts`) routes the console lines of polkadot.js's RPC-CORE, API-WS and REGISTRY loggers through our logger: every line at debug; messages the application handles (pruned state, archive rate limits) at debug only; any other message at warn at most once per minute, its repeats counted. Other console output is untouched.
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
| `/` | Dashboard | KPI row; a grid of watchlist subnet cards (each card shows the summary, live transactions and a notes section); a whale tape panel |
| `/watchlist` | Watchlist | add netuids (supports `1, 4, 8-12`), search by name, reorder, notes, per-subnet threshold, remove |
| `/subnets` | Explorer | sortable and filterable table of all subnets; heatmap (treemap) view; "Emission race" view (gate distance around rank 48) |
| `/validators` | Validators | every permit holder: key figures (with a permit now, new, lost permit, permits), search by name / hotkey / coldkey / subnet number, New and Permit-now filters, sortable table; a row opens its permits per subnet |
| `/subnet/:netuid` | Subnet detail | hero price; KPI row; price chart with a flow pane; tabs for Transactions, Holders (Stakers on root), Validators, Owner, Emissions, Slippage; the subnet's notes under the chart |
| `/feed` | Live feed | global transaction tape with filters, pause and CSV export |
| `/wallets` and `/wallet/:address` | Wallets | tracked wallets and owner wallets; portfolio and activity |
| `/alerts` | Alerts | history, rules editor, price levels, channel status and test |
| `/settings` | Settings | theme, colors, currency, density, export/import config, activity-history period and fill progress, server status |

**Global UI.** A top bar with the brand, navigation, a command-palette trigger (Ctrl/⌘+K: jump to a subnet by number or name, or open an address), a live block and connection pill, TAO/USD, the notes button, an alerts bell with an unread count, and a theme toggle. Under it, a ticker tape of the watchlist prices; it is static when `prefers-reduced-motion` is set. Toasts show alerts.

**Notes panel** (`components/notes/NotesPanel.tsx`, state in `notesPanelState.ts`). A side panel docked at the right under the header, opened from the top bar, the `n` key or the command palette. It shows general notes (`netuid` null) with a composer, or **All** notes with each one's subnet. It stays open across pages and reloads, per tab (`sessionStorage`). From 1280 px the banners and the page make room for it (`.app.has-notes-panel` sets `--notes-room`, the padding of `.app-body`; toasts and bottom snackbars move left with it). Narrower, it covers the right side of the page, and on phones the whole width. Escape closes it from the inside (an open note editor takes Escape first).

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
