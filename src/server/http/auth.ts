import { timingSafeEqual, createHash } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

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
 * open so Render's health check works.
 */
export function basicAuth(user: string, password: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.path === '/api/health') {
      next();
      return;
    }
    const header = req.headers.authorization ?? '';
    if (header.startsWith('Basic ')) {
      const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
      const i = decoded.indexOf(':');
      if (i >= 0) {
        const u = decoded.slice(0, i);
        const p = decoded.slice(i + 1);
        // Evaluate both comparisons so timing does not reveal which one failed.
        const okUser = safeEqual(u, user);
        const okPass = safeEqual(p, password);
        if (okUser && okPass) {
          next();
          return;
        }
      }
    }
    res.set('WWW-Authenticate', 'Basic realm="Subnet Viewer", charset="UTF-8"');
    res.status(401).type('text/plain').send('Authentication required');
  };
}
