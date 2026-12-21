import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DISCORD_SPACING_MS,
  MAX_QUEUE_PER_DESTINATION,
  MAX_QUEUE_TOTAL,
  Notifier,
  RETRY_DELAYS_MS,
  TELEGRAM_BOT_SPACING_MS,
  TELEGRAM_CHAT_SPACING_MS,
  TELEGRAM_GROUP_SPACING_MS,
  describeRefusal,
  discordPayload,
  escapeDiscord,
  redactSecrets,
  retryAfterMs,
  telegramText,
  type Destination,
  type FetchLike,
  type OutboundNotification,
} from './notifier.js';

const TOKEN = '123456789:AAEhBOweik6ad9r_QXMENQjcrGbqCr4K-1x';
const WEBHOOK_TOKEN = 'abcdefghijklmnopqrstuvwxyz_SECRET-0123';
const WEBHOOK = `https://discord.com/api/webhooks/1122334455/${WEBHOOK_TOKEN}`;
const CHAT: Destination = { channel: 'telegram', chatId: '42' };
const GROUP: Destination = { channel: 'telegram', chatId: '-100777' };
const DISCORD: Destination = { channel: 'discord', webhookUrl: WEBHOOK };
const N: OutboundNotification = { title: 'SN64 Chutes: LARGE SELL', body: 'Sold 600 α', url: 'https://viewer.example/subnet/64', severity: 'warning' };

describe('formatting', () => {
  it('escapes Discord markdown so subnet names render as text', () => {
    expect(escapeDiscord('**bold** _i_ ~s~ `c` | > [x](y) #h \\')).toBe('\\*\\*bold\\*\\* \\_i\\_ \\~s\\~ \\`c\\` \\| \\> \\[x\\]\\(y\\) \\#h \\\\');
    expect(escapeDiscord('plain text')).toBe('plain text');
  });

  it('truncates without leaving half an escape', () => {
    expect(escapeDiscord('a*b', 3)).toBe('a…');
    expect(escapeDiscord('abcdef', 4)).toBe('abc…');
    expect(escapeDiscord('abc', 3)).toBe('abc');
  });

  it('builds the Discord payload with escaped text and no mentions', () => {
    const p = discordPayload({ ...N, title: 'SN1 *x*', body: '@everyone [click](http://evil)' }, '2026-01-01T00:00:00.000Z');
    expect(p).toEqual({
      username: 'Subnet Viewer',
      allowed_mentions: { parse: [] },
      embeds: [
        {
          title: 'SN1 \\*x\\*',
          description: '@everyone \\[click\\]\\(http://evil\\)',
          color: 0xfbb315,
          url: N.url,
          timestamp: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
  });

  it('escapes Telegram HTML, including quotes in the link', () => {
    const text = telegramText({ title: '<b>Net</b> & co', body: '1 < 2', url: 'https://viewer.example/?q="x"&y=<1>', severity: 'critical' });
    expect(text).toBe('🚨 <b>&lt;b&gt;Net&lt;/b&gt; &amp; co</b>\n1 &lt; 2\n<a href="https://viewer.example/?q=&quot;x&quot;&amp;y=&lt;1&gt;">Open in Subnet Viewer</a>');
    expect(telegramText({ ...N, url: null })).not.toContain('<a ');
  });

  it('adds extra links at send time, https only, escaped per channel', () => {
    const links = [
      { label: 'Transaction on Taostats', url: 'https://taostats.io/extrinsic/100-0003' },
      { label: 'bad', url: 'javascript:alert(1)' },
      { label: 'also bad', url: 'https://x.example/a)b' },
    ];
    expect(telegramText({ ...N, links })).toBe(
      '⚠️ <b>SN64 Chutes: LARGE SELL</b>\nSold 600 α\n<a href="https://taostats.io/extrinsic/100-0003">Transaction on Taostats</a>\n<a href="https://viewer.example/subnet/64">Open in Subnet Viewer</a>',
    );
    const p = discordPayload({ ...N, body: 'Sold *600* α', links: [{ label: 'Tx [1]', url: links[0].url }, ...links.slice(1)] }, '2026-01-01T00:00:00.000Z');
    expect((p.embeds as Array<{ description: string }>)[0].description).toBe('Sold \\*600\\* α\n[Tx \\[1\\]](https://taostats.io/extrinsic/100-0003)');
    // a long body is clipped so the links still fit
    const long = discordPayload({ ...N, body: 'x'.repeat(5_000), links: links.slice(0, 1) }, '2026-01-01T00:00:00.000Z');
    const description = (long.embeds as Array<{ description: string }>)[0].description;
    expect(description.length).toBeLessThanOrEqual(4_000);
    expect(description.endsWith('…\n[Transaction on Taostats](https://taostats.io/extrinsic/100-0003)')).toBe(true);
  });

  it('redacts webhook and bot tokens', () => {
    expect(redactSecrets(`POST ${WEBHOOK} failed`)).toBe('POST https://discord.com/api/webhooks/1122334455/<redacted> failed');
    expect(redactSecrets(`https://api.telegram.org/bot${TOKEN}/sendMessage`)).toBe('https://api.telegram.org/bot<redacted>/sendMessage');
  });

  it('reads the wait of a 429 from each service', () => {
    expect(retryAfterMs('telegram', JSON.stringify({ ok: false, parameters: { retry_after: 3 } }), null)).toBe(3_000);
    expect(retryAfterMs('discord', JSON.stringify({ retry_after: 1.5 }), '9')).toBe(1_500);
    expect(retryAfterMs('discord', 'not json', '2')).toBe(2_000);
    expect(retryAfterMs('telegram', '', null)).toBe(1_000);
  });

  it('explains refusals in words a user can act on', () => {
    expect(describeRefusal('telegram', 403, JSON.stringify({ description: 'Forbidden: bot was blocked by the user' }))).toMatch(/^the bot was blocked/);
    expect(describeRefusal('telegram', 400, JSON.stringify({ description: 'Bad Request: chat not found' }))).toMatch(/^chat not found/);
    expect(describeRefusal('discord', 404, '{"message": "Unknown Webhook", "code": 10015}')).toBe('the Discord webhook no longer exists: add a new one');
    expect(describeRefusal('discord', 400, '{"message": "Invalid Form Body"}')).toBe('Discord refused the message (HTTP 400: Invalid Form Body)');
  });
});

interface Call {
  at: number;
  url: string;
  body: Record<string, unknown>;
}

type Responder = (call: Call, index: number) => Response | Promise<Response>;

const ok = (): Response => new Response('{"ok":true}', { status: 200 });
const status = (code: number, body: unknown = {}, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json', ...headers } });

describe('Notifier', () => {
  let calls: Call[];
  let respond: Responder;

  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
    calls = [];
    respond = () => ok();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const fetch: FetchLike = async (url, init) => {
    const call = { at: Date.now(), url, body: JSON.parse(String(init.body)) as Record<string, unknown> };
    calls.push(call);
    return respond(call, calls.length - 1);
  };

  const make = (token: string | null = TOKEN): Notifier => new Notifier({ telegramBotToken: token, publicUrl: 'https://viewer.example/', fetch });
  const times = (): number[] => calls.map((c) => c.at - 1_000_000);

  it('posts to the Telegram chat through the shared bot', async () => {
    const n = make();
    n.send(1, CHAT, N);
    await vi.runAllTimersAsync();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(calls[0].body).toEqual({ chat_id: '42', text: telegramText(N), parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
  });

  it('posts to the Discord webhook', async () => {
    const n = make();
    n.send(1, DISCORD, N);
    await vi.runAllTimersAsync();
    expect(calls[0].url).toBe(WEBHOOK);
    expect(calls[0].body).toMatchObject({ username: 'Subnet Viewer', allowed_mentions: { parse: [] }, embeds: [{ title: 'SN64 Chutes: LARGE SELL' }] });
  });

  it('skips Telegram without a bot token', async () => {
    const n = make(null);
    expect(n.channels).toEqual({ telegram: false, discord: true });
    n.send(1, CHAT, N);
    expect(await n.test(1, CHAT)).toEqual({ ok: false, error: 'Telegram is not set up on this server' });
    await vi.runAllTimersAsync();
    expect(calls).toEqual([]);
  });

  it('paces each destination: 1.1 s per chat, 3.1 s per group, 0.5 s per webhook', async () => {
    const n = make();
    for (let i = 0; i < 3; i++) n.send(1, CHAT, N);
    await vi.runAllTimersAsync();
    expect(times()).toEqual([0, TELEGRAM_CHAT_SPACING_MS, 2 * TELEGRAM_CHAT_SPACING_MS]);

    calls = [];
    vi.setSystemTime(1_000_000);
    const g = make();
    g.send(1, GROUP, N);
    g.send(1, GROUP, N);
    await vi.runAllTimersAsync();
    expect(times()).toEqual([0, TELEGRAM_GROUP_SPACING_MS]);

    calls = [];
    vi.setSystemTime(1_000_000);
    const d = make();
    for (let i = 0; i < 3; i++) d.send(1, DISCORD, N);
    await vi.runAllTimersAsync();
    expect(times()).toEqual([0, DISCORD_SPACING_MS, 2 * DISCORD_SPACING_MS]);
  });

  it('keeps the pacing of a destination after its queue empties', async () => {
    const n = make();
    n.send(1, CHAT, N);
    await vi.advanceTimersByTimeAsync(10);
    n.send(1, CHAT, N);
    await vi.runAllTimersAsync();
    expect(times()).toEqual([0, TELEGRAM_CHAT_SPACING_MS]);
  });

  it('spaces different chats only by the bot-wide 40 ms', async () => {
    const n = make();
    n.send(1, { channel: 'telegram', chatId: '1' }, N);
    n.send(2, { channel: 'telegram', chatId: '2' }, N);
    n.send(3, { channel: 'telegram', chatId: '3' }, N);
    n.send(4, DISCORD, N);
    await vi.runAllTimersAsync();
    const at = new Map(calls.map((c) => [String(c.body.chat_id ?? 'discord'), c.at - 1_000_000]));
    expect(at).toEqual(
      new Map([
        ['1', 0],
        ['2', TELEGRAM_BOT_SPACING_MS],
        ['3', 2 * TELEGRAM_BOT_SPACING_MS],
        ['discord', 0],
      ]),
    );
  });

  it("waits for Telegram's retry_after on 429", async () => {
    respond = (_c, i) => (i === 0 ? status(429, { ok: false, error_code: 429, parameters: { retry_after: 7 } }) : ok());
    const n = make();
    n.send(1, CHAT, N);
    await vi.runAllTimersAsync();
    expect(times()).toEqual([0, 7_000]);
    expect(n.lastError(1, 'telegram')).toBeNull();
  });

  it("waits for Discord's retry_after on 429", async () => {
    respond = (_c, i) => (i === 0 ? status(429, { message: 'You are being rate limited.', retry_after: 1.5, global: false }, { 'retry-after': '2' }) : ok());
    const n = make();
    n.send(1, DISCORD, N);
    await vi.runAllTimersAsync();
    expect(times()).toEqual([0, 1_500]);
  });

  it('retries a 5xx 3 times with backoff, then records the failure', async () => {
    respond = () => status(502);
    const n = make();
    n.send(1, CHAT, N);
    await vi.runAllTimersAsync();
    const [a, b, c] = RETRY_DELAYS_MS;
    expect(times()).toEqual([0, a, a + b, a + b + c]);
    expect(n.lastError(1, 'telegram')).toBe('Telegram is having problems (HTTP 502)');
  });

  it('retries network failures and succeeds when the service is back', async () => {
    respond = (_c, i) => {
      if (i < 2) throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
      return ok();
    };
    const n = make();
    n.send(1, DISCORD, N);
    await vi.runAllTimersAsync();
    expect(calls).toHaveLength(3);
    expect(n.lastError(1, 'discord')).toBeNull();
  });

  it('drops a refused message at once and keeps the error per user and channel until a success', async () => {
    respond = (c) => (c.body.chat_id === '42' ? status(403, { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }) : ok());
    const n = make();
    n.send(1, CHAT, N);
    n.send(2, { channel: 'telegram', chatId: '43' }, N);
    await vi.runAllTimersAsync();
    expect(calls).toHaveLength(2);
    expect(n.lastError(1, 'telegram')).toBe('the bot was blocked: open the bot in Telegram and press Start (or Restart)');
    expect(n.lastError(1, 'discord')).toBeNull();
    expect(n.lastError(2, 'telegram')).toBeNull();

    respond = () => ok();
    n.send(1, CHAT, N);
    await vi.runAllTimersAsync();
    expect(n.lastError(1, 'telegram')).toBeNull();

    respond = () => status(404, { message: 'Unknown Webhook' });
    n.send(1, DISCORD, N);
    await vi.runAllTimersAsync();
    expect(n.lastError(1, 'discord')).toBe('the Discord webhook no longer exists: add a new one');
    n.clearError(1, 'discord');
    expect(n.lastError(1, 'discord')).toBeNull();
  });

  it('never puts the bot token or a webhook URL in errors or logs', async () => {
    const logged: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void logged.push(a.join(' ')));
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void logged.push(a.join(' ')));
    respond = (c) => {
      if (c.url === WEBHOOK) return status(400, { message: `bad webhook ${WEBHOOK}` });
      throw new Error(`connect failed for https://api.telegram.org/bot${TOKEN}/sendMessage`);
    };
    const n = make();
    n.send(1, DISCORD, N);
    n.send(1, CHAT, N);
    await vi.runAllTimersAsync();
    const errors = [n.lastError(1, 'discord'), n.lastError(1, 'telegram')];
    expect(errors[0]).toContain('Discord refused the message (HTTP 400');
    expect(errors[1]).toContain('could not reach Telegram');
    const text = [...errors, ...logged].join('\n');
    expect(logged.length).toBeGreaterThan(0);
    expect(text).not.toContain(WEBHOOK_TOKEN);
    expect(text).not.toContain(TOKEN.split(':')[1]);
  });

  it('bounds each queue at 50, dropping the oldest', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    respond = async () => {
      await gate;
      return ok();
    };
    const n = make();
    for (let i = 0; i < MAX_QUEUE_PER_DESTINATION + 11; i++) n.send(1, DISCORD, { ...N, title: `m${i}` });
    await vi.advanceTimersByTimeAsync(0);
    // one is in flight, 50 wait
    expect(n.queued).toBe(MAX_QUEUE_PER_DESTINATION);
    release();
    await vi.runAllTimersAsync();
    const titles = calls.map((c) => (c.body.embeds as Array<{ title: string }>)[0].title);
    expect(titles).toHaveLength(MAX_QUEUE_PER_DESTINATION + 1);
    expect(titles.slice(0, 2)).toEqual(['m0', 'm11']);
    expect(titles.at(-1)).toBe(`m${MAX_QUEUE_PER_DESTINATION + 10}`);
  });

  it(`bounds all queues together at ${MAX_QUEUE_TOTAL}`, async () => {
    respond = () => new Promise<Response>(() => undefined);
    const n = make();
    const lanes = Math.ceil(MAX_QUEUE_TOTAL / MAX_QUEUE_PER_DESTINATION) + 1;
    for (let l = 0; l < lanes; l++) {
      for (let i = 0; i <= MAX_QUEUE_PER_DESTINATION; i++) n.send(1, { channel: 'discord', webhookUrl: `${WEBHOOK}${l}` }, N);
    }
    expect(n.queued).toBe(MAX_QUEUE_TOTAL);
    expect(await n.test(9, { channel: 'discord', webhookUrl: `${WEBHOOK}x` })).toEqual({
      ok: false,
      error: 'too many notifications are queued on the server; try again in a minute',
    });
  });

  it('sends a test message through the same queue and reports the result', async () => {
    const n = make();
    const result = n.test(1, CHAT);
    await vi.runAllTimersAsync();
    expect(await result).toEqual({ ok: true });
    expect(calls[0].body.text).toContain('Subnet Viewer test');
    expect(calls[0].body.text).toContain('href="https://viewer.example/"');
  });

  it('answers a test at once on a 5xx or a long 429 instead of retrying', async () => {
    respond = () => status(500);
    const n = make();
    const failed = n.test(1, CHAT);
    await vi.runAllTimersAsync();
    expect(await failed).toEqual({ ok: false, error: 'Telegram is having problems (HTTP 500)' });
    expect(calls).toHaveLength(1);

    respond = () => status(429, { retry_after: 30 });
    const limited = n.test(1, DISCORD);
    await vi.runAllTimersAsync();
    expect(await limited).toEqual({ ok: false, error: 'rate limited by Discord; try again in 30 s' });
    expect(n.lastError(1, 'discord')).toBe('rate limited by Discord; try again in 30 s');
  });

  it('flushes the queues on shutdown, giving up after the timeout', async () => {
    const n = make();
    await n.flush(1_000);
    for (let i = 0; i < 3; i++) n.send(1, CHAT, N);
    const drained = n.flush(5_000);
    await vi.advanceTimersByTimeAsync(3_000);
    await drained;
    expect(calls).toHaveLength(3);

    respond = () => new Promise<Response>(() => undefined);
    n.send(1, DISCORD, N);
    let done = false;
    void n.flush(5_000).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });
});
