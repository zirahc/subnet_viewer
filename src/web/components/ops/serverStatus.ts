/** Health of each part of the server, judged from its status report. Pure. */
import type { IndexGapInfo, ServerStatus } from '../../../shared/types';
import { fmtBlock, fmtClock, fmtDuration, fmtNum, fmtPct } from '../../lib/format';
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
  const missing = ix.skippedBlocks ?? 0;
  if (ix.lagBlocks <= LAG_OK_BLOCKS) {
    return missing > 0 ? { health: 'warning', text: `In sync, ${fmtNum(missing)} ${missing === 1 ? 'block' : 'blocks'} missing` } : { health: 'good', text: 'In sync' };
  }
  return { health: ix.lagBlocks <= LAG_BAD_BLOCKS ? 'warning' : 'critical', text: `${fmtNum(ix.lagBlocks)} blocks behind` };
}

/** "Missing 12 blocks (#a–#b), retrying at 14:05" for one gap in the index. */
export function gapText(g: IndexGapInfo, now?: number): string {
  const n = g.to - g.from + 1;
  const range = n === 1 ? fmtBlock(g.from) : `${fmtBlock(g.from)}–${fmtBlock(g.to)}`;
  return `Missing ${fmtNum(n)} ${n === 1 ? 'block' : 'blocks'} (${range}), retrying at ${fmtClock(g.retryAt, now)}`;
}

/** The archive node's state: connected, idle until needed, or paused by its rate limit. */
export function archiveText(chain: ServerStatus['chain'], now: number): string {
  const until = chain.archiveThrottledUntil;
  if (typeof until === 'number' && until > now) return `Rate-limited until ${fmtClock(until, now)}`;
  if (chain.archiveConnected) return 'Connected';
  if (chain.archiveIdle) return 'Idle (connects when needed)';
  return 'Not connected';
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

/**
 * Who can use the server: neutral facts, not health checks. Accounts keep each
 * person's setup and alerts apart, so an open server is the normal case and the
 * site password (APP_PASSWORD) is an optional extra gate.
 */
export function accountsText(signupOpen: boolean): string {
  return signupOpen ? 'Sign-up open' : 'Sign-up closed';
}

export function sitePasswordText(auth: boolean): string {
  return auth ? 'On' : 'Off';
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
}

export function statusChecks(status: ServerStatus, conn: ConnState, now: number): StatusChecks {
  return {
    stream: streamCheck(conn),
    chain: chainCheck(status.chain),
    indexer: indexerCheck(status.indexer),
    snapshot: snapshotCheck(status.market, now),
    history: historyCheck(status.market),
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
