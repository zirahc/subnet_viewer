import type { ServerConfig } from '../config.js';
import { createLogger, errMsg } from '../log.js';

const log = createLogger('notifier');

export type NotifyChannel = 'telegram' | 'discord';

export interface OutboundNotification {
  title: string;
  /** Plain text; escaped per channel. Newlines are kept. */
  body: string;
  /** Optional deep link into the app (absolute URL). */
  url?: string | null;
  severity: 'info' | 'warning' | 'critical';
}

interface Job {
  channel: NotifyChannel;
  n: OutboundNotification;
}

const MAX_QUEUE = 100;
/** Spacing between sends: Telegram allows ~1 msg/s per chat, Discord webhooks ~5 per 2s. */
const SPACING_MS = 1100;

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const DISCORD_COLORS: Record<OutboundNotification['severity'], number> = {
  info: 0x257de0,
  warning: 0xfbb315,
  critical: 0xdc3c3d,
};

/**
 * Sends alerts to Telegram and/or Discord when configured through env vars.
 * Sends are queued and spaced so bursts (a whale dumping across subnets) do not
 * hit rate limits; the queue is bounded and drops the oldest jobs when full.
 */
export class Notifier {
  private queue: Job[] = [];
  private running = false;

  constructor(private readonly cfg: ServerConfig) {}

  get channels(): Record<NotifyChannel, boolean> {
    return {
      telegram: Boolean(this.cfg.telegramBotToken && this.cfg.telegramChatId),
      discord: Boolean(this.cfg.discordWebhookUrl),
    };
  }

  /** Enqueue for every configured channel (or only the given ones). Never throws. */
  send(n: OutboundNotification, only?: NotifyChannel[]): void {
    const enabled = this.channels;
    for (const channel of (only ?? (['telegram', 'discord'] as NotifyChannel[]))) {
      if (!enabled[channel]) continue;
      this.queue.push({ channel, n });
      if (this.queue.length > MAX_QUEUE) {
        this.queue.shift();
        log.warn('queue full, dropped oldest notification');
      }
    }
    void this.drain();
  }

  /** Send a test message immediately and report the result. */
  async test(channel: NotifyChannel): Promise<{ ok: boolean; error?: string }> {
    if (!this.channels[channel]) return { ok: false, error: `${channel} is not configured on the server` };
    try {
      await this.deliver({
        channel,
        n: {
          title: 'Subnet Viewer test',
          body: 'Notifications are working. You will receive alerts here.',
          url: this.cfg.publicUrl,
          severity: 'info',
        },
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: errMsg(e) };
    }
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length > 0) {
        const job = this.queue.shift()!;
        try {
          await this.deliver(job);
        } catch (e) {
          log.warn(`${job.channel} send failed: ${errMsg(e)}`);
        }
        await new Promise((r) => setTimeout(r, SPACING_MS));
      }
    } finally {
      this.running = false;
    }
  }

  private async deliver({ channel, n }: Job): Promise<void> {
    if (channel === 'telegram') {
      const icon = n.severity === 'critical' ? '🚨' : n.severity === 'warning' ? '⚠️' : 'ℹ️';
      let text = `${icon} <b>${escapeHtml(n.title)}</b>\n${escapeHtml(n.body)}`;
      if (n.url) text += `\n<a href="${escapeHtml(n.url)}">Open in Subnet Viewer</a>`;
      const res = await fetch(`https://api.telegram.org/bot${this.cfg.telegramBotToken}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: this.cfg.telegramChatId,
          text: text.slice(0, 4000),
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`Telegram HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return;
    }
    const res = await fetch(this.cfg.discordWebhookUrl!, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'Subnet Viewer',
        allowed_mentions: { parse: [] },
        embeds: [
          {
            title: n.title.slice(0, 250),
            description: n.body.slice(0, 3900),
            color: DISCORD_COLORS[n.severity],
            url: n.url ?? undefined,
            timestamp: new Date().toISOString(),
          },
        ],
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Discord HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
}
