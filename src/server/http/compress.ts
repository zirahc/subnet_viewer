import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { Request, RequestHandler, Response } from 'express';
import { createLogger, errMsg } from '../log.js';

/**
 * Response compression with node:zlib (in its thread pool, off the event loop):
 * content negotiation, compressed bodies for large JSON and CSV responses, and
 * representations of JSON that many requests fetch unchanged (the subnet list of one
 * market snapshot): serialized and compressed once, validated by a strong ETag.
 * Streams (SSE) never come through here.
 */

const log = createLogger('http');

export type ContentCoding = 'br' | 'gzip';

/** Bodies at least this large (in UTF-16 code units, about bytes for JSON) are compressed when the client accepts it. */
export const COMPRESS_MIN_BYTES = 8 * 1024;

/** Server preference on equal q-values. */
const OFFERED: readonly ContentCoding[] = ['br', 'gzip'];
const ETAG_SUFFIX: Record<ContentCoding | 'identity', string> = { identity: '', br: '-br', gzip: '-gz' };
const VARIANTS: ReadonlyArray<ContentCoding | 'identity'> = ['identity', 'br', 'gzip'];

/**
 * Compression levels: `fast` for bodies compressed per response, `once` for cached
 * representations, compressed once per market snapshot. Measured on a 362 KB subnet
 * list: gzip 6 → 25.1% in ~10-25 ms, gzip 9 → 25.0%; br 5 → 23.8% in ~10-15 ms,
 * br 9 → 23.5% in ~40 ms, br 10 → 19.5% in ~190 ms, br 11 → 19.0% in ~450-600 ms.
 * All of it runs in the zlib thread pool, not on the event loop.
 */
const LEVELS = {
  fast: { gzip: 6, br: 5 },
  once: { gzip: 9, br: 10 },
} as const;

const gzip = promisify(zlib.gzip);
const brotli = promisify(zlib.brotliCompress);

/** `data` compressed with `coding` at the `effort` level. */
export function encode(data: Buffer, coding: ContentCoding, effort: keyof typeof LEVELS): Promise<Buffer> {
  if (coding === 'gzip') return gzip(data, { level: LEVELS[effort].gzip });
  return brotli(data, {
    params: {
      [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
      [zlib.constants.BROTLI_PARAM_QUALITY]: LEVELS[effort].br,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length,
    },
  });
}

/**
 * The coding of a response from the request's Accept-Encoding: br or gzip, whichever has
 * the higher q-value (br on a tie; "*" stands for codings not listed; q=0 refuses), or
 * identity when neither is acceptable or identity is listed with a higher q-value.
 */
export function negotiateEncoding(header: string | undefined): ContentCoding | 'identity' {
  if (!header) return 'identity';
  const q = new Map<string, number>();
  for (const part of header.split(',')) {
    const [rawName, ...params] = part.split(';');
    const name = rawName.trim().toLowerCase();
    if (!name) continue;
    let value = 1;
    for (const p of params) {
      const m = /^\s*q\s*=\s*([0-9]*\.?[0-9]+)\s*$/i.exec(p);
      if (m) value = Math.min(1, Number(m[1]));
    }
    q.set(name, value);
  }
  let best: ContentCoding | 'identity' = 'identity';
  let bestQ = 0;
  for (const coding of OFFERED) {
    const value = q.get(coding) ?? q.get('*') ?? 0;
    if (value > bestQ) {
      best = coding;
      bestQ = value;
    }
  }
  const identity = q.get('identity');
  return identity !== undefined && identity > bestQ ? 'identity' : best;
}

/**
 * Sends `text` (Content-Type as set before, else JSON). A body of at least `minBytes`
 * varies by Accept-Encoding and goes out br or gzip compressed when the request accepts
 * it; a failed compression falls back to the plain body.
 */
export function sendText(req: Request, res: Response, text: string, minBytes = COMPRESS_MIN_BYTES): void {
  if (!res.get('Content-Type')) res.set('Content-Type', 'application/json');
  if (text.length < minBytes) {
    res.send(text);
    return;
  }
  res.vary('Accept-Encoding');
  const coding = negotiateEncoding(req.get('accept-encoding'));
  if (coding === 'identity') {
    res.send(text);
    return;
  }
  encode(Buffer.from(text), coding, 'fast').then(
    (compressed) => {
      if (res.headersSent || res.destroyed) return;
      const type = res.get('Content-Type') ?? 'application/json';
      if (!/charset=/i.test(type)) res.set('Content-Type', `${type}; charset=utf-8`);
      res.set('Content-Encoding', coding);
      res.send(compressed);
    },
    (e: unknown) => {
      log.warn(`${coding} compression of ${req.originalUrl} failed; sent uncompressed: ${errMsg(e)}`);
      if (!res.headersSent && !res.destroyed) res.send(text);
    },
  );
}

/** res.json through sendText for every response of the router: large bodies go out compressed. */
export function compressJson(minBytes = COMPRESS_MIN_BYTES): RequestHandler {
  return (req, res, next) => {
    const plain = res.json.bind(res);
    res.json = (body?: unknown): Response => {
      const text = JSON.stringify(body);
      if (text === undefined) return plain(body);
      sendText(req, res, text, minBytes);
      return res;
    };
    next();
  };
}

/**
 * A JSON value served unchanged to many requests: serialized once and compressed at most
 * once per coding (on first use; concurrent requests share the work). Its strong ETag is
 * `"<tag>-<SHA-256 prefix of the JSON>"`, with "-br" or "-gz" for the compressed variants.
 */
export class JsonRepresentation {
  readonly body: Buffer;
  /** The entity tag without quotes and coding suffix. */
  readonly tag: string;
  readonly #encoded = new Map<ContentCoding, Promise<Buffer>>();

  constructor(value: unknown, tag: string) {
    this.body = Buffer.from(JSON.stringify(value) ?? 'null');
    this.tag = `${tag}-${createHash('sha256').update(this.body).digest('base64url').slice(0, 16)}`;
  }

  /** The quoted ETag of the variant in `coding`. */
  etag(coding: ContentCoding | 'identity'): string {
    return `"${this.tag}${ETAG_SUFFIX[coding]}"`;
  }

  /** The body compressed with `coding` (cached; a failure is retried by the next call). */
  encoded(coding: ContentCoding): Promise<Buffer> {
    let p = this.#encoded.get(coding);
    if (!p) {
      p = encode(this.body, coding, 'once');
      this.#encoded.set(coding, p);
      p.catch(() => this.#encoded.delete(coding));
    }
    return p;
  }

  /**
   * The ETag in If-None-Match that names this representation (weak comparison; "*"
   * names any): the one of `preferred` when listed, else that of another coding, which
   * still identifies the client's stored copy. Null when none matches.
   */
  matchedTag(ifNoneMatch: string | undefined, preferred: ContentCoding | 'identity'): string | null {
    if (!ifNoneMatch) return null;
    if (ifNoneMatch.trim() === '*') return this.etag(preferred);
    const listed = new Set(ifNoneMatch.split(',').map((t) => t.trim().replace(/^W\//, '')));
    if (listed.has(this.etag(preferred))) return this.etag(preferred);
    for (const v of VARIANTS) if (listed.has(this.etag(v))) return this.etag(v);
    return null;
  }
}

/** The representation of the latest `source`: rebuilt only when a different object comes in. */
export function latestRepresentation<T extends object>(tagOf: (source: T) => string): (source: T) => JsonRepresentation {
  let last: { source: T; rep: JsonRepresentation } | null = null;
  return (source) => {
    if (last?.source !== source) last = { source, rep: new JsonRepresentation(source, tagOf(source)) };
    return last.rep;
  };
}

/**
 * Sends `rep` with Cache-Control: no-cache (browsers keep it and revalidate on every
 * use), Vary: Accept-Encoding and the ETag of the variant: 304 without a body when
 * If-None-Match names the representation, else the cached br or gzip variant the
 * request accepts (bodies under COMPRESS_MIN_BYTES go uncompressed).
 */
export async function sendRepresentation(req: Request, res: Response, rep: JsonRepresentation): Promise<void> {
  let coding = rep.body.length >= COMPRESS_MIN_BYTES ? negotiateEncoding(req.get('accept-encoding')) : 'identity';
  res.set('Cache-Control', 'no-cache');
  res.vary('Accept-Encoding');
  const matched = rep.matchedTag(req.get('if-none-match'), coding);
  if (matched) {
    res.set('ETag', matched);
    res.status(304).end();
    return;
  }
  let body = rep.body;
  if (coding !== 'identity') {
    try {
      body = await rep.encoded(coding);
    } catch (e) {
      log.warn(`${coding} compression of ${req.originalUrl} failed; sent uncompressed: ${errMsg(e)}`);
      coding = 'identity';
    }
  }
  if (res.headersSent || res.destroyed) return;
  res.set('ETag', rep.etag(coding));
  res.set('Content-Type', 'application/json; charset=utf-8');
  if (coding !== 'identity') res.set('Content-Encoding', coding);
  res.set('Content-Length', String(body.length));
  res.status(200).end(req.method === 'HEAD' ? undefined : body);
}
