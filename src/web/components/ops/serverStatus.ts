/** Health of each part of the server, judged from its status report. Pure. */
import type { ServerStatus } from '../../../shared/types';
import { fmtDuration, fmtNum, fmtPct } from '../../lib/format';
import type { ConnState } from '../../lib/store';

export type Health = 'good' | 'warning' | 'critical';

export interface Check {
  health: Health;
  text: string;
}

/** Finalized blocks the indexer may trail and still count as in sync (about a minute). */
export const LAG_OK_BLOCKS = 5;
/** Beyond this the indexer is far behind (about ten minutes). */
export const LAG_BAD_BLOCKS = 50;
/** Market snapshots are taken about once a minute. */
export const SNAPSHOT_OK_MS = 3 * 60_000;
export const SNAPSHOT_BAD_MS = 10 * 60_000;

export function streamCheck(conn: ConnState): Check {
  if (conn === 'live') return { health: 'good', text: 'Live' };
  if (conn === 'offline') return { health: 'critical', text: 'Offline' };
  return { health: 'warning', text: conn === 'connecting' ? 'Connecting' : 'Reconnecting' };
}

export function chainCheck(chain: ServerStatus['chain']): Check {
  return chain.connected ? { health: 'good', text: 'Connected' } : { health: 'critical', text: 'Disconnected' };
}

export function indexerCheck(ix: ServerStatus['indexer']): Check {
  if (ix.lastBlock === null) return { health: 'warning', text: 'Starting' };
  if (ix.backfilling) return { health: 'warning', text: `Catching up, ${fmtNum(ix.backfillRemaining)} blocks left` };
  if (ix.lagBlocks === null) return { health: 'warning', text: 'Waiting for the chain' };
  if (ix.lagBlocks <= LAG_OK_BLOCKS) return { health: 'good', text: 'In sync' };
  return { health: ix.lagBlocks <= LAG_BAD_BLOCKS ? 'warning' : 'critical', text: `${fmtNum(ix.lagBlocks)} blocks behind` };
}

/** `now` is in server time (chain-corrected), like `lastSnapshotAt`. */
export function snapshotCheck(market: ServerStatus['market'], now: number): Check {
  if (market.lastSnapshotAt === null) return { health: 'warning', text: 'No snapshot yet' };
  const age = Math.max(0, now - market.lastSnapshotAt);
  if (age <= SNAPSHOT_OK_MS) return { health: 'good', text: 'Up to date' };
  return { health: age <= SNAPSHOT_BAD_MS ? 'warning' : 'critical', text: `${fmtDuration(age)} old` };
}

export function historyCheck(market: ServerStatus['market']): Check {
  if (market.historyReady) return { health: 'good', text: 'Ready' };
  return { health: 'warning', text: `Loading, ${fmtPct(market.historyProgress, { decimals: 0 })}` };
}

export function accessCheck(auth: boolean): Check {
  return auth ? { health: 'good', text: 'Password required' } : { health: 'warning', text: 'Open to anyone with the link' };
}

const RANK: Record<Health, number> = { good: 0, warning: 1, critical: 2 };

export function worstHealth(checks: readonly Check[]): Health {
  return checks.reduce<Health>((worst, c) => (RANK[c.health] > RANK[worst] ? c.health : worst), 'good');
}

export interface StatusChecks {
  stream: Check;
  chain: Check;
  indexer: Check;
  snapshot: Check;
  history: Check;
  access: Check;
}

export function statusChecks(status: ServerStatus, conn: ConnState, now: number): StatusChecks {
  return {
    stream: streamCheck(conn),
    chain: chainCheck(status.chain),
    indexer: indexerCheck(status.indexer),
    snapshot: snapshotCheck(status.market, now),
    history: historyCheck(status.market),
    access: accessCheck(status.auth),
  };
}

/** One line for the whole server: the worst check wins. */
export function overallText(checks: StatusChecks): Check {
  const list = Object.values(checks);
  const health = worstHealth(list);
  if (health === 'good') return { health, text: 'Everything is running normally' };
  const issues = list.filter((c) => c.health !== 'good').length;
  return { health, text: issues === 1 ? '1 part needs attention' : `${issues} parts need attention` };
}
