import type { CookieOptions, NextFunction, Request, RequestHandler, Response } from 'express';
import type { PublicUser } from '../../shared/types.js';
import type { UserStore } from '../services/users.js';
import { HttpError } from './params.js';

declare module 'express-serve-static-core' {
  interface Request {
    /** The signed-in user (set by sessionMiddleware); undefined for guests. */
    user?: PublicUser;
    /** SHA-256 of the session token of the signed-in user. */
    sessionHash?: string;
  }
}

/** HttpOnly session cookie: 32 random bytes (base64url). */
export const SESSION_COOKIE = 'sv_session';

/** Answer of every "user:" route to a guest. */
export const SIGN_IN_FIRST = 'sign in first';

/** The value of cookie `name` (the first well-formed one); null when absent. */
export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0 || part.slice(0, i).trim() !== name) continue;
    let value = part.slice(i + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
    if (value !== '') return value;
  }
  return null;
}

function cookieOptions(req: Request): CookieOptions {
  // Secure whenever the request came over https (req.secure follows X-Forwarded-Proto behind a trusted proxy)
  return { httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/' };
}

/** Sets the session cookie until `expiresAt`. */
export function setSessionCookie(req: Request, res: Response, token: string, expiresAt: number): void {
  res.cookie(SESSION_COOKIE, token, { ...cookieOptions(req), maxAge: Math.max(0, expiresAt - Date.now()) });
}

export function clearSessionCookie(req: Request, res: Response): void {
  res.clearCookie(SESSION_COOKIE, cookieOptions(req));
}

/**
 * Resolves the session cookie into `req.user` / `req.sessionHash`. A cookie of an
 * unknown or expired session is cleared; a renewed session gets its cookie re-sent
 * with the new expiry.
 */
export function sessionMiddleware(users: Pick<UserStore, 'resolveSession'>): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const token = readCookie(req, SESSION_COOKIE);
    if (token !== null) {
      const session = users.resolveSession(token);
      if (session) {
        req.user = session.user;
        req.sessionHash = session.tokenHash;
        if (session.renewedUntil !== null) setSessionCookie(req, res, token, session.renewedUntil);
      } else {
        clearSessionCookie(req, res);
      }
    }
    next();
  };
}

/** The signed-in user; a guest gets 401 { error: 'sign in first' }. */
export function requireUser(req: Request): PublicUser {
  if (!req.user) throw new HttpError(401, SIGN_IN_FIRST);
  return req.user;
}
