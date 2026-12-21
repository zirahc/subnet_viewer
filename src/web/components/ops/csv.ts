/**
 * CSV of transaction rows, built in the browser when a feed cannot be
 * expressed as one server export. The file is the same as /api/txs.csv
 * (src/server/http/csv.ts): the same columns in the same order, the same cell
 * format, RFC 4180 quoting and CRLF line ends, so the two downloads open the
 * same way in a spreadsheet. There is no "final" column there either: the
 * server stores only finalized blocks, and the browser export takes only the
 * finalized rows. Pure.
 */
import type { TxRecord } from '../../../shared/types';

type Cell = string | number | boolean | null;

const FORMULA_START = /^[=+\-@\t\r]/;

const COLUMNS: ReadonlyArray<[header: string, value: (t: TxRecord) => Cell]> = [
  ['id', (t) => t.id],
  ['time_utc', (t) => new Date(t.ts).toISOString()],
  ['block', (t) => t.block],
  ['kind', (t) => t.kind],
  ['side', (t) => t.side],
  ['netuid', (t) => t.netuid],
  ['origin_netuid', (t) => t.originNetuid],
  ['dest_netuid', (t) => t.destNetuid],
  ['coldkey', (t) => t.coldkey],
  ['dest_coldkey', (t) => t.destColdkey],
  ['hotkey', (t) => t.hotkey],
  ['dest_hotkey', (t) => t.destHotkey],
  ['tao', (t) => t.tao],
  ['alpha', (t) => t.alpha],
  ['price_tao_per_alpha', (t) => t.price],
  ['fee', (t) => t.fee],
  ['fee_unit', (t) => t.feeUnit],
  ['pool_pct', (t) => (t.poolPct === null ? null : t.poolPct * 100)],
  ['is_owner', (t) => t.isOwner],
  ['shielded', (t) => t.shielded],
  ['success', (t) => t.success],
  ['via', (t) => t.via],
  ['order_type', (t) => t.orderType],
  ['call', (t) => t.call],
  ['signer', (t) => t.signer],
  ['extrinsic_index', (t) => t.extIndex],
  ['extrinsic_hash', (t) => t.extHash],
];

/** Column names of the transaction CSV, in order. */
export const TX_CSV_HEADER: readonly string[] = COLUMNS.map(([h]) => h);

/**
 * One CSV cell. Text that a spreadsheet would run as a formula (leading =, +,
 * -, @, tab or CR) gets a leading apostrophe; text with a comma, quote, line
 * break or edge spaces is quoted; numbers are written as they are.
 */
export function csvCell(v: Cell): string {
  if (v === null) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  const text = FORMULA_START.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(text) || text !== text.trim() ? `"${text.replace(/"/g, '""')}"` : text;
}

export function txCsv(rows: readonly TxRecord[]): string {
  const lines = [TX_CSV_HEADER.map(csvCell).join(',')];
  for (const t of rows) lines.push(COLUMNS.map(([, value]) => csvCell(value(t))).join(','));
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
