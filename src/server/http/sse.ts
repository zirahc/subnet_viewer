import type { Request, Response } from 'express';
import { createLogger } from '../log.js';

const log = createLogger('sse');

/** Drop a client whose socket buffer grows past this (slow consumer, e.g. a sleeping phone). */
const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
/** Render's guidance for SSE behind its load balancer: a comment line about every 15 s. */
const HEARTBEAT_MS = 15_000;

interface Client {
  id: number;
  res: Response;
}

/**
 * Server-Sent Events hub. Every connected browser receives every broadcast;
 * clients filter what they show. Messages are `event: <type>` + JSON `data`.
 * A comment heartbeat keeps proxies (Render, Cloudflare) from closing idle streams.
 */
export class SseHub {
  private clients = new Set<Client>();
  private nextId = 1;
  private timer: NodeJS.Timeout;

  /** Called for each new client; return messages to send first (e.g. a hello snapshot). */
  constructor(private readonly onConnect: () => Array<{ type: string } & Record<string, unknown>>) {
    this.timer = setInterval(() => this.writeAll(': ping\n\n'), HEARTBEAT_MS);
    this.timer.unref();
  }

  get size(): number {
    return this.clients.size;
  }

  handler = (req: Request, res: Response): void => {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    req.socket.setNoDelay(true);
    req.socket.setKeepAlive(true);

    const client: Client = { id: this.nextId++, res };
    this.clients.add(client);
    res.write('retry: 3000\n\n');
    for (const msg of this.onConnect()) this.write(client, this.encode(msg));
    log.debug(`client ${client.id} connected (${this.clients.size} total)`);

    const close = () => {
      if (this.clients.delete(client)) log.debug(`client ${client.id} disconnected (${this.clients.size} total)`);
    };
    req.on('close', close);
    res.on('error', close);
  };

  broadcast(msg: { type: string } & Record<string, unknown>): void {
    if (this.clients.size === 0) return;
    this.writeAll(this.encode(msg));
  }

  close(): void {
    clearInterval(this.timer);
    for (const c of this.clients) c.res.end();
    this.clients.clear();
  }

  private encode(msg: { type: string }): string {
    return `event: ${msg.type}\ndata: ${JSON.stringify(msg)}\n\n`;
  }

  private writeAll(chunk: string): void {
    for (const c of this.clients) this.write(c, chunk);
  }

  private write(c: Client, chunk: string): void {
    if (c.res.writableEnded || c.res.destroyed) {
      this.clients.delete(c);
      return;
    }
    if (c.res.writableLength > MAX_BUFFERED_BYTES) {
      log.warn(`client ${c.id} too slow, disconnecting`);
      this.clients.delete(c);
      c.res.destroy();
      return;
    }
    c.res.write(chunk);
  }
}
