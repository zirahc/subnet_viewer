import { timingSafeEqual, createHash } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { createBasicAuthLimit, retryAfterSeconds, waitText, type RateLimiter } from './rateLimit.js';

/** Constant-time string comparison (hashing first so lengths never leak). */
function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/**
 * HTTP Basic auth for the whole app (SPA, API and the SSE stream), enabled
 * when APP_PASSWORD is set. Browsers prompt once and then send the credentials
 * with every request, including EventSource connections. /api/health stays
 * open so Render's health check works. After 10 wrong passwords in 15 minutes
 * an IP gets 429 (with Retry-After) for every request until the window passes.
 */
export function basicAuth(user: string, password: string, failures: RateLimiter = createBasicAuthLimit()) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.path === '/api/health') {
      next();
      return;
    }
    const ip = req.ip ?? '';
    const wait = failures.retryAfterMs(ip);
    if (wait > 0) {
      res.set('Retry-After', String(retryAfterSeconds(wait)));
      res.status(429).type('text/plain').send(`Too many failed sign-in attempts; try again in ${waitText(wait)}`);
      return;
    }
    const header = req.headers.authorization ?? '';
    if (header.startsWith('Basic ')) {
      const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
      const i = decoded.indexOf(':');
      // Evaluate both comparisons so timing does not reveal which one failed.
      const okUser = i >= 0 && safeEqual(decoded.slice(0, i), user);
      const okPass = i >= 0 && safeEqual(decoded.slice(i + 1), password);
      if (okUser && okPass) {
        next();
        return;
      }
      failures.hit(ip);
    }
    res.set('WWW-Authenticate', 'Basic realm="Subnet Viewer", charset="UTF-8"');
    res.status(401).type('text/plain').send('Authentication required');
  };
}
