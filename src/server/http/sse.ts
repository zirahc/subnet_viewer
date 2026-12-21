import type { Request, Response } from 'express';
import { createLogger } from '../log.js';

const log = createLogger('sse');

/** Drop a client whose socket buffer grows past this (slow consumer, e.g. a sleeping phone). */
const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
/** Render's guidance for SSE behind its load balancer: a comment line about every 15 s. */
const HEARTBEAT_MS = 15_000;
/** Told to a client refused by the connection caps. */
const RETRY_AFTER_S = 30;

export interface SseLimits {
  /** Open streams per client IP. */
  perIp: number;
  total: number;
}

export const SSE_LIMITS: SseLimits = { perIp: 10, total: 500 };

type Message = { type: string } & Record<string, unknown>;

interface Client {
  id: number;
  res: Response;
  ip: string;
  /** The signed-in user the stream was opened by; null for a guest. */
  userId: number | null;
  /** Hash of the session the stream was opened with (closed when the session ends). */
  tokenHash: string | null;
}

/**
 * Server-Sent Events hub. Market messages go to every client; alerts and config
 * changes only to the streams of their user (sendToUser). A stream is bound to the
 * session it was opened with: signing out, a password change and account deletion
 * close it, and the browser reconnects as whoever it is now. Messages are
 * `event: <type>` + JSON `data`. A comment heartbeat keeps proxies (Render,
 * Cloudflare) from closing idle streams. At most 10 streams per IP and 500 in
 * total; more get 429.
 */
export class SseHub {
  readonly #clients = new Set<Client>();
  readonly #perIp = new Map<string, number>();
  readonly #onConnect: () => Message[];
  readonly #limits: SseLimits;
  readonly #timer: NodeJS.Timeout;
  #nextId = 1;

  /** `onConnect` gives the messages a new client receives first (e.g. a hello snapshot). */
  constructor(onConnect: () => Message[], limits: SseLimits = SSE_LIMITS) {
    this.#onConnect = onConnect;
    this.#limits = limits;
    this.#timer = setInterval(() => this.#writeAll(': ping\n\n'), HEARTBEAT_MS);
    this.#timer.unref();
  }

  get size(): number {
    return this.#clients.size;
  }

  handler = (req: Request, res: Response): void => {
    const ip = req.ip ?? req.socket.remoteAddress ?? '';
    if (this.#clients.size >= this.#limits.total || (this.#perIp.get(ip) ?? 0) >= this.#limits.perIp) {
      res.status(429).set('Retry-After', String(RETRY_AFTER_S)).json({ error: 'too many live connections; close some tabs and try again' });
      return;
    }
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    req.socket.setNoDelay(true);
    req.socket.setKeepAlive(true);

    const client: Client = { id: this.#nextId++, res, ip, userId: req.user?.id ?? null, tokenHash: req.sessionHash ?? null };
    this.#add(client);
    res.write('retry: 3000\n\n');
    for (const msg of this.#onConnect()) this.#write(client, this.#encode(msg));
    log.debug(`client ${client.id} connected (${this.#clients.size} total)`);

    const close = (): void => {
      if (this.#remove(client)) log.debug(`client ${client.id} disconnected (${this.#clients.size} total)`);
    };
    req.on('close', close);
    res.on('error', close);
  };

  /** Sends to every client. */
  broadcast(msg: Message): void {
    if (this.#clients.size === 0) return;
    this.#writeAll(this.#encode(msg));
  }

  /** Sends to the streams of one signed-in user (all their tabs and devices). */
  sendToUser(userId: number, msg: Message): void {
    let chunk: string | null = null;
    for (const c of this.#clients) {
      if (c.userId !== userId) continue;
      chunk ??= this.#encode(msg);
      this.#write(c, chunk);
    }
  }

  /** Ends the streams opened with a session (signed out, or ended by a password change). */
  closeSession(tokenHash: string): void {
    for (const c of this.#clients) if (c.tokenHash === tokenHash) this.#end(c);
  }

  /** Ends every stream of a user (account deleted). */
  closeUser(userId: number): void {
    for (const c of this.#clients) if (c.userId === userId) this.#end(c);
  }

  close(): void {
    clearInterval(this.#timer);
    for (const c of this.#clients) c.res.end();
    this.#clients.clear();
    this.#perIp.clear();
  }

  #add(c: Client): void {
    this.#clients.add(c);
    this.#perIp.set(c.ip, (this.#perIp.get(c.ip) ?? 0) + 1);
  }

  /** True when `c` was still connected. */
  #remove(c: Client): boolean {
    if (!this.#clients.delete(c)) return false;
    const n = (this.#perIp.get(c.ip) ?? 1) - 1;
    if (n > 0) this.#perIp.set(c.ip, n);
    else this.#perIp.delete(c.ip);
    return true;
  }

  #end(c: Client): void {
    this.#remove(c);
    c.res.end();
  }

  #encode(msg: { type: string }): string {
    return `event: ${msg.type}\ndata: ${JSON.stringify(msg)}\n\n`;
  }

  #writeAll(chunk: string): void {
    for (const c of this.#clients) this.#write(c, chunk);
  }

  #write(c: Client, chunk: string): void {
    if (c.res.writableEnded || c.res.destroyed) {
      this.#remove(c);
      return;
    }
    if (c.res.writableLength > MAX_BUFFERED_BYTES) {
      log.warn(`client ${c.id} too slow, disconnecting`);
      this.#remove(c);
      c.res.destroy();
      return;
    }
    c.res.write(chunk);
  }
}
