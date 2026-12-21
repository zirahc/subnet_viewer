import type { Request } from 'express';
import type { TxKind, TxQuery, TxSide } from '../../shared/types.js';
import { isValidAddress } from '../chain/codec.js';
import { parseTxId } from '../db.js';

/** An error with an HTTP status; its message is safe to show to the client. `headers` are set on the error response (e.g. Retry-After). */
export class HttpError extends Error {
  override readonly name = 'HttpError';

  constructor(
    readonly status: number,
    message: string,
    readonly headers: Readonly<Record<string, string>> = {},
  ) {
    super(message);
  }
}

export const badRequest = (message: string): HttpError => new HttpError(400, message);
export const notFound = (message: string): HttpError => new HttpError(404, message);
export const unavailable = (message: string): HttpError => new HttpError(503, message);

const KINDS: Record<TxKind, true> = {
  buy: true,
  sell: true,
  root_stake: true,
  root_unstake: true,
  fee_sell: true,
  move: true,
  swap: true,
  transfer: true,
  buy_burn: true,
  burn: true,
  recycle: true,
  basket_swap: true,
  gamma_mint: true,
  short_open: true,
  short_close: true,
  long_open: true,
  long_close: true,
  limit_order: true,
  tao_transfer: true,
};
const SIDES: readonly TxSide[] = ['buy', 'sell', 'neutral'];

const INTEGER = /^\d{1,16}$/;
const DECIMAL = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,3})?$/;

/** A named route parameter (Express 5 types wildcard parameters as arrays). */
export function routeParam(req: Request, name: string): string {
  const v: unknown = req.params[name];
  if (typeof v !== 'string') throw badRequest(`${name} is required`);
  return v;
}

/** A query parameter given at most once; repeated parameters are rejected. */
export function queryParam(req: Request, name: string): string | undefined {
  const v: unknown = req.query[name];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw badRequest(`${name} must be given once`);
  return v;
}

export function parseIntParam(raw: string, name: string, min: number, max: number): number {
  const n = INTEGER.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) throw badRequest(`${name} must be an integer from ${min} to ${max}`);
  return n;
}

export function parseNetuid(raw: string, name = 'netuid'): number {
  return parseIntParam(raw, name, 0, 65_535);
}

/** A plain decimal number (no sign, hex or Infinity) within [min, max]; `positive` excludes 0. */
export function parseNumberParam(raw: string, name: string, opts: { max: number; positive?: boolean }): number {
  const n = DECIMAL.test(raw) ? Number(raw) : Number.NaN;
  const low = opts.positive ? n > 0 : n >= 0;
  if (!Number.isFinite(n) || !low || n > opts.max) {
    throw badRequest(`${name} must be a ${opts.positive ? 'positive' : 'non-negative'} number up to ${opts.max.toLocaleString('en-US')}`);
  }
  return n;
}

export function parseBool(raw: string, name: string): boolean {
  const v = raw.toLowerCase();
  if (v === 'true' || v === '1') return true;
  if (v === 'false' || v === '0') return false;
  throw badRequest(`${name} must be true or false`);
}

export function parseEnum<T extends string>(raw: string, name: string, values: readonly T[]): T {
  if (!(values as readonly string[]).includes(raw)) throw badRequest(`${name} must be one of: ${values.join(', ')}`);
  return raw as T;
}

export function parseAddress(raw: string, name = 'address'): string {
  const v = raw.trim();
  if (!isValidAddress(v)) throw badRequest(`${name} must be a valid SS58 address (prefix 42)`);
  return v;
}

export function parseKinds(raw: string): TxKind[] {
  const kinds = [...new Set(raw.split(',').map((k) => k.trim()).filter(Boolean))];
  if (kinds.length === 0) throw badRequest('kinds must list at least one kind');
  for (const k of kinds) {
    if (!Object.hasOwn(KINDS, k)) throw badRequest(`unknown kind "${k.slice(0, 32)}"; expected any of: ${Object.keys(KINDS).join(', ')}`);
  }
  return kinds as TxKind[];
}

/** Transaction filters of GET /api/txs and /api/txs.csv. */
export function parseTxQuery(req: Request, limits: { max: number; default: number }): TxQuery {
  const q: TxQuery = {};
  const netuid = queryParam(req, 'netuid');
  if (netuid !== undefined) q.netuid = parseNetuid(netuid);
  const address = queryParam(req, 'address');
  if (address !== undefined) q.address = parseAddress(address);
  const kinds = queryParam(req, 'kinds');
  if (kinds !== undefined) q.kinds = parseKinds(kinds);
  const side = queryParam(req, 'side');
  if (side !== undefined) q.side = parseEnum(side, 'side', SIDES);
  const minTao = queryParam(req, 'minTao');
  if (minTao !== undefined) q.minTao = parseNumberParam(minTao, 'minTao', { max: 1e9 });
  const minPoolPct = queryParam(req, 'minPoolPct');
  if (minPoolPct !== undefined) q.minPoolPct = parseNumberParam(minPoolPct, 'minPoolPct', { max: 1 });
  const ownerOnly = queryParam(req, 'ownerOnly');
  if (ownerOnly !== undefined) q.ownerOnly = parseBool(ownerOnly, 'ownerOnly');
  const before = queryParam(req, 'before');
  if (before !== undefined) {
    if (parseTxId(before) === null) throw badRequest('before must be a transaction id such as 9768300-12-0');
    q.before = before;
  }
  const limit = queryParam(req, 'limit');
  q.limit = limit !== undefined ? parseIntParam(limit, 'limit', 1, limits.max) : limits.default;
  return q;
}

/** A JSON body that must be an object. */
export function bodyObject(req: Request): Record<string, unknown> {
  const body: unknown = req.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw badRequest('request body must be a JSON object');
  return body as Record<string, unknown>;
}
