# Subnet Viewer

A live tracker for Bittensor subnets, built for trading. Pick the subnets you care about. Each one gets a card with its price, market cap, liquidity, flows, emission and live transactions, and the app alerts you to large trades, owner activity and wallets you follow.

It reads the Bittensor chain (finney) directly. It needs no API keys, holds no keys and never signs anything: it is read-only.

## What you get

| Page | What it is for |
|---|---|
| **Dashboard** `/` | One card per watched subnet: live price (τ and $), 1h/24h change, sparkline, market cap (and circulating cap), liquidity, 24h volume and net flow, emission share and τ/day, emission-gate status, buy/sell pressure, owner line, live trades, a one-click buy quote and your **notes** on the subnet. Beside the cards: a **whale tape** (big trades on any subnet) and **owner activity**. |
| **Watchlist** `/watchlist` | Add subnets by number. Lists and ranges work: `1, 4, 8-12`. You can also search by name. Reorder (drag or keyboard), add a note, and override the large-trade threshold per subnet. |
| **Explorer** `/subnets` | Every subnet in one sortable table, a **heatmap** sized by market cap or liquidity and colored by 1h/24h/7d change, and an **emission race**: each subnet's distance to the emission-gate bar (the top-48 rule). |
| **Validators** `/validators` | **Every** validator on the network, read from the chain (Taostats lists only part of them): each hotkey holding a validator permit on any subnet, with its name, coldkey, permits, own stake (τ), root stake and take. A row opens its permits per subnet: own stake, stake weight, parent keys and dividends. The chain is scanned every 30 minutes; anyone who held a permit in the last 12 hours is listed, validators that appeared are marked **New**, and those that lost their permit are marked **No permit**. |
| **Subnet** `/subnet/64` | Price chart (5m/1h/4h/1d, line or candles, net-flow or volume pane, EMA line), key figures, alpha supply split, transactions, validators, owner activity, emission split, a **slippage calculator** ("what does selling 500 τ cost me?"), **holders** (every coldkey holding the subnet's alpha, largest first, with share and value; stakers on root) and your **notes**. |
| **Feed** `/feed` | Every trade on the chain as blocks land. Filter by subnet, kind, side, size, watchlist, owners or tracked wallets. Pause, export to CSV, and see a buys-vs-sells chart. |
| **Wallets** `/wallets`, `/wallet/<address>` | Track any coldkey with a label. Each wallet shows its positions valued at spot **and** at what selling would really return (exit value after slippage), plus its trades and the subnets it owns. Owners of your watched subnets are one click away. |
| **Alerts** `/alerts` | History, rules, price levels and delivery channels. |
| **Settings** `/settings` | Your account (password, sign out, delete), theme (light / dark / system), colorblind-safe colors, τ or $, density, backup and restore of your setup, **activity history** (how far back trades and activity reach, 2 hours to 7 days), and server status. |
| **Sign in / Sign up** `/signin`, `/signup` | Optional accounts: username and password, nothing else. |

**Accounts are optional.** Anyone can browse every page as a guest; a guest's watchlist and settings are kept in their own browser. Signing up (username and password, no email) saves your watchlist, wallets, alert rules and alert history to your account, so they follow you across devices. When you sign up you can bring along what you set up as a guest.

**Alerts** (for signed-in users; each account has its own rules and history) fire on:
- large trades, either over N τ or over x% of the pool
- whale trades
- **subnet-owner** sells, transfers and moves
- activity of tracked wallets
- price moves and price levels
- liquidity drops
- emission-gate crossings
- new, removed or re-owned subnets

They appear in the app (toast, bell, optional desktop notification and sound) and can be pushed to your own **Telegram** chat (one click: Connect Telegram opens the server's bot) and/or your own **Discord** webhook.

**Notes.** Write private notes on any subnet, from its dashboard card or its page, and edit or delete them any time (a deleted note can be undone for 10 seconds). The **notes panel** (the notepad button in the top bar, or the **N** key) holds general notes that belong to no subnet. It stays open beside every page, like a browser extension's side panel, and its **All** view lists every note with its subnet. A guest's notes stay in their browser; an account saves them with its setup, up to 200 notes of 1,000 characters each.

**Activity history.** The server indexes every trade from when it starts. **Settings → Activity history** sets how far back the index reaches: 2, 6, 12 or 24 hours, 3 or 7 days (no longer than `TX_RETENTION_DAYS`). Older blocks are read back from the archive node in the background, newest first, at roughly 8 minutes per day of history; live blocks always come first. The period is one setting for the whole server, and any signed-in user can change it. A shorter period deletes nothing. After a restart or deploy, blocks missed within the period are read back as well.

**Other features:**
- Light and dark themes, plus a colorblind mode (blue/orange instead of green/red).
- Ctrl/⌘ K command palette: jump to a subnet, paste an address, add subnets, or open the notes panel.
- A ticker strip.
- Deep links to taostats and TaoMarketCap from every subnet, address, block and transaction.

## How the numbers are defined

Every value comes from the chain at a known block. The **Settings → About** panel shows these formulas with live values.

| Figure | Definition |
|---|---|
| Price | Pool spot price, τ per alpha (`swapRuntimeApi.currentAlphaPriceAll`). Pools are Balancer-style weighted pools, so the price is `((1−w)/w) · taoIn/alphaIn`, with `w ≈ 0.5`. |
| Market cap | `price × (alphaIn + alphaOut)`, the btcli convention. Explorers differ: taostats subtracts burned alpha, and TaoMarketCap also subtracts protocol-owned alpha. |
| Circulating cap | `price × (alphaOut − protocol-owned − burned)`: the value actually held by stakers. This is the one to compare across subnets. |
| FDV | `price × 21M` |
| Liquidity | τ in the pool. Pool TVL is `taoIn + alphaIn × price`. |
| Exit liquidity | τ you would get by selling all outstanding alpha into the pool. |
| Emission | The share of the 0.5 τ/block network emission after the maturity discount and the price gate. τ/day = `share × 3,600`. "Chain buys" is the part of that emission the protocol uses to buy alpha (`SubnetExcessTao`). |
| Emission gate | The Hill price gate around the 48th-ranked subnet (`gateDistance < 1` = below the bar, where emission is cut sharply). |
| Volume, net flow (1h/24h/7d) | Differences of the chain's cumulative counters: `subnet_volume` includes protocol chain buys; `SubnetTaoFlow` counts user stake in minus out. |
| Buys / sells, trade counts | From the app's own index of trades. A small "partial" note shows when the index does not yet cover the whole window. |
| Burn rate | Share of a subnet's alpha emission burned or recycled instead of paid out: the burn and recycle slots of `SubnetEmissionWeights` plus the miner slot × `MinerBurned` (miner emission the owner withholds by sending it to its own hotkeys). |
| Validator stake | A hotkey's own stake: τ on root plus its alpha on the subnets where it holds a permit, at spot (`TotalHotkeyAlpha`). The metagraph's stake is *weight*, which includes stake inherited from parent hotkeys and so counts the same τ many times over; it is shown per subnet as "stake weight". |
| Holders | Coldkeys with alpha staked on the subnet, largest first: stake delegated to each validator (`DelegateInfoRuntimeApi.get_delegates`, exact per nominator) plus the stake of other hotkeys (`TotalHotkeyAlpha`), credited to the hotkey's owner coldkey. Share = holding ÷ all staked alpha on the subnet. Every subnet is tallied every 30 minutes (about 40 s); the 1,000 largest of each are kept. Protocol accounts (burn, lending, limit orders, crowdloan) are labeled. |
| TAO/USD | The on-chain oracle (`taoUsdPrice`, fed every ~25 blocks), with CoinGecko as a fallback. |

The research behind these definitions, all checked against the live chain (runtime spec 600, December 2026), is in [docs/research/](docs/research/). The design is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Run it locally

You need Node.js 22.13 or newer (24 recommended; see `.node-version`).

```bash
npm install
npm run dev          # server on :8080 + web app on http://localhost:5173 (hot reload)
```

Production build:

```bash
npm run build        # web app -> dist/web, server -> dist/server
npm start            # http://localhost:8080
```

On first start the app indexes the last 2 hours of transactions. It also builds 7 days of price history from the archive node in the background; the dashboard shows "Warming up" until that finishes. Data is stored in `data/subnet-viewer.db`.

Other scripts: `npm run typecheck`, `npm test`. These need the live chain: `npx tsx scripts/smoke-chain.ts`, `npx tsx scripts/smoke-data.ts`, and `npx tsx scripts/smoke-api.ts [url]` (checks a running server).

## Deploy on Render

The repo includes a Blueprint ([render.yaml](render.yaml)). Push the repo to GitHub or GitLab. Then in Render go to **New → Blueprint**, pick the repo and fill in the values it asks for (all optional). If you create the web service by hand instead, choose the **Node** runtime, build command `npm ci --include=dev && npm run build`, start command `node dist/server/index.js`, health check path `/api/health`.

**Choose a plan.** This matters for a trading tool.

| | Starter + disk (default in `render.yaml`) | Free |
|---|---|---|
| Cost | $7/month + $0.25/month for the 1 GB disk | $0 |
| Always on | Yes, so alerts reach Telegram/Discord at any hour | Sleeps after 15 min without visitors; about 1 min to wake |
| Accounts, history and settings | Kept on the disk across deploys and restarts | **Lost on every sleep, restart or deploy**: accounts and their saved watchlists disappear |
| Gaps | None while running; after a deploy or restart, missed blocks within the activity-history period are read back | Trades during sleep are read back only up to the activity-history period (default 2 hours) |

Accounts need the disk. The free plan works for guests, whose watchlists live in their browsers, but every account is wiped each time the instance sleeps. To use it anyway, set `plan: free` and delete the `disk:` block in `render.yaml`. Settings → Backup lets anyone save and restore their setup as a file.

**Environment variables.** All are optional. [.env.example](.env.example) documents every one.

| Variable | Purpose |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Enables Telegram alerts. Create a bot with @BotFather and paste its token. Each user then connects their own chat in the app; the server needs no chat id. |
| `DEFAULT_WATCHLIST`, `DEFAULT_WALLETS` | What guests and new accounts start with, e.g. `64,51,4,8` and `whale:5F…,owner:5C…`. |
| `SIGNUP_OPEN` (true), `MAX_USERS` (1000) | Close sign-up, or cap the number of accounts. |
| `APP_PASSWORD` (+ `APP_USER`, default `admin`) | Optional: one shared browser login in front of the whole site, for a private deployment. Leave it unset for a public site with accounts. |
| `DATA_DIR` | Where the database lives. It is `/var/data` (the disk) in `render.yaml`. |
| `SUBTENSOR_WS`, `SUBTENSOR_ARCHIVE_WS` | Chain endpoints. They default to the public OpenTensor nodes. Set the archive to `off` to skip history bootstrap and deep backfill. |
| `TX_RETENTION_DAYS` (14), `CANDLE_RETENTION_DAYS` (90), `BACKFILL_BLOCKS` (600), `HISTORY_BOOTSTRAP_HOURS` (168) | History limits. `BACKFILL_BLOCKS` is the activity-history period (600 blocks = 2 hours) until someone changes it in Settings. |

Render notes:
- The health check is `/api/health`. It does not depend on the chain, so a chain outage does not cause restart loops; the chain state shows in the app instead.
- Discord needs no server setting: each user pastes their own webhook. `TELEGRAM_CHAT_ID` and `DISCORD_WEBHOOK_URL` from earlier versions are ignored.
- Passwords are hashed with scrypt; sign-in and sign-up are rate-limited per IP; sessions are HttpOnly cookies that last 30 days.
- Do not set `NODE_ENV` yourself. The build needs the dev dependencies, and Render sets `NODE_ENV=production` at runtime anyway.
- Live updates use Server-Sent Events. Render ends any HTTP response after 100 minutes, and the app reconnects and resyncs on its own.
- The public chain endpoints are rate-limited. The archive node also limits deep history queries, so the first price-history build can take several minutes. It resumes where it stopped.

## Architecture in one paragraph

**Data flow.** One Node process (Express 5) keeps a WebSocket to a Subtensor node. On every block it reads prices; every ~5 blocks (or 60 s) it takes a full snapshot of all subnets (`getAllDynamicInfo`, emission-gate info, credited flow, supply and lending data). It also parses each block's events into trades, with a fast unfinalized feed and a persisted finalized feed. Every 30 minutes it scans every subnet's metagraph for validator permits (about 3 s) and keeps a registry of when each validator was first and last seen. Also every 30 minutes, it tallies every subnet's holders from the delegate and stake maps (about 40 s). In the background it reads older blocks back to the activity-history period chosen in Settings.

**Storage and API.** Results go to SQLite (`node:sqlite`): 5-minute candles (hourly after 8 days) that carry the chain's cumulative counters, trades, accounts, per-user settings (watchlist, wallets, alert rules, notes) and alerts. They reach the browser over a REST API plus one SSE stream.

**Web app.** React 19 with lightweight-charts. Code: [src/server](src/server), [src/web](src/web), shared types in [src/shared/types.ts](src/shared/types.ts).

## Disclaimer

This is an analytics tool, not financial advice. Figures can lag the chain by a block or two, can be incomplete while history is still being indexed, and depend on public RPC endpoints. Verify on-chain before acting.
