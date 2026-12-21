/**
 * Smoke test of a running server's HTTP API and live stream (development tool):
 *
 *   npx tsx scripts/smoke-api.ts [baseUrl=http://localhost:8080] [streamSeconds=40]
 *
 * SMOKE_AUTH=user:password  when the server has APP_PASSWORD set (also checks the 401).
 * SMOKE_USER=name:password  an existing account to check the signed-in API with;
 *                           without it a throwaway account is signed up and deleted
 *                           at the end (sign-up allows 5 accounts per IP per hour).
 *
 * Calls every endpoint with valid and invalid parameters and checks statuses, shapes,
 * security headers, the SPA fallback, guest vs signed-in access (401 "sign in first"),
 * the session cookie, the cross-origin refusal, sign-out, and that the SSE stream
 * delivers hello, block, ticks and txs (and snapshot when the window is long
 * enough). With SMOKE_USER it changes nothing except marking that account's alerts
 * read and saving its config unchanged; the notification test only runs for
 * channels that are not connected, so nothing is sent. Uses 2 of the 10 failed
 * sign-ins an IP may make per 15 minutes. Exit code 1 when a check fails.
 */

import { randomBytes } from 'node:crypto';

const base = (process.argv[2] ?? 'http://localhost:8080').replace(/\/+$/, '');
const streamSeconds = Number(process.argv[3]) > 0 ? Number(process.argv[3]) : 40;
const auth = process.env.SMOKE_AUTH ?? null;
const authHeader = auth ? `Basic ${Buffer.from(auth).toString('base64')}` : null;
const smokeUser = process.env.SMOKE_USER ?? null;
const SESSION_COOKIE = 'sv_session';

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
  /** Set-Cookie lines of the response. */
  cookies: string[];
}

/** A signed-in browser: the session cookie, updated from every response. */
interface Session {
  cookie: string | null;
}

interface CallOptions {
  json?: unknown;
  body?: string;
  anonymous?: boolean;
  /** Send and update this session's cookie (default: a guest without cookies). */
  as?: Session | null;
  headers?: Record<string, string>;
}

async function call(method: string, path: string, opts: CallOptions = {}): Promise<Reply> {
  const headers: Record<string, string> = { Accept: 'application/json', ...opts.headers };
  if (authHeader && !opts.anonymous) headers.Authorization = authHeader;
  if (opts.as?.cookie) headers.Cookie = opts.as.cookie;
  let body: string | undefined;
  if (opts.json !== undefined) body = JSON.stringify(opts.json);
  else if (opts.body !== undefined) body = opts.body;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${path}`, { method, headers, body, signal: AbortSignal.timeout(60_000) });
  const cookies = res.headers.getSetCookie();
  if (opts.as) {
    for (const c of cookies) {
      const pair = c.split(';')[0];
      const i = pair.indexOf('=');
      if (pair.slice(0, i).trim() !== SESSION_COOKIE) continue;
      const value = pair.slice(i + 1).trim();
      opts.as.cookie = value === '' ? null : `${SESSION_COOKIE}=${value}`;
    }
  }
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON (CSV, HTML, plain text)
  }
  return { status: res.status, headers: res.headers, text, json, cookies };
}

const errorOf = (r: Reply): string => (isObj(r.json) && typeof r.json.error === 'string' ? r.json.error : '');

async function expectError(method: string, path: string, status: number, opts: CallOptions = {}): Promise<void> {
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
  check(boot.status === 200 && isObj(b.status) && isObj(b.config) && isArr(b.subnets) && num(b.unreadAlerts) !== null && isObj(b.account), 'GET /api/bootstrap', `status ${boot.status}`);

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
  const etag = subnets.headers.get('etag');
  check(
    etag !== null && subnets.headers.get('cache-control') === 'no-cache' && (subnets.headers.get('vary') ?? '').includes('Accept-Encoding'),
    `GET /api/subnets has ETag ${etag ?? '(none)'}, Cache-Control: no-cache and Vary: Accept-Encoding`,
  );
  check(['br', 'gzip'].includes(subnets.headers.get('content-encoding') ?? ''), `GET /api/subnets is compressed (${subnets.headers.get('content-encoding') ?? 'identity'})`);
  if (etag) {
    const again = await call('GET', '/api/subnets', { headers: { 'If-None-Match': etag } });
    // a new snapshot in between answers 200 with a new tag
    check(again.status === 304 || (again.status === 200 && again.headers.get('etag') !== etag), `GET /api/subnets revalidated -> ${again.status}`, `got ${again.status}`);
  }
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

async function checkGuest(): Promise<void> {
  console.log('\nGuest');
  const me = await call('GET', '/api/auth/me');
  const m = isObj(me.json) ? me.json : {};
  check(
    me.status === 200 && m.user === null && typeof m.signupOpen === 'boolean' && isObj(m.limits) && isObj(m.password),
    `GET /api/auth/me as a guest (sign-up ${m.signupOpen === true ? 'open' : 'closed'}, limits ${JSON.stringify(m.limits)})`,
    me.text.slice(0, 120),
  );
  const boot = await call('GET', '/api/bootstrap');
  const b = isObj(boot.json) ? boot.json : {};
  check(boot.status === 200 && isObj(b.account) && b.account.user === null && b.unreadAlerts === 0, 'GET /api/bootstrap as a guest: no user, 0 unread');
  const cfg = await call('GET', '/api/config');
  check(cfg.status === 200 && isObj(cfg.json) && cfg.json.version === 1 && isArr(cfg.json.watchlist), 'GET /api/config as a guest -> the guest default');
  const userOnly: Array<[string, string, unknown]> = [
    ['PUT', '/api/config', cfg.json],
    ['GET', '/api/alerts', undefined],
    ['POST', '/api/alerts/read', { all: true }],
    ['DELETE', '/api/alerts', undefined],
    ['GET', '/api/account/channels', undefined],
    ['PUT', '/api/account/channels', {}],
    ['POST', '/api/account/telegram/link', undefined],
    ['POST', '/api/notify/test', { channel: 'telegram' }],
    ['POST', '/api/auth/password', {}],
    ['DELETE', '/api/account', {}],
  ];
  for (const [method, path, json] of userOnly) {
    const r = await call(method, path, { json });
    check(r.status === 401 && errorOf(r) === 'sign in first', `${method} ${path} as a guest -> 401 "sign in first"`, `got ${r.status} ${r.text.slice(0, 80)}`);
  }
  const signout = await call('POST', '/api/auth/signout');
  check(signout.status === 200 && isObj(signout.json) && signout.json.ok === true, 'POST /api/auth/signout as a guest -> {ok: true}');
}

interface Account {
  session: Session;
  username: string;
  password: string;
  /** Signed up by this script (deleted at the end). */
  throwaway: boolean;
}

/** Signs in as SMOKE_USER or signs up a throwaway account; null when neither works. */
async function signIn(): Promise<Account | null> {
  console.log('\nAccount');
  const session: Session = { cookie: null };
  if (smokeUser) {
    const i = smokeUser.indexOf(':');
    const username = smokeUser.slice(0, i);
    const password = smokeUser.slice(i + 1);
    const r = await call('POST', '/api/auth/signin', { json: { username, password }, as: session });
    const ok = check(r.status === 200 && session.cookie !== null, `POST /api/auth/signin as ${username}`, `got ${r.status} ${errorOf(r)}`);
    return ok ? { session, username, password, throwaway: false } : null;
  }
  const username = `smoke-${randomBytes(4).toString('hex')}`;
  const password = randomBytes(12).toString('base64url');
  const r = await call('POST', '/api/auth/signup', { json: { username, password }, as: session });
  if (r.status === 403 || r.status === 429) {
    console.log(`  (sign-up refused: ${errorOf(r)}; set SMOKE_USER=name:password to check the signed-in API with an existing account)`);
    return null;
  }
  const result = isObj(r.json) ? r.json : {};
  const ok = check(
    r.status === 201 && session.cookie !== null && isObj(result.user) && result.user.username === username && isObj(result.config),
    `POST /api/auth/signup ${username} -> 201 with the user, their config and a session cookie`,
    `got ${r.status} ${r.text.slice(0, 120)}`,
  );
  const setCookie = r.cookies.join('\n');
  const https = base.startsWith('https:');
  check(/HttpOnly/i.test(setCookie) && /SameSite=Lax/i.test(setCookie) && /Path=\//.test(setCookie), 'the session cookie is HttpOnly, SameSite=Lax, Path=/');
  check(/;\s*Secure/i.test(setCookie) === https, `the session cookie is ${https ? '' : 'not '}Secure over ${https ? 'https' : 'http'}`);
  if (https) check((r.headers.get('strict-transport-security') ?? '').includes('max-age='), 'HSTS over https');
  if (!ok) return null;

  const taken = await call('POST', '/api/auth/signup', { json: { username: username.toUpperCase(), password } });
  check(taken.status === 409 && errorOf(taken) === 'that username is taken', 'POST /api/auth/signup with a taken name (other case) -> 409', `got ${taken.status} ${errorOf(taken)}`);
  await expectError('POST', '/api/auth/signup', 400, { json: { username: 'x', password } });
  await expectError('POST', '/api/auth/signup', 400, { json: { username: `${username}x`, password: 'short' } });
  await expectError('POST', '/api/auth/signin', 400, { json: { username } });
  return { session, username, password, throwaway: true };
}

async function checkAccount(a: Account): Promise<void> {
  const as = a.session;
  const me = await call('GET', '/api/auth/me', { as });
  check(me.status === 200 && isObj(me.json) && isObj(me.json.user) && String(me.json.user.username).toLowerCase() === a.username.toLowerCase(), 'GET /api/auth/me -> the user');
  const boot = await call('GET', '/api/bootstrap', { as });
  const b = isObj(boot.json) ? boot.json : {};
  check(boot.status === 200 && isObj(b.account) && isObj(b.account.user) && isObj(b.config) && num(b.unreadAlerts) !== null, 'GET /api/bootstrap -> the user, their config and unread count');

  const evil = await call('POST', '/api/auth/signout', { as, headers: { Origin: 'https://evil.example' } });
  check(evil.status === 403 && errorOf(evil) === 'cross-origin request refused', 'POST from another origin -> 403 "cross-origin request refused"', `got ${evil.status} ${errorOf(evil)}`);
  const still = await call('GET', '/api/auth/me', { as });
  check(isObj(still.json) && isObj(still.json.user), '... and the session is still signed in');
}

async function checkWrites(as: Session): Promise<void> {
  console.log('\nConfig, alerts and notifications (signed in)');
  const cfg = await call('GET', '/api/config', { as });
  const config = isObj(cfg.json) ? cfg.json : {};
  check(cfg.status === 200 && config.version === 1 && isArr(config.watchlist), 'GET /api/config');

  const saved = await call('PUT', '/api/config', { json: config, as });
  const after = isObj(saved.json) ? saved.json : {};
  check(saved.status === 200 && (num(after.updatedAt) ?? 0) > (num(config.updatedAt) ?? 0), 'PUT /api/config (unchanged) -> 200 with a newer updatedAt', `status ${saved.status}`);
  await expectError('PUT', '/api/config', 400, { json: { ...config, watchlist: [{ netuid: 'x' }] }, as });
  await expectError('PUT', '/api/config', 400, { json: { ...config, wallets: [{ address: 'not-ss58' }] }, as });
  await expectError('PUT', '/api/config', 400, { json: { ...config, watchlist: Array.from({ length: 65 }, (_, netuid) => ({ netuid })) }, as });
  await expectError('PUT', '/api/config', 400, { body: '{"broken json', as });

  const alerts = await call('GET', '/api/alerts?limit=5', { as });
  check(alerts.status === 200 && isArr(alerts.json), `GET /api/alerts (${isArr(alerts.json) ? alerts.json.length : 0} shown)`);
  const read = await call('POST', '/api/alerts/read', { json: { all: true }, as });
  check(read.status === 200 && isObj(read.json) && read.json.unread === 0, 'POST /api/alerts/read {all:true} -> {unread: 0}', read.text.slice(0, 80));
  const readIds = await call('POST', '/api/alerts/read', { json: { ids: [1, 2] }, as });
  check(readIds.status === 200 && isObj(readIds.json) && num(readIds.json.unread) !== null, 'POST /api/alerts/read {ids}');

  const channels = await call('GET', '/api/account/channels', { as });
  const c = isObj(channels.json) ? channels.json : {};
  const tg = isObj(c.telegram) ? c.telegram : {};
  const dc = isObj(c.discord) ? c.discord : {};
  check(
    channels.status === 200 && typeof tg.available === 'boolean' && typeof tg.linkSupported === 'boolean' && typeof dc.webhookSet === 'boolean',
    `GET /api/account/channels (server bot ${tg.available === true ? `@${String(tg.botUsername)}` : 'not set up'}, chat ${tg.chatId === null ? 'not connected' : 'connected'}, webhook ${dc.webhookSet === true ? 'set' : 'not set'})`,
  );
  check(!channels.text.includes('/api/webhooks/') || /webhooks\/\d{1,4}…/.test(channels.text), 'channels never show the webhook URL in full');
  const secret = 'abcdefghijklmnopqrstuvwxyzSMOKE';
  const bad = await call('PUT', '/api/account/channels', { json: { discordWebhookUrl: `https://example.com/api/webhooks/123456/${secret}` }, as });
  check(bad.status === 400 && !bad.text.includes(secret), 'PUT /api/account/channels with a non-Discord URL -> 400 without echoing it', `got ${bad.status}`);
  await expectError('PUT', '/api/account/channels', 400, { json: { telegramChatId: 'not a chat' }, as });
  const same = await call('PUT', '/api/account/channels', { json: {}, as });
  check(same.status === 200 && isObj(same.json) && isObj(same.json.telegram), 'PUT /api/account/channels {} -> 200, nothing changed');
  if (tg.available !== true) {
    const link = await call('POST', '/api/account/telegram/link', { as });
    check(link.status === 409 && errorOf(link) === 'Telegram is not set up on this server', 'POST /api/account/telegram/link without a bot -> 409', `got ${link.status} ${errorOf(link)}`);
  } else {
    console.log('  (skipping POST /api/account/telegram/link: it would start polling the bot)');
  }

  const expected: Record<string, [boolean, string]> = {
    telegram: [tg.chatId === null || tg.chatId === undefined, tg.available === true ? 'connect a Telegram chat first' : 'Telegram is not set up on this server'],
    discord: [dc.webhookSet !== true, 'add a Discord webhook first'],
  };
  for (const [channel, [unset, error]] of Object.entries(expected)) {
    if (!unset) {
      console.log(`  (skipping POST /api/notify/test for ${channel}: it is connected and would send a message)`);
      continue;
    }
    const r = await call('POST', '/api/notify/test', { json: { channel }, as });
    const got = isObj(r.json) ? r.json : {};
    // without a bot the server may answer either way: no chat yet, or no bot
    const okError = got.error === error || (channel === 'telegram' && (got.error === 'connect a Telegram chat first' || got.error === 'Telegram is not set up on this server'));
    check(r.status === 200 && got.ok === false && okError, `POST /api/notify/test ${channel} -> ${r.text}`);
  }
}

/** Signs out (the old cookie stops working); a throwaway account is then deleted. */
async function signOut(a: Account): Promise<void> {
  console.log('\nSign-out and clean-up');
  const old: Session = { cookie: a.session.cookie };
  const out = await call('POST', '/api/auth/signout', { as: a.session });
  check(out.status === 200 && a.session.cookie === null, 'POST /api/auth/signout -> {ok: true} and the cookie is cleared', `got ${out.status}, cookie ${a.session.cookie === null ? 'cleared' : 'kept'}`);
  const stale = await call('GET', '/api/alerts', { as: old });
  check(stale.status === 401 && errorOf(stale) === 'sign in first', 'the old session cookie -> 401 "sign in first"', `got ${stale.status}`);

  if (!a.throwaway) {
    const wrong = await call('POST', '/api/auth/signin', { json: { username: a.username, password: `${a.password}-wrong` } });
    check(wrong.status === 401 && errorOf(wrong) === 'wrong username or password', 'POST /api/auth/signin with a wrong password -> 401', `got ${wrong.status} ${errorOf(wrong)}`);
    return;
  }
  const again: Session = { cookie: null };
  const signin = await call('POST', '/api/auth/signin', { json: { username: a.username.toUpperCase(), password: a.password }, as: again });
  check(signin.status === 200 && again.cookie !== null, 'POST /api/auth/signin (name in other case) -> 200', `got ${signin.status} ${errorOf(signin)}`);
  await expectError('DELETE', '/api/account', 400, { json: {}, as: again });
  const del = await call('DELETE', '/api/account', { json: { password: a.password }, as: again });
  check(del.status === 200 && isObj(del.json) && del.json.ok === true && again.cookie === null, `DELETE /api/account ${a.username} -> {ok: true}`, `got ${del.status} ${del.text.slice(0, 80)}`);
  const gone = await call('POST', '/api/auth/signin', { json: { username: a.username, password: a.password } });
  check(gone.status === 401 && errorOf(gone) === 'wrong username or password', 'signing in to the deleted account -> 401 "wrong username or password"', `got ${gone.status} ${errorOf(gone)}`);
}

async function checkBadInput(netuid: number, as: Session | null): Promise<void> {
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
  await expectError('GET', '/api/does-not-exist', 404);
  await expectError('DELETE', '/api/config', 404);
  if (!as) return;
  await expectError('GET', '/api/alerts?limit=0', 400, { as });
  await expectError('GET', '/api/alerts?before=x', 400, { as });
  await expectError('POST', '/api/alerts/read', 400, { json: {}, as });
  await expectError('POST', '/api/alerts/read', 400, { json: { ids: [1, -2] }, as });
  await expectError('POST', '/api/notify/test', 400, { json: { channel: 'sms' }, as });
  await expectError('POST', '/api/auth/password', 400, { json: { next: 'whatever123' }, as });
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
  await checkGuest();
  const account = await signIn();
  if (account) {
    await checkAccount(account);
    await checkWrites(account.session);
  }
  await checkBadInput(netuid, account?.session ?? null);
  if (account) await signOut(account);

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
