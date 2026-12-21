/**
 * CSV of transaction rows, built in the browser when a feed cannot be
 * expressed as one server export (/api/txs.csv). Pure.
 */
import type { TxRecord } from '../../../shared/types';

type Cell = string | number | boolean | null;

const COLUMNS: ReadonlyArray<[string, (t: TxRecord) => Cell]> = [
  ['time', (t) => new Date(t.ts).toISOString()],
  ['block', (t) => t.block],
  ['id', (t) => t.id],
  ['kind', (t) => t.kind],
  ['side', (t) => t.side],
  ['netuid', (t) => t.netuid],
  ['origin_netuid', (t) => t.originNetuid],
  ['dest_netuid', (t) => t.destNetuid],
  ['tao', (t) => t.tao],
  ['alpha', (t) => t.alpha],
  ['price', (t) => t.price],
  ['pool_pct', (t) => (t.poolPct === null ? null : t.poolPct * 100)],
  ['fee', (t) => t.fee],
  ['fee_unit', (t) => t.feeUnit],
  ['coldkey', (t) => t.coldkey],
  ['dest_coldkey', (t) => t.destColdkey],
  ['hotkey', (t) => t.hotkey],
  ['dest_hotkey', (t) => t.destHotkey],
  ['is_owner', (t) => t.isOwner],
  ['final', (t) => t.final],
  ['extrinsic', (t) => (t.extIndex === null ? null : `${t.block}-${t.extIndex}`)],
  ['ext_hash', (t) => t.extHash],
  ['call', (t) => t.call],
  ['signer', (t) => t.signer],
  ['via', (t) => t.via],
  ['shielded', (t) => t.shielded],
  ['success', (t) => t.success],
];

/**
 * One CSV cell. Text that a spreadsheet would run as a formula (leading =, +,
 * -, @, tab or CR) gets a leading apostrophe; numbers are written as they are.
 */
export function csvCell(v: Cell): string {
  if (v === null) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  const text = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function txCsv(rows: readonly TxRecord[]): string {
  const lines = [COLUMNS.map(([name]) => name).join(',')];
  for (const t of rows) lines.push(COLUMNS.map(([, get]) => csvCell(get(t))).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

/** "subnet-viewer-<what>-20261220-1935.<ext>" in local time. */
export function exportFileName(what: string, ext: string, at: Date = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}`;
  const slug = what
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `subnet-viewer-${slug === '' ? 'export' : slug}-${stamp}.${ext}`;
}
