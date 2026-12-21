import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Server configuration from environment variables. Every variable is optional;
 * defaults run the app against the public Bittensor endpoints.
 * See .env.example for documentation of each variable.
 */
export interface ServerConfig {
  port: number;
  host: string;
  /** Subtensor RPC websocket endpoints, in failover order. */
  wsEndpoints: string[];
  /** Archive node for historical state (backfill, price history bootstrap). null disables. */
  archiveEndpoint: string | null;
  dataDir: string;
  dbFile: string;
  /** Keep indexed transactions this many days. */
  txRetentionDays: number;
  /** Keep 5-minute candles this many days. */
  candleRetentionDays: number;
  /** On first start, or after downtime, index at most this many past blocks (12s each). */
  backfillBlocks: number;
  /** Sample past prices from the archive node to seed charts when history is missing. */
  historyBootstrap: boolean;
  /** Hours of price history to bootstrap (hourly samples, plus 5-minute samples for the last 24h). */
  historyBootstrapHours: number;
  /** HTTP Basic auth: when appPassword is set, every route except /api/health needs it. */
  appUser: string;
  appPassword: string | null;
  /** Anyone may create an account (SIGNUP_OPEN, default true); MAX_USERS still applies. */
  signupOpen: boolean;
  /** Cap on the number of accounts (MAX_USERS, default 1000). */
  maxUsers: number;
  /**
   * Behind a reverse proxy (RENDER is set, or TRUST_PROXY=1): Express trusts one hop
   * of X-Forwarded-*, so req.ip and req.secure are the client's.
   */
  trustProxy: boolean;
  /** Shared bot for every user's own Telegram chat. */
  telegramBotToken: string | null;
  /**
   * Variables of the single-user version that are set but no longer read
   * (TELEGRAM_CHAT_ID, DISCORD_WEBHOOK_URL: each user now sets their own chat and webhook).
   */
  ignoredEnv: string[];
  /** The watchlist of the guest default and of new accounts (without an imported config), e.g. "1,4,8,64". */
  defaultWatchlist: number[];
  /** Tracked wallets of the guest default and of new accounts: "label:ss58,label2:ss58b" or "ss58,ss58b". */
  defaultWallets: { label: string; address: string }[];
  /** Public base URL of this app, used for links in Telegram/Discord messages. */
  publicUrl: string | null;
  /** Serve the built SPA from this directory (absolute). */
  webDir: string;
  /** True when running from compiled dist (production). */
  isProduction: boolean;
}

function str(name: string): string | null {
  const v = process.env[name];
  if (v === undefined) return null;
  const t = v.trim();
  return t === '' ? null : t;
}

function int(name: string, def: number, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): number {
  const v = str(name);
  if (v === null) return def;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function bool(name: string, def: boolean): boolean {
  const v = str(name);
  if (v === null) return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

function list(name: string): string[] {
  const v = str(name);
  if (v === null) return [];
  return v.split(',').map((s) => s.trim()).filter(Boolean);
}

/** Read by the single-user version; each account now sets its own Telegram chat and Discord webhook. */
const LEGACY_ENV = ['TELEGRAM_CHAT_ID', 'DISCORD_WEBHOOK_URL'] as const;

export function parseNetuidList(spec: string): number[] {
  const out = new Set<number>();
  for (const part of spec.split(/[\s,;]+/).filter(Boolean)) {
    const range = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      for (let i = Math.min(a, b); i <= Math.max(a, b) && out.size < 1024; i++) out.add(i);
    } else if (/^\d+$/.test(part)) {
      out.add(Number(part));
    }
  }
  return [...out].filter((n) => n >= 0 && n <= 65535);
}

export function loadConfig(): ServerConfig {
  const dataDir = path.resolve(str('DATA_DIR') ?? 'data');
  const ws = list('SUBTENSOR_WS');
  const archive = str('SUBTENSOR_ARCHIVE_WS');
  // Compiled output runs as .js; development runs the .ts sources through tsx.
  const isProduction = !import.meta.url.endsWith('.ts');
  const here = path.dirname(fileURLToPath(import.meta.url));
  const defaultWebDir = path.resolve(here, isProduction ? '../web' : '../../dist/web');

  return {
    port: int('PORT', 8080, 1, 65535),
    host: str('HOST') ?? '0.0.0.0',
    wsEndpoints: ws.length > 0 ? ws : ['wss://entrypoint-finney.opentensor.ai:443'],
    archiveEndpoint: archive === 'off' ? null : (archive ?? 'wss://archive.chain.opentensor.ai:443'),
    dataDir,
    dbFile: path.join(dataDir, 'subnet-viewer.db'),
    txRetentionDays: int('TX_RETENTION_DAYS', 14, 1, 365),
    candleRetentionDays: int('CANDLE_RETENTION_DAYS', 90, 2, 3650),
    backfillBlocks: int('BACKFILL_BLOCKS', 600, 0, 50_000),
    historyBootstrap: bool('HISTORY_BOOTSTRAP', true),
    historyBootstrapHours: int('HISTORY_BOOTSTRAP_HOURS', 168, 1, 24 * 30),
    appUser: str('APP_USER') ?? 'admin',
    appPassword: str('APP_PASSWORD'),
    signupOpen: bool('SIGNUP_OPEN', true),
    maxUsers: int('MAX_USERS', 1000, 0, 1_000_000),
    trustProxy: str('RENDER') !== null || bool('TRUST_PROXY', false),
    telegramBotToken: str('TELEGRAM_BOT_TOKEN'),
    ignoredEnv: LEGACY_ENV.filter((name) => str(name) !== null),
    defaultWatchlist: parseNetuidList(str('DEFAULT_WATCHLIST') ?? ''),
    defaultWallets: list('DEFAULT_WALLETS').map((item) => {
      const i = item.indexOf(':');
      return i > 0
        ? { label: item.slice(0, i).trim(), address: item.slice(i + 1).trim() }
        : { label: '', address: item.trim() };
    }),
    publicUrl: str('PUBLIC_URL') ?? str('RENDER_EXTERNAL_URL'),
    webDir: str('WEB_DIR') ? path.resolve(str('WEB_DIR')!) : defaultWebDir,
    isProduction,
  };
}
