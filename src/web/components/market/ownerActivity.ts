/**
 * Latest subnet-owner transactions across all subnets, loaded with one
 * request (GET /api/txs?ownerOnly=true) and shared by every subnet card and
 * the owner panel, instead of one request per card. Live owner rows arrive
 * through the transaction rings; this supplies the history before them.
 */
import { useEffect, useSyncExternalStore } from 'react';
import type { TxRecord } from '../../../shared/types';
import { api } from '../../lib/api';
import { compareTx } from '../../lib/store';
import type { LoadState } from '../../lib/store';

const LIMIT = 500;
/** Reload when older than this (live rows cover the meantime). */
const STALE_MS = 5 * 60_000;
/** After a failure, try again sooner. */
const RETRY_MS = 30_000;

interface OwnerState {
  rows: readonly TxRecord[];
  latest: ReadonlyMap<number, TxRecord>;
  status: LoadState;
  /** When the next load is due (ms). */
  dueAt: number;
}

let state: OwnerState = { rows: [], latest: new Map(), status: 'idle', dueAt: 0 };
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function patch(next: Partial<OwnerState>): void {
  state = { ...state, ...next };
  for (const l of listeners) l();
}

/** Newest row per netuid (rows are newest first). */
export function latestByNetuid(rows: readonly TxRecord[]): Map<number, TxRecord> {
  const out = new Map<number, TxRecord>();
  for (const t of rows) if (t.netuid !== null && !out.has(t.netuid)) out.set(t.netuid, t);
  return out;
}

/** The newer of two rows (either may be missing). */
export function newerTx(a: TxRecord | null | undefined, b: TxRecord | null | undefined): TxRecord | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return compareTx(a, b) <= 0 ? a : b;
}

export function loadOwnerActivity(force = false): Promise<void> {
  if (inflight) return inflight;
  if (!force && Date.now() < state.dueAt) return Promise.resolve();
  if (state.status !== 'ready') patch({ status: 'loading' });
  inflight = api
    .txs({ ownerOnly: true, limit: LIMIT })
    .then(
      (page) => {
        const rows = [...page.txs].sort(compareTx);
        patch({ rows, latest: latestByNetuid(rows), status: 'ready', dueAt: Date.now() + STALE_MS });
      },
      () => patch({ status: state.status === 'ready' ? 'ready' : 'error', dueAt: Date.now() + RETRY_MS }),
    )
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** Keeps the owner history loaded and fresh while the calling component is mounted. */
export function useOwnerActivityLoader(): void {
  useEffect(() => {
    void loadOwnerActivity();
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') void loadOwnerActivity();
    }, RETRY_MS);
    return () => clearInterval(id);
  }, []);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const getRows = (): readonly TxRecord[] => state.rows;
const getStatus = (): LoadState => state.status;

export function useOwnerRows(): { rows: readonly TxRecord[]; status: LoadState } {
  const rows = useSyncExternalStore(subscribe, getRows, getRows);
  const status = useSyncExternalStore(subscribe, getStatus, getStatus);
  return { rows, status };
}

/** Latest loaded owner transaction on one subnet (null when none is known). */
export function useLatestOwnerTx(netuid: number): TxRecord | null {
  const get = (): TxRecord | null => state.latest.get(netuid) ?? null;
  return useSyncExternalStore(subscribe, get, get);
}
