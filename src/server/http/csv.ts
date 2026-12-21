import type { TxRecord } from '../../shared/types.js';

/**
 * CSV export (RFC 4180, CRLF line ends). Text cells that a spreadsheet would read
 * as a formula (starting with = + - @, tab or CR) get a leading apostrophe;
 * numbers are written as numbers.
 */

type Cell = string | number | boolean | null;

const FORMULA_START = /^[=+\-@\t\r]/;

export function csvCell(v: Cell): string {
  if (v === null) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  const text = FORMULA_START.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(text) || text !== text.trim() ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csvRow(cells: readonly Cell[]): string {
  return cells.map(csvCell).join(',');
}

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

export function txsToCsv(txs: readonly TxRecord[]): string {
  const lines = [csvRow(COLUMNS.map(([h]) => h))];
  for (const t of txs) lines.push(csvRow(COLUMNS.map(([, value]) => value(t))));
  return `${lines.join('\r\n')}\r\n`;
}
