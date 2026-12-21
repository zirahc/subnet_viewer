/**
 * Typed wrappers for every REST endpoint (see docs/ARCHITECTURE.md, "Endpoints").
 * All requests are same-origin with credentials: the session cookie (HttpOnly,
 * set by sign-in / sign-up) and an optional site-wide Basic auth, which the
 * browser caches. Failures throw ApiError; caller aborts rethrow the AbortError
 * (check with isAbortError).
 */
import type {
  AccountDetail,
  AccountInfo,
  AlertRecord,
  AppConfig,
  AuthResult,
  BootstrapPayload,
  Candle,
  ChannelSettings,
  ChannelSettingsUpdate,
  CompareSeries,
  HistoryStatus,
  HoldersPayload,
  NetworkInfo,
  Quote,
  ServerStatus,
  SignInRequest,
  SignUpRequest,
  SubnetDetail,
  SubnetSummary,
  TelegramLink,
  Timeframe,
  TxPage,
  TxQuery,
  ValidatorsPayload,
} from '../../shared/types';

export class ApiError extends Error {
  /** HTTP status; 0 for network failures and timeouts. */
  readonly status: number;
  /** Seconds to wait before trying again (Retry-After of a 429), when the server said. */
  readonly retryAfterSec: number | null;

  constructor(status: number, message: string, retryAfterSec: number | null = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

/** Retry-After in whole seconds: delta-seconds or an HTTP date; null when absent or invalid. */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | null {
  if (value === null) return null;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v);
  // An HTTP date has a weekday and a month name; Date.parse alone would also read "-5" as a year.
  const at = /[a-z]/i.test(v) ? Date.parse(v) : NaN;
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : null;
}

export function isAbortError(e: unknown): boolean {
  return (e instanceof DOMException || e instanceof Error) && e.name === 'AbortError';
}

/** A short message for the UI from any thrown value. */
export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return typeof e === 'string' ? e : 'Unexpected error';
}

export interface RequestOptions {
  signal?: AbortSignal;
  /** Default 20 s. */
  timeoutMs?: number;
}

export type CompareRange = '24h' | '7d' | '30d';
export type NotifyChannel = 'telegram' | 'discord';

export const STREAM_URL = '/api/stream';
const DEFAULT_TIMEOUT_MS = 20_000;

type QueryValue = string | number | boolean | readonly (string | number)[] | null | undefined;

/** Builds "?a=1&b=x" skipping empty values; arrays join with commas; false booleans are omitted. */
export function queryString(q: Record<string, QueryValue>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined || v === null || v === '' || v === false) continue;
    if (Array.isArray(v)) {
      if (v.length > 0) p.set(k, v.join(','));
    } else {
      p.set(k, String(v));
    }
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

function txQueryString(q: TxQuery): string {
  return queryString({
    netuid: q.netuid,
    address: q.address,
    kinds: q.kinds,
    side: q.side,
    minTao: q.minTao,
    minPoolPct: q.minPoolPct,
    ownerOnly: q.ownerOnly,
    before: q.before,
    limit: q.limit,
  });
}

async function readError(res: Response): Promise<string> {
  const fallback = `${res.status} ${res.statusText || 'Request failed'}`.trim();
  try {
    const text = await res.text();
    if (!text) return fallback;
    try {
      const body: unknown = JSON.parse(text);
      if (body && typeof body === 'object' && 'error' in body && typeof body.error === 'string') return body.error;
    } catch {
      // Not JSON: use the text itself (proxies return HTML or plain text).
    }
    return text.length > 200 || text.trimStart().startsWith('<') ? fallback : text;
  } catch {
    return fallback;
  }
}

async function request<T>(method: string, path: string, body: unknown, opts: RequestOptions = {}): Promise<T> {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const outer = opts.signal;
  const onOuterAbort = (): void => ctrl.abort(outer?.reason);
  if (outer) {
    if (outer.aborted) ctrl.abort(outer.reason);
    else outer.addEventListener('abort', onOuterAbort, { once: true });
  }

  try {
    let res: Response;
    try {
      res = await fetch(path, {
        method,
        credentials: 'same-origin',
        headers: body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e) {
      if (outer?.aborted) throw e;
      if (timedOut) throw new ApiError(0, 'The server took too long to respond');
      throw new ApiError(0, 'Cannot reach the server');
    }
    if (!res.ok) {
      const retryAfter = res.status === 429 ? parseRetryAfter(res.headers.get('Retry-After')) : null;
      throw new ApiError(res.status, await readError(res), retryAfter);
    }
    if (res.status === 204) return undefined as T;
    try {
      return (await res.json()) as T;
    } catch (e) {
      if (outer?.aborted) throw e;
      throw new ApiError(res.status, timedOut ? 'The server took too long to respond' : 'Invalid response from the server');
    }
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', onOuterAbort);
  }
}

const get = <T>(path: string, opts?: RequestOptions): Promise<T> => request<T>('GET', path, undefined, opts);

export const api = {
  health: (opts?: RequestOptions) => get<{ ok: true }>('/api/health', opts),
  bootstrap: (opts?: RequestOptions) => get<BootstrapPayload>('/api/bootstrap', opts),
  status: (opts?: RequestOptions) => get<ServerStatus>('/api/status', opts),
  network: (opts?: RequestOptions) => get<NetworkInfo | null>('/api/network', opts),

  /** All subnets, sorted by netuid. */
  subnets: (opts?: RequestOptions) => get<SubnetSummary[]>('/api/subnets', opts),
  subnet: (netuid: number, opts?: RequestOptions) => get<SubnetDetail>(`/api/subnets/${netuid}`, opts),
  candles: (netuid: number, q: { tf: Timeframe; from?: number; to?: number }, opts?: RequestOptions) =>
    get<Candle[]>(`/api/subnets/${netuid}/candles${queryString(q)}`, opts),
  quote: (netuid: number, q: { side: 'buy' | 'sell'; amount: number }, opts?: RequestOptions) =>
    get<Quote>(`/api/subnets/${netuid}/quote${queryString(q)}`, opts),
  compare: (netuids: readonly number[], range: CompareRange, opts?: RequestOptions) =>
    get<CompareSeries[]>(`/api/compare${queryString({ netuids, range })}`, opts),

  /** Newest first; pass page.next as `before` for older rows. limit <= 500 (default 100). */
  txs: (q: TxQuery = {}, opts?: RequestOptions) => get<TxPage>(`/api/txs${txQueryString(q)}`, opts),
  /** URL of the CSV export for the same filters (limit <= 10,000), for an <a download>. */
  txsCsvUrl: (q: TxQuery = {}): string => `/api/txs.csv${txQueryString(q)}`,

  /** Every validator that held a permit within the window of the latest chain scan. */
  validators: (opts?: RequestOptions) => get<ValidatorsPayload>('/api/validators', opts),
  /** A subnet's largest holders from the latest holder scan (limit 1-1,000, default 100). */
  holders: (netuid: number, q: { limit?: number } = {}, opts?: RequestOptions) =>
    get<HoldersPayload>(`/api/subnets/${netuid}/holders${queryString(q)}`, opts),
  /** How far back the transaction index reaches (signed-in users; one of status.indexer.history.options). */
  setHistory: (hours: number, opts?: RequestOptions) => request<HistoryStatus>('PUT', '/api/history', { hours }, opts),

  account: (address: string, opts?: RequestOptions) => get<AccountDetail>(`/api/accounts/${encodeURIComponent(address)}`, opts),

  config: (opts?: RequestOptions) => get<AppConfig>('/api/config', opts),
  /** Replaces the whole config; the server returns the normalized result (400 on validation errors). */
  putConfig: (config: AppConfig, opts?: RequestOptions) => request<AppConfig>('PUT', '/api/config', config, opts),

  alerts: (q: { limit?: number; before?: number } = {}, opts?: RequestOptions) =>
    get<AlertRecord[]>(`/api/alerts${queryString(q)}`, opts),
  markAlertsRead: (ids: readonly number[] | 'all', opts?: RequestOptions) =>
    request<{ unread: number }>('POST', '/api/alerts/read', ids === 'all' ? { all: true } : { ids }, opts),
  clearAlerts: (opts?: RequestOptions) => request<{ ok: true }>('DELETE', '/api/alerts', undefined, opts),
  /** Sends a test message to the signed-in user's own channel. */
  testNotify: (channel: NotifyChannel, opts?: RequestOptions) =>
    request<{ ok: boolean; error?: string }>('POST', '/api/notify/test', { channel }, opts),

  /** The signed-in user (null for a guest), whether sign-up is open, and the limits. */
  me: (opts?: RequestOptions) => get<AccountInfo>('/api/auth/me', opts),
  /** Creates the account and signs in (sets the session cookie). 400 with a reason, 429 when rate-limited. */
  signUp: (body: SignUpRequest, opts?: RequestOptions) => request<AuthResult>('POST', '/api/auth/signup', body, opts),
  /** Signs in (sets the session cookie). 401 for a wrong username or password, 429 when rate-limited. */
  signIn: (body: SignInRequest, opts?: RequestOptions) => request<AuthResult>('POST', '/api/auth/signin', body, opts),
  /** Ends this session and clears the cookie. */
  signOut: (opts?: RequestOptions) => request<{ ok: true }>('POST', '/api/auth/signout', undefined, opts),
  /** Changes the password; the user's other sessions end. */
  changePassword: (current: string, next: string, opts?: RequestOptions) =>
    request<{ ok: true }>('POST', '/api/auth/password', { current, next }, opts),
  /** Deletes the account with its config, alerts, channels and sessions. */
  deleteAccount: (password: string, opts?: RequestOptions) => request<{ ok: true }>('DELETE', '/api/account', { password }, opts),

  /** The signed-in user's own Telegram chat and Discord webhook (secrets masked). */
  channels: (opts?: RequestOptions) => get<ChannelSettings>('/api/account/channels', opts),
  /** An absent field stays; null or "" clears it. Returns the new settings. */
  putChannels: (update: ChannelSettingsUpdate, opts?: RequestOptions) =>
    request<ChannelSettings>('PUT', '/api/account/channels', update, opts),
  /** A t.me deep link that links the chat where Start is pressed (409 when linking is unavailable). */
  telegramLink: (opts?: RequestOptions) => request<TelegramLink>('POST', '/api/account/telegram/link', undefined, opts),
};
