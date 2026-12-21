import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AlertRecord, AppConfig } from '../../shared/types.js';
import { Bus } from '../bus.js';
import { SseHub } from './sse.js';
import { wireStream } from './stream.js';

describe('wireStream', () => {
  it("sends alerts and config changes only to their user's streams", () => {
    const bus = new Bus();
    const hub = { broadcast: vi.fn(), sendToUser: vi.fn() };
    const off = wireStream(bus, hub, () => ({ connected: true, bestBlock: 10, finalizedBlock: 8 }) as never);
    const alert = { id: 1 } as AlertRecord;
    const config = { version: 1 } as AppConfig;
    bus.emit('alert', { userId: 7, alert, live: false });
    bus.emit('config', { userId: 7, config });
    bus.emit('txs', { block: 5, final: true, txs: [] });
    expect(hub.sendToUser.mock.calls).toEqual([
      [7, { type: 'alert', alert, live: false }],
      [7, { type: 'config', config }],
    ]);
    expect(hub.broadcast.mock.calls).toEqual([[{ type: 'txs', block: 5, final: true, txs: [] }]]);
    off();
    bus.emit('alert', { userId: 7, alert, live: true });
    expect(hub.sendToUser).toHaveBeenCalledTimes(2);
  });
});

describe('SseHub', () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });

  /** The hub behind express on a random port; `user` is the req.user of every request. */
  async function serve(hub: SseHub, user: { id: number; session: string } | null = null): Promise<string> {
    const app = express();
    app.use((req, _res, next) => {
      if (user) {
        req.user = { id: user.id, username: `u${user.id}`, createdAt: 0 };
        req.sessionHash = user.session;
      }
      next();
    });
    app.get('/stream', hub.handler);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closers.push(async () => {
      hub.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/stream`;
  }

  it('refuses streams over the per-IP and total caps with 429', async () => {
    const hub = new SseHub(() => [], { perIp: 2, total: 3 });
    const url = await serve(hub);
    const a = await fetch(url);
    const b = await fetch(url);
    expect([a.status, b.status]).toEqual([200, 200]);
    const c = await fetch(url);
    expect(c.status).toBe(429);
    expect(c.headers.get('retry-after')).toBe('30');
    expect(await c.json()).toEqual({ error: 'too many live connections; close some tabs and try again' });
    expect(hub.size).toBe(2);
    // a closed stream frees its slot
    await a.body?.cancel();
    await vi.waitFor(() => expect(hub.size).toBe(1));
    const d = await fetch(url);
    expect(d.status).toBe(200);
    await b.body?.cancel();
    await d.body?.cancel();
  });

  it('closes the streams of a session or a user', async () => {
    const hub = new SseHub(() => [{ type: 'hello' }]);
    const url = await serve(hub, { id: 5, session: 'hash-a' });
    const one = await fetch(url);
    const two = await fetch(url);
    await vi.waitFor(() => expect(hub.size).toBe(2));
    hub.closeSession('other');
    expect(hub.size).toBe(2);
    hub.closeSession('hash-a');
    expect(hub.size).toBe(0);
    expect(await one.text()).toContain('event: hello');
    expect(await two.text()).toContain('event: hello');

    const three = await fetch(url);
    await vi.waitFor(() => expect(hub.size).toBe(1));
    hub.closeUser(6);
    expect(hub.size).toBe(1);
    hub.closeUser(5);
    expect(hub.size).toBe(0);
    await three.text();
  });
});
