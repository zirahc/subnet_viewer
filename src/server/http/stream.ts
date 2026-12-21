import type { NetworkInfo, ServerStatus, StreamMessage } from '../../shared/types.js';
import type { Bus } from '../bus.js';
import type { SseHub } from './sse.js';

/** First message of every stream connection. */
export function helloMessage(status: ServerStatus, network: NetworkInfo | null): StreamMessage {
  return { type: 'hello', status, network, serverTime: Date.now() };
}

/**
 * Forwards bus events to every SSE client as StreamMessages: 'block' on best and
 * finalized heads, then ticks, snapshot notices, transactions (fast and final),
 * alerts, config changes and status. Returns a function that stops forwarding.
 */
export function wireStream(bus: Pick<Bus, 'on'>, hub: Pick<SseHub, 'broadcast'>, chainStatus: () => ServerStatus['chain']): () => void {
  const send = (msg: StreamMessage): void => hub.broadcast(msg);
  const offs = [
    bus.on('head', (h) => send({ type: 'block', best: h.number, finalized: chainStatus().finalizedBlock, ts: Date.now() })),
    bus.on('finalized', (f) => send({ type: 'block', best: Math.max(chainStatus().bestBlock ?? f.number, f.number), finalized: f.number, ts: Date.now() })),
    bus.on('ticks', (t) => send({ type: 'ticks', block: t.block, ts: t.ts, taoUsd: t.taoUsd, ticks: [...t.prices] })),
    bus.on('snapshot', (s) => send({ type: 'snapshot', block: s.snapshot.block, ts: s.snapshot.ts, network: s.network })),
    bus.on('txs', (e) => send({ type: 'txs', block: e.block, final: e.final, txs: e.txs })),
    bus.on('alert', (alert) => send({ type: 'alert', alert })),
    bus.on('config', (config) => send({ type: 'config', config })),
    bus.on('status', (status) => send({ type: 'status', status })),
  ];
  return () => {
    for (const off of offs) off();
  };
}
