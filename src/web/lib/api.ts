/**
 * Typed wrappers for every REST endpoint (see docs/ARCHITECTURE.md, "Endpoints").
 * All requests are same-origin with credentials (Basic auth is cached by the
 * browser). Failures throw ApiError; caller aborts rethrow the AbortError
 * (check with isAbortError).
 */
import type {
  AccountDetail,
  AlertRecord,
  AppConfig,
  BootstrapPayload,
  Candle,
  CompareSeries,
  NetworkInfo,
  Quote,
  ServerStatus,
  SubnetDetail,
  SubnetSummary,
  Timeframe,
  TxPage,
  TxQuery,
} from '../../shared/types';

export class ApiError extends Error {
  /** HTTP status; 0 for network failures and timeouts. */
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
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
    if (!res.ok) throw new ApiError(res.status, await readError(res));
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

  account: (address: string, opts?: RequestOptions) => get<AccountDetail>(`/api/accounts/${encodeURIComponent(address)}`, opts),

  config: (opts?: RequestOptions) => get<AppConfig>('/api/config', opts),
  /** Replaces the whole config; the server returns the normalized result (400 on validation errors). */
  putConfig: (config: AppConfig, opts?: RequestOptions) => request<AppConfig>('PUT', '/api/config', config, opts),

  alerts: (q: { limit?: number; before?: number } = {}, opts?: RequestOptions) =>
    get<AlertRecord[]>(`/api/alerts${queryString(q)}`, opts),
  markAlertsRead: (ids: readonly number[] | 'all', opts?: RequestOptions) =>
    request<{ unread: number }>('POST', '/api/alerts/read', ids === 'all' ? { all: true } : { ids }, opts),
  clearAlerts: (opts?: RequestOptions) => request<{ ok: true }>('DELETE', '/api/alerts', undefined, opts),
  testNotify: (channel: NotifyChannel, opts?: RequestOptions) =>
    request<{ ok: boolean; error?: string }>('POST', '/api/notify/test', { channel }, opts),
};
