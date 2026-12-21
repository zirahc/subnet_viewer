/** Alert history: labels, filters and merging fetched pages with live alerts. Pure. */
import type { AlertKind, AlertRecord, AlertSeverity } from '../../../shared/types';

export const ALERT_KIND_LABELS: Record<AlertKind, string> = {
  large_tx: 'Large trade',
  owner: 'Owner activity',
  wallet: 'Tracked wallet',
  price_move: 'Price move',
  price_level: 'Price level',
  liquidity: 'Liquidity drop',
  emission_gate: 'Emission gate',
  network: 'Network',
  system: 'System',
};

export type SeverityFilter = 'all' | 'warning' | 'critical';

export interface AlertFilter {
  kind: AlertKind | 'all';
  /** Lowest severity shown. */
  severity: SeverityFilter;
  unreadOnly: boolean;
}

export const DEFAULT_ALERT_FILTER: Readonly<AlertFilter> = Object.freeze({ kind: 'all', severity: 'all', unreadOnly: false });

const RANK: Record<AlertSeverity, number> = { info: 0, warning: 1, critical: 2 };

export function matchesAlert(a: AlertRecord, f: AlertFilter): boolean {
  if (f.kind !== 'all' && a.kind !== f.kind) return false;
  if (f.severity !== 'all' && RANK[a.severity] < RANK[f.severity]) return false;
  return !f.unreadOnly || !a.read;
}

/** Union by id, newest first; for the same id the live list wins (it carries read updates). */
export function mergeHistory(fetched: readonly AlertRecord[], live: readonly AlertRecord[]): AlertRecord[] {
  const byId = new Map<number, AlertRecord>();
  for (const a of fetched) byId.set(a.id, a);
  for (const a of live) byId.set(a.id, a);
  return [...byId.values()].sort((a, b) => b.id - a.id);
}

/** Marks alerts read locally after the server accepted it. */
export function markRead(list: readonly AlertRecord[], ids: readonly number[] | 'all'): AlertRecord[] {
  const only = ids === 'all' ? null : new Set(ids);
  return list.map((a) => (!a.read && (only === null || only.has(a.id)) ? { ...a, read: true } : a));
}

/** Block of a transaction id ("<block>-<event>-<leg>"), or null. */
export function txBlock(txId: string | null): number | null {
  if (txId === null) return null;
  const m = /^(\d+)-\d+-\d+$/.exec(txId);
  return m ? Number(m[1]) : null;
}
