# D_web.md: Render hosting, explorer deep links, late-2026 Bittensor economics, TAO/USD sources, trader features

Research date: 2026-12-20/21 UTC. Live chain checks were made at finney block 9,768,336, runtime `spec_version` 600.
Scripts are in `C:/Users/Administrator/AppData/Local/Temp/2/claude/s/480798674204/scratchpad/probe/`: `d_flags.mjs`, `d_owner.mjs`, `d_price.mjs`, `d_sse.mjs` and `d_links.mjs`.
The validated Blueprint is in `C:/Users/Administrator/AppData/Local/Temp/2/claude/s/480798674204/scratchpad/d_val/` (`render.yaml`, `validate.mjs`).

Labels used below:
- **VERIFIED** means checked against a live HTTP response, the live chain, or the official JSON schema.
- **DOC** means quoted from official documentation.
- **UNVERIFIED** means not confirmed.

---

## 0. Key takeaways for the backend

1. **Render free plan.**
   - The free plan gives 0.1 CPU and 512 MB RAM.
   - It **spins down after 15 minutes without inbound traffic**. Inbound HTTP requests and WebSocket messages from browsers count. The app's own outbound chain WebSocket does not count (inferred from "inbound traffic"; UNVERIFIED).
   - Cold start takes about 1 minute.
   - Each workspace gets 750 free instance hours per month, which is enough for one service running 24/7.
   - The filesystem is ephemeral, and free services **cannot have a persistent disk**.
   - When the service sleeps, the chain subscription stops. The app must backfill missed blocks after it wakes, or accept gaps.
2. **Smallest always-on paid setup.** Plan `0.5c-512mb` (legacy name `starter`) costs $7/month. A 1 GB disk adds $0.25/GB/month. A service with a disk runs as one instance and loses zero-downtime deploys, so each deploy has a few seconds of downtime.
3. **Inbound connection limits.**
   - Render supports inbound WebSocket and allows outbound WebSocket.
   - There is no maximum WebSocket duration.
   - **HTTP responses, including SSE streams, are capped at 100 minutes.** Send a keepalive every ~15 s and support `Last-Event-ID` resume.
   - Render may **reset outbound TCP connections** when it changes routing, so the chain client must reconnect and resubscribe.
4. **Bandwidth.** The Hobby workspace includes **5 GB/month of outbound bandwidth** (it was 100 GB before 2026). Overage costs $0.15/GB. Without a payment method, free services are suspended instead. SSE payloads should be deltas.
5. **Node version: fix needed in this repo.** `package.json` has `"engines": {"node": ">=22.13"}`. That range is unbounded, and Render warns it **resolves to the latest Node release**. Set `NODE_VERSION`, add a `.node-version` file, or bound the range (for example `">=22.13 <25"`). The Render default for new services is 24.24.0.
6. **devDependencies at build time.** Render sets `NODE_ENV=production` at **runtime only**. Do not set `NODE_ENV` yourself in `envVars`, because user variables also apply at build time and would make npm skip devDependencies (vite, tsc). The validated `render.yaml` below uses `npm ci --include=dev`.
7. **Explorer links (VERIFIED by HTTP).**
   - taostats: `/subnets/{n}`, `/account/{ss58}` (coldkeys and hotkeys), `/validators/{hotkey}`, `/block/{n}/extrinsics`, `/extrinsic/{block}-{idx4}`.
   - `/coldkey/{ss58}` and `/hotkey/{ss58}` redirect to `/account/{ss58}`.
   - **tao.app has shut down.** Its links forward to **taomarketcap.com** (`/subnets/{n}`, `/coldkey/{ss58}`, `/hotkey/{ss58}`, `/blocks/{n}`, `/extrinsics/{block}-{idx}`).
8. **Economics in force at spec 600 (VERIFIED on chain).**
   - Subnet emission share = **EMA (moving) price share**, then a **maturity discount (λ = 1.0, ON)**, then the **Hill price gate (ON, rank 48, h = 3)**.
   - The **credited-flow gate exists but is OFF** (`flowGateEnabled = false`). Root can enable it at any time.
   - The **pool liquidity tax is ON at 18%/yr** (`poolLiquidityTaxBps = 1800`).
   - **Lending: shorts and buy-longs are ON, cash longs are OFF.** 103 positions are open.
   - The legacy "TaoFlow" net-flow EMA is still recorded (`netTaoFlowEnabled = true`) but has not driven emissions since v431 (July 2026).
9. **Market cap differs by explorer (VERIFIED with numbers).**

   | Source | Formula |
   |---|---|
   | taostats | `price × (alpha_in + alpha_out − AlphaBurned)` |
   | TaoMarketCap | `price × (alpha_in + alpha_out − AlphaBurned − SubnetProtocolAlpha)` |
   | btcli | `price × (alpha_in + alpha_out)` |
   | FDV (everyone) | `price × 21,000,000` |
   | taostats "Liquidity" | `2 × TAO in pool` |

10. **TAO/USD.**
    - The primary source is the on-chain oracle `subtensorModule.taoUsdPrice` (see A_market.md §5.1).
    - Fallback: CoinGecko `https://api.coingecko.com/api/v3/simple/price?ids=bittensor&vs_currencies=usd` (VERIFIED live). Keyless is ~5 calls/min per IP and not for production. The free Demo key allows 100 calls/min and 10k calls/month. Poll every 5 min or slower.
    - Further fallbacks: Coinbase Exchange, then Kraken (VERIFIED live). Avoid Binance from US regions (HTTP 451).
11. **Public chain RPC limit.** The OTF public endpoints are **rate-limited to roughly 1 request/second per IP** (DOC). Render's outbound IP ranges are **shared by all services in a region**, so the budget may be shared with other tenants. Use subscriptions and batched queries, back off on errors, and keep fallbacks (`wss://lite.chain.opentensor.ai:443`, archive endpoint).

---

## 1. Render.com hosting (Node web service: SPA + REST + SSE + outbound chain WebSocket)

### 1.1 Free web service limits (DOC: https://render.com/docs/free, fetched as markdown 2026-12-20)

| Item | Fact (quoted or close paraphrase) |
|---|---|
| CPU/RAM | "`free`: 0.1 CPU / 512 MB RAM" |
| Spin-down | "Render *spins down* a Free web service that goes 15 minutes without receiving any inbound traffic. This includes both HTTP requests and WebSocket messages from existing connections." The WebSocket-message rule dates from **2026-02-24** (https://render.com/changelog/free-web-services-now-remain-active-while-receiving-websocket-messages). |
| Spin-up / cold start | "spins back up whenever it next receives an HTTP request or new WebSocket connection. This process takes about one minute." Render shows browsers a loading page meanwhile. |
| Instance hours | "750 Free instance hours to each workspace per calendar month". Spun-down services use none. When the hours run out, all free web services are **suspended until next month**. Hours do not roll over. One always-on service uses ~744 h in a 31-day month. |
| Filesystem | Ephemeral. Changes are lost on every redeploy, restart **or spin-down**. "Free web services _cannot_" use persistent disks. |
| Restarts | "Render might restart a Free web service at any time." |
| Not available on free | Scaling beyond 1 instance, persistent disks, edge caching, one-off jobs, SSH or Dashboard shell. |
| Network | Cannot *receive* private network traffic (can send it). Cannot bind ports 18012, 18013 or 19099. Outbound ports 25, 465 and 587 are blocked (port 25 for every service). |
| Outbound traffic threshold | "Render may suspend a Free web service that initiates an uncommonly high volume of traffic over the public internet". Examples given: external DB, external APIs, object storage. No numeric threshold is published (UNVERIFIED whether a busy chain subscription would trigger it). |
| robots.txt | While the service is asleep, `/robots.txt` gets a "disallow all" response and does not wake it. |
| Bandwidth / build | Free services count against the workspace allowances. With no payment method, exceeding bandwidth suspends free services for the rest of the month, and exceeding build minutes disables new builds. |
| Health checks vs spin-down | Not documented whether Render's own health checks count as inbound traffic (UNVERIFIED; assume they do not keep it awake). |
| Production use | Render's article says "Render's Free instances are not intended for production" (https://render.com/articles/do-render-apps-sleep-or-have-cold-starts, 2026-12-09). |

Keeping a free service awake:
- An external pinger (UptimeRobot or cron-job.org, every 5–14 min) is the common community workaround.
- Render neither allows nor forbids it explicitly (UNVERIFIED policy).
- It uses up the 750 hours, so only one such service fits per workspace.
- A self-ping from inside the app cannot wake a sleeping service.

### 1.2 Inbound WebSocket / SSE / HTTP behaviour

| Item | Fact | Source |
|---|---|---|
| Inbound WS | "Render web services can accept inbound WebSocket connections from the public internet." Free services are included: their spin-down rule counts WS messages. | https://render.com/docs/websocket |
| Max WS duration | "Render does not enforce a maximum duration for WebSocket connections". Connections "close automatically when the instance is replaced (for example, during a deploy)". | same |
| WS keepalive | Server and clients should ping periodically. Render's example pings every 30 s and drops clients that miss a pong. Client side: ping every 30 s, treat no pong within 10 s as stale. | same |
| Ports | "All public internet traffic to your web service is routed to a single port (the default port is `10000`)". Bind to `0.0.0.0:$PORT`. | same; https://render.com/docs/web-services |
| Load balancer | Each new WS connection goes to a random instance; there are no sticky sessions. | websocket doc |
| **HTTP / SSE duration** | "Render allows responses to take up to **100 minutes** for HTTP requests." An SSE stream is closed at 100 min at the latest, so clients must reconnect. | https://render.com/docs/render-vs-heroku-comparison |
| SSE keepalive | "On SSE, write a comment line that starts with `:`, every 15 seconds or so." The 100-minute limit "is the longest response, not a substitute for keepalives." | https://render.com/articles/sse-vs-websockets-llm-streaming |
| Compression | "Render's load balancers automatically compress HTTP responses ... using Brotli and gzip". If **your app** compresses an SSE stream, "flush the compressor after each write, or turn compression off for the stream." Whether the load balancer buffers `text/event-stream` is **UNVERIFIED**. Send `Cache-Control: no-cache, no-transform` and test on a real deploy. | render-vs-heroku doc; SSE article |
| HTTP/2 | Listed as supported for web services. The browser limit of 6 SSE connections per domain applies to HTTP/1.1 only. | web-services doc; SSE article |
| Shutdown | Render sends SIGTERM on deploy or restart. `maxShutdownDelaySeconds` defaults to 30 and can be 1–300. It cannot be changed for a service with a disk. | https://render.com/docs/blueprint-spec, https://render.com/docs/disks |
| Bandwidth accounting | Outbound WS messages and HTTP responses to clients are billed. Inbound messages are not. | websocket doc; https://render.com/docs/outbound-bandwidth |

### 1.3 Outbound WebSocket to the chain node

- **Allowed:** "service types besides static sites can initiate _outbound_ WebSocket connections over both the public internet and your private network" (websocket doc). Port 443 (wss) is not restricted.
- **Connection resets:** "Whenever a routing change occurs, Render proactively resets affected TCP connections to public destinations." Resets can come "in short succession". Render recommends retry with exponential backoff and jitter, and resubscribing after a WebSocket reconnect (https://render.com/docs/outbound-connection-resets).
  - `@polkadot/api`'s `WsProvider(url, autoConnectMs=2500)` reconnects automatically.
  - Whether it also restores every subscription is **UNVERIFIED** here. Add a watchdog: if there is no new head for 60 s, disconnect, reconnect and backfill.
- **Shared egress IPs:** "Outbound IP ranges are shared across _all_ services in the same region." Dedicated outbound IPs are a paid add-on (https://render.com/docs/outbound-ip-addresses).
- **Public RPC limits (DOC):** "Public OTF endpoints are rate-limited (roughly 1 request per second per IP)" (https://www.bittensor.com/docs/guides/running-a-node).
  - Endpoints: mainnet `wss://entrypoint-finney.opentensor.ai:443`, lite `wss://lite.chain.opentensor.ai:443` (keeps state for only ~300 blocks), archive `wss://archive.chain.opentensor.ai:443` (needed for state older than ~300 blocks).
  - Third-party providers such as OnFinality (`wss://bittensor-finney.api.onfinality.io/public-ws`) advertise free tiers (vendor claims, UNVERIFIED).

### 1.4 Persistent disks (DOC: https://render.com/docs/disks, https://render.com/docs/blueprint-spec, https://render.com/pricing)

- **Eligible services:** "a paid Render web service, private service, or background worker". Not cron jobs, and **not Free**.
- **Price:** **$0.25/GB/month**.
- **Size:** `sizeGB` is an integer ≥ 1 (JSON schema) and defaults to 10. It can be increased without downtime but **never decreased**.
- **Mount path:**
  - Must be absolute. "Only data written under this path is preserved across deploys and restarts."
  - Disallowed *exact* paths: `/`, `/opt`, `/opt/render`, `/opt/render/project`, `/opt/render/project/src`, `/home`, `/home/render`, `/etc`, `/etc/secrets`. Subdirectories of these are allowed.
  - Suggested: `/var/data`, or for Node `/opt/render/project/src/storage`.
- **Single instance:** "accessible by only a single service instance, and only at runtime". You cannot scale a service that has a disk.
- **Deploys:** No zero-downtime deploys. "This instance swap takes a few seconds, during which your service is unavailable."
- **Not reachable from:** the build command, the pre-deploy command, or one-off jobs.
- **Snapshots:** taken automatically every 24 h and kept 7 days, in the same region, encrypted. A restore is whole-disk only.
- **Recommended use here:** SQLite (or JSON files) for watchlists, alert rules and 30–90 days of trade and snapshot history. Node ≥ 22.13 ships `node:sqlite` without a flag; its stability label is UNVERIFIED, otherwise use `better-sqlite3`.

### 1.5 Plans and pricing (DOC, 2026)

| Plan ID (new) | Legacy name | CPU / RAM | $/month |
|---|---|---|---|
| `free` | free | 0.1 / 512 MB | 0 |
| `0.5c-512mb` | starter | 0.5 / 512 MB | 7 |
| `1c-2g` | standard | 1 / 2 GB | 25 |
| `2c-4g` | pro | 2 / 4 GB | (legacy Pro price, unchanged) |

- Plan IDs were renamed on **2026-08-26**. "Legacy plan names (`standard`, `pro`, etc.) remain supported across all Render tooling, including Blueprints and the Render API." Prices did not change (https://render.com/docs/compute-plans-update).
- The official JSON schema (https://render.com/schema/render.yaml.json) enumerates both naming styles for `serverPlan`: `free, starter, standard, pro, pro plus, pro max, pro ultra, 0.5c-512mb, 1c-2g, …`.
- **Workspace plans:** Hobby $0, Pro $25/month, Scale $499/month. Hobby includes **5 GB/month** outbound bandwidth (overage $0.15/GB) and **500 build minutes/month** (overage $5 per 1,000). Pro includes 25 GB, Scale 1 TB (https://render.com/pricing, https://render.com/docs/outbound-bandwidth). Per a third-party review (https://jwatte.com/blog/render-com-platform-review/), Hobby bandwidth was 100 GB before the 2026 plan change and Hobby is capped at 25 services.
- **Regions:** `oregon` (default), `ohio`, `virginia`, `frankfurt`, `singapore`. A region cannot be changed after creation.

### 1.6 Choosing the Node version (DOC: https://render.com/docs/node-version)

Precedence, highest first:
1. `NODE_VERSION` env var
2. `.node-version` file in the repo root (one line, e.g. `24.24.0`)
3. `.nvmrc`
4. `package.json` `engines.node`, a range (e.g. `">=20.0.0 <22.0.0"`). If the root has no `package.json`, Render uses the first one found in a subdirectory.

Further rules:
- Aliases (e.g. `lts`) and semver ranges are resolved with `node-version-alias`.
- "**Always include an upper bound in your version range.** An unbounded range (such as `>=20`) always resolves to the `latest` release of Node.js".
- Default by service creation date: **2026-12-09 and later → 24.24.0**. Earlier defaults: 2026-10-21 → 24.22.1, 2026-09-17 → 24.21.0, 2026-04-21 → 24.14.1, 2026-01-14 → 22.22.0. Node 26 is not mentioned in the doc.
- **This repo:** `engines.node` is `">=22.13"`, which is unbounded. Pin it with `NODE_VERSION` (as in the Blueprint below), a `.node-version` file, or a bounded range.

### 1.7 Environment variables Render sets, and build-time behaviour (DOC: https://render.com/docs/environment-variables)

- "Unless otherwise noted, these environment variables are available at both build time and runtime". Values are always strings.
- Node runtime: `NODE_ENV` = `production` **(runtime only)**, `NODE_MODULES_CACHE` = `true`.
- Useful at runtime:
  - `PORT` (default 10000; bind `0.0.0.0`)
  - `RENDER_EXTERNAL_URL` (`https://<name>.onrender.com`), `RENDER_EXTERNAL_HOSTNAME`
  - `RENDER_GIT_COMMIT`, `RENDER_GIT_BRANCH`, `RENDER_SERVICE_NAME`, `RENDER_INSTANCE_ID`
  - `RENDER_CPU_COUNT` (e.g. `"0.5"`), `RENDER_WEB_CONCURRENCY` / `WEB_CONCURRENCY` (runtime only)
- **Gotcha:** setting `NODE_ENV=production` yourself in `envVars` makes it apply at build time too. Then `npm ci` omits devDependencies (this repo needs vite, typescript and tsx to build). Leave it unset, or build with `npm ci --include=dev`.

### 1.8 Health checks (DOC: https://render.com/docs/health-checks)

- Checks run "every few seconds". A check passes on "a `2xx` or `3xx` status code within five seconds".
- After 15 s of consecutive failures, the instance is removed from routing. After **60 s, Render restarts the instance**.
- During zero-downtime deploys, new instances must pass checks within 15 minutes or the deploy is cancelled.
- Without `healthCheckPath`, Render does a TCP probe.
- **Recommendation:** `/healthz` should answer fast and **not** depend on the chain connection. Otherwise a chain outage triggers a restart loop. Report chain status in the JSON body instead.

### 1.9 `render.yaml` Blueprint (VALIDATED against https://render.com/schema/render.yaml.json with ajv; file `scratchpad/d_val/render.yaml`)

```yaml
# render.yaml - Bittensor subnet viewer (Node web service: SPA + REST + SSE, one outbound chain WebSocket)
services:
  - type: web
    name: subnet-viewer
    runtime: node
    plan: 0.5c-512mb          # legacy name "starter" ($7/mo). Use "free" to test (no disk allowed, sleeps after 15 min)
    region: frankfurt         # oregon (default) | ohio | virginia | frankfurt | singapore; cannot change later
    branch: main
    buildCommand: npm ci --include=dev && npm run build   # vite/tsc are devDependencies
    startCommand: node dist/server/index.js
    healthCheckPath: /healthz
    autoDeployTrigger: commit # commit | checksPass | off (replaces deprecated autoDeploy)
    maxShutdownDelaySeconds: 30
    envVars:
      - key: NODE_VERSION     # highest precedence; else .node-version, .nvmrc, package.json engines.node
        value: 24.24.0
      - key: CHAIN_WS_URL
        value: wss://entrypoint-finney.opentensor.ai:443
      - key: ARCHIVE_WS_URL
        value: wss://archive.chain.opentensor.ai:443
      - key: DATA_DIR
        value: /var/data
      - key: COINGECKO_DEMO_API_KEY
        sync: false           # prompted once in the Dashboard at Blueprint creation; ignored on later syncs
      - key: ADMIN_TOKEN
        generateValue: true   # random base64 256-bit value
    disk:                     # paid plans only; single instance; no zero-downtime deploys
      name: viewer-data
      mountPath: /var/data
      sizeGB: 1               # minimum 1, default 10; can grow, never shrink
```

Validation run (`node validate.mjs render-schema.json …`):
- `render.yaml` VALID.
- The free variant (same file with `plan: free` and no `disk:` block) VALID.
- The legacy variant (`plan: starter`) VALID.
- The negative test `sizeGB: 0` INVALID (as expected).
- **Note:** the schema still accepts `plan: free` *with* a disk. The schema does not enforce the "paid only" rule; Render rejects it at sync time (DOC rule, UNVERIFIED error text).

Blueprint field notes (DOC: blueprint-spec):
- `sync: false` variables are prompted only during initial Blueprint creation and are ignored on later Blueprint updates. They cannot be placed in env groups or preview environments.
- `generateValue: true` produces a base64-encoded 256-bit value.
- `fromDatabase: {name, property: connectionString}`, `fromService: {name, type, property|envVarKey}` and `fromGroup` are also available. Variable interpolation is not supported.
- Other fields: `autoDeployTrigger` (`commit|checksPass|off`), `preDeployCommand` (paid only), `initialDeployHook`, `numInstances`, `scaling` (Pro workspace and above), `rootDir`, `domains`, `previews.generation`.

### 1.10 Free Postgres / Key Value (DOC: render.com/docs/free)

- **Free Postgres expires 30 days after creation**, followed by a 14-day grace period in which you can upgrade, then it is **deleted with its data**. It has a fixed 1 GB, one per workspace, and no backups. The cut from 90 to 30 days took effect 2024-05-20.
- **Free Key Value:** 25 MB RAM, 50 connections, in-memory only (data lost on any restart), one per workspace.
- Do not use either for durable watchlists. Use a disk on a paid plan, or browser `localStorage` plus export/import.

### 1.11 Code: Render-friendly SSE server (from `d_sse.mjs`, run locally on port 10987)

Test results:
- `/healthz` → `{"ok":true,…}`.
- `/events` streamed `retry: 3000`, then `id/event/data` frames and `: ka <ts>` keepalives.
- Reconnecting with `Last-Event-ID: 2` replayed ids 3, 4 and 5 from the ring buffer.

```js
import http from 'node:http';
const PORT = Number(process.env.PORT || 10000);
const KEEPALIVE_MS = Number(process.env.KEEPALIVE_MS || 15000); // Render/HTML spec guidance: ~15 s
const RING_MAX = 500;
let nextId = 1;
const ring = [];               // [{id, event, data}]
const clients = new Set();     // ServerResponse objects
function publish(event, payload) {
  const msg = { id: nextId++, event, data: JSON.stringify(payload) };
  ring.push(msg);
  if (ring.length > RING_MAX) ring.shift();
  const frame = `id: ${msg.id}\nevent: ${msg.event}\ndata: ${msg.data}\n\n`;
  for (const res of clients) {
    if (!res.write(frame)) { /* slow client: back-pressure; drop it or wait for 'drain' */ }
  }
}
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, clients: clients.size, lastId: nextId - 1 }));
  }
  if (url.pathname === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform', // no-transform: ask intermediaries not to re-encode
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',                  // only matters behind Nginx; harmless elsewhere
    });
    res.write(`retry: 3000\n\n`);                 // EventSource reconnect delay hint
    const lastId = Number(req.headers['last-event-id'] || url.searchParams.get('lastEventId') || 0);
    if (lastId) for (const m of ring) if (m.id > lastId) res.write(`id: ${m.id}\nevent: ${m.event}\ndata: ${m.data}\n\n`);
    clients.add(res);
    const ka = setInterval(() => res.write(`: ka ${Date.now()}\n\n`), KEEPALIVE_MS);
    req.on('close', () => { clearInterval(ka); clients.delete(res); });
    return;
  }
  res.writeHead(404).end();
});
server.listen(PORT, '0.0.0.0', () => console.log(`listening on 0.0.0.0:${PORT}`));
// Render sends SIGTERM on deploy/restart and waits maxShutdownDelaySeconds (default 30) before SIGKILL
process.on('SIGTERM', () => {
  for (const res of clients) res.end();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
});
```

With Express 5 (used by this repo) the handler body is the same: `res.writeHead(…)`, `res.write(…)`. If you add the `compression` middleware, exclude `/events` or call `res.flush()` after each write.

### 1.12 Recommendation for this app on Render

**Demo/personal option: Free plan.**
- Expect sleep after 15 idle minutes and a ~1 min cold start.
- History is lost on sleep or restart, so keep the watchlist in the browser (`localStorage`).
- On wake, rebuild state:
  - Read `getAllDynamicInfo` for current values.
  - Optionally backfill the last N blocks of events from the archive endpoint, gently (about 1 req/s per IP).
- An external pinger keeps it awake 24/7 within 750 h, but Render may still restart it at any time.

**Trading option: `0.5c-512mb` ($7) plus a 1 GB disk ($0.25).**
- Always on, with a continuous indexer and SQLite on `/var/data`.
- Each deploy has a few seconds of downtime because of the disk.

**Both options:**
- Stay well inside the 5 GB/month Hobby bandwidth: send compact SSE deltas and serve hashed static assets with long cache headers.
- Give `/healthz` no dependency on the chain.
- Reconnect with backoff and run a stale-head watchdog.

---

## 2. Explorer deep-link formats (VERIFIED by HTTP on 2026-12-21 UTC; script `d_links.mjs`)

Test coldkey: `5FRYKhbmfXPDoHdUUDMx27E3HuMvAzwjzFMMq3rNurUhAyS9`. This is the SN64 owner coldkey (VERIFIED on chain: `subtensorModule.subnetOwner(64)`; TaoMarketCap labels it "Owner64").

| Target | taostats.io | taomarketcap.com |
|---|---|---|
| Subnet | `https://taostats.io/subnets/{netuid}` (200, title "0.0523 · SN64 · Chutes · taostats…"). Tabs: `/chart`, `/metagraph`, `/registration`, `/distribution`, `/weights`, `/statistics`, `/gamma` | `https://taomarketcap.com/subnets/{netuid}` (200). Tabs: `/swaps`, `/holders`, `/miners`, `/validators`, `/weights`, `/tokenomics`, `/conviction`, `/registration` |
| Coldkey / account | `https://taostats.io/account/{ss58}` (200, title "… · Account"). Sub-tabs: `/transfers`, `/transactions`, `/extrinsics`, `/proxies`, `/conviction`, `/claims`. `/stake` and `/history` return 404. | `https://taomarketcap.com/coldkey/{ss58}` (200). `/account/{ss58}` returns 404. |
| Hotkey | `https://taostats.io/account/{ss58}`. `https://taostats.io/hotkey/{ss58}` and `/coldkey/{ss58}` return 200 with `<meta http-equiv="refresh" content="1;url=/account/{ss58}">` (RSC `NEXT_REDIRECT …;307`). | `https://taomarketcap.com/hotkey/{ss58}` (200, "Hotkey … Extrinsics") |
| Validator (hotkey) | `https://taostats.io/validators/{hotkey}` (200) | `https://taomarketcap.com/validators/{hotkey}` (200, "Validator APY") |
| Block | `https://taostats.io/block/{n}` → **307** → `/block/{n}/extrinsics`. `/block/{n}/events` also exists. `/blocks/{n}` also 307s. | `https://taomarketcap.com/blocks/{n}` (200) |
| Extrinsic | `https://taostats.io/extrinsic/{block}-{index}` with a zero-padded 4-digit index (e.g. `/extrinsic/8190016-0017`). An unpadded index (`9770000-1`) also renders. A hash `0x…` renders a page too (resolution by hash UNVERIFIED). `/extrinsics/{id}` returns 404. | `https://taomarketcap.com/extrinsics/{block}-{index}` (padded or unpadded both 200) |
| Event | `https://taostats.io/event/{block}-{index}`. The Next.js route `event/[id]` exists and returns 200, but the page is client-rendered (content UNVERIFIED). Prefer the block or extrinsic link. | no event route found (`/events/{id}` returns 404) |
| tao.app | **Shut down.** Its meta description reads: "TAO.app has shut down. Supported TAO.app links, including legacy formats, automatically forward to the corresponding pages on TaoMarketCap." With curl, `tao.app/subnets/64` → 301 `www.tao.app/subnets/64` → 302 `taomarketcap.com/subnets/64`, and `www.tao.app/account/{ss58}` → 302 `taomarketcap.com/coldkey/{ss58}`. Node `fetch` got 403 (bot protection), so link to TaoMarketCap directly. | — |
| Polkadot.js Apps | `https://polkadot.js.org/apps/?rpc=wss%3A%2F%2Fentrypoint-finney.opentensor.ai%3A443#/explorer/query/{blockNumberOrHash}` (200) | — |

`x.taostats.io/account/{ss58}` returns 301 to `taostats.io/account/{ss58}` (legacy). No Subscan instance exists (`bittensor.subscan.io` returns 404).

Link builders (from `d_links.mjs`, run):

```js
const pad4 = (i) => String(i).padStart(4, '0');
export const taostats = {
  subnet: (netuid, tab) => `https://taostats.io/subnets/${netuid}${tab ? '/' + tab : ''}`,
  account: (ss58, tab) => `https://taostats.io/account/${ss58}${tab ? '/' + tab : ''}`, // coldkey OR hotkey
  validator: (hotkey) => `https://taostats.io/validators/${hotkey}`,
  block: (n) => `https://taostats.io/block/${n}/extrinsics`,
  extrinsic: (block, idx) => `https://taostats.io/extrinsic/${block}-${pad4(idx)}`,
  event: (block, idx) => `https://taostats.io/event/${block}-${pad4(idx)}`,
};
export const taomarketcap = {
  subnet: (netuid, tab) => `https://taomarketcap.com/subnets/${netuid}${tab ? '/' + tab : ''}`,
  coldkey: (ss58) => `https://taomarketcap.com/coldkey/${ss58}`,
  hotkey: (ss58) => `https://taomarketcap.com/hotkey/${ss58}`,
  validator: (hotkey) => `https://taomarketcap.com/validators/${hotkey}`,
  block: (n) => `https://taomarketcap.com/blocks/${n}`,
  extrinsic: (block, idx) => `https://taomarketcap.com/extrinsics/${block}-${idx}`,
};
export const polkadotJs = {
  block: (nOrHash, rpc = 'wss://entrypoint-finney.opentensor.ai:443') =>
    `https://polkadot.js.org/apps/?rpc=${encodeURIComponent(rpc)}#/explorer/query/${nOrHash}`,
};
```

---

## 3. Bittensor economics as of late 2026

### 3.0 Where the docs live now
- `docs.learnbittensor.org` returns **301 → https://bittensor.com/docs**, which serves from `www.bittensor.com`.
- Raw markdown for any page: `https://www.bittensor.com/llms.mdx/docs/<slug>/content.md`. Index: `https://www.bittensor.com/llms.txt`. Full corpus: `https://www.bittensor.com/llms-full.txt` (~4 MB).
- Chain source matching the docs: `https://www.bittensor.com/code/<path>` (search with `/code/search.json?q=`).
- Release notes: `https://www.bittensor.com/releases/v<NNN>-upgrade`.
- `llms.txt` names the repo as `github.com/RaoFoundation/subtensor` (a move from `opentensor/subtensor` is UNVERIFIED).

### 3.1 Timeline of mechanism changes (DOC release notes)

| When | Release | Change |
|---|---|---|
| Feb 2025 | dTAO | Per-subnet alpha tokens and AMM pools. First dTAO block was 4,920,351. |
| Nov 2025 | "Tao Flow" | Emissions allocated by net TAO staking inflows instead of price; negative flow could mean zero emission (OTF X post https://x.com/opentensor/status/1999071691243429968; press coverage). The EMA window is reported inconsistently (30-day vs ~87-day). |
| Dec 2025 | 1st TAO halving | 1 → **0.5 TAO/block** (~3,600 TAO/day). |
| Jul 2026 | **v431** | "Emission between subnets is now allocated purely in proportion to each subnet's moving-average price". TaoFlow stopped driving emission. Conviction-based subnet ownership arrived. "Limit stakes refund leftover TAO … Prefer post-state balances over summing StakeAdded for partial fills." |
| Jul 2026 | **v440** | **Emission gate** (Hill gate around a "bar"). Initial q-mass bar q = 0.61, h = 3, which landed near rank 32. |
| Jul 2026 | **v441** | **Root Reborn**: root yield accumulates in per-validator **baskets** of alpha; shares are **beta (β)** tokens. |
| Aug 2026 | v445–v450 | Conviction normalization: single-hotkey 18% threshold (v447). Root claims, linked orders (v448). Curated beta / `set_root_weights` (v450). |
| Oct 2026 | **v481 (Etao)** | Each subnet sets its own emission weight vector `[burn, recycle, owner, validator, miner]` plus gamma shares. Root's baseline is paid "off the top". |
| late 2026 | v487–v499 | **Gamma**: USD-denominated service credits minted by burning alpha. Transferable gamma, subnet services. |
| Dec 2026 | v500–v505 | Post-quantum keys; immediate coldkey swaps (v500); **Lending pallet** for shorts, longs and buy-longs (v503, switched off at launch); lending v2 (v505). |
| Dec 2026 | v508 | **Pool liquidity tax** (default 0 at upgrade), utilisation-scaled short interest, measured staker yield. |
| Dec 2026 | **v509** | **Credited flow** recording plus an optional flow gate (off at upgrade). |
| Dec 2026 | **v600** | Flow rank = `credited TAO / √(SubnetTAO)`. **This is the live runtime.** |
| proposed | v601 | Conviction-locked collateral for buy-longs, root-tunable fees, 256-position cap. |

On the release index page, v503–v601 are still labelled "Proposed", but the chain runs spec 600. Root also raised the gate rank from 32 to **48** on 2026-11-23 (per https://ownyourmind.ai/tokenomics/bittensor-dtao-subnet-economics/; live value 48 VERIFIED).

### 3.2 Live switches at block 9,768,336, spec 600 (VERIFIED, script `d_flags.mjs`)

| Storage (pallet.item) | Raw | Meaning |
|---|---|---|
| `subtensorModule.priceGateEnabled` | `true` | Stage 2 (Hill price gate) ON |
| `subtensorModule.flowGateEnabled` | `false` | Stage 3 (credited-flow gate) **OFF** |
| `subtensorModule.flowPriceMaturityLambda` | U64F64 `0x…0001_0000…` = **1.0** | Stage 1 maturity discount **ON (full)** |
| `subtensorModule.emissionBarRank` | `48` | θ = 48th-largest positive demand share (rank mode) |
| `subtensorModule.emissionBarQuantile` | U64F64 0.75 | Used only when rank = 0 (q-mass mode), so **unused now** (confirmed in source `subnet_emissions.rs`) |
| `subtensorModule.emissionGateExponent` | 3.0 | Hill exponent h |
| `subtensorModule.emissionGateBar` | U64F64 bits `0x01782ff9bd20ea4b` = **0.005740** | θ ≈ 0.574% demand share; recomputed every 360 blocks |
| `subtensorModule.flowGateTemperature` | 50 | T (ranks) for Stage 3 |
| `subtensorModule.flowStartBlock` | 9,750,434 | Credited-flow accounting began ~2.5 days before the check (≈ 2026-12-18) |
| `flowDecayRate` / `flowMaturityRate` | 432,000 / 216,000 blocks | 60-day decay / 30-day maturity time constants |
| `flowBurnBonusBps` / `flowLockBonusBps` | 0 / 0 | No bonuses |
| `flowCoverCapBps` / `flowShortMinHold` / `flowPendingCoverBps` | 10,000 / 50,400 / 10,000 | Short-cover accounting |
| `subtensorModule.poolLiquidityTaxBps` | **1800** | **18%/yr pool liquidity tax ON** |
| `subtensorModule.taoWeight` | `0x2e147ae147ae147a` (u64/2^64) = **0.18** | Root TAO weight vs alpha |
| `subtensorModule.maxDelegateTake` / `minDelegateTake` | 11,796 (u16/65,535 = **18%**) / 0 | Validator take bounds |
| `subtensorModule.txDelegateTakeRateLimit` | 216,000 blocks | Take changes at most every ~30 days |
| `subtensorModule.stakerYieldHalfLifeBlocks` | 50,400 | 7-day EMA of measured staker yield |
| `subtensorModule.netTaoFlowEnabled` / `taoFlowCutoff` / `flowNormExponent` | true / 0 / 1.0 | Legacy TaoFlow still recorded |
| `subtensorModule.flowEmaSmoothingFactor` | 29,597,889,189,277 (/2^64 = 1.6045e-6) | ≈ 432,000-block (60-day) half-life (interpretation UNVERIFIED) |
| `lending.isShortingEnabled` / `isLongingEnabled` / `isBuyLongingEnabled` | **true / false / true** | Shorts and buy-longs open; cash longs closed |
| `lending.shortFunding` | `"Lift"` | Shorts lift q alpha + L TAO from the pool by default |
| `lending.shortParamsStore` | `{coverBps:40000, maxShortShareBps:1000, maxShortDurationBlocks:2628000}` | Cover 4×; open interest ≤ 10% of pool TAO; ≤ 1 year |
| `lending.longParamsStore` | `{dumpCoverBps:5000, maxLongShareBps:500, maxLongDurationBlocks:2628000, aprBps:1800, rateCapBps:10000}` | |
| `lending.lendingParamsStore` | `{minNotional:250000000, aprBps:1800, yieldMarginBps:500, rateCapBps:20000, chargeIntervalBlocks:1800}` | Minimum position 0.25 TAO; interest charged every 1,800 blocks |
| `lending.totalPositions` | 103 | Open lending positions |

Runtime API methods present in `api.call.subnetInfoRuntimeApi`:
- `getSubnetInfo`, `getSubnetsInfo`, `getSubnetInfoV2`, `getSubnetsInfoV2`
- `getSubnetHyperparams`, `getSubnetHyperparamsV2`, `getSubnetHyperparamsV3`
- `getAllDynamicInfo`, `getDynamicInfo`, `getSubnetState`
- `getAllMetagraphs`, `getMetagraph`, `getSelectiveMetagraph`, `getAllMechagraphs`, `getMechagraph`, `getSelectiveMechagraph`
- `getColdkeyAutoStakeHotkey`, `getSubnetToPrune`, `getSubnetAccountId`, `getNextEpochStartBlock`, `getBlockEmission`
- `getSubnetEmissionWeights`, `getSubnetEmissionWeightsV2`
- `getCreditedFlow`, `getAllCreditedFlow`, `getEmissionGateInfo`, `getAllEmissionGateInfo`, `getFlowParams`

`getFlowParams()` live: `{"startBlock":9750434,"priceGateEnabled":true,"flowGateEnabled":false,"priceMaturityLambda":"0x…0001…","decayRate":432000,"maturityRate":216000,"barRank":48,"barQuantile":"0x…c000…","gateExponent":"0x…0003…","temperature":"0x…0032…","burnBonusBps":0,"flowLockBonusBps":0,"shortMinHold":50400,"coverCapBps":10000,"pendingCoverBps":10000}`.

Excerpt of `d_flags.mjs` (run):

```js
import { ApiPromise, WsProvider } from '@polkadot/api';
const api = await ApiPromise.create({ provider: new WsProvider('wss://entrypoint-finney.opentensor.ai:443', 2500, {}, 60000), noInitWarn: true });
const j = (v) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? x.toString() : x));
const re = /(Flow|Gate|PoolLiquidityTax|Shorting|Longs?Enabled|Lending|BuyLong|EmissionBar|TaoWeight|FeeRate|StakerYield)/i;
for (const [pallet, items] of Object.entries(api.query)) {
  for (const [name, fn] of Object.entries(items)) {
    if (!re.test(name) && !/lending/i.test(pallet)) continue;
    if (fn.creator.meta.type.isPlain) console.log(`${pallet}.${name} =`, j((await fn()).toJSON()));
  }
}
console.log('getFlowParams =', j((await api.call.subnetInfoRuntimeApi.getFlowParams()).toJSON()));
await api.disconnect();
```

U64F64 decoding: the value is a 128-bit `bits` field, so `value = bits / 2^64` (e.g. `0x0000000000000000c000000000000000` → 0.75). A `u64` fraction such as `taoWeight` is `raw / 2^64`. Take values are `u16 / 65535`.

### 3.3 Price, market cap, FDV and liquidity: definitions

**Chain:**
- Each subnet pool is a **Balancer-style weighted pool** with reserves `SubnetTAO` (tao_in) and `SubnetAlphaIn` (alpha_in) and weights bounded to [0.01, 0.99]. Spot price = `(w_alpha / w_tao) × TAO_reserve / alpha_reserve`, which ≈ `tao_in / alpha_in` because injections keep the weights near 0.5/0.5 (DOC: /docs/concepts/emissions, /docs/concepts/staking-pools).
- The swap fee is `amount × FeeRate / 65535` (default 33 ≈ 0.05%). It is taken on the input side and paid to the block author.
- Minimum stake is 2,000,000 rao (0.002 TAO). The existential deposit is 500 rao. 1 TAO = 1e9 rao. Alpha also uses 9 decimals (rao units of alpha). Gamma uses 1e9 units per gamma.
- The **moving (EMA) price** (`SubnetMovingPrice`) drives emission shares and pruning.
  - `ema_alpha = base_alpha × blocks_since_start / (blocks_since_start + halving_blocks)`, with `halving_blocks` default 201,600 (~4 weeks). New subnets therefore adapt slowly.
  - "The spot price feeding the EMA is capped at 1.0."
- **Supply:** each alpha has a 21M cap and its own halving schedule.
  - `alpha_out` (`SubnetAlphaOut`) includes staked alpha, protocol-owned alpha (`SubnetProtocolAlpha`, from chain buybacks), pending emissions, escrow, and **burned alpha** (`AlphaBurned`; burning does not reduce issuance).

**Explorer definitions (VERIFIED by reverse-engineering live payloads, blocks ~9,768,310–9,768,330):**

| Metric | taostats | TaoMarketCap (tao.app successor) |
|---|---|---|
| Price | `tao_in / alpha_in` (field `price`; e.g. SN8 0.037522741 = tin/ain) | `price` plus `subnet_moving_price` (EMA) in page data |
| Market cap | **`price × (alpha_in + alpha_out − AlphaBurned)`**. Ratio 1.00001–1.00006 on SN8, SN51, SN64, SN120. Taostats' `alpha_out` field = stake + protocol alpha (it excludes burned alpha and lending custody) | **`price × (alpha_in + alpha_out − AlphaBurned − SubnetProtocolAlpha)`**. Its `total_supply` field = `alpha_in + alpha_out − burned` (SN51 5,306,541.77 exactly). Displayed "Market Cap" and "Total Supply" subtract protocol alpha (SN51 4.65M, SN64 6.02M, SN120 4.17M) |
| FDV | `price × 21,000,000` (doc: "Price * Max Supply (which is 21M tokens)") | `price × 21M` (SN64 τ1.1M) |
| Total issued | `total_alpha` = `alpha_in + alpha_out` (SN64 6.98M) | — |
| Liquidity | `2 × tao_in` = `tao_in + alpha_in × price` (ratio 1.000000 on all 4 subnets) | "Liquidity" shows alpha_in and tao_in |
| Emission | Doc: "share of per-block TAO emission: its price EMA, normalized across subnets, then passed through the emission gate". API field `emission` = **TAO injected into the pool per block (rao)**; `excess_tao` = **chain-buy TAO per block (rao)**. SN64: 6,725,515 + 28,761,087 rao/block → "Tao Injected" 48.42 TAO/day + "Tao Chain Buys" 207.08 TAO/day = "Tao Emission Total" 255.50 TAO/day = 7.10% of 3,600 | "Emission Split" shows the Etao vector (SN64 18/41/41, SN51 9/31/60) |
| Liquidation price | `liquidation_price`. Docs: subnets registered at or before block 8,334,450 use `tao_in / (staked + protocol)`; newer ones `tao_in / (staked + protocol + alpha_in)`. SN64 0.0545027 = 178,893.55 / 3,282,300.28 (VERIFIED) | "Sell-Off Price" (SN64 τ0.023256; formula UNVERIFIED) |
| Sentiment | SSI 0–100, 7 weighted components (§5) | — |

For the formulas `btcli` uses (`price × (alpha_in + alpha_out)`) and a "holders-only" market cap, see A_market.md §6.2.

Worked numbers for SN64 (Chutes):

| Input | Value |
|---|---|
| price | 0.0523372 τ |
| alpha_in | 3,418,096 |
| alpha_out (chain) | ≈ 3,561,549 |
| burned | 279,518 |
| protocol | 679,233 |
| staked | 2,603,067 |
| tao_in | 178,893.5 τ |

| Definition | Market cap |
|---|---|
| btcli | 365.3K τ |
| taostats | 350.7K τ ($59.12M at ~$168.6) |
| TaoMarketCap | 315.1K τ |
| FDV | 1.099M τ |

### 3.4 How TAO emission reaches subnets (DOC /docs/concepts/emissions, /docs/design/credited-flow; live values from §3.2)

1. **Block emission** is 0.5 TAO per block after the Dec 2025 halving. Halvings trigger on total-issuance thresholds (10.5M, 15.75M, …), so **recycling pushes halvings out**.
2. **Demand share:** `demand_share_i = price_ema_i / Σ price_ema` over eligible subnets. Burning or recycling miner emission does not change it.
3. **Stage 1 (maturity discount, λ = 1 live):**
   - `p_eff_i = p_i × max(0, 1 − λ × min(U_i, τ_i)/τ_i)`, with `τ_i = SubnetTAO` and `U_i = FlowUnmatured.withheld + pending initial funding`.
   - Recent buys that have not matured (30-day maturity constant) **discount** the price used for emission. A pump does not raise emission share at once.
4. **Stage 2 (Hill price gate, ON):**
   - `gate_i = 1 / (1 + (θ / s_i)^h)`, `final_i = s_i × gate_i / Σ(s × gate)`, with h = 3.
   - θ is the **48th-largest** positive share (rank mode), recomputed every 360 blocks.
   - A subnet exactly at θ keeps half its weight. Well above θ it keeps ~all; deep below θ it keeps ~0.
   - If every gated share rounds to zero, the ungated shares are restored.
5. **Stage 3 (flow gate, OFF):**
   - When enabled, eligible subnets are ranked by `R / √SubnetTAO` (R = signed credited TAO) and the price-stage weight is multiplied by `g(r) = 1 / (1 + exp((r − K)/T))`, with K = 48 (midpoint) and T = 50.
   - Example values: g(1) = 0.719, g(48) = 0.5, g(96) = 0.277.
   - "Read-only views show the new ranks even when the flow gate is off."
6. Disabled subnets (`SubnetEmissionEnabled = false`) get no TAO-side share and their pools get no injection. Participant-side `alpha_out` still accrues.
7. **Per-block pool side:**
   - `tao_in` is injected together with `alpha_in ≈ tao_in / price`. Weights absorb the imbalance, so the price does not move.
   - The injection is capped at `root_proportion × alpha_emission`, where `root_proportion = (root_tao × tao_weight) / (root_tao × tao_weight + alpha_issuance)`.
   - **Excess TAO is used to buy the subnet's alpha** ("chain buys"; it accumulates as protocol-owned alpha). Mature subnets therefore get mostly buybacks: SN64 gets 207 TAO/day in chain buys against 48 TAO/day injected.
8. **Participant side:**
   - Up to 1 alpha per block (at the subnet's halving rate) goes into `alpha_out` and is split by the **Etao vector** `[burn, recycle, owner, validator, miner]` plus gamma shares.
   - Default 18% owner, 41% validators, 41% miners.
   - Root's baseline `V0 × x/(x + A)` (V0 = 0.41, x = root_tao × TaoWeight, A = alpha issuance) is paid off the top of the validator slot.
   - Paid at each epoch (tempo default 360 blocks; at most 2 epochs per block).
   - Root alpha is paid only when the Σ of EMA prices of eligible non-root subnets exceeds 1.0; otherwise it is recycled.
9. **Validator stake weight** is `alpha_stake + tao_stake × 0.18`. Within dividends, TAO stakers get `τw/(α + τw)`. Validator take (0–18%) is deducted first.

### 3.5 Glossary of late-2026 terms (short, sourced)

- **TaoFlow / net-flow emission (legacy, Nov 2025 → Jul 2026):**
  - Emission share followed the EMA of net TAO staking flow (stake minus unstake); negative flow could get zero emission.
  - Replaced in **v431** by the moving price (DOC v431 notes).
  - The chain still records `SubnetTaoFlow` (per-block accumulator) and `SubnetEmaTaoFlow` ("EMA of net TAO flow, in rao per block"; query `subnet-tao-flows`). This is useful as a **flow indicator**, but it is not an emission input.
- **Credited flow (v509/v600):** a subnet-level signed net flow in rao with LIFO maturity (DOC /docs/design/credited-flow).
  - `N` = `FlowNet`, decayed with τd = 432,000 blocks (60 d).
  - `U` = `FlowUnmatured` (purchases not yet matured; τm = 216,000 blocks, 30 d).
  - `R = N − U` = credited TAO.
  - Buys, root-basket buys and bonded registration collateral get 0% up-front credit and mature over time. Sells, unstakes and cross-subnet swaps debit immediately.
  - Registration burns and gamma mints count 100% immediately. Standalone conviction locks create no flow event. Transfers and coldkey swaps are neutral.
  - Read with `getCreditedFlow(netuid)` → `(start_block?, flow_gate_enabled, N, U_bits, R_bits)` and `getAllCreditedFlow()` → `Vec<(netuid, N, U_bits, R_bits, flow_rank)>`.
  - `getEmissionGateInfo` gives a per-stage breakdown: `raw_price`, `unmatured_u`, `initial_funding_u`, `effective_price`, `price_gate_mult`, `flow_rank`, `flow_gate_mult`, `final_weight`. A_market.md §4.3–4.6 has decoded samples.
- **Emission gate (v440):**
  - A Hill gate around bar θ. At first θ came from a q-mass bar (q = 0.61, ~rank 32); it now uses rank mode with N = 48.
  - v440 notes, computed on the July 2026 snapshot: top-8 emission went from 32.8% to 52.7%; below-bar subnets from 38.4% to 12.5%.
  - "A subnet at rank 36 that grows its demand 10% gains roughly 26% more emission."
- **Liquidity tax (v508, live 18%/yr):**
  - "Each block, every non-root subnet burns the same fraction of `SubnetTAO` and `SubnetAlphaIn` so the pool price is unchanged."
  - `f = 1 − (1 − r)^(1/BLOCKS_PER_YEAR)`, so r = 0.18 gives f = 7.55e-8 per block, **0.0544% per day**, 1.62% per 30 days.
  - The removed TAO leaves `TotalIssuance` and `TotalStake`; root is untaxed; reserves stay at or above 1e6 rao.
  - SN64 loses ≈ **97 TAO/day** of pool TAO to the tax, against ~48 TAO/day injected.
  - Taostats `pool_tax_tao_total` on four subnets implies **~4.2–4.35 days** at 18%. Activation was therefore around **2026-12-16/17** (inferred, UNVERIFIED exact block).
- **Lending, shorts and longs on alpha (v503+):**
  - **Shorts** (live ON, lift-funded):
    - The chain lifts `q` alpha and `L = q×T/R` TAO from the pool, sells the `q` alpha into the pool (proceeds `P`), and the holder posts collateral `C`.
    - Cover rule: `C + P ≥ 4 × max(P, q × max(spot, ShortSlowPrice))`, where `ShortSlowPrice` has a 25-block half-life.
    - Interest base is `B = max(P, q × ShortSlowPrice)`. The rate scales with utilisation of the cap up to 200%. Interest is burned as TAO.
    - Ends at close, expiry (max 1 year live), default or deregistration.
    - When the chain closes a short, pool gains above `P` are burned (anti-squeeze rule).
    - Open interest is capped at `max_short_share_bps` of pool TAO (live 10%).
    - Minimum notional is 0.25 TAO live (the docs default is 10 TAO).
    - At most one short per coldkey per subnet, and at most 32 positions per holder (raised to a 256 cap in v601).
  - **Cash longs** (live OFF): lock alpha collateral, the pool lifts `L` TAO plus matching alpha (price unchanged, pool thinner), and the holder receives the TAO. Intended for "team TAO raise".
  - **Buy-longs** (live ON): leveraged long. Lifted TAO buys alpha from the same pool, and the bought alpha is locked with the collateral.
  - Sources: /docs/lending/SPEC-v2.3, /docs/lending/SPEC-longs. Taostats pool data exposes `lifted_tao_short`, `lifted_tao_long`, `residual_alpha`. SN64 had τ0.370 "lent out" and SN120 had 3,527 TAO of long lift.
- **Beta basket (Root Reborn, v441):**
  - Each root validator runs one fund ("basket") holding real alpha stake, held in escrow, from root dividends.
  - Stakers own **β** shares. The raw count is divided by 1e9 for display, and a new fund starts at 1 TAO per β. TAO value = `β × fund value / total β`.
  - Validators rebalance with `swap_basket` (trader proxy, guardrails). These rebalances are **large alpha trades to watch**.
  - Claims sell your slice and stake the TAO to root. Nothing auto-claims.
  - The chain serves a basket index, display prices and staker yield via `betaBasket` RPCs (DOC /docs/concepts/beta-tokens, /docs/guides/root-reborn).
- **Gamma (v487+):**
  - USD-valued service credits: "One gamma is minted for each dollar the burned alpha is worth", using the on-chain TAO/USD oracle.
  - It can be minted with TAO (buy and burn) or from stake. It is held in deposits keyed by hotkey and spent at subnet services.
  - It cannot be converted back. Subnets can direct emission shares to other subnets' gamma.
  - For traders, gamma minting is **buy pressure plus an alpha burn**, and it counts 100% toward credited flow (DOC /docs/guides/gamma).
- **Conviction locks / ownership:**
  - A lock is a floor on unstaking; locked alpha keeps earning.
  - Conviction accrues to a chosen hotkey. In perpetual mode it approaches the locked mass with a ~43-day time constant (`MaturityRate` 311,622 blocks on mainnet). Decaying locks unlock with a ~130-day constant (934,866 blocks).
  - Locks credited to the owner's own hotkey mature instantly.
  - After a subnet is **1 year old**, ownership (including the owner cut) can transfer to a single hotkey whose conviction exceeds **18% of eligible alpha** (`SubnetAlphaOut − SubnetProtocolAlpha − AlphaBurned`) (DOC /docs/guides/conviction; v431, v447).
  - `ownerCutAutoLockEnabled(netuid)` auto-locks each owner-cut payout. **SN64 = true** (VERIFIED, `d_owner.mjs`).
- **MEV shield:** large trades can be submitted encrypted (ML-KEM-768) and appear only when included in a block, so there is no mempool front-run signal (DOC /docs/concepts/staking-pools; see B_events.md §4.5).
- **Deregistration:**
  - When the subnet cap is exceeded, the non-immune subnet with the lowest moving price is dissolved. Immunity lasts `NetworkImmunityPeriod`, 432,000 blocks (~60 d) by default.
  - Holders are paid `alpha × liquidation price` in TAO. Protocol and pool-reserve slices are recycled (taostats docs /docs/concepts/subnets/subnet-deregistration).

---

## 4. TAO/USD price sources

**Primary: on-chain oracle (see A_market.md §5.1).**
- `api.query.subtensorModule.taoUsdPrice()` → `{accepted, feed, fedAt}` in 1e9 units per USD.
- It is fed about every 25 blocks (5 min). It drives gamma minting.

**Fallback 1: CoinGecko simple price (VERIFIED live 2026-12-21).**
- `GET https://api.coingecko.com/api/v3/simple/price?ids=bittensor&vs_currencies=usd&include_24hr_change=true&include_market_cap=true&include_24hr_vol=true&include_last_updated_at=true`
- Response: `{"bittensor":{"usd":169.07,"usd_market_cap":1983763950.38,"usd_24h_vol":77216281.61,"usd_24h_change":-3.2468,"last_updated_at":1797824510}}`. Headers: `Cache-Control: max-age=30, public, must-revalidate, s-maxage=60`, `access-control-allow-origin: *`.
- Coin id is `bittensor`. Up to 515 ids per request (DOC https://docs.coingecko.com/reference/simple-price). Optional `precision=full|0..18`.

| Mode | Auth | Rate limit | Monthly | Notes |
|---|---|---|---|---|
| Keyless public | none ("Do NOT include x-cg-demo-api-key") | "~5 calls/min (dynamic, varies by server load)", an IP-shared pool | — | "not suitable for production workloads, scheduled polling". Attribution required. https://docs.coingecko.com/docs/keyless-public-api |
| Demo (free signup) | header `x-cg-demo-api-key` (or `?x_cg_demo_api_key=`). Same base `https://api.coingecko.com/api/v3/` | **100 calls/min** | **10,000 credits/month** (each HTTP 200 costs 1) | Data freshness "from 60 sec". Attribution "Data provided by CoinGecko" with a link required. https://docs.coingecko.com/demo/reference/authentication, https://www.coingecko.com/en/api/pricing |
| Paid | header `x-cg-pro-api-key`, base `https://pro-api.coingecko.com/api/v3` | 300–2,500/min | 100k+ | — |

Budget: one call every 5 min is ~8,640 calls/month, which fits the Demo quota. Older pages say Demo is 30/min; the current pricing page says 100/min.

**Fallback 2: exchanges, no key (VERIFIED live from this machine).**
- **Coinbase Exchange** `https://api.exchange.coinbase.com/products/TAO-USD/ticker` → `{"price":"169.13","time":…}`. Public endpoints allow ~10 req/s per IP (https://docs.cdp.coinbase.com/exchange/rest-api/rate-limits).
- **Kraken** `https://api.kraken.com/0/public/Ticker?pair=TAOUSD` → `result.TAOUSD.c[0]`. Note: `o` is today's UTC open, not a rolling 24 h value.
- OKX `https://www.okx.com/api/v5/market/ticker?instId=TAO-USDT` and MEXC `https://api.mexc.com/api/v3/ticker/price?symbol=TAOUSDT` are USDT pairs.
- CoinPaprika `https://api.coinpaprika.com/v1/tickers/tao-bittensor?quotes=USD` also worked.
- **Binance** `api.binance.com` returned 200 from this machine, but it returns **HTTP 451 for US IPs** (forum reports, e.g. https://dev.binance.vision/t/api-error-451-unavailable-for-legal-reasons/13828). Render oregon, ohio and virginia are US regions, so do not depend on Binance.

Code (`d_price.mjs`, run; output `{source:'coingecko', usd:168.87, change24hPct:-3.34, …}`; coinbase 168.75; kraken 168.87):

```js
const sources = [
  { name: 'coingecko',
    url: 'https://api.coingecko.com/api/v3/simple/price?ids=bittensor&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true',
    headers: process.env.COINGECKO_DEMO_API_KEY ? { 'x-cg-demo-api-key': process.env.COINGECKO_DEMO_API_KEY } : {},
    parse: (j) => ({ usd: j.bittensor.usd, change24hPct: j.bittensor.usd_24h_change, ts: j.bittensor.last_updated_at * 1000 }) },
  { name: 'coinbase', url: 'https://api.exchange.coinbase.com/products/TAO-USD/ticker',
    headers: { 'User-Agent': 'subnet-viewer' },
    parse: (j) => ({ usd: Number(j.price), change24hPct: null, ts: Date.parse(j.time) }) },
  { name: 'kraken', url: 'https://api.kraken.com/0/public/Ticker?pair=TAOUSD', headers: {},
    parse: (j) => { const t = j.result.TAOUSD;
      // t.o is today's opening price (00:00 UTC), so this is change since the UTC day open, not a rolling 24h change
      return { usd: Number(t.c[0]), change24hPct: null, changeSinceUtcOpenPct: (Number(t.c[0]) / Number(t.o) - 1) * 100, ts: Date.now() }; } },
];
export async function getTaoUsd({ timeoutMs = 8000 } = {}) {
  const errors = [];
  for (const s of sources) {
    try {
      const r = await fetch(s.url, { headers: s.headers, signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const p = s.parse(await r.json());
      if (!Number.isFinite(p.usd) || p.usd <= 0) throw new Error('bad price');
      return { source: s.name, ...p };
    } catch (e) { errors.push(`${s.name}: ${e.message}`); }
  }
  throw new Error('all TAO/USD sources failed: ' + errors.join('; '));
}
```

A **taostats API** (`https://api.taostats.io/v1/...`, header `Authorization: <key>`) has a free tier with unpublished limits. It is useful only for optional history; its pools endpoint returns `market_cap`, `liquidation_price` and lending fields.

---

## 5. What subnet traders watch: concrete feature ideas (with justification and data source)

**Evidence base:**
- **Taostats Pro alerts** (https://taostats.io/docs/understanding-taostats/taostats-pro/alerts, reviewed 2026-12-08) offer eight types: Subnet Price, Portfolio Value, TAO Price, **Wallet Trade** (min amount; limit orders included), **Transfer Out**, **Coldkey Swap**, **Subnet Change** (rename, symbol, owner or owner-hotkey change, dissolution, deregistration) and **Runtime Upgrade**. The **free plan cannot create alerts**, which is a gap this app can fill.
- **Taostats Subnet Sentiment Index** (https://taostats.io/docs/understanding-taostats/subnets/sentiment): `SSI = 0.25·Buy/Sell Pressure + 0.20·Price Momentum (1h 10%, 1d 30%, 1w 40%, 1m 20%) + 0.15·Volume Trend + 0.15·Tao Flow (staked/pool ratio 60%, 7-day liquidity trend 40%) + 0.10·Emissions Yield (penalises high yield with falling price, "farm and dump") + 0.10·Rank Momentum + 0.05·Participation Breadth`. Each component is passed through a sigmoid: `100/(1+e^{-(v−c)/s})`.
- **Owner-exit risk:** on 2026-04-09 Covenant AI left Bittensor. TAO fell **15% ($338 → $285) in ~2 h** (The Block, https://www.theblock.co/post/396959/covenant-ai-exits-bittensor-tao). Allegations followed about large, visible alpha sales on its subnets; reported sizes vary and are UNVERIFIED. Steeves then promised "lock-based subnet ownership" so investors can see owner unlocks, which became conviction locks and `owner_cut_auto_lock_enabled`.
- **Concentration and subsidy analyses** (https://sawinyh.com/blog/bittensor-tao-tokenomics/, Apr 2026): top-10 subnets ≈ 56% of emissions; stake Gini often 0.95+; 18% owner emissions are a standing reason to sell.
- **https://ownyourmind.ai/tokenomics/bittensor-dtao-subnet-economics/** (updated 2026-12-11):
  - Watch the EMA price relative to the gate bar. Per the article, 48 of 135 subnets are at or above the bar and hold 77.2% of demand share.
  - Pool depth and slippage matter.
  - Deregistration "can suffer up to 96.875% loss".
  - Chain buys took 64.8% of new TAO.

**Feature list:**

| # | Feature | Why (justification) | How / data source |
|---|---|---|---|
| 1 | **Subnet block card** (one per watched netuid) showing price (spot + EMA), 1h/24h/7d %, market cap (taostats basis plus TaoMarketCap/circ toggle), FDV, TAO in pool, 24h buy/sell TAO, buyers/sellers, net flow, emission % and TAO/day split (injected vs chain buys), gate status, sentiment | The metrics explorers put first (§3.3). Lets you scan many subnets at once. | `getAllDynamicInfo` per block (A_market.md); events (B_events.md); USD from the oracle |
| 2 | **Large-trade feed + alerts**: thresholds in TAO **and as % of pool TAO** (price impact), per subnet or global | Whales move thin pools. Taostats "Wallet Trade" alerts start at 1 TAO / $100. Sample 24h activity on SN64 was 173 buys / 111 sells and 771.6 τ bought vs 3,145.2 τ sold, so trades of tens of TAO matter | Stake/unstake/move/swap events, decoded per block |
| 3 | **Owner tracker**: owner coldkey and hotkey; owner cut accrued/pending; owner stake and lock status; owner sells and transfers; owner key changes | Owner selling is the #1 tail risk (Covenant episode). Etao lets owners set the cut from 0 to 33%. Auto-lock and conviction make owner liquidity visible | `subtensorModule.subnetOwner(n)`, `subnetOwnerHotkey(n)` (SN64: owner 5FRYK…yS9, hotkey 5CS3g6nV…2xbV, VERIFIED), `subnetOwnerCutAccrued`, `pendingOwnerCut`, `ownerCutAutoLockEnabled`, `lock`/`hotkeyLock`/`decayingLock`, `coldkeySwapAnnouncements`/`coldkeySwapDisputes`, `subnetIdentitiesV3` (names present in metadata, VERIFIED) |
| 4 | **Coldkey watchlist** with labels: positions across subnets (spot value and realizable value via quote), trades, transfer-outs, coldkey-swap alerts | Mirrors the taostats Pro paid feature, free here | Stake queries + events; `simSwap` quotes |
| 5 | **Net flow panel**: rolling 1h/24h/7d net TAO (buys − sells) from events; chain `SubnetEmaTaoFlow`; **credited flow R and flow rank** (`getAllCreditedFlow`) | The flow gate is OFF but fully computed. Root said "We will enable the flow gate separately" (v509). Ranks are visible now, so this is a leading indicator of emission changes | Events + runtime API |
| 6 | **Emission-gate monitor**: demand share vs θ (rank 48), price-gate multiplier, "distance to bar", alert when a subnet crosses the bar | Emission falls off sharply below the bar. Growth near the bar is "the best-paid move" (v440 notes) | `getAllEmissionGateInfo` (fields in §3.5) |
| 7 | **Moving vs matured price** | With λ = 1, fresh buys are discounted for emission until they mature (30 d). Shows when price strength is not yet emission strength | `getEmissionGateInfo` (`raw_price`, `effective_price`, `unmatured_u`) |
| 8 | **Slippage / exit-liquidity calculator**: quote buy/sell of N TAO; "max size within X% impact"; MEV-shield hint for large orders | Price impact grows with size relative to the pool. Fee is 0.05%. Docs recommend limit orders plus shielding for large swaps | Runtime swap simulation (A_market.md §3) |
| 9 | **Liquidity trend**: TAO/day removed by the pool tax vs injected vs chain buys; 7-day change in TAO in pool | The 18%/yr pool tax (live) slowly drains depth (SN64 ≈ 97 τ/day), so slippage rises over time | `poolLiquidityTaxBps`, per-block reserves; taostats `pool_tax_*` fields as a cross-check |
| 10 | **Chain buyback meter**: excess TAO spent buying alpha per day and protocol-owned alpha growth | Structural buy pressure. It dominates on mature subnets (SN64: 207 τ/day vs 48 τ/day injected) | DynamicInfo emission fields / A_market.md §4.4 |
| 11 | **Emission split (Etao) + change alerts**: owner/validator/miner/burn/recycle/gamma | Burn or recycle reduces sell pressure; a high owner cut means potential sell pressure. Changes are rate-limited (360 blocks) | `getSubnetEmissionWeightsV2(netuid)` |
| 12 | **Yield panel**: staker yield EMA (7-day half-life), validator take (≤ 18%, change limit 30 days), "yield vs price trend" warning | High yield with a falling price is a "farm and dump" pattern (SSI) | `subnetStakerYieldEma`, delegate info |
| 13 | **Holder concentration + conviction**: top-N holders, HHI/Gini, owner %, protocol and burned alpha, conviction leaderboard and **takeover risk** (single hotkey > 18% of eligible alpha, subnet > 1 year) | Concentrated stake means exit risk; contested ownership changes who receives the owner cut | Stake maps; conviction storage (`lock*`); taostats "Conviction table" as a reference |
| 14 | **Deregistration risk**: pruning rank (lowest EMA among non-immune), immunity left, **liquidation price vs spot** (premium or discount) | Dissolution pays alpha × liquidation price. The bottom of the ranking carries the risk | `getSubnetToPrune`, `NetworkImmunityPeriod`, reserves |
| 15 | **Lending dashboard**: open short interest vs cap (10% of pool TAO), lifted TAO (shorts, buy-longs), utilisation-scaled rate, defaults, squeeze burns, residual alpha | Shorts and buy-longs are live. Positioning and squeeze risk are new signals | `lending.*` storage/events; `lendingRuntimeApi.marketV2` (A_market.md §6.4) |
| 16 | **Basket (root) flows**: `swap_basket` rebalances by root validators; root dividends accruing per subnet | Baskets hold alpha earned by root, so validator rebalancing is concentrated flow | Basket events and RPCs (UNVERIFIED names; see B_events.md) |
| 17 | **Gamma activity**: gamma minted (alpha burned) per subnet, gamma price | Real-demand proxy plus a supply burn; counts toward credited flow | Gamma events/storage |
| 18 | **Sentiment index** (re-implementation of SSI from own data) | Composite score that is easy to read; matches what taostats users know | §5 formula; 7-day history store |
| 19 | **Governance / runtime watch**: spec-version changes, root parameter changes (gate rank, pool tax, flow-gate enable, lending switches) | The economics change often (gate rank 32→48 on 2026-11-23; pool tax enabled ~2026-12-16; v509/600 in Dec) | `api.runtimeVersion`, `system.CodeUpdated`, sudo/admin events, `getFlowParams` diffs |
| 20 | **Halving clocks**: TAO (issuance thresholds) and per-subnet alpha halving | Alpha halvings cut participant emission and therefore sell pressure; a TAO halving halves injections | Issuance storage (UNVERIFIED names) |
| 21 | **Alerts delivery**: in-app toasts, browser Notification API, optional Discord/Telegram webhooks; cooldowns like taostats (15 m / 1 h / 3 h / 12 h / 1 d) | Taostats charges for alerts | Server rule engine on the event stream |
| 22 | **Deep links** to taostats and TaoMarketCap from every address, block, extrinsic and subnet; one-click copy | Fast verification | §2 builders |

UI ideas for the light/dark theme:
- Card tint by 24h change.
- A buy/sell pressure bar.
- A 7-day sparkline.
- Badges: "Below gate", "Dereg risk", "Owner sold 24h", "Shorts > 5% cap", "Flow rank #k".
- A whale ticker strip across the top.
- Toggles for TAO/USD and for the market-cap definition.
- Colors from CSS variables, with `prefers-color-scheme` plus a manual toggle.

---

## 6. UNVERIFIED items (explicit)
- Whether a free service's **outbound** chain WebSocket traffic or Render's health checks count as "inbound traffic" for spin-down. Assume they do not.
- Whether Render's load-balancer compression buffers `text/event-stream`. Test on a deploy; `no-transform` is a hint only.
- Whether a free service with a busy chain subscription would hit the "uncommonly high volume" suspension threshold. No number is published.
- Render's error message when `plan: free` is combined with `disk`. The schema accepts it; the docs say free cannot have disks.
- Whether `@polkadot/api` `WsProvider` restores every subscription after a Render-initiated TCP reset. Add a watchdog regardless.
- Whether taostats `/event/{block}-{idx}` renders data (client-side page); whether `/extrinsic/0x<hash>` resolves by hash.
- The TaoMarketCap "Sell-Off Price" formula.
- The exact pool-tax activation block. ~2026-12-16/17 is inferred from taostats totals.
- The interpretation of `flowEmaSmoothingFactor` as a 60-day half-life.
- The exact rate limits of the taostats free API tier; vendor RPC free tiers.
- The repo move to `RaoFoundation/subtensor` (stated only in bittensor.com `llms.txt`).
- Allegations about Covenant/owner sale sizes. Only the 15% TAO drop is from a news source.

## 7. Sources
- Render:
  - https://render.com/docs/free
  - https://render.com/changelog/free-web-services-now-remain-active-while-receiving-websocket-messages
  - https://render.com/docs/websocket
  - https://render.com/docs/render-vs-heroku-comparison
  - https://render.com/articles/sse-vs-websockets-llm-streaming
  - https://render.com/docs/outbound-connection-resets
  - https://render.com/docs/outbound-ip-addresses
  - https://render.com/docs/disks
  - https://render.com/docs/blueprint-spec
  - https://render.com/schema/render.yaml.json
  - https://render.com/docs/compute-plans-update
  - https://render.com/pricing
  - https://render.com/docs/outbound-bandwidth
  - https://render.com/docs/node-version
  - https://render.com/docs/environment-variables
  - https://render.com/docs/web-services
  - https://render.com/docs/health-checks
  - https://render.com/articles/do-render-apps-sleep-or-have-cold-starts
  - https://jwatte.com/blog/render-com-platform-review/
- Explorers:
  - https://taostats.io (live pages)
  - https://taostats.io/llms.txt
  - https://taostats.io/docs/understanding-taostats/subnets/subnet-pages
  - https://taostats.io/docs/understanding-taostats/subnets/subnets
  - https://taostats.io/docs/concepts/glossary
  - https://taostats.io/docs/understanding-taostats/subnets/sentiment
  - https://taostats.io/docs/understanding-taostats/taostats-pro/alerts
  - https://taostats.io/docs/concepts/subnets/subnet-deregistration
  - https://taostats.io/docs/api-reference/subnets/get-subnets-pools
  - https://taomarketcap.com
  - https://www.tao.app (shutdown notice)
- Bittensor:
  - https://www.bittensor.com/llms.txt
  - https://www.bittensor.com/docs/concepts/emissions
  - https://www.bittensor.com/docs/concepts/emission-weights
  - https://www.bittensor.com/docs/concepts/money
  - https://www.bittensor.com/docs/concepts/staking-pools
  - https://www.bittensor.com/docs/concepts/beta-tokens
  - https://www.bittensor.com/docs/guides/root-reborn
  - https://www.bittensor.com/docs/guides/gamma
  - https://www.bittensor.com/docs/guides/conviction
  - https://www.bittensor.com/docs/guides/etao
  - https://www.bittensor.com/docs/guides/running-a-node
  - https://www.bittensor.com/docs/design/credited-flow (in llms-full.txt)
  - https://www.bittensor.com/docs/lending/SPEC-v2.3
  - https://www.bittensor.com/docs/lending/SPEC-longs
  - https://www.bittensor.com/docs/query/subnet-tao-flows
  - https://www.bittensor.com/docs/hyperparameters/owner-cut-auto-lock-enabled
  - https://www.bittensor.com/releases/v431-upgrade
  - https://www.bittensor.com/releases/v440-upgrade
  - https://www.bittensor.com/releases/v503-upgrade
  - https://www.bittensor.com/releases/v509-upgrade
  - https://www.bittensor.com/releases/v600-upgrade
  - https://www.bittensor.com/releases/v601-upgrade
  - https://www.bittensor.com/code/pallets/subtensor/src/coinbase/subnet_emissions.rs
  - https://x.com/opentensor/status/1999071691243429968
- Articles:
  - https://ownyourmind.ai/tokenomics/bittensor-dtao-subnet-economics/
  - https://sawinyh.com/blog/bittensor-tao-tokenomics/
  - https://www.theblock.co/post/396959/covenant-ai-exits-bittensor-tao
- Prices:
  - https://docs.coingecko.com/docs/keyless-public-api
  - https://docs.coingecko.com/demo/reference/authentication
  - https://www.coingecko.com/en/api/pricing
  - https://docs.coingecko.com/reference/simple-price
  - https://docs.cdp.coinbase.com/exchange/rest-api/rate-limits
  - https://api.kraken.com/0/public/Ticker?pair=TAOUSD
  - https://dev.binance.vision/t/api-error-451-unavailable-for-legal-reasons/13828
- RPC vendors (claims only): https://onfinality.io/networks/bittensor-finney
