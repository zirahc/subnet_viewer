import fs from 'node:fs';
import { STATUS_CODES } from 'node:http';
import path from 'node:path';
import express, { type ErrorRequestHandler, type Express, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import type { BootstrapPayload, ServerStatus, Timeframe } from '../../shared/types.js';
import type { ChainClient } from '../chain/client.js';
import type { ServerConfig } from '../config.js';
import type { Db } from '../db.js';
import { createLogger } from '../log.js';
import { ValidationError, type ConfigStore } from '../services/configStore.js';
import type { CompareRange, MarketService } from '../services/market.js';
import type { NotifyChannel, Notifier } from '../services/notifier.js';
import { basicAuth } from './auth.js';
import { txsToCsv } from './csv.js';
import { DetailService } from './details.js';
import {
  HttpError,
  badRequest,
  bodyObject,
  notFound,
  parseAddress,
  parseEnum,
  parseIntParam,
  parseNetuid,
  parseNumberParam,
  parseTxQuery,
  queryParam,
  routeParam,
} from './params.js';
import type { SseHub } from './sse.js';

const log = createLogger('http');

const JSON_LIMIT = '256kb';
const TX_PAGE = { max: 500, default: 100 };
const TX_CSV = { max: 10_000, default: 10_000 };
const ALERT_PAGE_MAX = 1_000;
const MAX_COMPARE = 8;
const MAX_QUOTE_AMOUNT = 1e9;
/** Latest accepted chart time (ms): year 2100. */
const MAX_TS = 4_102_444_800_000;
const MAX_READ_IDS = 1_000;
const WEB_CHECK_MS = 5_000;

const TIMEFRAMES: readonly Timeframe[] = ['5m', '1h', '4h', '1d'];
const COMPARE_RANGES: readonly CompareRange[] = ['24h', '7d', '30d'];
const CHANNELS: readonly NotifyChannel[] = ['telegram', 'discord'];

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
  cfg: Pick<ServerConfig, 'appUser' | 'appPassword' | 'webDir'>;
  db: Pick<Db, 'queryTxs' | 'listAlerts' | 'markAlertsRead' | 'unreadCount' | 'clearAlerts' | 'ownerStats' | 'addressStats'>;
  chain: Pick<ChainClient, 'ready' | 'api'>;
  market: Pick<
    MarketService,
    'getSummaries' | 'getSummary' | 'getNetwork' | 'getSnapshot' | 'getCandles' | 'compare' | 'quote' | 'ownerMap' | 'price' | 'pool'
  >;
  config: Pick<ConfigStore, 'get' | 'replace'>;
  notifier: Pick<Notifier, 'test'>;
  stream: Pick<SseHub, 'handler'>;
  status: () => ServerStatus;
}

function required(v: string | undefined, name: string): string {
  if (v === undefined || v === '') throw badRequest(`${name} is required`);
  return v;
}

function optionalTs(req: Request, name: string): number | undefined {
  const v = queryParam(req, name);
  return v === undefined ? undefined : parseIntParam(v, name, 0, MAX_TS);
}

function apiRouter(deps: AppDeps): express.Router {
  const { db, market, config, notifier } = deps;
  const details = new DetailService(deps.chain, market, db);
  const r = express.Router();

  r.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  r.use(express.json({ limit: JSON_LIMIT }));

  r.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  r.get('/bootstrap', (_req, res) => {
    const payload: BootstrapPayload = {
      status: deps.status(),
      network: market.getNetwork(),
      config: config.get(),
      subnets: market.getSummaries(),
      unreadAlerts: db.unreadCount(),
    };
    res.json(payload);
  });

  r.get('/status', (_req, res) => {
    res.json(deps.status());
  });

  r.get('/network', (_req, res) => {
    res.json(market.getNetwork());
  });

  r.get('/subnets', (_req, res) => {
    res.json(market.getSummaries());
  });

  r.get('/subnets/:netuid', async (req, res) => {
    res.json(await details.subnet(parseNetuid(routeParam(req, 'netuid'))));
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
    const quote = await market.quote(netuid, side, amount);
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
    res.send(txsToCsv(page.txs));
  });

  r.get('/accounts/:address', async (req, res) => {
    res.json(await details.account(parseAddress(routeParam(req, 'address'))));
  });

  r.get('/config', (_req, res) => {
    res.json(config.get());
  });

  r.put('/config', (req, res) => {
    res.json(config.replace(req.body));
  });

  r.get('/alerts', (req, res) => {
    const limit = queryParam(req, 'limit');
    const before = queryParam(req, 'before');
    res.json(
      db.listAlerts(
        limit !== undefined ? parseIntParam(limit, 'limit', 1, ALERT_PAGE_MAX) : 100,
        before !== undefined ? parseIntParam(before, 'before', 1, Number.MAX_SAFE_INTEGER) : undefined,
      ),
    );
  });

  r.post('/alerts/read', (req, res) => {
    const body = bodyObject(req);
    if (body.all === true) {
      db.markAlertsRead('all');
    } else if (Array.isArray(body.ids)) {
      const ids: unknown[] = body.ids;
      if (ids.length > MAX_READ_IDS) throw badRequest(`ids may list at most ${MAX_READ_IDS} alerts`);
      if (!ids.every((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)) throw badRequest('ids must be positive integers');
      db.markAlertsRead(ids);
    } else {
      throw badRequest('body must be {"ids": [1, 2, ...]} or {"all": true}');
    }
    res.json({ unread: db.unreadCount() });
  });

  r.delete('/alerts', (_req, res) => {
    db.clearAlerts();
    res.json({ ok: true });
  });

  r.post('/notify/test', async (req, res) => {
    const channel = bodyObject(req).channel;
    if (typeof channel !== 'string') throw badRequest(`channel must be one of: ${CHANNELS.join(', ')}`);
    res.json(await notifier.test(parseEnum(channel, 'channel', CHANNELS)));
  });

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
  if (typeof err === 'object' && err !== null) {
    // body-parser errors carry a type and a 4xx status
    const e = err as { type?: unknown; status?: unknown };
    if (e.type === 'entity.parse.failed') return { status: 400, message: 'request body is not valid JSON' };
    if (e.type === 'entity.too.large') return { status: 413, message: `request body is larger than ${JSON_LIMIT}` };
    if (typeof e.status === 'number' && e.status >= 400 && e.status < 500) return { status: e.status, message: (STATUS_CODES[e.status] ?? 'bad request').toLowerCase() };
  }
  return { status: 500, message: 'internal server error' };
}

const errorHandler: ErrorRequestHandler = (err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const { status, message } = toHttpError(err);
  if (status >= 500) log.error(`${req.method} ${req.originalUrl} failed:`, err);
  if (req.path.startsWith('/api/') || req.path === '/api') res.status(status).json({ error: message });
  else res.status(status).type('text/plain').send(message);
};

/**
 * The HTTP app: security headers, Basic auth (when APP_PASSWORD is set; /api/health
 * stays open), the JSON API and SSE stream under /api, and the built SPA with an
 * index.html fallback for client routes.
 */
export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.set(SECURITY_HEADERS);
    const started = performance.now();
    res.on('finish', () => log.debug(`${req.method} ${req.originalUrl} ${res.statusCode} ${Math.round(performance.now() - started)} ms`));
    next();
  });
  if (deps.cfg.appPassword) app.use(basicAuth(deps.cfg.appUser, deps.cfg.appPassword));

  app.use('/api', apiRouter(deps));
  app.use(...staticSite(deps.cfg.webDir));
  app.use((_req, res) => {
    res.status(404).type('text/plain').send('Not found');
  });
  app.use(errorHandler);
  return app;
}
