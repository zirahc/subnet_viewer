import fs from 'node:fs';
import { STATUS_CODES } from 'node:http';
import path from 'node:path';
import express, { type ErrorRequestHandler, type Express, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import type { BootstrapPayload, HistoryStatus, ServerStatus, SubnetSummary, Timeframe, ValidatorsPayload } from '../../shared/types.js';
import type { ChainClient } from '../chain/client.js';
import type { ServerConfig } from '../config.js';
import type { Db } from '../db.js';
import { createLogger } from '../log.js';
import { ValidationError, type ConfigStore } from '../services/configStore.js';
import { HOLDERS_DEFAULT_LIMIT, type HolderService } from '../services/holders.js';
import type { CompareRange, MarketService } from '../services/market.js';
import { LinkError } from '../services/telegramLink.js';
import { AccountError, type UserStore } from '../services/users.js';
import type { ValidatorService } from '../services/validators.js';
import { accountInfo, accountRouter, type AccountDeps } from './accountRoutes.js';
import { basicAuth } from './auth.js';
import { compressJson, latestRepresentation, sendRepresentation, sendText } from './compress.js';
import { txsToCsv } from './csv.js';
import { DetailService } from './details.js';
import { createInflightLimits, type InflightLimits } from './inflight.js';
import {
  HttpError,
  badRequest,
  bodyObject,
  notFound,
  parseEnum,
  parseAddress,
  parseIntParam,
  parseNetuid,
  parseNumberParam,
  parseTxQuery,
  queryParam,
  routeParam,
} from './params.js';
import { createAuthLimits, type AuthLimits, type RateLimiter } from './rateLimit.js';
import { requireUser, sessionMiddleware } from './session.js';
import type { SseHub } from './sse.js';

const log = createLogger('http');

/** Request bodies: a whole config with 200 notes of 1,000 characters fits. */
const JSON_LIMIT = '1mb';
const TX_PAGE = { max: 500, default: 100 };
const TX_CSV = { max: 10_000, default: 10_000 };
const ALERT_PAGE_MAX = 1_000;
const MAX_COMPARE = 8;
const HOLDERS_MAX_LIMIT = 1_000;
const MAX_QUOTE_AMOUNT = 1e9;
/** Latest accepted chart time (ms): year 2100. */
const MAX_TS = 4_102_444_800_000;
const MAX_READ_IDS = 1_000;
const WEB_CHECK_MS = 5_000;

const TIMEFRAMES: readonly Timeframe[] = ['5m', '1h', '4h', '1d'];
const COMPARE_RANGES: readonly CompareRange[] = ['24h', '7d', '30d'];
const UNSAFE_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);
const HSTS = 'max-age=31536000';

const ACCOUNT_STATUS: Record<AccountError['code'], number> = { taken: 409, closed: 403, full: 403, busy: 503 };

/** The Vite build has no inline scripts; inline styles stay allowed (style attributes, chart library styles). */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};

export interface AppDeps {
  cfg: Pick<ServerConfig, 'appUser' | 'appPassword' | 'webDir' | 'trustProxy' | 'isProduction'>;
  db: Pick<Db, 'queryTxs' | 'listAlerts' | 'markAlertsRead' | 'unreadCount' | 'clearAlerts' | 'ownerStats' | 'addressStats' | 'getMeta' | 'txCoverage'>;
  chain: Pick<ChainClient, 'ready' | 'api'>;
  market: Pick<
    MarketService,
    'getSummaries' | 'getSummary' | 'getNetwork' | 'getSnapshot' | 'getCandles' | 'compare' | 'quote' | 'ownerMap' | 'price' | 'pool'
  >;
  config: Pick<ConfigStore, 'get' | 'guestDefault' | 'replace' | 'validate' | 'create' | 'delete'>;
  validators: Pick<ValidatorService, 'payload'>;
  holders: Pick<HolderService, 'payload'>;
  /** How far back the transaction index reaches (the indexer); throws ValidationError for an unknown period. */
  history: { setHistoryHours(hours: number): HistoryStatus };
  users: AccountDeps['users'] & Pick<UserStore, 'resolveSession'>;
  telegram: AccountDeps['telegram'];
  notifier: AccountDeps['notifier'];
  stream: Pick<SseHub, 'handler' | 'closeSession' | 'closeUser'>;
  status: () => ServerStatus;
  /** Account rate limits; default: fresh in-memory limiters. */
  limits?: AuthLimits;
  /** Failed APP_PASSWORD logins per IP; default: 10 per 15 minutes. */
  basicAuthLimit?: RateLimiter;
  /** Concurrent chain-backed reads per route family; default: 2 each, 2 s wait. */
  inflight?: InflightLimits;
}

function required(v: string | undefined, name: string): string {
  if (v === undefined || v === '') throw badRequest(`${name} is required`);
  return v;
}

function optionalTs(req: Request, name: string): number | undefined {
  const v = queryParam(req, name);
  return v === undefined ? undefined : parseIntParam(v, name, 0, MAX_TS);
}

/**
 * True when a browser's Origin header names this host. Development (allowLoopback)
 * also accepts loopback origins on loopback hosts: the Vite dev server on
 * localhost:5173 proxies /api with changeOrigin, so Host is localhost:8080.
 */
export function originAllowed(origin: string, host: string | undefined, allowLoopback: boolean): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false; // "null" (sandboxed frames, privacy redirects) names no host of ours
  }
  const target = (host ?? '').toLowerCase();
  if (url.host !== '' && url.host === target) return true;
  return allowLoopback && LOOPBACK_HOSTS.has(url.hostname) && LOOPBACK_HOSTS.has(target.replace(/:\d+$/, ''));
}

/** CSRF defence next to SameSite=Lax: a state-changing API call from a page of another origin gets 403. */
function originCheck(allowLoopback: boolean): RequestHandler {
  return (req, _res, next) => {
    const origin = req.get('origin');
    if (UNSAFE_METHODS.has(req.method) && origin !== undefined && !originAllowed(origin, req.host, allowLoopback)) {
      throw new HttpError(403, 'cross-origin request refused');
    }
    next();
  };
}

function apiRouter(deps: AppDeps): express.Router {
  const { db, market, config, users } = deps;
  const inflight = deps.inflight ?? createInflightLimits();
  const details = new DetailService(deps.chain, market, db, inflight);
  // the subnet list changes once per market snapshot: serialized and compressed once, then revalidated
  const subnetList = latestRepresentation((_list: SubnetSummary[]) => String(market.getSnapshot()?.block ?? 0));
  // the validator list changes once per scan (every 30 minutes)
  const validatorList = latestRepresentation((p: ValidatorsPayload) => `v${p.block ?? 0}-${p.scannedAt ?? 0}`);
  const r = express.Router();

  r.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  r.use(compressJson());
  r.use(originCheck(!deps.cfg.isProduction));
  r.use(sessionMiddleware(users));
  r.use(express.json({ limit: JSON_LIMIT }));

  r.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  r.get('/bootstrap', (req, res) => {
    const user = req.user ?? null;
    const payload: BootstrapPayload = {
      status: deps.status(),
      network: market.getNetwork(),
      config: user ? config.get(user.id) : config.guestDefault(),
      subnets: market.getSummaries(),
      unreadAlerts: user ? db.unreadCount(user.id) : 0,
      account: accountInfo(users, user),
    };
    res.json(payload);
  });

  r.get('/status', (_req, res) => {
    res.json(deps.status());
  });

  r.get('/network', (_req, res) => {
    res.json(market.getNetwork());
  });

  r.get('/subnets', async (req, res) => {
    await sendRepresentation(req, res, subnetList(market.getSummaries()));
  });

  r.get('/validators', async (req, res) => {
    await sendRepresentation(req, res, validatorList(deps.validators.payload()));
  });

  r.get('/subnets/:netuid', async (req, res) => {
    res.json(await details.subnet(parseNetuid(routeParam(req, 'netuid'))));
  });

  r.get('/subnets/:netuid/holders', (req, res) => {
    const netuid = parseNetuid(routeParam(req, 'netuid'));
    const raw = queryParam(req, 'limit');
    const limit = raw === undefined ? HOLDERS_DEFAULT_LIMIT : parseIntParam(raw, 'limit', 1, HOLDERS_MAX_LIMIT);
    details.summary(netuid);
    res.json(deps.holders.payload(netuid, limit));
  });

  r.get('/subnets/:netuid/candles', (req, res) => {
    const netuid = parseNetuid(routeParam(req, 'netuid'));
    const tf = parseEnum(queryParam(req, 'tf') ?? '1h', 'tf', TIMEFRAMES);
    const from = optionalTs(req, 'from');
    const to = optionalTs(req, 'to');
    if (from !== undefined && to !== undefined && from > to) throw badRequest('from must not be later than to');
    details.summary(netuid);
    res.json(market.getCandles(netuid, tf, from, to));
  });

  r.get('/subnets/:netuid/quote', async (req, res) => {
    const netuid = parseNetuid(routeParam(req, 'netuid'));
    const side = parseEnum(required(queryParam(req, 'side'), 'side'), 'side', ['buy', 'sell'] as const);
    const amount = parseNumberParam(required(queryParam(req, 'amount'), 'amount'), 'amount', { max: MAX_QUOTE_AMOUNT, positive: true });
    details.summary(netuid);
    const quote = await inflight.quote.run(() => market.quote(netuid, side, amount));
    if (!quote) throw notFound(`no pool data for subnet ${netuid}`);
    res.json(quote);
  });

  r.get('/compare', (req, res) => {
    const parts = required(queryParam(req, 'netuids'), 'netuids')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const netuids = [...new Set(parts.map((p) => parseNetuid(p, 'netuids')))];
    if (netuids.length === 0 || netuids.length > MAX_COMPARE) throw badRequest(`netuids must list 1 to ${MAX_COMPARE} subnets`);
    const range = parseEnum(queryParam(req, 'range') ?? '24h', 'range', COMPARE_RANGES);
    res.json(market.compare(netuids, range));
  });

  r.get('/txs', (req, res) => {
    res.json(db.queryTxs(parseTxQuery(req, TX_PAGE)));
  });

  r.get('/txs.csv', (req, res) => {
    const page = db.queryTxs(parseTxQuery(req, TX_CSV));
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="subnet-viewer-txs-${stamp}.csv"`);
    sendText(req, res, txsToCsv(page.txs));
  });

  r.get('/accounts/:address', async (req, res) => {
    res.json(await details.account(parseAddress(routeParam(req, 'address'))));
  });

  r.get('/config', (req, res) => {
    res.json(req.user ? config.get(req.user.id) : config.guestDefault());
  });

  r.put('/config', (req, res) => {
    const user = requireUser(req);
    res.json(config.replace(user.id, req.body));
  });

  // one setting for the whole server: any signed-in user may change it
  r.put('/history', (req, res) => {
    requireUser(req);
    const hours = bodyObject(req).hours;
    if (typeof hours !== 'number' || !Number.isFinite(hours)) throw badRequest('hours must be a number');
    res.json(deps.history.setHistoryHours(hours));
  });

  r.get('/alerts', (req, res) => {
    const user = requireUser(req);
    const limit = queryParam(req, 'limit');
    const before = queryParam(req, 'before');
    res.json(
      db.listAlerts(
        user.id,
        limit !== undefined ? parseIntParam(limit, 'limit', 1, ALERT_PAGE_MAX) : 100,
        before !== undefined ? parseIntParam(before, 'before', 1, Number.MAX_SAFE_INTEGER) : undefined,
      ),
    );
  });

  r.post('/alerts/read', (req, res) => {
    const user = requireUser(req);
    const body = bodyObject(req);
    if (body.all === true) {
      db.markAlertsRead(user.id, 'all');
    } else if (Array.isArray(body.ids)) {
      const ids: unknown[] = body.ids;
      if (ids.length > MAX_READ_IDS) throw badRequest(`ids may list at most ${MAX_READ_IDS} alerts`);
      if (!ids.every((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)) throw badRequest('ids must be positive integers');
      db.markAlertsRead(user.id, ids);
    } else {
      throw badRequest('body must be {"ids": [1, 2, ...]} or {"all": true}');
    }
    res.json({ unread: db.unreadCount(user.id) });
  });

  r.delete('/alerts', (req, res) => {
    const user = requireUser(req);
    db.clearAlerts(user.id);
    res.json({ ok: true });
  });

  r.use(
    accountRouter({
      users,
      config,
      telegram: deps.telegram,
      notifier: deps.notifier,
      stream: deps.stream,
      limits: deps.limits ?? createAuthLimits(),
    }),
  );

  r.get('/stream', deps.stream.handler);

  r.use((req, res) => {
    res.status(404).json({ error: `no such endpoint: ${req.method} ${req.baseUrl}${req.path}` });
  });
  return r;
}

/** Shown at every app route while the web build (dist/web) is missing, e.g. when only the server runs in development. */
const NO_WEB_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><title>Subnet Viewer</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem}code{font-size:.9em}</style></head>
<body><h1>Subnet Viewer</h1>
<p>The server is running, but the web app has not been built yet.</p>
<ul><li>Production: run <code>npm run build</code>, then <code>npm start</code>.</li>
<li>Development: run <code>npm run dev</code> and open <a href="http://localhost:5173">http://localhost:5173</a>.</li></ul>
<p>API: <a href="/api/health">/api/health</a> · <a href="/api/status">/api/status</a> · <a href="/api/subnets">/api/subnets</a></p>
</body></html>`;

function staticSite(webDir: string): RequestHandler[] {
  const indexFile = path.join(webDir, 'index.html');
  const assetsDir = path.join(webDir, 'assets') + path.sep;
  let check = { at: 0, ok: false };
  const webBuilt = (): boolean => {
    const now = Date.now();
    if (now - check.at >= WEB_CHECK_MS) check = { at: now, ok: fs.existsSync(indexFile) };
    return check.ok;
  };

  const files = express.static(webDir, {
    index: false,
    redirect: false,
    setHeaders: (res, filePath) => {
      if (filePath.startsWith(assetsDir)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      else if (path.basename(filePath) === 'index.html') res.setHeader('Cache-Control', 'no-cache');
      else res.setHeader('Cache-Control', 'public, max-age=3600');
    },
  });

  const spa: RequestHandler = (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path === '/api' || req.path.startsWith('/api/')) return next();
    // a missing asset must not be answered with the HTML shell
    if (req.path.startsWith('/assets/') || path.extname(req.path) !== '') {
      res.status(404).type('text/plain').send('Not found');
      return;
    }
    if (!webBuilt()) {
      res.status(200).set('Cache-Control', 'no-store').type('html').send(NO_WEB_HTML);
      return;
    }
    res.set('Cache-Control', 'no-cache');
    res.sendFile(indexFile, { cacheControl: false }, (err) => {
      if (err) next(err);
    });
  };
  return [files, spa];
}

/** Status and message for an error thrown by a handler or middleware. */
function toHttpError(err: unknown): { status: number; message: string } {
  if (err instanceof HttpError) return { status: err.status, message: err.message };
  if (err instanceof ValidationError) return { status: 400, message: err.message };
  if (err instanceof AccountError) return { status: ACCOUNT_STATUS[err.code], message: err.message };
  if (err instanceof LinkError) return { status: err.code === 'unreachable' ? 503 : 409, message: err.message };
  if (typeof err === 'object' && err !== null) {
    // body-parser errors carry a type and a 4xx status
    const e = err as { type?: unknown; status?: unknown };
    if (e.type === 'entity.parse.failed') return { status: 400, message: 'request body is not valid JSON' };
    if (e.type === 'entity.too.large') return { status: 413, message: `request body is larger than ${JSON_LIMIT}` };
    if (typeof e.status === 'number' && e.status >= 400 && e.status < 500) return { status: e.status, message: (STATUS_CODES[e.status] ?? 'bad request').toLowerCase() };
  }
  return { status: 500, message: 'internal server error' };
}

/**
 * Server-side failures in the log. An HttpError of 500 or more is an answer the code chose
 * (not connected, still loading, busy: 503 at debug; a chain read failed: warn), logged
 * without a stack; account and Telegram link errors are expected answers too. Anything
 * else is a bug: error, with the stack.
 */
function logFailure(req: Request, err: unknown, status: number): void {
  if (status < 500 || err instanceof AccountError || err instanceof LinkError) return;
  const what = `${req.method} ${req.originalUrl}`;
  if (err instanceof HttpError) {
    if (status === 503) log.debug(`${what}: ${status} ${err.message}`);
    else log.warn(`${what}: ${status} ${err.message}`);
    return;
  }
  log.error(`${what} failed:`, err);
}

const errorHandler: ErrorRequestHandler = (err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const { status, message } = toHttpError(err);
  logFailure(req, err, status);
  if (err instanceof HttpError) res.set(err.headers);
  if (req.path.startsWith('/api/') || req.path === '/api') res.status(status).json({ error: message });
  else res.status(status).type('text/plain').send(message);
};

/**
 * The HTTP app: security headers (HSTS on https), Basic auth (when APP_PASSWORD is
 * set; /api/health stays open), the JSON API and SSE stream under /api (Origin
 * check on state-changing calls, the session cookie resolved into req.user), and
 * the built SPA with an index.html fallback for client routes. Behind a proxy
 * (cfg.trustProxy) one hop of X-Forwarded-* is trusted for req.ip and req.secure.
 */
export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  if (deps.cfg.trustProxy) app.set('trust proxy', 1);

  app.use((req, res, next) => {
    res.set(SECURITY_HEADERS);
    if (req.secure) res.set('Strict-Transport-Security', HSTS);
    const started = performance.now();
    res.on('finish', () => log.debug(`${req.method} ${req.originalUrl} ${res.statusCode} ${Math.round(performance.now() - started)} ms`));
    next();
  });
  if (deps.cfg.appPassword) app.use(basicAuth(deps.cfg.appUser, deps.cfg.appPassword, deps.basicAuthLimit));

  app.use('/api', apiRouter(deps));
  app.use(...staticSite(deps.cfg.webDir));
  app.use((_req, res) => {
    res.status(404).type('text/plain').send('Not found');
  });
  app.use(errorHandler);
  return app;
}
