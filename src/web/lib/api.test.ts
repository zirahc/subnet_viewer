import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, parseRetryAfter } from './api';

describe('Retry-After', () => {
  const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);

  it('reads delta-seconds and HTTP dates', () => {
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter('120')).toBe(120);
    expect(parseRetryAfter(' 0 ')).toBe(0);
    expect(parseRetryAfter(new Date(NOW + 90_500).toUTCString(), NOW)).toBe(90);
    expect(parseRetryAfter(new Date(NOW - 5_000).toUTCString(), NOW)).toBe(0);
    expect(parseRetryAfter('soon')).toBeNull();
    expect(parseRetryAfter('-5')).toBeNull();
  });
});

describe('request errors', () => {
  afterEach(() => vi.unstubAllGlobals());

  const respond = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })),
    );
  };

  it('carries the wait of a 429', async () => {
    respond(429, { error: 'too many attempts' }, { 'Retry-After': '300' });
    const e = await api.signIn({ username: 'a', password: 'b' }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status: 429, message: 'too many attempts', retryAfterSec: 300 });
  });

  it('has no wait on other errors', async () => {
    respond(400, { error: 'username is taken' }, { 'Retry-After': '300' });
    await expect(api.signUp({ username: 'a', password: 'b' })).rejects.toMatchObject({ status: 400, message: 'username is taken', retryAfterSec: null });
  });

  it('sends the account routes with the right methods and bodies', async () => {
    const fetchMock = vi.fn(async () => new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    await api.deleteAccount('pw');
    await api.putChannels({ discordWebhookUrl: null });
    await api.telegramLink();
    const sent = fetchMock.mock.calls.map((c) => {
      const [url, init] = c as unknown as [string, RequestInit];
      return [init.method, url, init.body ?? null, init.credentials];
    });
    expect(sent).toEqual([
      ['DELETE', '/api/account', '{"password":"pw"}', 'same-origin'],
      ['PUT', '/api/account/channels', '{"discordWebhookUrl":null}', 'same-origin'],
      ['POST', '/api/account/telegram/link', null, 'same-origin'],
    ]);
  });
});
