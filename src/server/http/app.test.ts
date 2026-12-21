import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type {
  AccountInfo,
  AlertRecord,
  AppConfig,
  AuthResult,
  BootstrapPayload,
  ChannelSettings,
  ServerStatus,
  SubnetSummary,
  TxRecord,
  ValidatorsPayload,
} from '../../shared/types.js';
import type { MarketSnapshot } from '../chain/snapshot.js';
import { Db, type NewAlert } from '../db.js';
import { ConfigStore, ValidationError } from '../services/configStore.js';
import type { Destination } from '../services/notifier.js';
import { LinkError } from '../services/telegramLink.js';
import { UserStore } from '../services/users.js';
import { createApp, originAllowed, type AppDeps } from './app.js';
import { InflightLimiter, createInflightLimits, type InflightLimits } from './inflight.js';
import { SseHub } from './sse.js';

const TX: TxRecord = {
  id: '100-5-0',
  block: 100,
  ts: 0,
  extIndex: null,
  extHash: null,
  eventIndex: 5,
  leg: 0,
  kind: 'sell',
  side: 'sell',
  netuid: 64,
  originNetuid: null,
  destNetuid: null,
  coldkey: null,
  destColdkey: null,
  hotkey: null,
  destHotkey: null,
  tao: 1,
  alpha: 20,
  fee: null,
  feeUnit: null,
  price: 0.05,
  poolPct: null,
  call: '=cmd()',
  signer: null,
  shielded: false,
  success: true,
  via: null,
  orderType: null,
  isOwner: false,
  final: true,
};

const PW = 'correct horse battery';
const WEBHOOK = 'https://discordapp.com/api/webhooks/123456789/abcdefghijklmnopqrstuvwxyz0123';

interface State {
  snapshot: MarketSnapshot | null;
  txsError: Error | null;
  /** What market.getSummaries returns (default: SN64 only). */
  summaries: SubnetSummary[];
  /** Quotes wait for this while set. */
  quoteGate: Promise<void> | null;
  /** What validators.payload returns. */
  validators: ValidatorsPayload;
  /** holders.payload calls: [netuid, limit]. */
  holderCalls: Array<[number, number]>;
  /** Periods passed to history.setHistoryHours. */
  historyHours: number[];
}

interface Options {
  appPassword?: string | null;
  trustProxy?: boolean;
  isProduction?: boolean;
  signupOpen?: boolean;
  maxUsers?: number;
  /** A real SseHub as the stream (default: a stub that ends every stream at once). */
  hub?: boolean;
  inflight?: InflightLimits;
}

interface Server {
  url: string;
  db: Db;
  users: UserStore;
  config: ConfigStore;
  hub: SseHub | null;
  state: State;
  /** Notification tests sent: [userId, destination]. */
  tests: Array<[number, Destination]>;
  close: () => Promise<void>;
}

/** The app on a random port with a fresh in-memory database, accounts and rate limits. */
async function serve(opts: Options = {}): Promise<Server> {
  const summary = { netuid: 64 } as SubnetSummary;
  const state: State = {
    snapshot: null,
    txsError: null,
    summaries: [summary],
    quoteGate: null,
    validators: { scannedAt: null, block: null, windowHours: 12, scanEveryMinutes: 30, validators: [] },
    holderCalls: [],
    historyHours: [],
  };
  const appPassword = opts.appPassword ?? null;
  const db = new Db(':memory:');
  const config = new ConfigStore(db, { emit: () => undefined }, { defaultWatchlist: [64], defaultWallets: [] });
  const users = new UserStore(db, { signupOpen: opts.signupOpen ?? true, maxUsers: opts.maxUsers ?? 1_000 });
  const hub = opts.hub ? new SseHub(() => [{ type: 'hello' }]) : null;
  const tests: Array<[number, Destination]> = [];
  const deps: AppDeps = {
    cfg: {
      appUser: 'admin',
      appPassword,
      webDir: path.join(os.tmpdir(), `subnet-viewer-no-web-${process.pid}`),
      trustProxy: opts.trustProxy ?? false,
      isProduction: opts.isProduction ?? true,
    },
    db: {
      queryTxs: () => {
        if (state.txsError) throw state.txsError;
        return { txs: [TX], next: null };
      },
      listAlerts: (userId, limit, before) => db.listAlerts(userId, limit, before),
      markAlertsRead: (userId, ids) => db.markAlertsRead(userId, ids),
      unreadCount: (userId) => db.unreadCount(userId),
      clearAlerts: (userId) => db.clearAlerts(userId),
      ownerStats: () => ({ buyTao: 0, sellTao: 0, transfersOut: 0, lastActionAt: null }),
      addressStats: () => ({ buyTao: 0, sellTao: 0, buys: 0, sells: 0, lastSeen: null }),
      getMeta: () => null,
      txCoverage: () => ({ oldestBlock: null, oldestTs: null, count: 0 }),
    },
    chain: { ready: false, api: undefined as never },
    market: {
      getSummaries: () => state.summaries,
      getSummary: (n) => (n === 64 && state.snapshot ? summary : null),
      getNetwork: () => null,
      getSnapshot: () => state.snapshot,
      getCandles: () => [],
      compare: () => [],
      quote: async () => {
        await state.quoteGate;
        return null;
      },
      ownerMap: () => new Map(),
      price: () => null,
      pool: () => null,
    },
    config,
    validators: { payload: () => state.validators },
    holders: {
      payload: (netuid: number, limit?: number) => {
        state.holderCalls.push([netuid, limit ?? -1]);
        return { netuid, scannedAt: 1, block: 2, scanEveryMinutes: 30, holderCount: 0, totalAlpha: 0, holders: [], maxListed: 1_000 };
      },
    },
    history: {
      setHistoryHours: (hours: number) => {
        if (![2, 24].includes(hours)) throw new ValidationError('hours must be one of 2, 24');
        state.historyHours.push(hours);
        return { hours, options: [2, 24], targetTs: 0, fromTs: null, remainingBlocks: 0, state: 'idle' as const, waitingFor: null, rate: null, problem: null };
      },
    },
    users,
    telegram: {
      available: false,
      botUsername: null,
      linkSupported: true,
      isPending: () => false,
      createLink: () => Promise.reject(new LinkError('no_bot', 'Telegram is not set up on this server')),
      cancel: () => undefined,
    },
    notifier: {
      test: async (userId, dest) => {
        tests.push([userId, dest]);
        return { ok: true };
      },
      lastError: () => null,
      clearError: () => undefined,
    },
    stream: hub ?? { handler: (_req, res) => void res.end(), closeSession: () => undefined, closeUser: () => undefined },
    status: () => ({ auth: appPassword !== null }) as ServerStatus,
    inflight: opts.inflight,
  };
  const server = http.createServer(createApp(deps));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    db,
    users,
    config,
    hub,
    state,
    tests,
    close: async () => {
      hub?.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    },
  };
}

interface Reply<T> {
  status: number;
  body: T;
  res: Response;
}

/** fetch with a one-cookie jar (the session cookie), like a browser tab. */
class Browser {
  cookie: string | null = null;

  constructor(
    readonly base: string,
    readonly headers: Record<string, string> = {},
  ) {}

  async call<T = unknown>(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply<T>> {
    const h: Record<string, string> = { ...this.headers, ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (this.cookie) h.Cookie = this.cookie;
    const res = await fetch(`${this.base}${url}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) {
      const pair = c.split(';')[0];
      const i = pair.indexOf('=');
      if (pair.slice(0, i) !== 'sv_session') continue;
      const value = pair.slice(i + 1);
      this.cookie = value === '' ? null : `sv_session=${value}`;
    }
    const text = await res.text();
    const json = res.headers.get('content-type')?.includes('application/json') ?? false;
    return { status: res.status, body: (json ? JSON.parse(text) : text) as T, res };
  }

  signUp(username: string, password = PW, extra: Record<string, unknown> = {}): Promise<Reply<AuthResult>> {
    return this.call<AuthResult>('POST', '/api/auth/signup', { username, password, ...extra });
  }

  signIn(username: string, password = PW): Promise<Reply<AuthResult>> {
    return this.call<AuthResult>('POST', '/api/auth/signin', { username, password });
  }
}

function alert(title: string): NewAlert {
  return { ts: Date.now(), block: null, kind: 'system', severity: 'info', netuid: null, address: null, title, body: 'body', txId: null };
}

describe('createApp', () => {
  let open: Server;
  let locked: Server;
  let alice: Browser;

  beforeAll(async () => {
    open = await serve();
    locked = await serve({ appPassword: 'pw' });
    alice = new Browser(open.url);
    expect((await alice.signUp('alice')).status).toBe(201);
  });

  afterAll(async () => {
    await open.close();
    await locked.close();
  });

  it('hides the details of unexpected errors', async () => {
    open.state.txsError = new Error('secret database detail');
    try {
      const res = await fetch(`${open.url}/api/txs`);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'internal server error' });
    } finally {
      open.state.txsError = null;
    }
  });

  it('answers 503 until market data has loaded, then 404 for unknown subnets', async () => {
    const loading = await fetch(`${open.url}/api/subnets/64/candles`);
    expect(loading.status).toBe(503);
    expect(((await loading.json()) as { error: string }).error).toContain('still loading');
    open.state.snapshot = {} as MarketSnapshot;
    try {
      expect((await fetch(`${open.url}/api/subnets/64/candles?tf=4h`)).status).toBe(200);
      expect((await fetch(`${open.url}/api/subnets/65/candles`)).status).toBe(404);
      expect((await fetch(`${open.url}/api/subnets/64/quote?side=buy&amount=1`)).status).toBe(404);
    } finally {
      open.state.snapshot = null;
    }
  });

  it('rejects invalid configs and oversized or malformed bodies', async () => {
    const put = (body: string): Promise<Response> =>
      fetch(`${open.url}/api/config`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: alice.cookie ?? '' }, body });
    const invalid = await put(JSON.stringify({ watchlist: [{ netuid: -1 }] }));
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: 'watchlist[0].netuid must be an integer from 0 to 65535' });
    expect((await put('{')).status).toBe(400);
    const huge = await put(JSON.stringify({ watchlist: [{ netuid: 1, note: 'x'.repeat(1_100_000) }] }));
    expect(huge.status).toBe(413);
    expect(((await huge.json()) as { error: string }).error).toContain('larger than');
    const tooMany = await put(JSON.stringify({ watchlist: Array.from({ length: 65 }, (_, netuid) => ({ netuid })) }));
    expect(tooMany.status).toBe(400);
    expect(await tooMany.json()).toEqual({ error: 'watchlist has 65 entries; at most 64 are allowed' });
  });

  it('exports CSV as a download with formula cells neutralized', async () => {
    const res = await fetch(`${open.url}/api/txs.csv`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="subnet-viewer-txs-[\d-]+\.csv"$/);
    expect(await res.text()).toContain("'=cmd()");
  });

  it('serves a plain page while the web app is not built', async () => {
    const page = await fetch(`${open.url}/subnet/64`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(await page.text()).toContain('has not been built yet');
    expect((await fetch(`${open.url}/main.js`)).status).toBe(404);
    expect((await fetch(`${open.url}/`, { method: 'POST' })).status).toBe(404);
  });

  it('sets security headers on every response', async () => {
    for (const p of ['/api/health', '/', '/nope.css']) {
      const res = await fetch(`${open.url}${p}`);
      expect(res.headers.get('content-security-policy')).toContain("script-src 'self'");
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('x-powered-by')).toBeNull();
      // plain http: no HSTS
      expect(res.headers.get('strict-transport-security')).toBeNull();
    }
  });

  it('requires the password everywhere except the health check', async () => {
    const basic = (user: string, pass: string): Record<string, string> => ({ Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` });
    expect((await fetch(`${locked.url}/api/health`)).status).toBe(200);
    expect((await fetch(`${locked.url}/api/config`)).status).toBe(401);
    expect((await fetch(`${locked.url}/`)).status).toBe(401);
    expect((await fetch(`${locked.url}/api/stream`)).status).toBe(401);
    expect((await fetch(`${locked.url}/api/config`, { headers: basic('admin', 'wrong') })).status).toBe(401);
    expect((await fetch(`${locked.url}/api/config`, { headers: basic('admin', 'pw') })).status).toBe(200);
  });
});

describe('site password rate limit', () => {
  let s: Server;
  afterEach(async () => {
    await s.close();
  });

  it('answers 429 to an IP after 10 wrong passwords, even with the right one', async () => {
    s = await serve({ appPassword: 'pw' });
    const auth = (pass: string): RequestInit => ({ headers: { Authorization: `Basic ${Buffer.from(`admin:${pass}`).toString('base64')}` } });
    // no credentials at all is not a failure
    for (let i = 0; i < 12; i++) expect((await fetch(`${s.url}/api/status`)).status).toBe(401);
    for (let i = 0; i < 10; i++) expect((await fetch(`${s.url}/api/status`, auth('wrong'))).status).toBe(401);
    const blocked = await fetch(`${s.url}/api/status`, auth('pw'));
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('900');
    expect(await blocked.text()).toBe('Too many failed sign-in attempts; try again in 15 minutes');
    expect((await fetch(`${s.url}/api/health`)).status).toBe(200);
  });
});

describe('accounts', () => {
  let s: Server;
  afterEach(async () => {
    await s.close();
  });

  it('signs up, keeps the session in a cookie, scopes config and alerts, and signs out', async () => {
    s = await serve();
    const guest = new Browser(s.url);
    expect((await guest.call<AccountInfo>('GET', '/api/auth/me')).body).toEqual({
      user: null,
      signupOpen: true,
      limits: { watchlist: 64, wallets: 50, priceLevels: 50, notes: 200 },
      password: { minLength: 8, maxLength: 128 },
    });
    const userRoutes: Array<[string, string]> = [
      ['PUT', '/api/config'],
      ['GET', '/api/alerts'],
      ['POST', '/api/alerts/read'],
      ['DELETE', '/api/alerts'],
      ['GET', '/api/account/channels'],
      ['PUT', '/api/account/channels'],
      ['POST', '/api/account/telegram/link'],
      ['POST', '/api/notify/test'],
      ['POST', '/api/auth/password'],
      ['DELETE', '/api/account'],
    ];
    for (const [method, url] of userRoutes) {
      const r = await guest.call(method, url, method === 'GET' ? undefined : {});
      expect([method, url, r.status, r.body]).toEqual([method, url, 401, { error: 'sign in first' }]);
    }
    const guestBoot = await guest.call<BootstrapPayload>('GET', '/api/bootstrap');
    expect(guestBoot.body.account.user).toBeNull();
    expect(guestBoot.body.unreadAlerts).toBe(0);
    expect(guestBoot.body.config).toEqual(s.config.guestDefault());

    const alice = new Browser(s.url);
    const created = await alice.signUp('Alice', PW, { config: { watchlist: [{ netuid: 7 }] } });
    expect(created.status).toBe(201);
    expect(created.body.user).toMatchObject({ username: 'Alice' });
    expect(created.body.config.watchlist).toEqual([{ netuid: 7, note: '', largeTxTao: null }]);
    const setCookie = created.res.headers.getSetCookie().join('\n');
    expect(setCookie).toMatch(/^sv_session=[A-Za-z0-9_-]{43};/);
    expect(setCookie).toMatch(/Max-Age=259\d{4}/);
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).not.toContain('Secure');
    const aliceId = created.body.user.id;

    expect((await alice.call<AccountInfo>('GET', '/api/auth/me')).body.user).toEqual(created.body.user);
    expect((await alice.call<AppConfig>('PUT', '/api/config', { watchlist: [{ netuid: 9 }] })).status).toBe(200);
    expect((await alice.call<AppConfig>('GET', '/api/config')).body.watchlist.map((w) => w.netuid)).toEqual([9]);
    expect((await guest.call<AppConfig>('GET', '/api/config')).body).toEqual(s.config.guestDefault());

    // alerts are per account
    const bob = await s.users.signUp('bob', PW, (id) => void s.config.create(id));
    s.db.insertAlert(aliceId, alert('for alice'));
    const bobs = s.db.insertAlert(bob.id, alert('for bob'));
    expect((await alice.call<AlertRecord[]>('GET', '/api/alerts')).body.map((a) => a.title)).toEqual(['for alice']);
    expect((await alice.call<BootstrapPayload>('GET', '/api/bootstrap')).body).toMatchObject({
      unreadAlerts: 1,
      account: { user: { id: aliceId, username: 'Alice' } },
      config: { watchlist: [{ netuid: 9 }] },
    });
    expect((await alice.call('POST', '/api/alerts/read', { ids: [bobs.id] })).body).toEqual({ unread: 1 });
    expect((await alice.call('POST', '/api/alerts/read', { all: true })).body).toEqual({ unread: 0 });
    expect(s.db.unreadCount(bob.id)).toBe(1);
    expect((await alice.call('DELETE', '/api/alerts')).body).toEqual({ ok: true });
    expect(s.db.listAlerts(aliceId, 10)).toEqual([]);
    expect(s.db.listAlerts(bob.id, 10)).toHaveLength(1);

    // signing out clears the cookie and ends the session for good
    const old = alice.cookie;
    expect((await alice.call('POST', '/api/auth/signout')).body).toEqual({ ok: true });
    expect(alice.cookie).toBeNull();
    const replay = new Browser(s.url);
    replay.cookie = old;
    const denied = await replay.call('GET', '/api/alerts');
    expect(denied).toMatchObject({ status: 401, body: { error: 'sign in first' } });
    expect(denied.res.headers.getSetCookie().join('\n')).toMatch(/^sv_session=;/);
    expect((await replay.call<AccountInfo>('GET', '/api/auth/me')).body.user).toBeNull();
  });

  it('signs in ignoring the case of the username and refuses wrong passwords and taken names', async () => {
    s = await serve();
    const a = new Browser(s.url);
    expect((await a.signUp('Bob')).status).toBe(201);
    const b = new Browser(s.url);
    expect(await b.signUp('bob', 'another password')).toMatchObject({ status: 409, body: { error: 'that username is taken' } });
    expect(b.cookie).toBeNull();
    expect(await b.signIn('bob', 'wrong password')).toMatchObject({ status: 401, body: { error: 'wrong username or password' } });
    expect(await b.signIn('nobody', PW)).toMatchObject({ status: 401, body: { error: 'wrong username or password' } });
    expect(await b.call('POST', '/api/auth/signin', { username: 'bob' })).toMatchObject({ status: 400, body: { error: 'username and password are required' } });
    const ok = await b.signIn(' BOB ');
    expect(ok.status).toBe(200);
    expect(ok.body.user.username).toBe('Bob');
    expect(ok.body.config).toEqual(s.config.get(ok.body.user.id));
    expect(b.cookie).not.toBeNull();
    expect(b.cookie).not.toBe(a.cookie);
  });

  it('validates new accounts', async () => {
    s = await serve();
    const b = new Browser(s.url);
    expect(await b.signUp('ab')).toMatchObject({ status: 400, body: { error: expect.stringContaining('username must be 3 to 32 characters') } });
    expect(await b.signUp('Admin')).toMatchObject({ status: 400, body: { error: 'that username is reserved; choose another' } });
    expect(await b.signUp('carol', 'short')).toMatchObject({ status: 400, body: { error: 'password must be 8 to 128 characters' } });
    expect(await b.signUp('carol12345', 'Carol12345')).toMatchObject({ status: 400, body: { error: 'password must not be the same as the username' } });
    expect(await b.signUp('carol', PW, { config: { watchlist: 'x' } })).toMatchObject({ status: 400, body: { error: 'watchlist must be an array' } });
    expect(s.users.count()).toBe(0);
    // a null config means none
    expect((await b.signUp('carol', PW, { config: null })).status).toBe(201);
  });

  it('closes sign-up when SIGNUP_OPEN is false or MAX_USERS is reached', async () => {
    s = await serve({ signupOpen: false });
    const b = new Browser(s.url);
    expect((await b.call<AccountInfo>('GET', '/api/auth/me')).body.signupOpen).toBe(false);
    expect(await b.signUp('carol')).toMatchObject({ status: 403, body: { error: 'sign-up is closed on this server' } });
    await s.close();

    s = await serve({ maxUsers: 1 });
    const c = new Browser(s.url);
    expect((await c.signUp('carol')).status).toBe(201);
    expect((await c.call<AccountInfo>('GET', '/api/auth/me')).body.signupOpen).toBe(false);
    expect(await new Browser(s.url).signUp('dave')).toMatchObject({ status: 403, body: { error: 'this server has reached its account limit; sign-up is closed' } });
  });

  it('changes the password and ends the other sessions', async () => {
    s = await serve();
    const laptop = new Browser(s.url);
    const phone = new Browser(s.url);
    await laptop.signUp('carol');
    await phone.signIn('carol');
    expect(await laptop.call('POST', '/api/auth/password', { current: 'not it at all', next: 'brand new secret' })).toMatchObject({
      status: 403,
      body: { error: 'current password is wrong' },
    });
    expect(await laptop.call('POST', '/api/auth/password', { current: PW, next: 'short' })).toMatchObject({
      status: 400,
      body: { error: 'new password must be 8 to 128 characters' },
    });
    expect(await laptop.call('POST', '/api/auth/password', { next: 'brand new secret' })).toMatchObject({ status: 400, body: { error: 'current password is required' } });
    expect((await laptop.call('POST', '/api/auth/password', { current: PW, next: 'brand new secret' })).body).toEqual({ ok: true });
    expect((await laptop.call<AccountInfo>('GET', '/api/auth/me')).body.user?.username).toBe('carol');
    expect((await phone.call('GET', '/api/alerts')).status).toBe(401);
    expect((await new Browser(s.url).signIn('carol')).status).toBe(401);
    expect((await new Browser(s.url).signIn('carol', 'brand new secret')).status).toBe(200);
  });

  it('deletes an account with its config, alerts and sessions', async () => {
    s = await serve();
    const b = new Browser(s.url);
    const other = new Browser(s.url);
    const { body } = await b.signUp('dave');
    await other.signIn('dave');
    s.db.insertAlert(body.user.id, alert('x'));
    expect(await b.call('DELETE', '/api/account', {})).toMatchObject({ status: 400, body: { error: 'password is required' } });
    expect(await b.call('DELETE', '/api/account', { password: 'not the password' })).toMatchObject({ status: 403, body: { error: 'password is wrong' } });
    expect((await b.call('DELETE', '/api/account', { password: PW })).body).toEqual({ ok: true });
    expect(b.cookie).toBeNull();
    expect((await other.call('GET', '/api/alerts')).status).toBe(401);
    expect(s.users.count()).toBe(0);
    expect(s.config.has(body.user.id)).toBe(false);
    expect(s.db.listAlerts(body.user.id, 10)).toEqual([]);
    expect((await new Browser(s.url).signIn('dave')).status).toBe(401);
    // the name is free again
    expect((await new Browser(s.url).signUp('dave')).status).toBe(201);
  });

  it('stores push channels without ever returning the webhook', async () => {
    s = await serve();
    const b = new Browser(s.url);
    const { body } = await b.signUp('erin');
    const initial = await b.call<ChannelSettings>('GET', '/api/account/channels');
    expect(initial.body).toEqual({
      telegram: { available: false, botUsername: null, chatId: null, linkPending: false, linkSupported: true, lastError: null },
      discord: { webhookSet: false, webhookHint: null, lastError: null },
    });
    expect(await b.call('POST', '/api/notify/test', { channel: 'telegram' })).toMatchObject({ status: 200, body: { ok: false, error: 'connect a Telegram chat first' } });
    expect(await b.call('POST', '/api/notify/test', { channel: 'discord' })).toMatchObject({ status: 200, body: { ok: false, error: 'add a Discord webhook first' } });
    expect((await b.call('POST', '/api/notify/test', { channel: 'email' })).status).toBe(400);

    const bad = await b.call<{ error: string }>('PUT', '/api/account/channels', { telegramChatId: '-100123', discordWebhookUrl: 'https://evil.example/api/webhooks/123456789/secret-token-abcdefghijk' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).not.toContain('secret-token');
    // nothing was stored
    expect(s.users.channels(body.user.id)).toEqual({ telegramChatId: null, discordWebhook: null });

    const saved = await b.call<ChannelSettings>('PUT', '/api/account/channels', { telegramChatId: '-100123', discordWebhookUrl: WEBHOOK });
    expect(saved.status).toBe(200);
    expect(saved.body.telegram.chatId).toBe('-100123');
    expect(saved.body.discord).toEqual({ webhookSet: true, webhookHint: 'discord.com/api/webhooks/1234…/••••0123', lastError: null });
    expect(JSON.stringify(saved.body)).not.toContain('abcdefghijklmnopqrstuvwxyz0123');

    expect((await b.call('POST', '/api/notify/test', { channel: 'discord' })).body).toEqual({ ok: true });
    expect((await b.call('POST', '/api/notify/test', { channel: 'telegram' })).body).toEqual({ ok: true });
    expect(s.tests).toEqual([
      [body.user.id, { channel: 'discord', webhookUrl: 'https://discord.com/api/webhooks/123456789/abcdefghijklmnopqrstuvwxyz0123' }],
      [body.user.id, { channel: 'telegram', chatId: '-100123' }],
    ]);

    // an absent field stays, null clears
    const cleared = await b.call<ChannelSettings>('PUT', '/api/account/channels', { discordWebhookUrl: null });
    expect(cleared.body.telegram.chatId).toBe('-100123');
    expect(cleared.body.discord.webhookSet).toBe(false);

    expect(await b.call('POST', '/api/account/telegram/link')).toMatchObject({ status: 409, body: { error: 'Telegram is not set up on this server' } });
  });

  it('refuses state-changing calls from other origins', async () => {
    s = await serve();
    const evil = new Browser(s.url, { Origin: 'https://evil.example' });
    expect(await evil.signUp('mallory')).toMatchObject({ status: 403, body: { error: 'cross-origin request refused' } });
    expect((await evil.call('PUT', '/api/config', {})).status).toBe(403);
    expect((await new Browser(s.url, { Origin: 'null' }).signIn('mallory')).status).toBe(403);
    // reads are not refused
    expect((await evil.call('GET', '/api/auth/me')).status).toBe(200);
    expect(s.users.count()).toBe(0);
    // the app's own origin is fine
    expect((await new Browser(s.url, { Origin: s.url }).signUp('mallory')).status).toBe(201);
  });

  it('limits failed sign-ins per IP with 429 and Retry-After', async () => {
    s = await serve();
    await new Browser(s.url).signUp('frank');
    const b = new Browser(s.url);
    for (let i = 0; i < 10; i++) expect((await b.signIn('frank', `wrong password ${i}`)).status).toBe(401);
    const blocked = await b.signIn('frank');
    expect(blocked).toMatchObject({ status: 429, body: { error: 'too many failed attempts; try again in 15 minutes' } });
    expect(blocked.res.headers.get('retry-after')).toBe('900');
    expect(b.cookie).toBeNull();
    // a taken username at sign-up is a failure too, and sign-up waits as well
    expect((await b.signUp('frank2')).status).toBe(429);
  });

  it('counts failures per client IP behind a trusted proxy', async () => {
    s = await serve({ trustProxy: true });
    await new Browser(s.url, { 'X-Forwarded-For': '203.0.113.9' }).signUp('grace');
    const attacker = new Browser(s.url, { 'X-Forwarded-For': '198.51.100.1' });
    for (let i = 0; i < 10; i++) await attacker.signIn('grace', `wrong password ${i}`);
    expect((await attacker.signIn('grace')).status).toBe(429);
    expect((await new Browser(s.url, { 'X-Forwarded-For': '203.0.113.9' }).signIn('grace')).status).toBe(200);
  });

  it('limits sign-ups to 5 per IP per hour', async () => {
    s = await serve();
    const b = new Browser(s.url);
    for (let i = 0; i < 5; i++) expect((await b.signUp(`user${i}`)).status).toBe(201);
    const blocked = await b.signUp('user5');
    expect(blocked).toMatchObject({ status: 429, body: { error: expect.stringMatching(/^too many new accounts; try again in \d+ minutes$/) } });
    expect(Number(blocked.res.headers.get('retry-after'))).toBeGreaterThan(3_500);
  });

  it('marks the cookie Secure and sends HSTS on https behind a trusted proxy', async () => {
    s = await serve({ trustProxy: true });
    const https = new Browser(s.url, { 'X-Forwarded-Proto': 'https' });
    const created = await https.signUp('heidi');
    expect(created.res.headers.getSetCookie().join('\n')).toContain('Secure');
    expect(created.res.headers.get('strict-transport-security')).toBe('max-age=31536000');
    await s.close();

    // without trust proxy the header is ignored
    s = await serve();
    const spoofed = await new Browser(s.url, { 'X-Forwarded-Proto': 'https' }).signUp('heidi');
    expect(spoofed.res.headers.getSetCookie().join('\n')).not.toContain('Secure');
    expect(spoofed.res.headers.get('strict-transport-security')).toBeNull();
  });

  it("sends alerts only to the owner's streams and closes a stream when its session ends", async () => {
    s = await serve({ hub: true });
    const hub = s.hub as SseHub;
    const alice = new Browser(s.url);
    const { body } = await alice.signUp('ivan');
    const open = async (cookie: string | null) => {
      const res = await fetch(`${s.url}/api/stream`, { headers: cookie ? { Cookie: cookie } : {} });
      expect(res.status).toBe(200);
      return { reader: (res.body as ReadableStream<Uint8Array>).getReader(), text: '' };
    };
    const decoder = new TextDecoder();
    /** Reads until `needle` arrives (true) or the stream ends (false). */
    const readUntil = async (stream: Awaited<ReturnType<typeof open>>, needle: string): Promise<boolean> => {
      while (!stream.text.includes(needle)) {
        const { value, done } = await stream.reader.read();
        if (done) return false;
        stream.text += decoder.decode(value, { stream: true });
      }
      return true;
    };
    const mine = await open(alice.cookie);
    const guest = await open(null);
    expect(await readUntil(mine, 'event: hello')).toBe(true);
    expect(await readUntil(guest, 'event: hello')).toBe(true);

    hub.sendToUser(body.user.id, { type: 'alert', alert: { id: 1 }, live: true });
    hub.broadcast({ type: 'status' });
    expect(await readUntil(mine, 'event: status')).toBe(true);
    expect(await readUntil(guest, 'event: status')).toBe(true);
    expect(mine.text).toContain('event: alert');
    expect(guest.text).not.toContain('event: alert');

    await alice.call('POST', '/api/auth/signout');
    expect(await readUntil(mine, 'never sent')).toBe(false);
    expect(hub.size).toBe(1);
    await guest.reader.cancel();
  });
});

interface RawReply {
  status: number;
  headers: http.IncomingHttpHeaders;
  /** The body as sent, not decoded. */
  body: Buffer;
}

/** A request whose body is not decompressed (fetch decodes gzip and br on its own). */
function raw(url: string, headers: Record<string, string> = {}): Promise<RawReply> {
  return new Promise((resolve, reject) => {
    http
      .get(url, { headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      })
      .on('error', reject);
  });
}

/** 300 subnets, about 30 KB of JSON. */
const MANY = Array.from({ length: 300 }, (_, netuid) => ({ netuid, name: `Subnet ${netuid}`, price: netuid / 1_000, note: 'x'.repeat(40) }) as unknown as SubnetSummary);

describe('caching and compression', () => {
  let s: Server;

  beforeAll(async () => {
    s = await serve({ hub: true });
    s.state.summaries = MANY;
    s.state.snapshot = { block: 4321 } as MarketSnapshot;
  });

  afterAll(async () => {
    await s.close();
  });

  it('serves the subnet list with a strong ETag per snapshot and answers revalidation with 304', async () => {
    const first = await raw(`${s.url}/api/subnets`);
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe('no-cache');
    expect(first.headers.vary).toContain('Accept-Encoding');
    expect(first.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(first.body.toString())).toEqual(MANY);
    const etag = first.headers.etag ?? '';
    expect(etag).toMatch(/^"4321-[\w-]{16}"$/);

    const again = await raw(`${s.url}/api/subnets`, { 'If-None-Match': etag });
    expect(again.status).toBe(304);
    expect(again.body).toHaveLength(0);
    expect(again.headers.etag).toBe(etag);
    expect(again.headers['cache-control']).toBe('no-cache');
    // weak comparison, in a list
    expect((await raw(`${s.url}/api/subnets`, { 'If-None-Match': `"other", W/${etag}` })).status).toBe(304);
    expect((await raw(`${s.url}/api/subnets`, { 'If-None-Match': '"other"' })).status).toBe(200);

    // the next snapshot is a new representation
    s.state.summaries = [...MANY];
    s.state.snapshot = { block: 4322 } as MarketSnapshot;
    const next = await raw(`${s.url}/api/subnets`, { 'If-None-Match': etag });
    expect(next.status).toBe(200);
    expect(next.headers.etag).toMatch(/^"4322-/);
  });

  it('serves a subnet\'s holders, with a bounded limit, for known subnets only', async () => {
    const s0 = s;
    s0.state.holderCalls.length = 0;
    const res = await fetch(`${s0.url}/api/subnets/64/holders`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { netuid: number }).netuid).toBe(64);
    expect((await fetch(`${s0.url}/api/subnets/64/holders?limit=500`)).status).toBe(200);
    expect((await fetch(`${s0.url}/api/subnets/64/holders?limit=5000`)).status).toBe(400);
    expect((await fetch(`${s0.url}/api/subnets/99/holders`)).status).toBe(404);
    expect(s0.state.holderCalls).toEqual([
      [64, 100],
      [64, 500],
    ]);
  });

  it('lets signed-in users set the history period', async () => {
    const guest = new Browser(s.url);
    expect((await guest.call('PUT', '/api/history', { hours: 24 })).status).toBe(401);
    const alice = new Browser(s.url);
    expect((await alice.signUp('historian')).status).toBe(201);
    const set = await alice.call<{ hours: number }>('PUT', '/api/history', { hours: 24 });
    expect(set.status).toBe(200);
    expect(set.body.hours).toBe(24);
    const bad = await alice.call<{ error: string }>('PUT', '/api/history', { hours: 5 });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('hours must be one of 2, 24');
    expect((await alice.call('PUT', '/api/history', { hours: '24' })).status).toBe(400);
    expect(s.state.historyHours).toEqual([24]);
  });

  it('serves the validator list with an ETag per scan', async () => {
    const empty = await raw(`${s.url}/api/validators`);
    expect(empty.status).toBe(200);
    expect(JSON.parse(empty.body.toString())).toEqual(s.state.validators);
    expect(empty.headers.etag).toMatch(/^"v0-0-/);

    const scanned: ValidatorsPayload = {
      scannedAt: 1_700_000_000_000,
      block: 7_000_000,
      windowHours: 12,
      scanEveryMinutes: 30,
      validators: [
        {
          hotkey: '5Hot',
          coldkey: '5Cold',
          name: 'v',
          take: 0.18,
          rootStakeTao: 10,
          stakeTao: 12,
          subnets: [{ netuid: 64, uid: 1, stake: 40, stakeWeight: 90, parents: 2, dividends: 0.5, registeredBlock: 1 }],
          active: true,
          firstSeenAt: null,
          lastSeenAt: 1_700_000_000_000,
        },
      ],
    };
    s.state.validators = scanned;
    const first = await raw(`${s.url}/api/validators`, { 'If-None-Match': empty.headers.etag ?? '' });
    expect(first.status).toBe(200);
    expect(JSON.parse(first.body.toString())).toEqual(scanned);
    const etag = first.headers.etag ?? '';
    expect(etag).toMatch(/^"v7000000-1700000000000-/);
    expect((await raw(`${s.url}/api/validators`, { 'If-None-Match': etag })).status).toBe(304);
  });

  it('sends the subnet list gzip or br compressed, decoding to the same JSON', async () => {
    const plain = await raw(`${s.url}/api/subnets`);
    const tag = (plain.headers.etag ?? '').slice(0, -1);

    const gz = await raw(`${s.url}/api/subnets`, { 'Accept-Encoding': 'gzip, deflate' });
    expect(gz.status).toBe(200);
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(gz.headers.etag).toBe(`${tag}-gz"`);
    expect(gz.headers.vary).toContain('Accept-Encoding');
    expect(Number(gz.headers['content-length'])).toBe(gz.body.length);
    expect(gz.body.length).toBeLessThan(plain.body.length / 4);
    expect(zlib.gunzipSync(gz.body).equals(plain.body)).toBe(true);

    const br = await raw(`${s.url}/api/subnets`, { 'Accept-Encoding': 'gzip, deflate, br, zstd' });
    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers.etag).toBe(`${tag}-br"`);
    expect(zlib.brotliDecompressSync(br.body).equals(plain.body)).toBe(true);
    // a browser revalidates the variant it holds
    const revalidated = await raw(`${s.url}/api/subnets`, { 'Accept-Encoding': 'gzip, deflate, br, zstd', 'If-None-Match': br.headers.etag ?? '' });
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers.etag).toBe(br.headers.etag);

    expect((await raw(`${s.url}/api/subnets`, { 'Accept-Encoding': 'br;q=0, gzip;q=0.5' })).headers['content-encoding']).toBe('gzip');
    expect((await raw(`${s.url}/api/subnets`, { 'Accept-Encoding': 'identity' })).headers['content-encoding']).toBeUndefined();
  });

  it('compresses other JSON responses only when they are large', async () => {
    const boot = await raw(`${s.url}/api/bootstrap`, { 'Accept-Encoding': 'gzip, br' });
    expect(boot.status).toBe(200);
    expect(boot.headers['content-encoding']).toBe('br');
    expect(boot.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(boot.headers['cache-control']).toBe('no-store');
    expect(boot.headers.vary).toContain('Accept-Encoding');
    expect((JSON.parse(zlib.brotliDecompressSync(boot.body).toString()) as BootstrapPayload).subnets).toEqual(MANY);
    const gz = await raw(`${s.url}/api/bootstrap`, { 'Accept-Encoding': 'gzip' });
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect((JSON.parse(zlib.gunzipSync(gz.body).toString()) as BootstrapPayload).subnets).toEqual(MANY);
    const plain = await raw(`${s.url}/api/bootstrap`);
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect((JSON.parse(plain.body.toString()) as BootstrapPayload).subnets).toEqual(MANY);

    const small = await raw(`${s.url}/api/txs`, { 'Accept-Encoding': 'gzip, br' });
    expect(small.headers['content-encoding']).toBeUndefined();
    expect(small.headers['content-type']).toBe('application/json; charset=utf-8');
    expect((JSON.parse(small.body.toString()) as { txs: TxRecord[] }).txs).toHaveLength(1);
  });

  it('never compresses or buffers the event stream', async () => {
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get(`${s.url}/api/stream`, { headers: { 'Accept-Encoding': 'gzip, deflate, br' } }, resolve).on('error', reject);
    });
    try {
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('text/event-stream; charset=utf-8');
      expect(res.headers['content-encoding']).toBeUndefined();
      // the first event arrives while the response is still open
      let text = '';
      for await (const chunk of res) {
        text += (chunk as Buffer).toString();
        if (text.includes('event: hello')) break;
      }
      expect(text).toContain('event: hello');
      expect(res.complete).toBe(false);
    } finally {
      res.destroy();
    }
  });

  it('turns chain-backed reads away with 503 and Retry-After when busy', async () => {
    const quotes = new InflightLimiter(1, 0);
    const t = await serve({ inflight: { ...createInflightLimits(), quote: quotes } });
    try {
      t.state.snapshot = {} as MarketSnapshot;
      let release = (): void => undefined;
      t.state.quoteGate = new Promise((resolve) => (release = resolve));
      const first = fetch(`${t.url}/api/subnets/64/quote?side=buy&amount=1`);
      while (quotes.load.active === 0) await new Promise((resolve) => setTimeout(resolve, 5));
      const second = await fetch(`${t.url}/api/subnets/64/quote?side=sell&amount=1`);
      expect(second.status).toBe(503);
      expect(second.headers.get('retry-after')).toBe('2');
      expect(await second.json()).toEqual({ error: 'busy, try again in a moment' });
      release();
      expect((await first).status).toBe(404); // the stub has no pool data
      expect(quotes.load).toEqual({ active: 0, waiting: 0 });
    } finally {
      await t.close();
    }
  });
});

describe('originAllowed', () => {
  it('accepts only the host the request was sent to', () => {
    expect(originAllowed('https://viewer.example', 'viewer.example', false)).toBe(true);
    expect(originAllowed('https://viewer.example:8443', 'viewer.example:8443', false)).toBe(true);
    expect(originAllowed('https://evil.example', 'viewer.example', true)).toBe(false);
    expect(originAllowed('https://viewer.example.evil', 'viewer.example', false)).toBe(false);
    expect(originAllowed('null', 'viewer.example', true)).toBe(false);
    expect(originAllowed('https://viewer.example', undefined, false)).toBe(false);
  });

  it('accepts the Vite dev server only in development', () => {
    expect(originAllowed('http://localhost:5173', 'localhost:8080', true)).toBe(true);
    expect(originAllowed('http://127.0.0.1:5173', '[::1]:8080', true)).toBe(true);
    expect(originAllowed('http://localhost:5173', 'localhost:8080', false)).toBe(false);
    expect(originAllowed('http://localhost:5173', 'viewer.example', true)).toBe(false);
  });
});
