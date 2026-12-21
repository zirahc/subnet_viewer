import { randomBytes } from 'node:crypto';
import type { TelegramLink } from '../../shared/types.js';
import { createLogger, errMsg } from '../log.js';
import { redactSecrets, type FetchLike } from './notifier.js';

const log = createLogger('telegram');

const TELEGRAM_API = 'https://api.telegram.org';
/** A link code works this long. */
export const LINK_TTL_MS = 10 * 60_000;
/** getUpdates long-poll, seconds. */
export const POLL_TIMEOUT_S = 25;
/** After a 409 (a webhook or another program reads the bot's updates), linking is off this long. */
export const CONFLICT_PAUSE_MS = 10 * 60_000;
const REQUEST_SLACK_MS = 10_000;
/** A poll that returns faster than this without updates waits the rest (no busy loop). */
const MIN_POLL_MS = 1_000;
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const GET_ME_RETRY_MS = [30_000, 60_000, 120_000, 300_000, 600_000];

export const LINKED_TEXT = (username: string): string => `Connected to Subnet Viewer as ${username}. Alerts will arrive here.`;
export const EXPIRED_TEXT = 'This link has expired or was already used. In Subnet Viewer, open Alerts and press "Connect Telegram" again.';
export const HELP_TEXT = 'This bot sends Subnet Viewer alerts. Sign in to Subnet Viewer, open Alerts and press "Connect Telegram" to link this chat.';

/** A link request that cannot be served; the message is safe to show. */
export class LinkError extends Error {
  override readonly name = 'LinkError';

  constructor(
    /** no_bot: TELEGRAM_BOT_TOKEN unset; unsupported: another program reads the bot's updates; unreachable: Telegram did not answer. */
    readonly code: 'no_bot' | 'unsupported' | 'unreachable',
    message: string,
  ) {
    super(message);
  }
}

export interface TelegramLinkerOptions {
  token: string | null;
  /** Stores `chatId` as the user's Telegram chat; returns their username, or null when the account is gone. */
  link: (userId: number, chatId: string) => string | null;
  /** Injected in tests. */
  fetch?: FetchLike;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

interface TgMessage {
  chatId: string;
  text: string;
  /** Unix ms. */
  date: number;
}

type PollResult = { kind: 'ok'; updates: Array<{ id: number; message: TgMessage | null }> } | { kind: 'conflict' } | { kind: 'error'; error: string };

type ProbeOutcome = 'ok' | 'conflict' | 'error';

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    t.unref?.();
    signal.addEventListener('abort', done, { once: true });
    function done(): void {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The private-chat message of an update (other update kinds: null). */
function messageOf(u: Record<string, unknown>): TgMessage | null {
  const m = u.message;
  if (!isRecord(m) || typeof m.text !== 'string' || !isRecord(m.chat)) return null;
  const id = m.chat.id;
  if (typeof id !== 'number' || !Number.isSafeInteger(id)) return null;
  return { chatId: String(id), text: m.text, date: typeof m.date === 'number' ? m.date * 1_000 : 0 };
}

/** "/start <code>" or "/start@BotName <code>": the code ('' when none); null for other text. */
export function startCode(text: string): string | null {
  const m = /^\/start(?:@[A-Za-z0-9_]+)?(?:\s+(\S+))?\s*$/.exec(text.trim());
  return m ? (m[1] ?? '') : null;
}

/**
 * Links Telegram chats to accounts with a deep link: createLink() makes a
 * 10-minute code (one per user) and returns https://t.me/<bot>?start=<code>.
 * While any code is pending, getUpdates is long-polled; "/start <code>" stores
 * that chat for the code's user and the bot confirms. A stale or unknown code
 * gets a short help reply. A 409 from getUpdates (a webhook or another program
 * reads the bot's updates) turns linking off for 10 minutes; users can still enter
 * a chat id by hand. The bot's username comes from getMe (cached, retried).
 */
export class TelegramLinker {
  readonly #token: string | null;
  readonly #link: TelegramLinkerOptions['link'];
  readonly #fetch: FetchLike;
  readonly #now: () => number;
  readonly #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly #ac = new AbortController();

  readonly #codes = new Map<string, { userId: number; expiresAt: number }>();
  readonly #byUser = new Map<number, string>();
  #botUsername: string | null = null;
  #getMe: Promise<string | null> | null = null;
  #meFailures = 0;
  #meTimer: NodeJS.Timeout | null = null;
  #unsupportedUntil = 0;
  /** Next update id to read; null until the first poll (which skips the backlog). */
  #offset: number | null = null;
  #loop: Promise<void> | null = null;
  #firstPoll: Promise<ProbeOutcome> | null = null;

  constructor(opts: TelegramLinkerOptions) {
    this.#token = opts.token;
    this.#link = opts.link;
    this.#fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.#now = opts.now ?? Date.now;
    this.#sleep = opts.sleep ?? defaultSleep;
  }

  /** The server has a bot (TELEGRAM_BOT_TOKEN). */
  get available(): boolean {
    return this.#token !== null;
  }

  /** The bot's @username (without @); null until getMe answered. */
  get botUsername(): string | null {
    return this.#botUsername;
  }

  /** Deep-link linking works (false for 10 minutes after Telegram answered 409). */
  get linkSupported(): boolean {
    return this.available && this.#now() >= this.#unsupportedUntil;
  }

  /** The user has an unexpired link code. */
  isPending(userId: number): boolean {
    const code = this.#byUser.get(userId);
    const entry = code === undefined ? undefined : this.#codes.get(code);
    return entry !== undefined && entry.expiresAt > this.#now();
  }

  /** Looks up the bot's username in the background (retried with backoff until it works). */
  start(): void {
    if (this.#token) void this.#loadMe();
  }

  stop(): void {
    this.#ac.abort();
    if (this.#meTimer) clearTimeout(this.#meTimer);
    this.#meTimer = null;
  }

  /** Forgets the user's pending code (account deleted). */
  cancel(userId: number): void {
    const code = this.#byUser.get(userId);
    if (code !== undefined) this.#codes.delete(code);
    this.#byUser.delete(userId);
  }

  /** A new link for the user (replacing their previous one). Throws LinkError. */
  async createLink(userId: number): Promise<TelegramLink> {
    if (!this.#token) throw new LinkError('no_bot', 'Telegram is not set up on this server');
    if (!this.linkSupported) throw this.#unsupported();
    const bot = this.#botUsername ?? (await this.#loadMe());
    if (!bot) throw new LinkError('unreachable', 'cannot reach Telegram right now; try again in a minute');

    this.cancel(userId);
    const code = randomBytes(16).toString('base64url');
    const expiresAt = this.#now() + LINK_TTL_MS;
    this.#codes.set(code, { userId, expiresAt });
    this.#byUser.set(userId, code);

    // a new poll loop first checks that getUpdates works (a 409 means linking cannot work)
    const first = this.#ensurePolling();
    if (first) {
      const outcome = await first;
      if (outcome !== 'ok') {
        this.cancel(userId);
        if (outcome === 'conflict') throw this.#unsupported();
        throw new LinkError('unreachable', 'cannot reach Telegram right now; try again in a minute');
      }
    }
    return { url: `https://t.me/${bot}?start=${code}`, expiresAt };
  }

  // -------------------------------------------------------------------------

  #unsupported(): LinkError {
    return new LinkError('unsupported', 'linking with a Telegram link is not available on this server right now; enter your chat id instead');
  }

  async #call(method: string, payload: Record<string, unknown>, timeoutMs: number): Promise<{ status: number; body: Record<string, unknown> | null }> {
    const res = await this.#fetch(`${TELEGRAM_API}/bot${this.#token ?? ''}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.any([this.#ac.signal, AbortSignal.timeout(timeoutMs)]),
    });
    const text = await res.text().catch(() => '');
    let body: Record<string, unknown> | null = null;
    try {
      const v: unknown = JSON.parse(text);
      if (isRecord(v)) body = v;
    } catch {
      // not JSON
    }
    return { status: res.status, body };
  }

  #redact(text: string): string {
    const out = redactSecrets(text);
    return this.#token ? out.split(this.#token).join('<redacted>') : out;
  }

  /** getMe: the bot's username, or null (then retried in the background with backoff). */
  #loadMe(): Promise<string | null> {
    if (this.#botUsername) return Promise.resolve(this.#botUsername);
    this.#getMe ??= (async () => {
      try {
        const { status, body } = await this.#call('getMe', {}, REQUEST_SLACK_MS);
        const result = body?.result;
        const username = isRecord(result) && typeof result.username === 'string' ? result.username : null;
        if (status === 200 && username) {
          this.#botUsername = username;
          this.#meFailures = 0;
          log.info(`bot @${username}`);
          return username;
        }
        throw new Error(status === 401 || status === 404 ? 'the bot token is not valid' : `getMe answered HTTP ${status}`);
      } catch (e) {
        if (this.#ac.signal.aborted) return null;
        const wait = GET_ME_RETRY_MS[Math.min(this.#meFailures, GET_ME_RETRY_MS.length - 1)];
        if (this.#meFailures === 0) log.warn(`cannot look up the Telegram bot (${this.#redact(errMsg(e))}); retrying`);
        this.#meFailures++;
        if (!this.#meTimer) {
          this.#meTimer = setTimeout(() => {
            this.#meTimer = null;
            void this.#loadMe();
          }, wait);
          this.#meTimer.unref();
        }
        return null;
      } finally {
        this.#getMe = null;
      }
    })();
    return this.#getMe;
  }

  /** Drops expired codes; returns how many are pending. */
  #pending(): number {
    const now = this.#now();
    for (const [code, entry] of this.#codes) {
      if (entry.expiresAt <= now) {
        this.#codes.delete(code);
        if (this.#byUser.get(entry.userId) === code) this.#byUser.delete(entry.userId);
      }
    }
    return this.#codes.size;
  }

  /** Starts the poll loop unless it runs; returns the outcome of its first getUpdates (null when it was running). */
  #ensurePolling(): Promise<ProbeOutcome> | null {
    if (this.#loop) return null;
    let report: (o: ProbeOutcome) => void = () => undefined;
    this.#firstPoll = new Promise<ProbeOutcome>((resolve) => {
      report = resolve;
    });
    const first = this.#firstPoll;
    this.#loop = this.#run(report).finally(() => {
      this.#loop = null;
    });
    return first;
  }

  async #run(report: (o: ProbeOutcome) => void): Promise<void> {
    let reported = false;
    const tell = (o: ProbeOutcome): void => {
      if (!reported) report(o);
      reported = true;
    };
    let failures = 0;
    try {
      while (!this.#ac.signal.aborted && this.#pending() > 0) {
        const started = this.#now();
        // the first call answers at once: it checks getUpdates works and skips the backlog
        const r = await this.#poll(reported ? POLL_TIMEOUT_S : 0);
        if (r.kind === 'conflict') {
          this.#unsupportedUntil = this.#now() + CONFLICT_PAUSE_MS;
          log.warn('Telegram answered 409 to getUpdates (a webhook or another program reads this bot); linking by link is off for 10 minutes');
          for (const userId of [...this.#byUser.keys()]) this.cancel(userId);
          tell('conflict');
          return;
        }
        if (r.kind === 'error') {
          // the requester hears about it; other users' codes keep the loop retrying
          tell('error');
          if (failures === 0) log.warn(`getUpdates failed: ${r.error}; retrying`);
          await this.#sleep(RETRY_MS[Math.min(failures, RETRY_MS.length - 1)], this.#ac.signal);
          failures++;
          continue;
        }
        failures = 0;
        tell('ok');
        for (const u of r.updates) {
          this.#offset = u.id + 1;
          if (u.message) await this.#handle(u.message);
        }
        const elapsed = this.#now() - started;
        if (r.updates.length === 0 && elapsed < MIN_POLL_MS) await this.#sleep(MIN_POLL_MS - elapsed, this.#ac.signal);
      }
    } catch (e) {
      log.error(`Telegram link loop failed: ${this.#redact(errMsg(e))}`);
    } finally {
      tell('error');
    }
  }

  async #poll(timeoutS: number): Promise<PollResult> {
    const payload: Record<string, unknown> = { timeout: timeoutS, offset: this.#offset ?? -1 };
    let status: number;
    let body: Record<string, unknown> | null;
    try {
      ({ status, body } = await this.#call('getUpdates', payload, timeoutS * 1_000 + REQUEST_SLACK_MS));
    } catch (e) {
      return { kind: 'error', error: this.#redact(errMsg(e)) };
    }
    if (status === 409) return { kind: 'conflict' };
    if (status !== 200 || body?.ok !== true || !Array.isArray(body.result)) return { kind: 'error', error: `HTTP ${status}` };
    const updates: Array<{ id: number; message: TgMessage | null }> = [];
    for (const u of body.result as unknown[]) {
      if (!isRecord(u) || typeof u.update_id !== 'number') continue;
      updates.push({ id: u.update_id, message: messageOf(u) });
    }
    // after the first call the backlog is gone (offset -1 keeps only the last update)
    if (this.#offset === null && updates.length === 0) this.#offset = 0;
    return { kind: 'ok', updates };
  }

  async #handle(m: TgMessage): Promise<void> {
    const code = startCode(m.text);
    if (code === null) return;
    const now = this.#now();
    // never answer old messages (e.g. read again after a restart)
    const recent = now - m.date <= LINK_TTL_MS;
    const entry = code ? this.#codes.get(code) : undefined;
    if (!entry || entry.expiresAt <= now) {
      if (recent) await this.#reply(m.chatId, code ? EXPIRED_TEXT : HELP_TEXT);
      return;
    }
    this.#codes.delete(code);
    if (this.#byUser.get(entry.userId) === code) this.#byUser.delete(entry.userId);
    let username: string | null;
    try {
      username = this.#link(entry.userId, m.chatId);
    } catch (e) {
      log.error(`could not link a Telegram chat to account ${entry.userId}: ${errMsg(e)}`);
      return;
    }
    if (username === null) return;
    log.info(`account ${entry.userId} linked a Telegram chat`);
    await this.#reply(m.chatId, LINKED_TEXT(username));
  }

  async #reply(chatId: string, text: string): Promise<void> {
    try {
      const { status } = await this.#call('sendMessage', { chat_id: chatId, text }, REQUEST_SLACK_MS);
      if (status !== 200) log.warn(`Telegram reply failed: HTTP ${status}`);
    } catch (e) {
      if (!this.#ac.signal.aborted) log.warn(`Telegram reply failed: ${this.#redact(errMsg(e))}`);
    }
  }
}
