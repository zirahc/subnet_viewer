import { EventEmitter } from 'node:events';
import type { AlertRecord, AppConfig, NetworkInfo, ServerStatus, TxRecord } from '../shared/types.js';
import type { MarketSnapshot } from './chain/snapshot.js';
import type { ChainNotice } from './chain/parseBlock.js';

/**
 * In-process event bus between services. Producers:
 * - chain client: 'head' (best), 'finalized'
 * - indexer: 'txs' (fast and final), 'history' (older blocks filled in)
 * - market: 'ticks', 'snapshot'
 * - alerts: 'alert' (one per user the alert is for)
 * - config store: 'config' (a user saved their config)
 * The HTTP layer forwards the relevant ones to browsers over SSE ('alert' and
 * 'config' only to the user's own connections).
 */
export interface BusEvents {
  head: [{ number: number; hash: string }];
  finalized: [{ number: number; hash: string }];
  txs: [{ block: number; final: boolean; txs: TxRecord[] }];
  /**
   * Rows of older blocks the history fill indexed (indexer): stored like final rows,
   * but neither sent to browsers nor turned into alerts; the market recounts its candles.
   */
  history: [{ txs: TxRecord[] }];
  /** Network-level chain events of a finalized block (registrations, dissolutions, owner changes); ts is the block time. */
  notices: [{ block: number; ts: number; notices: ChainNotice[] }];
  ticks: [{ block: number; ts: number; taoUsd: number | null; prices: Map<number, number> }];
  snapshot: [{ snapshot: MarketSnapshot; network: NetworkInfo }];
  /** live=false: recorded while catching up (old trades, backfilled blocks): list it, do not toast it. */
  alert: [{ userId: number; alert: AlertRecord; live: boolean }];
  config: [{ userId: number; config: AppConfig }];
  status: [ServerStatus];
}

type Listener<K extends keyof BusEvents> = (...args: BusEvents[K]) => void;

export class Bus {
  private ee = new EventEmitter();

  constructor() {
    this.ee.setMaxListeners(50);
  }

  on<K extends keyof BusEvents>(event: K, fn: Listener<K>): () => void {
    this.ee.on(event, fn as (...a: unknown[]) => void);
    return () => this.ee.off(event, fn as (...a: unknown[]) => void);
  }

  /** Listeners run synchronously; one that throws is logged by the caller's try/catch, never crashes the emitter loop. */
  emit<K extends keyof BusEvents>(event: K, ...args: BusEvents[K]): void {
    for (const fn of this.ee.listeners(event)) {
      try {
        (fn as (...a: unknown[]) => void)(...args);
      } catch (e) {
        console.error(`bus listener for '${String(event)}' threw`, e);
      }
    }
  }
}
