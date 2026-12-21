import express, { type Request, type Response } from 'express';
import type { AccountInfo, AuthResult, ChannelSettings, PublicUser } from '../../shared/types.js';
import { CONFIG_LIMITS, type ConfigStore } from '../services/configStore.js';
import type { NotifyChannel, Notifier, SendResult } from '../services/notifier.js';
import type { TelegramLinker } from '../services/telegramLink.js';
import {
  AccountError,
  PASSWORD_MAX,
  PASSWORD_MIN,
  parseDiscordWebhookUrl,
  parseTelegramChatId,
  usernameKey,
  validatePassword,
  validateUsername,
  webhookHint,
  type UserStore,
} from '../services/users.js';
import { HttpError, badRequest, bodyObject, parseEnum } from './params.js';
import { tooManyRequests, type AuthLimits } from './rateLimit.js';
import { clearSessionCookie, requireUser, setSessionCookie } from './session.js';
import type { SseHub } from './sse.js';

const CHANNELS: readonly NotifyChannel[] = ['telegram', 'discord'];
/** Longest username key the failed-attempt limiter remembers (usernames are at most 32). */
const MAX_KEY = 64;

export const AUTH_ERRORS = {
  wrongCredentials: 'wrong username or password',
  wrongCurrentPassword: 'current password is wrong',
  wrongPassword: 'password is wrong',
  usernameTaken: 'that username is taken',
} as const;

export interface AccountDeps {
  users: Pick<
    UserStore,
    | 'signupOpen'
    | 'assertSignupOpen'
    | 'exists'
    | 'signUp'
    | 'authenticate'
    | 'checkPassword'
    | 'setPassword'
    | 'delete'
    | 'createSession'
    | 'endSession'
    | 'endOtherSessions'
    | 'channels'
    | 'setTelegramChatId'
    | 'setDiscordWebhook'
  >;
  config: Pick<ConfigStore, 'get' | 'validate' | 'create' | 'delete'>;
  telegram: Pick<TelegramLinker, 'available' | 'botUsername' | 'linkSupported' | 'isPending' | 'createLink' | 'cancel'>;
  notifier: Pick<Notifier, 'test' | 'lastError' | 'clearError'>;
  stream: Pick<SseHub, 'closeSession' | 'closeUser'>;
  limits: AuthLimits;
}

/** What GET /api/auth/me and the bootstrap tell the web app about accounts. */
export function accountInfo(users: Pick<UserStore, 'signupOpen'>, user: PublicUser | null): AccountInfo {
  return {
    user,
    signupOpen: users.signupOpen(),
    limits: { ...CONFIG_LIMITS },
    password: { minLength: PASSWORD_MIN, maxLength: PASSWORD_MAX },
  };
}

function clientIp(req: Request): string {
  return req.ip ?? req.socket.remoteAddress ?? '';
}

/**
 * Sign-up, sign-in, sign-out, password change, account deletion, push channels,
 * Telegram linking and the notification test (mounted under /api).
 *
 * Rate limits: failed sign-ins and failed password checks count per IP (10 per
 * 15 minutes) and per username (20 per 15 minutes); sign-ups per IP (5 per hour)
 * and in total (50 per hour). A sign-up that hits a taken username counts as a
 * failed attempt of the IP, so usernames cannot be probed faster than passwords.
 * Over a limit: 429 with Retry-After.
 */
export function accountRouter(deps: AccountDeps): express.Router {
  const { users, config, telegram, notifier, stream, limits } = deps;
  const r = express.Router();

  /** 429 while the IP (or the username) is over the failed-attempt limit. */
  const checkFailures = (req: Request, res: Response, key: string | null): void => {
    const wait = Math.max(limits.failedByIp.retryAfterMs(clientIp(req)), key === null ? 0 : limits.failedByUser.retryAfterMs(key));
    if (wait > 0) throw tooManyRequests(res, wait, 'too many failed attempts');
  };
  const recordFailure = (req: Request, key: string | null): void => {
    limits.failedByIp.hit(clientIp(req));
    if (key !== null) limits.failedByUser.hit(key);
  };

  /** Signs this browser in as `user`, ending the session it had. */
  const startSession = (req: Request, res: Response, user: PublicUser): void => {
    const session = users.createSession(user.id);
    setSessionCookie(req, res, session.token, session.expiresAt);
    for (const hash of session.dropped) stream.closeSession(hash);
    if (req.sessionHash) {
      users.endSession(req.sessionHash);
      stream.closeSession(req.sessionHash);
    }
  };

  const channelSettings = (userId: number): ChannelSettings => {
    const c = users.channels(userId) ?? { telegramChatId: null, discordWebhook: null };
    return {
      telegram: {
        available: telegram.available,
        botUsername: telegram.botUsername,
        chatId: c.telegramChatId,
        linkPending: telegram.isPending(userId),
        linkSupported: telegram.linkSupported,
        lastError: notifier.lastError(userId, 'telegram'),
      },
      discord: {
        webhookSet: c.discordWebhook !== null,
        webhookHint: c.discordWebhook !== null ? webhookHint(c.discordWebhook) : null,
        lastError: notifier.lastError(userId, 'discord'),
      },
    };
  };

  r.get('/auth/me', (req, res) => {
    res.json(accountInfo(users, req.user ?? null));
  });

  r.post('/auth/signup', async (req, res) => {
    const body = bodyObject(req);
    const username = validateUsername(body.username);
    const password = validatePassword(body.password, username);
    const start = body.config === undefined || body.config === null ? undefined : config.validate(body.config);
    users.assertSignupOpen();
    const ip = clientIp(req);
    const wait = Math.max(limits.signupsByIp.retryAfterMs(ip), limits.signupsTotal.retryAfterMs('all'));
    if (wait > 0) throw tooManyRequests(res, wait, 'too many new accounts');
    checkFailures(req, res, null);
    if (users.exists(username)) {
      recordFailure(req, null);
      throw new HttpError(409, AUTH_ERRORS.usernameTaken);
    }
    let user: PublicUser;
    try {
      user = await users.signUp(username, password, (userId) => {
        config.create(userId, start);
      });
    } catch (e) {
      if (e instanceof AccountError && e.code === 'taken') recordFailure(req, null);
      throw e;
    }
    limits.signupsByIp.hit(ip);
    limits.signupsTotal.hit('all');
    startSession(req, res, user);
    const result: AuthResult = { user, config: config.get(user.id) };
    res.status(201).json(result);
  });

  r.post('/auth/signin', async (req, res) => {
    const body = bodyObject(req);
    if (typeof body.username !== 'string' || typeof body.password !== 'string' || body.username.trim() === '' || body.password === '') {
      throw badRequest('username and password are required');
    }
    const key = usernameKey(body.username).slice(0, MAX_KEY);
    checkFailures(req, res, key);
    const user = await users.authenticate(body.username, body.password);
    if (!user) {
      recordFailure(req, key);
      throw new HttpError(401, AUTH_ERRORS.wrongCredentials);
    }
    startSession(req, res, user);
    const result: AuthResult = { user, config: config.get(user.id) };
    res.json(result);
  });

  r.post('/auth/signout', (req, res) => {
    if (req.sessionHash) {
      users.endSession(req.sessionHash);
      stream.closeSession(req.sessionHash);
    }
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  r.post('/auth/password', async (req, res) => {
    const user = requireUser(req);
    const body = bodyObject(req);
    if (typeof body.current !== 'string' || body.current === '') throw badRequest('current password is required');
    validatePassword(body.next, user.username, 'new password');
    const key = usernameKey(user.username);
    checkFailures(req, res, key);
    if (!(await users.checkPassword(user.id, body.current))) {
      recordFailure(req, key);
      throw new HttpError(403, AUTH_ERRORS.wrongCurrentPassword);
    }
    await users.setPassword(user.id, body.next);
    if (req.sessionHash) for (const hash of users.endOtherSessions(user.id, req.sessionHash)) stream.closeSession(hash);
    res.json({ ok: true });
  });

  r.delete('/account', async (req, res) => {
    const user = requireUser(req);
    const body = bodyObject(req);
    if (typeof body.password !== 'string' || body.password === '') throw badRequest('password is required');
    const key = usernameKey(user.username);
    checkFailures(req, res, key);
    if (!(await users.checkPassword(user.id, body.password))) {
      recordFailure(req, key);
      throw new HttpError(403, AUTH_ERRORS.wrongPassword);
    }
    users.delete(user.id);
    config.delete(user.id);
    telegram.cancel(user.id);
    for (const channel of CHANNELS) notifier.clearError(user.id, channel);
    stream.closeUser(user.id);
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  r.get('/account/channels', (req, res) => {
    res.json(channelSettings(requireUser(req).id));
  });

  r.put('/account/channels', (req, res) => {
    const user = requireUser(req);
    const body = bodyObject(req);
    // both are checked before either is stored
    const chatId = body.telegramChatId === undefined ? undefined : parseTelegramChatId(body.telegramChatId);
    const webhook = body.discordWebhookUrl === undefined ? undefined : parseDiscordWebhookUrl(body.discordWebhookUrl);
    const current = users.channels(user.id);
    if (chatId !== undefined && chatId !== current?.telegramChatId) {
      users.setTelegramChatId(user.id, chatId);
      notifier.clearError(user.id, 'telegram');
    }
    if (webhook !== undefined && webhook !== current?.discordWebhook) {
      users.setDiscordWebhook(user.id, webhook);
      notifier.clearError(user.id, 'discord');
    }
    res.json(channelSettings(user.id));
  });

  r.post('/account/telegram/link', async (req, res) => {
    const user = requireUser(req);
    res.json(await telegram.createLink(user.id));
  });

  r.post('/notify/test', async (req, res) => {
    const user = requireUser(req);
    const raw = bodyObject(req).channel;
    if (typeof raw !== 'string') throw badRequest(`channel must be one of: ${CHANNELS.join(', ')}`);
    const channel = parseEnum(raw, 'channel', CHANNELS);
    const c = users.channels(user.id);
    let result: SendResult;
    if (channel === 'telegram') {
      result = c?.telegramChatId ? await notifier.test(user.id, { channel, chatId: c.telegramChatId }) : { ok: false, error: 'connect a Telegram chat first' };
    } else {
      result = c?.discordWebhook ? await notifier.test(user.id, { channel, webhookUrl: c.discordWebhook }) : { ok: false, error: 'add a Discord webhook first' };
    }
    res.json(result);
  });

  return r;
}
