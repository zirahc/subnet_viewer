/**
 * Pure helpers for Alerts → Channels: the server's rules for a Telegram chat
 * and a Discord webhook (checked before saving), the wait for a Telegram link,
 * and readable text for the server's channel errors.
 */
import { ApiError, errorMessage } from '../../lib/api';

/** How long the page waits for Start to be pressed in Telegram (the link may expire sooner). */
export const TELEGRAM_LINK_MAX_WAIT_MS = 10 * 60_000;
/** How often the page asks whether the chat is linked yet. */
export const TELEGRAM_LINK_POLL_MS = 3000;

const TELEGRAM_CHAT_ID = /^-?\d{1,20}$/;
const TELEGRAM_CHANNEL = /^@[A-Za-z][A-Za-z0-9_]{4,31}$/;

const CHAT_ID_HELP = 'Enter a numeric chat ID such as 123456789 (group IDs start with -100), or a public channel such as @my_channel.';
const WEBHOOK_HELP = 'Paste the webhook URL from Discord. It looks like https://discord.com/api/webhooks/1234…/abcd…';

/** Why the server would refuse `raw` as a Telegram chat; null when it looks fine. */
export function chatIdProblem(raw: string): string | null {
  const v = raw.trim();
  if (v === '') return 'Enter the chat ID.';
  return TELEGRAM_CHAT_ID.test(v) || TELEGRAM_CHANNEL.test(v) ? null : CHAT_ID_HELP;
}

const DISCORD_HOSTS: ReadonlySet<string> = new Set([
  'discord.com',
  'ptb.discord.com',
  'canary.discord.com',
  'discordapp.com',
  'ptb.discordapp.com',
  'canary.discordapp.com',
]);
const WEBHOOK_PATH = /^\/api\/webhooks\/\d{5,25}\/[A-Za-z0-9_-]{20,200}\/?$/;

/** Why the server would refuse `raw` as a Discord webhook URL; null when it looks fine. */
export function webhookProblem(raw: string): string | null {
  const v = raw.trim();
  if (v === '') return 'Paste the webhook URL.';
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return WEBHOOK_HELP;
  }
  const ok =
    u.protocol === 'https:' &&
    DISCORD_HOSTS.has(u.hostname) &&
    u.port === '' &&
    u.username === '' &&
    u.password === '' &&
    u.search === '' &&
    u.hash === '' &&
    WEBHOOK_PATH.test(u.pathname);
  return ok ? null : WEBHOOK_HELP;
}

/**
 * When to stop waiting for a Telegram link (local clock): when the link
 * expires (server clock, so minus the server's offset) or after the maximum
 * wait, whichever comes first.
 */
export function linkDeadline(expiresAt: number, serverOffsetMs: number, now: number, maxWaitMs = TELEGRAM_LINK_MAX_WAIT_MS): number {
  return Math.min(expiresAt - serverOffsetMs, now + maxWaitMs);
}

/** A sentence for a failed channel request; the server's field-named validation messages get the form's wording. */
export function channelErrorText(e: unknown): string {
  if (e instanceof ApiError && e.status === 400) {
    if (/telegramChatId/.test(e.message)) return CHAT_ID_HELP;
    if (/discordWebhookUrl/.test(e.message)) return WEBHOOK_HELP;
  }
  const text = errorMessage(e).trim();
  if (!text) return 'Something went wrong.';
  const cap = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.!?…]$/.test(cap) ? cap : `${cap}.`;
}
