import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { PublicUser } from '../../shared/types.js';
import type { ServerConfig } from '../config.js';
import type { Db, UserRow } from '../db.js';
import { createLogger, errMsg } from '../log.js';
import { ValidationError } from './configStore.js';
import type { Destination } from './notifier.js';

const log = createLogger('users');

const DAY = 86_400_000;

export const USERNAME_MIN = 3;
export const USERNAME_MAX = 32;
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;
/** Compared ignoring case. */
export const RESERVED_USERNAMES: ReadonlySet<string> = new Set([
  'admin',
  'administrator',
  'root',
  'system',
  'guest',
  'api',
  'support',
  'moderator',
  'owner',
  'null',
  'undefined',
]);

/** A session lasts this long after it was last renewed. */
export const SESSION_TTL_MS = 30 * DAY;
/** A session's expiry slides forward at most this often (one write per day per session). */
export const SESSION_RENEW_MS = DAY;
/** Sessions per user; signing in once more drops the oldest. */
export const MAX_SESSIONS = 20;

const USERNAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
/** 32 random bytes, base64url. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** scrypt parameters for new hashes (stored hashes carry their own). 128 * N * r = 16 MiB per hash. */
export const SCRYPT = { N: 16_384, r: 8, p: 1, saltBytes: 16, keyBytes: 32 } as const;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
/** Hashes run on the libuv thread pool (4 threads); keep some free for file and DNS work. */
const HASH_CONCURRENCY = 2;
const HASH_QUEUE = 32;

/** An account operation that cannot be done; the message is safe to show. */
export class AccountError extends Error {
  override readonly name = 'AccountError';

  constructor(
    /** taken: username in use; closed: SIGNUP_OPEN=false; full: MAX_USERS reached; busy: too many password hashes queued. */
    readonly code: 'taken' | 'closed' | 'full' | 'busy',
    message: string,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Validation (pure)
// ---------------------------------------------------------------------------

/** The lookup key of a username: unique ignoring case. */
export function usernameKey(username: string): string {
  return username.trim().toLowerCase();
}

/** A valid new username (trimmed): 3-32 of A-Z a-z 0-9 _ . -, starting with a letter or digit, not reserved. */
export function validateUsername(raw: unknown): string {
  if (typeof raw !== 'string') throw new ValidationError('username is required');
  const name = raw.trim();
  if (name.length < USERNAME_MIN || name.length > USERNAME_MAX || !USERNAME.test(name)) {
    throw new ValidationError(`username must be ${USERNAME_MIN} to ${USERNAME_MAX} characters (letters, digits, "_", "." or "-"), starting with a letter or digit`);
  }
  if (RESERVED_USERNAMES.has(name.toLowerCase())) throw new ValidationError('that username is reserved; choose another');
  return name;
}

/** A valid new password: 8-128 characters (UTF-16 units, as HTML minlength counts) and not the username. */
export function validatePassword(raw: unknown, username: string, field = 'password'): string {
  if (typeof raw !== 'string') throw new ValidationError(`${field} is required`);
  if (raw.length < PASSWORD_MIN || raw.length > PASSWORD_MAX) throw new ValidationError(`${field} must be ${PASSWORD_MIN} to ${PASSWORD_MAX} characters`);
  if (raw.trim().toLowerCase() === username.trim().toLowerCase()) throw new ValidationError(`${field} must not be the same as the username`);
  return raw;
}

const TELEGRAM_CHAT_ID = /^-?\d{1,20}$/;
const TELEGRAM_CHANNEL = /^@[A-Za-z][A-Za-z0-9_]{4,31}$/;

/**
 * A Telegram chat: a numeric id (groups and channels are negative) or a public
 * channel's @username. null or "" clears it. Throws ValidationError.
 */
export function parseTelegramChatId(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw === 'number' && Number.isSafeInteger(raw)) return String(raw);
  if (typeof raw !== 'string') throw new ValidationError('telegramChatId must be a string or null');
  const v = raw.trim();
  if (v === '') return null;
  if (!TELEGRAM_CHAT_ID.test(v) && !TELEGRAM_CHANNEL.test(v)) {
    throw new ValidationError('telegramChatId must be a chat id such as 123456789 (groups: -100…) or a channel such as @my_channel');
  }
  return v;
}

const DISCORD_HOSTS: ReadonlySet<string> = new Set([
  'discord.com',
  'ptb.discord.com',
  'canary.discord.com',
  'discordapp.com',
  'ptb.discordapp.com',
  'canary.discordapp.com',
]);
const WEBHOOK_PATH = /^\/api\/webhooks\/(\d{5,25})\/([A-Za-z0-9_-]{20,200})\/?$/;

/** The id and token of a Discord webhook URL; null when `url` is not one. */
function webhookParts(url: string): { id: string; token: string } | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || !DISCORD_HOSTS.has(u.hostname) || u.port !== '' || u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') return null;
  const m = WEBHOOK_PATH.exec(u.pathname);
  return m ? { id: m[1], token: m[2] } : null;
}

/**
 * A Discord webhook URL, normalized to https://discord.com/api/webhooks/<id>/<token>
 * (discordapp.com, ptb. and canary. hosts accepted). null or "" clears it. Throws
 * ValidationError; the message never repeats the URL (it holds a secret token).
 */
export function parseDiscordWebhookUrl(raw: unknown): string | null {
  if (raw === null) return null;
  if (typeof raw !== 'string') throw new ValidationError('discordWebhookUrl must be a string or null');
  const v = raw.trim();
  if (v === '') return null;
  const parts = webhookParts(v);
  if (!parts) throw new ValidationError('discordWebhookUrl must be a Discord webhook URL: https://discord.com/api/webhooks/<id>/<token>');
  return `https://discord.com/api/webhooks/${parts.id}/${parts.token}`;
}

/** A webhook URL with its token hidden, e.g. "discord.com/api/webhooks/1234…/••••wxyz". */
export function webhookHint(url: string): string {
  const parts = webhookParts(url);
  if (!parts) return 'discord.com/api/webhooks/…';
  return `discord.com/api/webhooks/${parts.id.slice(0, 4)}…/••••${parts.token.slice(-4)}`;
}

// ---------------------------------------------------------------------------
// Password hashes and tokens
// ---------------------------------------------------------------------------

interface ScryptParams {
  N: number;
  r: number;
  p: number;
}

function scryptKey(password: string, salt: Buffer, keyBytes: number, params: ScryptParams): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFC'), salt, keyBytes, { ...params, maxmem: SCRYPT_MAXMEM }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

/** `scrypt$N$r$p$salt$hash` (salt and hash base64) of a new random salt. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SCRYPT.saltBytes);
  const key = await scryptKey(password, salt, SCRYPT.keyBytes, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Parameters of a stored hash, rejecting values that would make verification slow or unsafe. */
function parseHash(stored: string): { params: ScryptParams; salt: Buffer; key: Buffer } | null {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt' || !B64.test(parts[4]) || !B64.test(parts[5])) return null;
  const [N, r, p] = parts.slice(1, 4).map((x) => (/^\d{1,8}$/.test(x) ? Number(x) : Number.NaN));
  const powerOfTwo = Number.isInteger(N) && N >= 1_024 && N <= 1_048_576 && (N & (N - 1)) === 0;
  if (!powerOfTwo || !(r >= 1 && r <= 32) || !(p >= 1 && p <= 16) || 128 * N * r * p > SCRYPT_MAXMEM) return null;
  const salt = Buffer.from(parts[4], 'base64');
  const key = Buffer.from(parts[5], 'base64');
  if (salt.length < 8 || key.length < 16 || key.length > 64) return null;
  return { params: { N, r, p }, salt, key };
}

/** Constant-time check of `password` against a stored `scrypt$...` hash; false for a malformed hash. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parseHash(stored);
  if (!parsed) return false;
  const key = await scryptKey(password, parsed.salt, parsed.key.length, parsed.params);
  return timingSafeEqual(key, parsed.key);
}

/** SHA-256 (hex) of a session token: what the sessions table stores. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** At most `max` tasks at a time, `queue` more waiting; beyond that AccountError('busy'). */
class Limiter {
  #active = 0;
  readonly #waiting: Array<() => void> = [];

  constructor(
    private readonly max: number,
    private readonly queue: number,
  ) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#active < this.max) {
      this.#active++;
    } else {
      if (this.#waiting.length >= this.queue) throw new AccountError('busy', 'the server is busy; try again in a moment');
      // the finishing task hands its slot over: #active stays the same
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    }
    try {
      return await task();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#active--;
    }
  }
}

function isUniqueViolation(e: unknown): boolean {
  return e instanceof Error && ((e as { errcode?: unknown }).errcode === 2067 || /UNIQUE constraint failed/.test(e.message));
}

// ---------------------------------------------------------------------------
// UserStore
// ---------------------------------------------------------------------------

export interface NewSession {
  /** The cookie value (never stored). */
  token: string;
  tokenHash: string;
  expiresAt: number;
  /** Hashes of older sessions dropped by the per-user cap (close their streams). */
  dropped: string[];
}

export interface ResolvedSession {
  user: PublicUser;
  tokenHash: string;
  /** The session was renewed: re-send the cookie with this expiry. null when unchanged. */
  renewedUntil: number | null;
}

export interface UserChannels {
  telegramChatId: string | null;
  discordWebhook: string | null;
}

type UserDb = Pick<
  Db,
  | 'transaction'
  | 'insertUser'
  | 'getUserById'
  | 'getUserByKey'
  | 'countUsers'
  | 'setUserPassHash'
  | 'setUserLastLogin'
  | 'setUserTelegramChat'
  | 'setUserDiscordWebhook'
  | 'deleteUser'
  | 'insertSession'
  | 'getSession'
  | 'touchSession'
  | 'deleteSession'
  | 'deleteOtherSessions'
  | 'trimSessions'
  | 'pruneSessions'
>;

export interface UserStoreOptions {
  now?: () => number;
}

function publicUser(row: UserRow): PublicUser {
  return { id: row.id, username: row.username, createdAt: row.createdAt };
}

/**
 * Accounts and their sessions. Passwords are scrypt hashes (async, at most two at
 * a time); a sign-in with an unknown username still runs scrypt against a dummy
 * hash so timing does not reveal which usernames exist. Sessions are random
 * 32-byte tokens of which only the SHA-256 is stored; they last 30 days and slide
 * (renewed at most daily), at most 20 per user. Also holds each user's push
 * channels (Telegram chat id, Discord webhook URL).
 */
export class UserStore {
  readonly #db: UserDb;
  readonly #cfg: Pick<ServerConfig, 'signupOpen' | 'maxUsers'>;
  readonly #now: () => number;
  readonly #hashing = new Limiter(HASH_CONCURRENCY, HASH_QUEUE);
  #dummy: Promise<string> | null = null;

  constructor(db: UserDb, cfg: Pick<ServerConfig, 'signupOpen' | 'maxUsers'>, opts: UserStoreOptions = {}) {
    this.#db = db;
    this.#cfg = cfg;
    this.#now = opts.now ?? Date.now;
  }

  /** New accounts can be created: SIGNUP_OPEN and fewer than MAX_USERS accounts. */
  signupOpen(): boolean {
    return this.#cfg.signupOpen && this.#db.countUsers() < this.#cfg.maxUsers;
  }

  /** Throws AccountError 'closed' (SIGNUP_OPEN=false) or 'full' (MAX_USERS reached). */
  assertSignupOpen(): void {
    if (!this.#cfg.signupOpen) throw new AccountError('closed', 'sign-up is closed on this server');
    if (this.#db.countUsers() >= this.#cfg.maxUsers) throw new AccountError('full', 'this server has reached its account limit; sign-up is closed');
  }

  count(): number {
    return this.#db.countUsers();
  }

  getUser(id: number): PublicUser | null {
    const row = this.#db.getUserById(id);
    return row ? publicUser(row) : null;
  }

  /** True when the username (ignoring case) belongs to an account. */
  exists(username: string): boolean {
    return this.#db.getUserByKey(usernameKey(username)) !== null;
  }

  /**
   * Creates an account. `onCreate` runs inside the same database transaction (store
   * the first config there); if it throws, no account is created. Throws
   * ValidationError for a bad username or password and AccountError otherwise.
   */
  async signUp(rawUsername: unknown, rawPassword: unknown, onCreate?: (userId: number) => void): Promise<PublicUser> {
    const username = validateUsername(rawUsername);
    const password = validatePassword(rawPassword, username);
    this.assertSignupOpen();
    if (this.exists(username)) throw new AccountError('taken', 'that username is taken');
    const passHash = await this.#hash(password);
    // checked again: another sign-up may have taken the name or the last slot meanwhile
    this.assertSignupOpen();
    const createdAt = this.#now();
    try {
      const id = this.#db.transaction(() => {
        const userId = this.#db.insertUser({ username, usernameKey: usernameKey(username), passHash, createdAt });
        onCreate?.(userId);
        return userId;
      });
      log.info(`account ${id} (${username}) created`);
      return { id, username, createdAt };
    } catch (e) {
      if (isUniqueViolation(e)) throw new AccountError('taken', 'that username is taken');
      throw e;
    }
  }

  /** The account for a correct username and password; null otherwise (same timing either way). */
  async authenticate(username: string, password: string): Promise<PublicUser | null> {
    const key = usernameKey(username);
    const row = key.length > 0 && key.length <= USERNAME_MAX ? this.#db.getUserByKey(key) : null;
    if (!row) {
      await this.#verify(password, await this.#dummyHash());
      return null;
    }
    if (!(await this.#verify(password, row.passHash))) return null;
    this.#db.setUserLastLogin(row.id, this.#now());
    return publicUser(row);
  }

  /** True when `password` is the user's current password. */
  async checkPassword(userId: number, password: string): Promise<boolean> {
    const row = this.#db.getUserById(userId);
    if (!row) {
      await this.#verify(password, await this.#dummyHash());
      return false;
    }
    return this.#verify(password, row.passHash);
  }

  /** Sets a new password (validated against the username); sessions are not touched. */
  async setPassword(userId: number, rawPassword: unknown): Promise<void> {
    const row = this.#db.getUserById(userId);
    if (!row) throw new ValidationError('no such account');
    const password = validatePassword(rawPassword, row.username, 'new password');
    this.#db.setUserPassHash(userId, await this.#hash(password));
    log.info(`account ${userId} changed its password`);
  }

  /** Deletes the account, its alerts, config and sessions; returns the ended session hashes. */
  delete(userId: number): string[] {
    const ended = this.#db.deleteUser(userId);
    log.info(`account ${userId} deleted`);
    return ended;
  }

  // -------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------

  /** Starts a session (the newest 20 of the user are kept). */
  createSession(userId: number): NewSession {
    const token = randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const now = this.#now();
    const expiresAt = now + SESSION_TTL_MS;
    const dropped = this.#db.transaction(() => {
      this.#db.insertSession({ tokenHash, userId, createdAt: now, expiresAt, lastSeenAt: now });
      return this.#db.trimSessions(userId, MAX_SESSIONS);
    });
    return { token, tokenHash, expiresAt, dropped };
  }

  /** The user of a cookie token; null when unknown or expired. Slides the expiry at most once a day. */
  resolveSession(token: string): ResolvedSession | null {
    if (!TOKEN.test(token)) return null;
    const tokenHash = hashToken(token);
    const session = this.#db.getSession(tokenHash);
    if (!session) return null;
    const now = this.#now();
    const row = session.expiresAt > now ? this.#db.getUserById(session.userId) : null;
    if (!row) {
      this.#db.deleteSession(tokenHash);
      return null;
    }
    let renewedUntil: number | null = null;
    if (now - session.lastSeenAt >= SESSION_RENEW_MS) {
      renewedUntil = now + SESSION_TTL_MS;
      this.#db.touchSession(tokenHash, renewedUntil, now);
    }
    return { user: publicUser(row), tokenHash, renewedUntil };
  }

  endSession(tokenHash: string): void {
    this.#db.deleteSession(tokenHash);
  }

  /** Ends every session of the user but `keepTokenHash`; returns the ended hashes. */
  endOtherSessions(userId: number, keepTokenHash: string): string[] {
    return this.#db.deleteOtherSessions(userId, keepTokenHash);
  }

  /** Deletes expired sessions; returns their hashes. */
  pruneSessions(): string[] {
    const ended = this.#db.pruneSessions(this.#now());
    if (ended.length > 0) log.info(`pruned ${ended.length} expired session(s)`);
    return ended;
  }

  // -------------------------------------------------------------------------
  // Push channels
  // -------------------------------------------------------------------------

  channels(userId: number): UserChannels | null {
    const row = this.#db.getUserById(userId);
    return row ? { telegramChatId: row.telegramChatId, discordWebhook: row.discordWebhook } : null;
  }

  /** Stores a chat id already checked by parseTelegramChatId (null clears it). */
  setTelegramChatId(userId: number, chatId: string | null): void {
    this.#db.setUserTelegramChat(userId, chatId);
  }

  /** Stores a URL already checked by parseDiscordWebhookUrl (null clears it). */
  setDiscordWebhook(userId: number, url: string | null): void {
    this.#db.setUserDiscordWebhook(userId, url);
  }

  /** Where the user's pushes go: their Telegram chat and Discord webhook, when set. */
  destinations(userId: number): Destination[] {
    const c = this.channels(userId);
    if (!c) return [];
    const out: Destination[] = [];
    if (c.telegramChatId) out.push({ channel: 'telegram', chatId: c.telegramChatId });
    if (c.discordWebhook) out.push({ channel: 'discord', webhookUrl: c.discordWebhook });
    return out;
  }

  // -------------------------------------------------------------------------

  #hash(password: string): Promise<string> {
    return this.#hashing.run(() => hashPassword(password));
  }

  #verify(password: string, stored: string): Promise<boolean> {
    return this.#hashing.run(() => verifyPassword(password, stored));
  }

  /** A hash of a random password with the current parameters, for unknown usernames. */
  #dummyHash(): Promise<string> {
    if (!this.#dummy) {
      this.#dummy = hashPassword(randomBytes(18).toString('base64')).catch((e: unknown) => {
        this.#dummy = null;
        log.error(`dummy hash failed: ${errMsg(e)}`);
        throw e;
      });
    }
    return this.#dummy;
  }
}
