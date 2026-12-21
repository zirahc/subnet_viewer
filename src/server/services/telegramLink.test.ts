import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FetchLike } from './notifier.js';
import { CONFLICT_PAUSE_MS, EXPIRED_TEXT, HELP_TEXT, LINK_TTL_MS, LinkError, TelegramLinker, startCode } from './telegramLink.js';

const TOKEN = '123456789:AAEhBOweik6ad9r_QXMENQjcrGbqCr4K-1x';
const T0 = 1_800_000_000_000;

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

interface Call {
  method: string;
  body: Record<string, unknown>;
}

/** The Bot API: getMe, getUpdates (long-polls until updates are pushed) and sendMessage. */
class FakeTelegram {
  readonly calls: Call[] = [];
  readonly updates: unknown[] = [];
  me: () => Response = () => json({ ok: true, result: { id: 1, is_bot: true, username: 'SubnetViewerBot' } });
  /** Overrides getUpdates (e.g. a 409 or a network failure). */
  getUpdates: (() => Response) | null = null;
  #wake: (() => void) | null = null;
  #nextId = 100;

  readonly fetch: FetchLike = async (url, init) => {
    expect(url.startsWith(`https://api.telegram.org/bot${TOKEN}/`)).toBe(true);
    const method = url.slice(url.lastIndexOf('/') + 1);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    this.calls.push({ method, body });
    if (method === 'getMe') return this.me();
    if (method === 'sendMessage') return json({ ok: true, result: { message_id: 1 } });
    if (this.getUpdates) return this.getUpdates();
    if (Number(body.timeout) > 0 && this.updates.length === 0) {
      await new Promise<void>((resolve, reject) => {
        this.#wake = resolve;
        init.signal?.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')), { once: true });
      });
    }
    return json({ ok: true, result: this.updates.splice(0) });
  };

  /** A private-chat message from `chatId`, `ageMs` old. */
  say(chatId: number, text: string, now: number, ageMs = 0): void {
    this.updates.push({ update_id: this.#nextId++, message: { message_id: 1, date: Math.floor((now - ageMs) / 1_000), chat: { id: chatId, type: 'private' }, text } });
    this.#wake?.();
    this.#wake = null;
  }

  replies(): Array<[unknown, unknown]> {
    return this.calls.filter((c) => c.method === 'sendMessage').map((c) => [c.body.chat_id, c.body.text]);
  }

  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }
}

describe('startCode', () => {
  it('reads the code of a /start command', () => {
    expect(startCode('/start abc_DEF-123')).toBe('abc_DEF-123');
    expect(startCode('  /start@SubnetViewerBot  abc  ')).toBe('abc');
    expect(startCode('/start')).toBe('');
    expect(startCode('/start a b')).toBeNull();
    expect(startCode('hello')).toBeNull();
    expect(startCode('/stop abc')).toBeNull();
  });
});

describe('TelegramLinker', () => {
  const linkers: TelegramLinker[] = [];
  afterEach(() => {
    for (const l of linkers.splice(0)) l.stop();
    vi.restoreAllMocks();
  });

  function setup(token: string | null = TOKEN) {
    const tg = new FakeTelegram();
    const clock = { now: T0 };
    const linked: Array<[number, string]> = [];
    const usernames = new Map([
      [1, 'alice'],
      [2, 'bob'],
    ]);
    const linker = new TelegramLinker({
      token,
      link: (userId, chatId) => {
        linked.push([userId, chatId]);
        return usernames.get(userId) ?? null;
      },
      fetch: tg.fetch,
      now: () => clock.now,
      sleep: () => new Promise((resolve) => setImmediate(resolve)),
    });
    linkers.push(linker);
    return { tg, clock, linked, linker };
  }

  const codeOf = (url: string): string => new URL(url).searchParams.get('start') ?? '';

  it('is unavailable without a bot token', async () => {
    const { linker, tg } = setup(null);
    linker.start();
    expect(linker.available).toBe(false);
    expect(linker.linkSupported).toBe(false);
    await expect(linker.createLink(1)).rejects.toMatchObject({ code: 'no_bot', message: 'Telegram is not set up on this server' });
    expect(tg.calls).toEqual([]);
  });

  it('looks up the bot username once', async () => {
    const { linker, tg } = setup();
    linker.start();
    await vi.waitFor(() => expect(linker.botUsername).toBe('SubnetViewerBot'));
    await linker.createLink(1);
    expect(tg.count('getMe')).toBe(1);
  });

  it('links the chat that opens the link and confirms in the chat', async () => {
    const { linker, tg, clock, linked } = setup();
    const link = await linker.createLink(1);
    const code = codeOf(link.url);
    expect(link.url).toMatch(/^https:\/\/t\.me\/SubnetViewerBot\?start=[A-Za-z0-9_-]{22}$/);
    expect(link.expiresAt).toBe(T0 + LINK_TTL_MS);
    expect(linker.isPending(1)).toBe(true);
    // the first getUpdates answers at once and skips the backlog
    expect(tg.calls.find((c) => c.method === 'getUpdates')?.body).toEqual({ timeout: 0, offset: -1 });

    tg.say(555, `/start ${code}`, clock.now);
    await vi.waitFor(() => expect(tg.replies()).toHaveLength(1));
    expect(linked).toEqual([[1, '555']]);
    expect(tg.replies()).toEqual([['555', 'Connected to Subnet Viewer as alice. Alerts will arrive here.']]);
    expect(linker.isPending(1)).toBe(false);
    const polls = tg.calls.filter((c) => c.method === 'getUpdates').map((c) => c.body);
    expect(polls.slice(1).every((b) => b.timeout === 25)).toBe(true);

    // the code works once
    await linker.createLink(2);
    tg.say(556, `/start ${code}`, clock.now);
    await vi.waitFor(() => expect(tg.replies()).toHaveLength(2));
    expect(tg.replies()[1]).toEqual(['556', EXPIRED_TEXT]);
    expect(linked).toHaveLength(1);
    // later polls confirm what was read
    expect(tg.calls.filter((c) => c.method === 'getUpdates').at(-1)?.body.offset).toBe(102);
  });

  it('keeps one code per user and answers stale, unknown and bare /start commands', async () => {
    const { linker, tg, clock, linked } = setup();
    const first = codeOf((await linker.createLink(1)).url);
    const second = codeOf((await linker.createLink(1)).url);
    expect(second).not.toBe(first);

    tg.say(10, `/start ${first}`, clock.now);
    tg.say(11, '/start', clock.now);
    tg.say(12, 'hello bot', clock.now);
    // old messages (e.g. read again after a restart) get no answer
    tg.say(13, '/start whatever', clock.now, LINK_TTL_MS + 1_000);
    await vi.waitFor(() => expect(tg.replies()).toHaveLength(2));
    expect(tg.replies()).toEqual([
      ['10', EXPIRED_TEXT],
      ['11', HELP_TEXT],
    ]);
    expect(linked).toEqual([]);
    expect(linker.isPending(1)).toBe(true);

    tg.say(14, `/start ${second}`, clock.now);
    await vi.waitFor(() => expect(linked).toEqual([[1, '14']]));
  });

  it('expires codes after 10 minutes and forgets cancelled ones', async () => {
    const { linker, tg, clock, linked } = setup();
    const old = codeOf((await linker.createLink(1)).url);
    clock.now += LINK_TTL_MS;
    expect(linker.isPending(1)).toBe(false);
    const cancelled = codeOf((await linker.createLink(2)).url);
    linker.cancel(2);
    expect(linker.isPending(2)).toBe(false);
    const third = codeOf((await linker.createLink(2)).url);

    tg.say(20, `/start ${old}`, clock.now);
    tg.say(21, `/start ${cancelled}`, clock.now);
    tg.say(22, `/start ${third}`, clock.now);
    await vi.waitFor(() => expect(tg.replies()).toHaveLength(3));
    expect(tg.replies()).toEqual([
      ['20', EXPIRED_TEXT],
      ['21', EXPIRED_TEXT],
      ['22', 'Connected to Subnet Viewer as bob. Alerts will arrive here.'],
    ]);
    expect(linked).toEqual([[2, '22']]);
  });

  it('turns deep links off for 10 minutes when another program reads the bot (409)', async () => {
    const { linker, tg, clock } = setup();
    tg.getUpdates = () => json({ ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' }, 409);
    const error = await linker.createLink(1).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LinkError);
    expect(error).toMatchObject({ code: 'unsupported', message: 'linking with a Telegram link is not available on this server right now; enter your chat id instead' });
    expect(linker.linkSupported).toBe(false);
    expect(linker.isPending(1)).toBe(false);
    // no more getUpdates while it is off
    const polls = tg.count('getUpdates');
    await expect(linker.createLink(1)).rejects.toMatchObject({ code: 'unsupported' });
    expect(tg.count('getUpdates')).toBe(polls);

    clock.now += CONFLICT_PAUSE_MS;
    expect(linker.linkSupported).toBe(true);
    tg.getUpdates = null;
    await expect(linker.createLink(1)).resolves.toMatchObject({ expiresAt: clock.now + LINK_TTL_MS });
  });

  it('reports Telegram as unreachable when getMe or getUpdates fails, without the token in logs', async () => {
    const logged: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void logged.push(a.join(' ')));
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void logged.push(a.join(' ')));
    const { linker, tg } = setup();
    tg.me = () => {
      throw new Error(`connect ECONNREFUSED https://api.telegram.org/bot${TOKEN}/getMe`);
    };
    await expect(linker.createLink(1)).rejects.toMatchObject({ code: 'unreachable', message: 'cannot reach Telegram right now; try again in a minute' });
    expect(linker.botUsername).toBeNull();

    tg.me = () => json({ ok: true, result: { username: 'SubnetViewerBot' } });
    tg.getUpdates = () => {
      throw new Error(`socket hang up at https://api.telegram.org/bot${TOKEN}/getUpdates`);
    };
    await expect(linker.createLink(1)).rejects.toMatchObject({ code: 'unreachable' });
    expect(linker.isPending(1)).toBe(false);
    expect(linker.botUsername).toBe('SubnetViewerBot');

    expect(logged.join('\n')).toContain('<redacted>');
    expect(logged.join('\n')).not.toContain(TOKEN.split(':')[1]);
  });

  it('stops polling on stop()', async () => {
    const { linker, tg } = setup();
    await linker.createLink(1);
    await vi.waitFor(() => expect(tg.count('getUpdates')).toBe(2));
    linker.stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(tg.count('getUpdates')).toBe(2);
  });
});
