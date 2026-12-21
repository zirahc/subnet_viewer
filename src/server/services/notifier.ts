import { createLogger, errMsg } from '../log.js';

const log = createLogger('notifier');

export type NotifyChannel = 'telegram' | 'discord';

/** Where one push goes: a user's Telegram chat (through the shared bot) or their Discord webhook. */
export type Destination = { channel: 'telegram'; chatId: string } | { channel: 'discord'; webhookUrl: string };

export interface NotificationLink {
  label: string;
  /** Absolute https URL. */
  url: string;
}

export interface OutboundNotification {
  title: string;
  /** Plain text; escaped per channel. Newlines are kept. */
  body: string;
  /** Optional deep link into the app (absolute URL). */
  url?: string | null;
  severity: 'info' | 'warning' | 'critical';
  /** Extra links shown under the body (e.g. the transaction on an explorer); anything but plain https URLs is left out. */
  links?: readonly NotificationLink[];
}

export interface SendResult {
  ok: boolean;
  error?: string;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface NotifierOptions {
  /** Shared Telegram bot (TELEGRAM_BOT_TOKEN); null: Telegram destinations are skipped. */
  telegramBotToken: string | null;
  /** Link of test messages. */
  publicUrl: string | null;
  /** Injected in tests. */
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Telegram: about 1 message per second per chat, 20 per minute per group or channel, 30 per second per bot. */
export const TELEGRAM_CHAT_SPACING_MS = 1_100;
export const TELEGRAM_GROUP_SPACING_MS = 3_100;
export const TELEGRAM_BOT_SPACING_MS = 40;
/** Discord webhooks allow 5 requests per 2 seconds. */
export const DISCORD_SPACING_MS = 500;
export const MAX_QUEUE_PER_DESTINATION = 50;
export const MAX_QUEUE_TOTAL = 2_000;
/** Waits before the retries of a 5xx or network failure. */
export const RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000];
/** 429s tolerated per message before it is dropped. */
const MAX_RATE_LIMIT_WAITS = 5;
/** A 429 asking for a longer wait drops the message (the chat stays paused for the whole wait). */
const MAX_RETRY_AFTER_MS = 5 * 60_000;
/** A test message reports a 429 longer than this instead of waiting (the browser is waiting for the answer). */
const TEST_MAX_WAIT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 10_000;
const DROP_LOG_EVERY_MS = 60_000;
/** Idle queues are kept (with their pacing) until there are this many, then the ones past their pacing are swept. */
const IDLE_LANES_KEPT = 256;

const TELEGRAM_API = 'https://api.telegram.org';
const TELEGRAM_TEXT_MAX = 3_500;
const TITLE_MAX = 250;
const DISCORD_DESCRIPTION_MAX = 4_000;

const DISCORD_COLORS: Record<OutboundNotification['severity'], number> = {
  info: 0x257de0,
  warning: 0xfbb315,
  critical: 0xdc3c3d,
};

// ---------------------------------------------------------------------------
// Formatting (pure)
// ---------------------------------------------------------------------------

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** For a double-quoted HTML attribute (href). */
export function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;');
}

const DISCORD_SPECIAL = /[\\*_~`|>[\]()#]/;

/**
 * Escapes Discord markdown (\ * _ ~ ` | > [ ] ( ) #) so names chosen by subnet owners
 * render as text, and truncates to `max` characters without splitting an escape.
 */
export function escapeDiscord(s: string, max = Number.POSITIVE_INFINITY): string {
  const pieces = Array.from(s, (ch) => (DISCORD_SPECIAL.test(ch) ? `\\${ch}` : ch));
  const full = pieces.join('');
  if (full.length <= max) return full;
  let out = '';
  for (const piece of pieces) {
    if (out.length + piece.length > max - 1) break;
    out += piece;
  }
  return `${out}…`;
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const ICONS: Record<OutboundNotification['severity'], string> = { critical: '🚨', warning: '⚠️', info: 'ℹ️' };

const LINK_LABEL_MAX = 64;
/** https, and nothing that could end a markdown link or an HTML attribute early. */
const SAFE_LINK = /^https:\/\/[^\s"'<>()[\]\\]+$/;

function safeLinks(n: OutboundNotification): NotificationLink[] {
  return (n.links ?? []).filter((l) => SAFE_LINK.test(l.url) && l.label.trim() !== '').slice(0, 3);
}

/** Telegram sendMessage text (HTML parse mode). */
export function telegramText(n: OutboundNotification): string {
  let text = `${ICONS[n.severity]} <b>${escapeHtml(clip(n.title, TITLE_MAX))}</b>\n${escapeHtml(clip(n.body, TELEGRAM_TEXT_MAX))}`;
  for (const l of safeLinks(n)) text += `\n<a href="${escapeAttr(l.url)}">${escapeHtml(clip(l.label, LINK_LABEL_MAX))}</a>`;
  if (n.url) text += `\n<a href="${escapeAttr(n.url)}">Open in Subnet Viewer</a>`;
  return text;
}

/** Discord webhook payload: one embed, markdown escaped (links added as masked links), no mentions. */
export function discordPayload(n: OutboundNotification, timestamp: string): Record<string, unknown> {
  const links = safeLinks(n)
    .map((l) => `[${escapeDiscord(clip(l.label, LINK_LABEL_MAX))}](${l.url})`)
    .join('\n');
  const room = links ? DISCORD_DESCRIPTION_MAX - links.length - 1 : DISCORD_DESCRIPTION_MAX;
  const body = escapeDiscord(n.body, room);
  return {
    username: 'Subnet Viewer',
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: escapeDiscord(n.title, 256),
        description: links ? `${body}\n${links}` : body,
        color: DISCORD_COLORS[n.severity],
        url: n.url ?? undefined,
        timestamp,
      },
    ],
  };
}

/** Hides webhook tokens and bot tokens (`<digits>:<secret>`) in free text. */
export function redactSecrets(text: string): string {
  return text.replace(/\/webhooks\/(\d+)\/[A-Za-z0-9_-]+/g, '/webhooks/$1/<redacted>').replace(/\d{5,}:[A-Za-z0-9_-]{20,}/g, '<redacted>');
}

/** The system error code of a failed fetch (ECONNRESET, ENOTFOUND, ...), else its message. */
function networkReason(e: unknown): string {
  const cause = e instanceof Error ? (e as { cause?: unknown }).cause : undefined;
  const code = typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : undefined;
  return redactSecrets(typeof code === 'string' ? code : errMsg(e));
}

/** Group chats and channels have the slower per-chat limit. */
function spacing(dest: Destination): number {
  if (dest.channel === 'discord') return DISCORD_SPACING_MS;
  return dest.chatId.startsWith('-') || dest.chatId.startsWith('@') ? TELEGRAM_GROUP_SPACING_MS : TELEGRAM_CHAT_SPACING_MS;
}

function destKey(dest: Destination): string {
  return dest.channel === 'telegram' ? `tg:${dest.chatId}` : `dc:${dest.webhookUrl}`;
}

const CHANNEL_NAME: Record<NotifyChannel, string> = { telegram: 'Telegram', discord: 'Discord' };

function jsonOf(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Seconds of a 429: Telegram parameters.retry_after, Discord retry_after (JSON) or the Retry-After header. */
export function retryAfterMs(channel: NotifyChannel, body: string, header: string | null): number {
  const json = jsonOf(body);
  let seconds: number | null = null;
  if (channel === 'telegram') {
    const params = json?.parameters;
    const v = typeof params === 'object' && params !== null ? (params as Record<string, unknown>).retry_after : undefined;
    if (typeof v === 'number') seconds = v;
  } else if (typeof json?.retry_after === 'number') {
    seconds = json.retry_after;
  }
  if (seconds === null && header !== null && /^\d+(\.\d+)?$/.test(header.trim())) seconds = Number(header.trim());
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) seconds = 1;
  return Math.max(250, Math.ceil(seconds * 1_000));
}

/** A short reason for a refused message (4xx other than 429), for ChannelSettings.lastError. */
export function describeRefusal(channel: NotifyChannel, status: number, body: string): string {
  const json = jsonOf(body);
  if (channel === 'telegram') {
    const d = typeof json?.description === 'string' ? json.description : '';
    if (/bot was blocked by the user/i.test(d)) return 'the bot was blocked: open the bot in Telegram and press Start (or Restart)';
    if (/chat not found/i.test(d)) return 'chat not found: open the bot in Telegram and press Start, or check the chat id';
    if (/bot was kicked/i.test(d)) return 'the bot was removed from this group';
    if (/not a member|not enough rights|have no rights/i.test(d)) return 'the bot cannot post in this chat: add it to the group or channel (as an admin for channels)';
    if (/user is deactivated/i.test(d)) return 'this Telegram account was deleted';
    if (status === 401 || status === 404) return 'the server\'s Telegram bot token is not valid';
    return d ? `Telegram refused the message (HTTP ${status}: ${clip(d, 120)})` : `Telegram refused the message (HTTP ${status})`;
  }
  const m = typeof json?.message === 'string' ? json.message : '';
  if (status === 404) return 'the Discord webhook no longer exists: add a new one';
  if (status === 401 || status === 403) return `Discord refused the webhook (HTTP ${status}): check the webhook URL`;
  return m ? `Discord refused the message (HTTP ${status}: ${clip(m, 120)})` : `Discord refused the message (HTTP ${status})`;
}

// ---------------------------------------------------------------------------
// Notifier
// ---------------------------------------------------------------------------

interface Job {
  userId: number;
  dest: Destination;
  n: OutboundNotification;
  /** A test() call waiting for the result. */
  done: ((r: SendResult) => void) | null;
}

/** One destination's queue; jobs are sent one at a time, spaced by the destination's pacing. */
interface Lane {
  key: string;
  dest: Destination;
  jobs: Job[];
  /** Earliest time of the next request (pacing and 429 waits). */
  nextAt: number;
  running: boolean;
}

type Outcome = { kind: 'ok' } | { kind: 'rate'; waitMs: number; error: string } | { kind: 'retry'; error: string } | { kind: 'drop'; error: string };

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * Delivers alert pushes to each user's own Telegram chat (shared bot) and Discord
 * webhook. Every destination has its own bounded queue (50; 2,000 in all) and
 * pacing (Telegram 1.1 s per chat, 3.1 s per group or channel, 40 ms across the
 * bot; Discord 0.5 s per webhook). A 429 waits for its retry_after; a 5xx or
 * network failure is retried 3 times with backoff; any other 4xx drops the
 * message. A final failure is kept as lastError for that user and channel until
 * the next success. Error text and logs never contain the bot token or a webhook URL.
 */
export class Notifier {
  readonly #token: string | null;
  readonly #publicUrl: string | null;
  readonly #fetch: FetchLike;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;

  readonly #lanes = new Map<string, Lane>();
  readonly #errors = new Map<string, string>();
  #queued = 0;
  #telegramNext = 0;
  #idle: Array<() => void> = [];
  #dropped = 0;
  #dropLoggedAt = 0;

  constructor(opts: NotifierOptions) {
    this.#token = opts.telegramBotToken;
    this.#publicUrl = opts.publicUrl;
    this.#fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.#sleep = opts.sleep ?? defaultSleep;
    this.#now = opts.now ?? Date.now;
  }

  /** Channels the server can deliver to: Telegram needs the bot token; Discord needs nothing server-side. */
  get channels(): Record<NotifyChannel, boolean> {
    return { telegram: this.#token !== null, discord: true };
  }

  /** Messages waiting (not counting the ones being sent). */
  get queued(): number {
    return this.#queued;
  }

  /** Queues a push for one of the user's destinations. Never throws. */
  send(userId: number, dest: Destination, n: OutboundNotification): void {
    if (dest.channel === 'telegram' && this.#token === null) return;
    this.#enqueue({ userId, dest, n, done: null });
  }

  /** Sends a test message through the same queue and pacing; resolves when it is delivered or given up. */
  test(userId: number, dest: Destination): Promise<SendResult> {
    if (dest.channel === 'telegram' && this.#token === null) return Promise.resolve({ ok: false, error: 'Telegram is not set up on this server' });
    return new Promise((resolve) => {
      this.#enqueue({
        userId,
        dest,
        n: {
          title: 'Subnet Viewer test',
          body: 'Notifications are working. You will receive alerts here.',
          url: this.#publicUrl,
          severity: 'info',
        },
        done: resolve,
      });
    });
  }

  /** The user's last delivery failure on `channel`; null after a success. */
  lastError(userId: number, channel: NotifyChannel): string | null {
    return this.#errors.get(`${userId}:${channel}`) ?? null;
  }

  /** Forgets the last failure (the user changed the destination). */
  clearError(userId: number, channel: NotifyChannel): void {
    this.#errors.delete(`${userId}:${channel}`);
  }

  /** Resolves when every queue is empty, or after `timeoutMs` (shutdown). */
  flush(timeoutMs = 5_000): Promise<void> {
    if (this.#isIdle()) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#idle = this.#idle.filter((f) => f !== done);
        if (this.#queued > 0) log.warn(`${this.#queued} notification(s) not sent before shutdown`);
        resolve();
      }, timeoutMs);
      timer.unref?.();
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      this.#idle.push(done);
    });
  }

  // -------------------------------------------------------------------------

  #enqueue(job: Job): void {
    if (this.#queued >= MAX_QUEUE_TOTAL) {
      this.#drop(job, 'too many notifications are queued on the server; try again in a minute');
      return;
    }
    const key = destKey(job.dest);
    let lane = this.#lanes.get(key);
    if (!lane) {
      if (this.#lanes.size >= IDLE_LANES_KEPT) this.#sweepLanes();
      lane = { key, dest: job.dest, jobs: [], nextAt: 0, running: false };
      this.#lanes.set(key, lane);
    }
    if (lane.jobs.length >= MAX_QUEUE_PER_DESTINATION) {
      const oldest = lane.jobs.shift();
      this.#queued--;
      if (oldest) this.#drop(oldest, 'too many notifications for this destination; older ones were skipped');
    }
    lane.jobs.push(job);
    this.#queued++;
    if (!lane.running) void this.#run(lane);
  }

  /** Gives up on a job that never reached the destination (queue limits). */
  #drop(job: Job, reason: string): void {
    job.done?.({ ok: false, error: reason });
    this.#dropped++;
    const now = this.#now();
    if (now - this.#dropLoggedAt >= DROP_LOG_EVERY_MS) {
      log.warn(`queue full: ${this.#dropped} notification(s) dropped`);
      this.#dropLoggedAt = now;
      this.#dropped = 0;
    }
  }

  async #run(lane: Lane): Promise<void> {
    lane.running = true;
    try {
      for (let job = lane.jobs.shift(); job; job = lane.jobs.shift()) {
        this.#queued--;
        try {
          await this.#deliver(lane, job);
        } catch (e) {
          // #deliver handles every failure; this is a bug guard
          log.error(`notification delivery crashed: ${this.#redact(errMsg(e))}`);
          job.done?.({ ok: false, error: 'internal error' });
        }
      }
    } finally {
      // the idle lane stays in the map: its nextAt still paces the destination's next message
      lane.running = false;
      if (lane.jobs.length > 0) void this.#run(lane);
      else if (this.#isIdle()) for (const f of this.#idle.splice(0)) f();
    }
  }

  /** Forgets idle queues whose pacing has passed. */
  #sweepLanes(): void {
    const now = this.#now();
    for (const [key, lane] of this.#lanes) if (!lane.running && lane.jobs.length === 0 && lane.nextAt <= now) this.#lanes.delete(key);
  }

  #isIdle(): boolean {
    if (this.#queued > 0) return false;
    for (const lane of this.#lanes.values()) if (lane.running) return false;
    return true;
  }

  async #deliver(lane: Lane, job: Job): Promise<void> {
    const test = job.done !== null;
    let retries = 0;
    let waits = 0;
    for (;;) {
      await this.#turn(lane);
      const outcome = await this.#attempt(job);
      const now = this.#now();
      lane.nextAt = Math.max(lane.nextAt, now + spacing(lane.dest));
      if (outcome.kind === 'ok') {
        this.clearError(job.userId, job.dest.channel);
        job.done?.({ ok: true });
        return;
      }
      if (outcome.kind === 'rate') {
        lane.nextAt = Math.max(lane.nextAt, now + outcome.waitMs);
        const limit = test ? TEST_MAX_WAIT_MS : MAX_RETRY_AFTER_MS;
        if (outcome.waitMs > limit || waits >= MAX_RATE_LIMIT_WAITS) {
          this.#fail(job, outcome.error);
          return;
        }
        waits++;
        continue;
      }
      if (outcome.kind === 'retry' && !test && retries < RETRY_DELAYS_MS.length) {
        lane.nextAt = Math.max(lane.nextAt, now + RETRY_DELAYS_MS[retries]);
        retries++;
        continue;
      }
      this.#fail(job, outcome.error);
      return;
    }
  }

  /** Waits for the lane's pacing and, for Telegram, the bot-wide 40 ms slot. */
  async #turn(lane: Lane): Promise<void> {
    let wait = lane.nextAt - this.#now();
    if (wait > 0) await this.#sleep(wait);
    if (lane.dest.channel !== 'telegram') return;
    const now = this.#now();
    const at = Math.max(now, this.#telegramNext);
    this.#telegramNext = at + TELEGRAM_BOT_SPACING_MS;
    wait = at - now;
    if (wait > 0) await this.#sleep(wait);
  }

  #fail(job: Job, error: string): void {
    const message = this.#redact(error);
    this.#errors.set(`${job.userId}:${job.dest.channel}`, message);
    log.warn(`${job.dest.channel} delivery for user ${job.userId} failed: ${message}`);
    job.done?.({ ok: false, error: message });
  }

  async #attempt(job: Job): Promise<Outcome> {
    const { dest, n } = job;
    const name = CHANNEL_NAME[dest.channel];
    const [url, payload] =
      dest.channel === 'telegram'
        ? [
            `${TELEGRAM_API}/bot${this.#token ?? ''}/sendMessage`,
            { chat_id: dest.chatId, text: telegramText(n), parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
          ]
        : [dest.webhookUrl, discordPayload(n, new Date(this.#now()).toISOString())];
    let res: Response;
    try {
      res = await this.#fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (e) {
      const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      return { kind: 'retry', error: timeout ? `${name} did not answer within ${REQUEST_TIMEOUT_MS / 1_000} s` : `could not reach ${name} (${networkReason(e)})` };
    }
    const body = await res.text().catch(() => '');
    if (res.ok) return { kind: 'ok' };
    if (res.status === 429) {
      const waitMs = retryAfterMs(dest.channel, body, res.headers.get('retry-after'));
      return { kind: 'rate', waitMs, error: `rate limited by ${name}; try again in ${Math.ceil(waitMs / 1_000)} s` };
    }
    if (res.status >= 500) return { kind: 'retry', error: `${name} is having problems (HTTP ${res.status})` };
    return { kind: 'drop', error: describeRefusal(dest.channel, res.status, body) };
  }

  /** Removes the bot token and webhook secrets from text that may reach logs or users. */
  #redact(text: string): string {
    let out = redactSecrets(text);
    if (this.#token) out = out.split(this.#token).join('<redacted>');
    return out;
  }
}
