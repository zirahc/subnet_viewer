/**
 * Smoke test of a running server's HTTP API and live stream (development tool):
 *
 *   npx tsx scripts/smoke-api.ts [baseUrl=http://localhost:8080] [streamSeconds=40]
 *
 * SMOKE_AUTH=user:password  when the server has APP_PASSWORD set (also checks the 401).
 *
 * Calls every endpoint with valid and invalid parameters and checks statuses, shapes,
 * security headers, the SPA fallback and that the SSE stream delivers hello, block,
 * ticks and txs (and snapshot when the window is long enough). Changes nothing
 * except marking alerts read and saving the current config unchanged; the
 * notification test only runs for channels that are not configured, so nothing is
 * sent. Exit code 1 when a check fails.
 */

const base = (process.argv[2] ?? 'http://localhost:8080').replace(/\/+$/, '');
const streamSeconds = Number(process.argv[3]) > 0 ? Number(process.argv[3]) : 40;
const auth = process.env.SMOKE_AUTH ?? null;
const authHeader = auth ? `Basic ${Buffer.from(auth).toString('base64')}` : null;

let failures = 0;
let passes = 0;

function check(ok: boolean, what: string, detail?: string): boolean {
  if (ok) passes++;
  else failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}${!ok && detail ? `  (${detail})` : ''}`);
  return ok;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isArr = (v: unknown): v is unknown[] => Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

interface Reply {
  status: number;
  headers: Headers;
  text: string;
  json: unknown;
}

async function call(method: string, path: string, opts: { json?: unknown; body?: string; anonymous?: boolean } = {}): Promise<Reply> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (authHeader && !opts.anonymous) headers.Authorization = authHeader;
  let body: string | undefined;
  if (opts.json !== undefined) body = JSON.stringify(opts.json);
  else if (opts.body !== undefined) body = opts.body;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${path}`, { method, headers, body, signal: AbortSignal.timeout(60_000) });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON (CSV, HTML, plain text)
  }
  return { status: res.status, headers: res.headers, text, json };
}

const errorOf = (r: Reply): string => (isObj(r.json) && typeof r.json.error === 'string' ? r.json.error : '');

async function expectError(method: string, path: string, status: number, opts: { json?: unknown; body?: string } = {}): Promise<void> {
  const r = await call(method, path, opts);
  check(r.status === status && errorOf(r) !== '', `${method} ${path} -> ${status} ${JSON.stringify(errorOf(r))}`, `got ${r.status} ${r.text.slice(0, 120)}`);
}

async function checkAuth(): Promise<void> {
  console.log('\nAuth');
  const health = await call('GET', '/api/health', { anonymous: true });
  check(health.status === 200 && isObj(health.json) && health.json.ok === true, 'GET /api/health is open');
  if (!authHeader) {
    console.log('  (SMOKE_AUTH not set: skipping 401 checks)');
    return;
  }
  const denied = await call('GET', '/api/status', { anonymous: true });
  check(denied.status === 401 && (denied.headers.get('www-authenticate') ?? '').startsWith('Basic'), 'GET /api/status without credentials -> 401 with a Basic challenge', `got ${denied.status}`);
  const page = await call('GET', '/', { anonymous: true });
  check(page.status === 401, 'GET / without credentials -> 401', `got ${page.status}`);
  const allowed = await call('GET', '/api/status');
  check(allowed.status === 200, 'GET /api/status with credentials -> 200', `got ${allowed.status}`);
}

async function checkHeaders(): Promise<void> {
  console.log('\nHeaders and web app');
  const r = await call('GET', '/api/status');
  const csp = r.headers.get('content-security-policy') ?? '';
  check(csp.includes("script-src 'self'") && csp.includes("connect-src 'self'") && csp.includes('img-src'), 'API responses carry the CSP');
  check(r.headers.get('x-content-type-options') === 'nosniff', 'X-Content-Type-Options: nosniff');
  check(r.headers.get('x-frame-options') === 'DENY', 'X-Frame-Options: DENY');
  check(r.headers.get('referrer-policy') === 'no-referrer', 'Referrer-Policy: no-referrer');
  check(r.headers.get('cache-control') === 'no-store', 'API responses are not cached');
  check(r.headers.get('x-powered-by') === null, 'no X-Powered-By');

  const home = await call('GET', '/');
  check(home.status === 200 && (home.headers.get('content-type') ?? '').includes('text/html'), 'GET / serves HTML', `got ${home.status}`);
  const route = await call('GET', '/subnet/64');
  check(route.status === 200 && route.text === home.text, 'client routes fall back to the same page', `got ${route.status}`);
  const asset = await call('GET', '/assets/does-not-exist.js');
  check(asset.status === 404, 'a missing asset is a 404, not the HTML page', `got ${asset.status}`);
}

async function checkReads(): Promise<{ netuid: number; owner: string | null }> {
  console.log('\nRead endpoints');
  const boot = await call('GET', '/api/bootstrap');
  const b = isObj(boot.json) ? boot.json : {};
  check(boot.status === 200 && isObj(b.status) && isObj(b.config) && isArr(b.subnets) && num(b.unreadAlerts) !== null, 'GET /api/bootstrap', `status ${boot.status}`);

  const status = await call('GET', '/api/status');
  const s = isObj(status.json) ? status.json : {};
  const chain = isObj(s.chain) ? s.chain : {};
  check(status.status === 200 && typeof s.version === 'string' && typeof chain.connected === 'boolean', `GET /api/status (version ${String(s.version)}, chain connected ${String(chain.connected)}, best #${String(chain.bestBlock)})`);

  const network = await call('GET', '/api/network');
  check(network.status === 200 && (network.json === null || isObj(network.json)), `GET /api/network (${network.json === null ? 'not loaded yet' : 'loaded'})`);

  const subnets = await call('GET', '/api/subnets');
  const list = isArr(subnets.json) ? subnets.json.filter(isObj) : [];
  const netuids = list.map((x) => num(x.netuid) ?? -1);
  check(subnets.status === 200 && list.length > 0, `GET /api/subnets (${list.length} subnets)`, 'empty: market data still loading?');
  check(netuids.every((n, i) => i === 0 || n > netuids[i - 1]), 'subnets are sorted by netuid');
  const target = list.find((x) => x.netuid === 64) ?? list.find((x) => num(x.netuid) !== 0) ?? null;
  const netuid = target ? (num(target.netuid) ?? 64) : 64;
  const owner = target && typeof target.ownerColdkey === 'string' ? target.ownerColdkey : null;

  const detail = await call('GET', `/api/subnets/${netuid}`);
  const d = isObj(detail.json) ? detail.json : {};
  check(
    detail.status === 200 && isObj(d.summary) && d.summary.netuid === netuid && isArr(d.validators) && isObj(d.ownerActivity),
    `GET /api/subnets/${netuid} (${isArr(d.validators) ? d.validators.length : 0} validators, owner stake ${isObj(d.ownerStake) ? String(d.ownerStake.alpha) : 'n/a'} alpha, split ${isObj(d.emissionSplit) ? 'yes' : 'n/a'})`,
    `status ${detail.status} ${detail.text.slice(0, 120)}`,
  );

  for (const tf of ['5m', '1h']) {
    const c = await call('GET', `/api/subnets/${netuid}/candles?tf=${tf}`);
    const candles = isArr(c.json) ? c.json.filter(isObj) : [];
    const ok = c.status === 200 && isArr(c.json) && candles.every((x) => num(x.t) !== null && num(x.o) !== null && num(x.c) !== null);
    check(ok, `GET /api/subnets/${netuid}/candles?tf=${tf} (${candles.length} candles)`, `status ${c.status}`);
  }

  for (const side of ['buy', 'sell']) {
    const q = await call('GET', `/api/subnets/${netuid}/quote?side=${side}&amount=100`);
    const quote = isObj(q.json) ? q.json : {};
    check(q.status === 200 && (num(quote.amountOut) ?? 0) > 0, `GET quote side=${side} amount=100 -> ${String(quote.amountOut)} out, impact ${String(quote.impactPct)}%`, `status ${q.status}`);
  }

  const cmp = await call('GET', '/api/compare?netuids=64,51,4&range=24h');
  const series = isArr(cmp.json) ? cmp.json.filter(isObj) : [];
  check(cmp.status === 200 && series.length > 0 && series.length <= 3 && series.every((x) => isArr(x.points)), `GET /api/compare?netuids=64,51,4&range=24h (${series.length} series)`);

  const txs = await call('GET', '/api/txs?limit=20');
  const page = isObj(txs.json) ? txs.json : {};
  const rows = isArr(page.txs) ? page.txs.filter(isObj) : [];
  check(txs.status === 200 && isArr(page.txs) && rows.length <= 20, `GET /api/txs?limit=20 (${rows.length} rows)`);

  const bySubnet = await call('GET', `/api/txs?netuid=${netuid}`);
  const subnetRows = isObj(bySubnet.json) && isArr(bySubnet.json.txs) ? bySubnet.json.txs.filter(isObj) : [];
  check(
    bySubnet.status === 200 && subnetRows.every((t) => t.netuid === netuid || t.originNetuid === netuid || t.destNetuid === netuid),
    `GET /api/txs?netuid=${netuid} (${subnetRows.length} rows, all on SN${netuid})`,
  );

  const big = await call('GET', '/api/txs?minTao=10');
  const bigRows = isObj(big.json) && isArr(big.json.txs) ? big.json.txs.filter(isObj) : [];
  check(big.status === 200 && bigRows.every((t) => (num(t.tao) ?? 0) >= 10), `GET /api/txs?minTao=10 (${bigRows.length} rows, all >= 10 TAO)`);

  const csv = await call('GET', '/api/txs.csv?limit=50');
  const lines = csv.text.split('\r\n').filter(Boolean);
  check(
    csv.status === 200 &&
      (csv.headers.get('content-type') ?? '').startsWith('text/csv') &&
      (csv.headers.get('content-disposition') ?? '').startsWith('attachment;') &&
      lines[0]?.startsWith('id,time_utc,block,kind,side,netuid'),
    `GET /api/txs.csv (${Math.max(0, lines.length - 1)} rows)`,
    `status ${csv.status}`,
  );

  if (owner) {
    const acct = await call('GET', `/api/accounts/${owner}`);
    const a = isObj(acct.json) ? acct.json : {};
    check(
      acct.status === 200 && a.address === owner && isArr(a.positions) && isArr(a.ownerOf),
      `GET /api/accounts/<SN${netuid} owner> (${isArr(a.positions) ? a.positions.length : 0} positions, ${String(a.totalValueTao)} TAO, owns ${JSON.stringify(a.ownerOf)})`,
      `status ${acct.status} ${acct.text.slice(0, 160)}`,
    );
  } else {
    check(false, 'GET /api/accounts/<owner>', 'no subnet owner known');
  }
  return { netuid, owner };
}

async function checkWrites(): Promise<void> {
  console.log('\nConfig, alerts and notifications');
  const cfg = await call('GET', '/api/config');
  const config = isObj(cfg.json) ? cfg.json : {};
  check(cfg.status === 200 && config.version === 1 && isArr(config.watchlist), 'GET /api/config');

  const saved = await call('PUT', '/api/config', { json: config });
  const after = isObj(saved.json) ? saved.json : {};
  check(saved.status === 200 && (num(after.updatedAt) ?? 0) > (num(config.updatedAt) ?? 0), 'PUT /api/config (unchanged) -> 200 with a newer updatedAt', `status ${saved.status}`);
  await expectError('PUT', '/api/config', 400, { json: { ...config, watchlist: [{ netuid: 'x' }] } });
  await expectError('PUT', '/api/config', 400, { json: { ...config, wallets: [{ address: 'not-ss58' }] } });
  await expectError('PUT', '/api/config', 400, { body: '{"broken json' });

  const alerts = await call('GET', '/api/alerts?limit=5');
  check(alerts.status === 200 && isArr(alerts.json), `GET /api/alerts (${isArr(alerts.json) ? alerts.json.length : 0} shown)`);
  const read = await call('POST', '/api/alerts/read', { json: { all: true } });
  check(read.status === 200 && isObj(read.json) && read.json.unread === 0, 'POST /api/alerts/read {all:true} -> {unread: 0}', read.text.slice(0, 80));
  const readIds = await call('POST', '/api/alerts/read', { json: { ids: [1, 2] } });
  check(readIds.status === 200 && isObj(readIds.json) && num(readIds.json.unread) !== null, 'POST /api/alerts/read {ids}');

  const status = await call('GET', '/api/status');
  const notify = isObj(status.json) && isObj(status.json.notify) ? status.json.notify : {};
  for (const channel of ['telegram', 'discord']) {
    if (notify[channel] === true) {
      console.log(`  (skipping POST /api/notify/test for ${channel}: it is configured and would send a message)`);
      continue;
    }
    const r = await call('POST', '/api/notify/test', { json: { channel } });
    check(r.status === 200 && isObj(r.json) && r.json.ok === false && String(r.json.error).includes('not configured'), `POST /api/notify/test ${channel} -> ${r.text}`);
  }
}

async function checkBadInput(netuid: number): Promise<void> {
  console.log('\nInvalid input');
  await expectError('GET', '/api/subnets/abc', 400);
  await expectError('GET', '/api/subnets/70000', 400);
  await expectError('GET', '/api/subnets/-1', 400);
  await expectError('GET', '/api/subnets/9999', 404);
  await expectError('GET', `/api/subnets/${netuid}/candles?tf=2m`, 400);
  await expectError('GET', `/api/subnets/${netuid}/candles?from=10&to=5`, 400);
  await expectError('GET', `/api/subnets/${netuid}/quote?side=buy`, 400);
  await expectError('GET', `/api/subnets/${netuid}/quote?side=hold&amount=1`, 400);
  await expectError('GET', `/api/subnets/${netuid}/quote?side=buy&amount=-1`, 400);
  await expectError('GET', `/api/subnets/${netuid}/quote?side=buy&amount=0`, 400);
  await expectError('GET', `/api/subnets/${netuid}/quote?side=buy&amount=Infinity`, 400);
  await expectError('GET', '/api/subnets/9999/quote?side=buy&amount=1', 404);
  await expectError('GET', '/api/compare?netuids=1,2,3,4,5,6,7,8,9', 400);
  await expectError('GET', '/api/compare?netuids=64&range=1y', 400);
  await expectError('GET', '/api/compare', 400);
  await expectError('GET', '/api/txs?limit=501', 400);
  await expectError('GET', '/api/txs?limit=0', 400);
  await expectError('GET', '/api/txs?netuid=1&netuid=2', 400);
  await expectError('GET', '/api/txs?address=5NotAnAddress', 400);
  await expectError('GET', '/api/txs?kinds=buy,teleport', 400);
  await expectError('GET', '/api/txs?side=up', 400);
  await expectError('GET', '/api/txs?minTao=-5', 400);
  await expectError('GET', '/api/txs?ownerOnly=maybe', 400);
  await expectError('GET', '/api/txs?before=yesterday', 400);
  await expectError('GET', '/api/txs.csv?limit=10001', 400);
  await expectError('GET', '/api/accounts/not-an-address', 400);
  await expectError('GET', '/api/alerts?limit=0', 400);
  await expectError('GET', '/api/alerts?before=x', 400);
  await expectError('POST', '/api/alerts/read', 400, { json: {} });
  await expectError('POST', '/api/alerts/read', 400, { json: { ids: [1, -2] } });
  await expectError('POST', '/api/notify/test', 400, { json: { channel: 'sms' } });
  await expectError('GET', '/api/does-not-exist', 404);
  await expectError('DELETE', '/api/config', 404);
}

let started = performance.now();

/** Reads the SSE stream for `seconds` and counts events by type. */
async function readStream(seconds: number): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), seconds * 1_000);
  try {
    const headers: Record<string, string> = { Accept: 'text/event-stream' };
    if (authHeader) headers.Authorization = authHeader;
    const res = await fetch(`${base}/api/stream`, { headers, signal: ctrl.signal });
    check(res.status === 200 && (res.headers.get('content-type') ?? '').startsWith('text/event-stream'), 'GET /api/stream is an event stream');
    if (!res.body) return counts;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let end = buffer.indexOf('\n\n');
      while (end >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const type = /^event: (\S+)$/m.exec(frame)?.[1];
        if (type) {
          if (!counts.has(type)) console.log(`  ... first "${type}" event after ${((performance.now() - started) / 1_000).toFixed(1)} s`);
          counts.set(type, (counts.get(type) ?? 0) + 1);
        }
        end = buffer.indexOf('\n\n');
      }
    }
  } catch (e) {
    if (!ctrl.signal.aborted) throw e;
  } finally {
    clearTimeout(timer);
  }
  return counts;
}

async function main(): Promise<void> {
  console.log(`Smoke test of ${base}`);
  await checkAuth();
  await checkHeaders();
  const { netuid } = await checkReads();
  await checkWrites();
  await checkBadInput(netuid);

  console.log(`\nStream (${streamSeconds} s)`);
  started = performance.now();
  const counts = await readStream(streamSeconds);
  console.log(`  events: ${[...counts].map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}`);
  for (const type of ['hello', 'block', 'ticks', 'txs']) check((counts.get(type) ?? 0) > 0, `stream delivered "${type}"`);
  if (streamSeconds >= 70) check((counts.get('snapshot') ?? 0) > 0, 'stream delivered "snapshot"');
  else console.log(`  (snapshot events: ${counts.get('snapshot') ?? 0}; they come about once a minute, so a ${streamSeconds} s window may miss one)`);

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exitCode = failures > 0 ? 1 : 0;
}

main().catch((e: unknown) => {
  console.error('smoke test crashed:', e);
  process.exitCode = 1;
});
