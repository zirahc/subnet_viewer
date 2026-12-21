import type { NetworkInfo, ServerStatus, StreamMessage } from '../../shared/types.js';
import type { Bus } from '../bus.js';
import type { SseHub } from './sse.js';

/** First message of every stream connection. */
export function helloMessage(status: ServerStatus, network: NetworkInfo | null): StreamMessage {
  return { type: 'hello', status, network, serverTime: Date.now() };
}

/**
 * Forwards bus events as StreamMessages: 'block' on best and finalized heads, then
 * ticks, snapshot notices, transactions (fast and final) and status to every SSE
 * client; alerts and config changes only to their user's own streams. Returns a
 * function that stops forwarding.
 */
export function wireStream(bus: Pick<Bus, 'on'>, hub: Pick<SseHub, 'broadcast' | 'sendToUser'>, chainStatus: () => ServerStatus['chain']): () => void {
  const send = (msg: StreamMessage): void => hub.broadcast(msg);
  const sendTo = (userId: number, msg: StreamMessage): void => hub.sendToUser(userId, msg);
  const offs = [
    bus.on('head', (h) => send({ type: 'block', best: h.number, finalized: chainStatus().finalizedBlock, ts: Date.now() })),
    bus.on('finalized', (f) => send({ type: 'block', best: Math.max(chainStatus().bestBlock ?? f.number, f.number), finalized: f.number, ts: Date.now() })),
    bus.on('ticks', (t) => send({ type: 'ticks', block: t.block, ts: t.ts, taoUsd: t.taoUsd, ticks: [...t.prices] })),
    bus.on('snapshot', (s) => send({ type: 'snapshot', block: s.snapshot.block, ts: s.snapshot.ts, network: s.network })),
    bus.on('txs', (e) => send({ type: 'txs', block: e.block, final: e.final, txs: e.txs })),
    bus.on('alert', (e) => sendTo(e.userId, { type: 'alert', alert: e.alert, live: e.live })),
    bus.on('config', (e) => sendTo(e.userId, { type: 'config', config: e.config })),
    bus.on('status', (status) => send({ type: 'status', status })),
  ];
  return () => {
    for (const off of offs) off();
  };
}
