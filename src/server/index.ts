import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ServerStatus } from '../shared/types.js';
import { Bus } from './bus.js';
import { ChainClient, isPrunedStateError, isRateLimitError } from './chain/client.js';
import { loadConfig, type ServerConfig } from './config.js';
import { installConsoleFilter } from './consoleFilter.js';
import { Db } from './db.js';
import { createApp } from './http/app.js';
import { SseHub } from './http/sse.js';
import { helloMessage, wireStream } from './http/stream.js';
import { createLogger, errMsg } from './log.js';
import { AlertEngine } from './services/alerts.js';
import { ConfigStore } from './services/configStore.js';
import { Indexer } from './services/indexer.js';
import { MarketService } from './services/market.js';
import { Notifier } from './services/notifier.js';
import { TelegramLinker } from './services/telegramLink.js';
import { UserStore } from './services/users.js';
import { HolderService } from './services/holders.js';
import { ValidatorService } from './services/validators.js';

const log = createLogger('server');

const PACKAGE_NAME = 'subnet-viewer';
const STATUS_EVERY_MS = 10_000;
/** Platforms kill the process some time after SIGTERM (Render: 30 s by default); finish before that. */
const SHUTDOWN_TIMEOUT_MS = 25_000;
/** Requests still running this long after shutdown starts are cut off. */
const DRAIN_MS = 5_000;
/** Longer than the usual 60 s idle timeout of load balancers, so they never reuse a socket the server just closed. */
const KEEP_ALIVE_MS = 65_000;
const SESSION_PRUNE_MS = 3_600_000;
/** Queued Telegram/Discord messages get this long to go out on shutdown. */
const NOTIFY_FLUSH_MS = 5_000;

/** Closes the database on a fatal error once it is open. */
let closeDb: (() => void) | null = null;

function fatal(message: string, e?: unknown): never {
  log.error(message, ...(e === undefined ? [] : [e]));
  try {
    closeDb?.();
  } catch (closeErr) {
    log.error(`closing the database failed: ${errMsg(closeErr)}`);
  }
  process.exit(1);
}

process.on('unhandledRejection', (reason) => log.error('unhandled promise rejection:', reason));
process.on('uncaughtException', (e) => fatal('uncaught exception:', e));

/** Version of the subnet-viewer package.json above this module (src/server or dist/server), else in the working directory. */
function readVersion(): string {
  const files: string[] = [];
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 4; i++) {
    files.push(path.join(dir, 'package.json'));
    dir = path.dirname(dir);
  }
  files.push(path.resolve('package.json'));
  for (const file of files) {
    let pkg: unknown;
    try {
      pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (typeof pkg === 'object' && pkg !== null && 'name' in pkg && pkg.name === PACKAGE_NAME && 'version' in pkg && typeof pkg.version === 'string') {
      return pkg.version;
    }
  }
  return 'unknown';
}

/** Endpoint hosts for the log (URLs may carry API keys in their path or query). */
function hosts(urls: readonly string[]): string {
  return urls
    .map((u) => {
      try {
        return new URL(u).host;
      } catch {
        return '(invalid URL)';
      }
    })
    .join(', ');
}

function logSettings(cfg: ServerConfig, version: string, accounts: number): void {
  log.info(`Subnet Viewer ${version} (${cfg.isProduction ? 'production' : 'development'}, Node ${process.versions.node})`);
  log.info(`chain: ${hosts(cfg.wsEndpoints)}; archive: ${cfg.archiveEndpoint ? hosts([cfg.archiveEndpoint]) : 'off'}`);
  log.info(`database: ${cfg.dbFile}; web: ${cfg.webDir}`);
  log.info(
    `site password: ${cfg.appPassword ? `on (user ${cfg.appUser})` : 'off'}; accounts: ${accounts} of at most ${cfg.maxUsers}, sign-up ${cfg.signupOpen ? 'open' : 'closed'}; ` +
      `proxy headers: ${cfg.trustProxy ? 'trusted' : 'ignored'}`,
  );
  log.info(
    `notifications: Telegram ${cfg.telegramBotToken ? 'on (shared bot)' : 'off (TELEGRAM_BOT_TOKEN not set)'}, Discord on (each user's webhook); public URL: ${cfg.publicUrl ?? 'not set'}`,
  );
  if (cfg.ignoredEnv.length > 0) {
    log.warn(
      `${cfg.ignoredEnv.join(' and ')} ${cfg.ignoredEnv.length > 1 ? 'are' : 'is'} set but no longer used: each account sets its own Telegram chat and Discord webhook in the app`,
    );
  }
}

function main(): void {
  // polkadot.js console output (RPC-CORE, API-WS, REGISTRY): debug, deduplicated warnings for the unexpected
  installConsoleFilter({ expected: (message) => isPrunedStateError(message) || isRateLimitError(message) });
  const cfg = loadConfig();
  const version = readVersion();
  const startedAt = Date.now();

  let db: Db;
  try {
    db = new Db(cfg.dbFile);
  } catch (e) {
    fatal(`cannot open the database ${cfg.dbFile}:`, e);
  }
  closeDb = () => db.close();

  const bus = new Bus();
  const chain = new ChainClient({ endpoints: cfg.wsEndpoints, archiveEndpoint: cfg.archiveEndpoint }, bus);
  void chain.start();
  const market = new MarketService(chain, db, bus, cfg);
  market.start();
  const indexer = new Indexer(chain, db, bus, market, cfg);
  indexer.start();
  const validators = new ValidatorService(chain, db, market);
  validators.start();
  const holders = new HolderService(chain, market);
  holders.start();
  const config = new ConfigStore(db, bus, cfg);
  const users = new UserStore(db, cfg);
  const notifier = new Notifier({ telegramBotToken: cfg.telegramBotToken, publicUrl: cfg.publicUrl });
  const telegram = new TelegramLinker({
    token: cfg.telegramBotToken,
    link: (userId, chatId) => {
      const user = users.getUser(userId);
      if (!user) return null;
      users.setTelegramChatId(userId, chatId);
      notifier.clearError(userId, 'telegram');
      return user.username;
    },
  });
  telegram.start();
  const alerts = new AlertEngine({ db, bus, config, notifier, destinations: (userId) => users.destinations(userId), market, publicUrl: cfg.publicUrl });
  alerts.start();
  logSettings(cfg, version, users.count());

  const status = (): ServerStatus => ({
    version,
    startedAt,
    chain: chain.status,
    indexer: indexer.status,
    market: market.status,
    notify: notifier.channels,
    auth: cfg.appPassword !== null,
  });
  const sse = new SseHub(() => [helloMessage(status(), market.getNetwork())]);
  const unwire = wireStream(bus, sse, () => chain.status);
  const statusTimer = setInterval(() => bus.emit('status', status()), STATUS_EVERY_MS);
  statusTimer.unref();
  // expired sessions: deleted hourly, and their open streams closed
  const pruneSessions = (): void => {
    try {
      for (const hash of users.pruneSessions()) sse.closeSession(hash);
    } catch (e) {
      log.error(`session prune failed: ${errMsg(e)}`);
    }
  };
  pruneSessions();
  const sessionTimer = setInterval(pruneSessions, SESSION_PRUNE_MS);
  sessionTimer.unref();

  const app = createApp({ cfg, db, chain, market, config, validators, holders, history: indexer, users, telegram, notifier, stream: sse, status });
  const server = http.createServer(app);
  server.keepAliveTimeout = KEEP_ALIVE_MS;
  server.headersTimeout = KEEP_ALIVE_MS + 1_000;
  let listening = false;
  server.on('error', (e) => {
    if (!listening) fatal(`cannot listen on ${cfg.host}:${cfg.port}: ${errMsg(e)}`);
    log.error('HTTP server error:', e);
  });
  server.listen(cfg.port, cfg.host, () => {
    listening = true;
    log.info(`listening on http://${cfg.host}:${cfg.port}`);
  });

  let stopping = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (stopping) {
      log.warn(`${signal} again; exiting now`);
      process.exit(1);
    }
    stopping = true;
    log.info(`${signal}: shutting down`);
    setTimeout(() => fatal('shutdown took too long; exiting'), SHUTDOWN_TIMEOUT_MS).unref();

    clearInterval(statusTimer);
    clearInterval(sessionTimer);
    unwire();
    sse.close();
    telegram.stop();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    setTimeout(() => server.closeAllConnections(), DRAIN_MS).unref();

    // producers first, so the alert engine sees their last events before it saves its state
    await Promise.allSettled([indexer.stop(), market.stop(), validators.stop(), holders.stop()]);
    alerts.stop();
    await Promise.all([notifier.flush(NOTIFY_FLUSH_MS), chain.stop().catch((e: unknown) => log.warn(`chain stop: ${errMsg(e)}`))]);
    await closed;
    db.close();
    log.info('stopped');
    process.exit(0);
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    shutdown(signal).catch((e: unknown) => fatal('shutdown failed:', e));
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
}

main();
