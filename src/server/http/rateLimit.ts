import type { Response } from 'express';
import { HttpError } from './params.js';

const MIN = 60_000;

export interface RateLimiterOptions {
  /** Hits allowed per window. */
  limit: number;
  windowMs: number;
  /** Keys remembered at most (least recently hit are forgotten first). */
  maxKeys?: number;
  now?: () => number;
}

/**
 * In-memory sliding-window counter: a key is over the limit while it has `limit`
 * hits within the last `windowMs`. Callers decide what a hit is (a failed
 * password, a sign-up) and check `retryAfterMs` before doing the work.
 */
export class RateLimiter {
  readonly limit: number;
  readonly windowMs: number;
  readonly #maxKeys: number;
  readonly #now: () => number;
  /** Times of the most recent hits (at most `limit`), oldest first; Map order = least recently hit first. */
  readonly #hits = new Map<string, number[]>();

  constructor(opts: RateLimiterOptions) {
    this.limit = opts.limit;
    this.windowMs = opts.windowMs;
    this.#maxKeys = opts.maxKeys ?? 10_000;
    this.#now = opts.now ?? Date.now;
  }

  /** Milliseconds until `key` may try again; 0 while it is under the limit. */
  retryAfterMs(key: string): number {
    const times = this.#recent(key);
    if (times.length < this.limit) return 0;
    return Math.max(1, times[times.length - this.limit] + this.windowMs - this.#now());
  }

  /** Records a hit for `key`. */
  hit(key: string): void {
    const times = this.#recent(key);
    times.push(this.#now());
    if (times.length > this.limit) times.splice(0, times.length - this.limit);
    this.#hits.delete(key);
    this.#hits.set(key, times);
    if (this.#hits.size > this.#maxKeys) this.#evict();
  }

  /** Forgets `key`'s hits. */
  reset(key: string): void {
    this.#hits.delete(key);
  }

  /** Keys with hits inside the window. */
  get size(): number {
    return this.#hits.size;
  }

  #recent(key: string): number[] {
    const times = this.#hits.get(key);
    if (!times) return [];
    const from = this.#now() - this.windowMs;
    let i = 0;
    while (i < times.length && times[i] <= from) i++;
    if (i > 0) times.splice(0, i);
    if (times.length === 0) this.#hits.delete(key);
    return times;
  }

  #evict(): void {
    const from = this.#now() - this.windowMs;
    for (const [key, times] of this.#hits) if (times[times.length - 1] <= from) this.#hits.delete(key);
    for (const key of this.#hits.keys()) {
      if (this.#hits.size <= this.#maxKeys) break;
      this.#hits.delete(key);
    }
  }
}

/** Retry-After value: whole seconds, at least 1. */
export function retryAfterSeconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1_000));
}

/** "40 seconds", "1 minute", "15 minutes". */
export function waitText(ms: number): string {
  const seconds = retryAfterSeconds(ms);
  if (seconds < 60) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/** Sets Retry-After on `res` and returns the 429 to throw: "<what>; try again in 15 minutes". */
export function tooManyRequests(res: Response, retryAfterMs: number, what: string): HttpError {
  res.set('Retry-After', String(retryAfterSeconds(retryAfterMs)));
  return new HttpError(429, `${what}; try again in ${waitText(retryAfterMs)}`);
}

/** The account rate limits (per process, in memory). */
export interface AuthLimits {
  /** Failed sign-ins and password checks per IP: 10 per 15 minutes. */
  failedByIp: RateLimiter;
  /** Failed sign-ins per username (existing or not): 20 per 15 minutes. */
  failedByUser: RateLimiter;
  /** Accounts created per IP: 5 per hour. */
  signupsByIp: RateLimiter;
  /** Accounts created in total: 50 per hour. */
  signupsTotal: RateLimiter;
}

export function createAuthLimits(now?: () => number): AuthLimits {
  return {
    failedByIp: new RateLimiter({ limit: 10, windowMs: 15 * MIN, now }),
    failedByUser: new RateLimiter({ limit: 20, windowMs: 15 * MIN, now }),
    signupsByIp: new RateLimiter({ limit: 5, windowMs: 60 * MIN, now }),
    signupsTotal: new RateLimiter({ limit: 50, windowMs: 60 * MIN, now }),
  };
}

/** Failed APP_PASSWORD (Basic auth) logins per IP: 10 per 15 minutes. */
export function createBasicAuthLimit(now?: () => number): RateLimiter {
  return new RateLimiter({ limit: 10, windowMs: 15 * MIN, now });
}
