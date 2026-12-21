import type { Response } from 'express';
import { describe, expect, it } from 'vitest';
import { HttpError } from './params.js';
import { RateLimiter, createAuthLimits, createBasicAuthLimit, retryAfterSeconds, tooManyRequests, waitText } from './rateLimit.js';

describe('RateLimiter', () => {
  const make = (limit = 3, windowMs = 1_000, maxKeys?: number) => {
    const clock = { now: 0 };
    return { clock, limiter: new RateLimiter({ limit, windowMs, maxKeys, now: () => clock.now }) };
  };

  it('allows `limit` hits per sliding window', () => {
    const { clock, limiter } = make();
    for (const t of [0, 400, 800]) {
      expect(limiter.retryAfterMs('ip')).toBe(0);
      clock.now = t;
      limiter.hit('ip');
    }
    // the oldest hit (t=0) leaves the window at t=1000
    expect(limiter.retryAfterMs('ip')).toBe(200);
    clock.now = 999;
    expect(limiter.retryAfterMs('ip')).toBe(1);
    clock.now = 1_000;
    expect(limiter.retryAfterMs('ip')).toBe(0);
    limiter.hit('ip');
    // now the hit at t=400 is the oldest of the last three
    expect(limiter.retryAfterMs('ip')).toBe(400);
  });

  it('counts keys separately and forgets them on reset', () => {
    const { limiter } = make(1);
    limiter.hit('a');
    expect(limiter.retryAfterMs('a')).toBe(1_000);
    expect(limiter.retryAfterMs('b')).toBe(0);
    limiter.reset('a');
    expect(limiter.retryAfterMs('a')).toBe(0);
  });

  it('drops keys whose hits left the window', () => {
    const { clock, limiter } = make();
    limiter.hit('a');
    expect(limiter.size).toBe(1);
    clock.now = 1_000;
    expect(limiter.retryAfterMs('a')).toBe(0);
    expect(limiter.size).toBe(0);
  });

  it('remembers at most maxKeys keys, forgetting the least recently hit', () => {
    const { clock, limiter } = make(1, 1_000, 2);
    limiter.hit('a');
    clock.now = 1;
    limiter.hit('b');
    clock.now = 2;
    limiter.hit('a');
    clock.now = 3;
    limiter.hit('c');
    expect(limiter.size).toBe(2);
    expect(limiter.retryAfterMs('b')).toBe(0);
    expect(limiter.retryAfterMs('a')).toBeGreaterThan(0);
    expect(limiter.retryAfterMs('c')).toBeGreaterThan(0);
  });
});

describe('429 helpers', () => {
  it('rounds Retry-After up to whole seconds', () => {
    expect(retryAfterSeconds(0)).toBe(1);
    expect(retryAfterSeconds(1)).toBe(1);
    expect(retryAfterSeconds(1_001)).toBe(2);
    expect(retryAfterSeconds(900_000)).toBe(900);
  });

  it('says how long to wait', () => {
    expect(waitText(1_000)).toBe('1 second');
    expect(waitText(40_000)).toBe('40 seconds');
    expect(waitText(60_000)).toBe('1 minute');
    expect(waitText(61_000)).toBe('2 minutes');
    expect(waitText(15 * 60_000)).toBe('15 minutes');
  });

  it('sets Retry-After and builds the 429', () => {
    const headers: Record<string, string> = {};
    const res = { set: (k: string, v: string) => void (headers[k] = v) } as unknown as Response;
    const e = tooManyRequests(res, 90_000, 'too many failed attempts');
    expect(e).toBeInstanceOf(HttpError);
    expect(e.status).toBe(429);
    expect(e.message).toBe('too many failed attempts; try again in 2 minutes');
    expect(headers).toEqual({ 'Retry-After': '90' });
  });

  it('has the documented limits', () => {
    const l = createAuthLimits();
    const shape = (r: RateLimiter) => [r.limit, r.windowMs / 60_000];
    expect(shape(l.failedByIp)).toEqual([10, 15]);
    expect(shape(l.failedByUser)).toEqual([20, 15]);
    expect(shape(l.signupsByIp)).toEqual([5, 60]);
    expect(shape(l.signupsTotal)).toEqual([50, 60]);
    expect(shape(createBasicAuthLimit())).toEqual([10, 15]);
  });
});
