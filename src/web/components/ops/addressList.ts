/**
 * Bulk import of tracked wallets from pasted text, and the matching export.
 *
 * Accepted input, one wallet per line (blank lines and lines starting with
 * "#" or "//" are skipped):
 *   label:address     label, address     address label     address
 * The address may come first or last; whatever is left around it (minus
 * separators and quotes) is the label. A JSON array of addresses or of
 * { address, label?, notify? } objects, or an exported config with a
 * "wallets" array, is accepted too. Pure functions.
 */
import type { TrackedWallet } from '../../../shared/types';
import { addressProblemText, checkAddress } from './ss58';

/**
 * Longest wallet label the server keeps (LIMITS.labelChars). Like the
 * server's cut and an input's maxLength, it counts UTF-16 code units, so an
 * emoji takes two.
 */
export const MAX_LABEL_LENGTH = 64;

/**
 * Cuts text to at most `max` UTF-16 code units without splitting a surrogate
 * pair: an emoji either fits whole or is left out (as is a stray first half
 * at the end). Trailing spaces left by the cut are dropped. Keeping labels
 * within the limit here means the server's own cut never applies, so it
 * cannot leave half an emoji.
 */
export function clipText(text: string, max: number): string {
  let end = Math.min(text.length, max);
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return end === text.length ? text : text.slice(0, end).trimEnd();
}

/** One line: control characters and runs of whitespace become single spaces. */
export function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * - new: will be added;
 * - relabel: already tracked, the line gives it a new label;
 * - exists: already tracked, nothing to change;
 * - repeat: the same address appears on an earlier line;
 * - invalid: no usable address on the line.
 */
export type ImportStatus = 'new' | 'relabel' | 'exists' | 'repeat' | 'invalid';

export interface ImportLine {
  /** 1-based line number in the pasted text (JSON items count from 1). */
  line: number;
  raw: string;
  status: ImportStatus;
  /** Normalized address (prefix 42); null when invalid. */
  address: string | null;
  label: string;
  notify: boolean;
  /** Problem (invalid) or remark (conversion, shortened label, previous label). */
  note: string | null;
}

export interface ImportPlan {
  lines: ImportLine[];
  add: TrackedWallet[];
  relabel: Array<{ address: string; label: string }>;
  counts: Record<ImportStatus, number>;
}

interface Candidate {
  line: number;
  raw: string;
  /** Text that should contain one address (with an optional label). */
  text?: string;
  /** Pre-split entry (JSON). */
  entry?: { address: string; label: string; notify: boolean | null };
}

const ADDRESS_LIKE = /^[1-9A-HJ-NP-Za-km-z]{40,60}$/;
const TOKEN_SPLIT = /[\s,;|=:]+/;
const EDGE_SEPARATORS = /^[\s,;|=:]+|[\s,;|=:]+$/g;

function cleanLabel(text: string): { label: string; shortened: boolean } {
  let label = text.replace(EDGE_SEPARATORS, '');
  const quoted = /^(["'])(.*)\1$/.exec(label);
  if (quoted) label = quoted[2];
  label = oneLine(label);
  if (label.length <= MAX_LABEL_LENGTH) return { label, shortened: false };
  return { label: clipText(label, MAX_LABEL_LENGTH), shortened: true };
}

/** Splits one text line into an address and a label. */
function splitLine(text: string): { address: string | null; label: string; shortened: boolean; problem: string | null; prefix: number | null } {
  const tokens = text.split(TOKEN_SPLIT).filter(Boolean);
  const candidates = tokens.filter((t) => ADDRESS_LIKE.test(t));
  if (candidates.length === 0) return { address: null, label: '', shortened: false, problem: 'No address found on this line.', prefix: null };
  if (candidates.length > 1) return { address: null, label: '', shortened: false, problem: 'More than one address on this line.', prefix: null };
  const token = candidates[0];
  const check = checkAddress(token);
  if (!check.ok) return { address: null, label: '', shortened: false, problem: addressProblemText(check.problem), prefix: null };
  const at = text.indexOf(token);
  const { label, shortened } = cleanLabel(`${text.slice(0, at)} ${text.slice(at + token.length)}`);
  return { address: check.address, label, shortened, problem: null, prefix: check.converted ? check.prefix : null };
}

function fromJson(text: string): Candidate[] | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (data !== null && typeof data === 'object' && !Array.isArray(data) && 'wallets' in data) data = data.wallets;
  if (!Array.isArray(data)) return null;
  return data.map((item: unknown, i): Candidate => {
    const raw = typeof item === 'string' ? item : JSON.stringify(item);
    if (typeof item === 'string') return { line: i + 1, raw, text: item };
    if (item !== null && typeof item === 'object' && 'address' in item && typeof item.address === 'string') {
      const label = 'label' in item && typeof item.label === 'string' ? item.label : '';
      const notify = 'notify' in item && typeof item.notify === 'boolean' ? item.notify : null;
      return { line: i + 1, raw, entry: { address: item.address, label, notify } };
    }
    return { line: i + 1, raw };
  });
}

function fromLines(text: string): Candidate[] {
  const out: Candidate[] = [];
  text.split(/\r\n|\r|\n/).forEach((raw, i) => {
    const t = raw.trim();
    if (t === '' || t.startsWith('#') || t.startsWith('//')) return;
    out.push({ line: i + 1, raw, text: t });
  });
  return out;
}

/**
 * Parses pasted text against the wallets already tracked. Wallets from lines
 * without a notify setting (all text lines) get `opts.notify`.
 */
export function parseAddressList(text: string, existing: readonly TrackedWallet[], opts: { notify: boolean }): ImportPlan {
  const trimmed = text.trim();
  const candidates = (trimmed.startsWith('[') || trimmed.startsWith('{') ? fromJson(trimmed) : null) ?? fromLines(text);
  const tracked = new Map(existing.map((w) => [w.address, w]));
  const seen = new Set<string>();
  const lines: ImportLine[] = [];
  const add: TrackedWallet[] = [];
  const relabel: Array<{ address: string; label: string }> = [];
  const counts: Record<ImportStatus, number> = { new: 0, relabel: 0, exists: 0, repeat: 0, invalid: 0 };

  for (const c of candidates) {
    let parsed: ReturnType<typeof splitLine>;
    let notify = opts.notify;
    if (c.entry) {
      const check = checkAddress(c.entry.address);
      const { label, shortened } = cleanLabel(c.entry.label);
      parsed = check.ok
        ? { address: check.address, label, shortened, problem: null, prefix: check.converted ? check.prefix : null }
        : { address: null, label: '', shortened: false, problem: addressProblemText(check.problem), prefix: null };
      if (c.entry.notify !== null) notify = c.entry.notify;
    } else if (c.text !== undefined) {
      parsed = splitLine(c.text);
    } else {
      parsed = { address: null, label: '', shortened: false, problem: 'Not an address entry.', prefix: null };
    }

    const notes: string[] = [];
    if (parsed.prefix !== null) notes.push(`Converted from network prefix ${parsed.prefix}.`);
    if (parsed.shortened) notes.push(`Label shortened to fit the ${MAX_LABEL_LENGTH}-character limit.`);

    let status: ImportStatus;
    if (parsed.address === null) {
      status = 'invalid';
      notes.unshift(parsed.problem ?? 'No address found on this line.');
    } else if (seen.has(parsed.address)) {
      status = 'repeat';
      notes.unshift('Listed on an earlier line; the first one is used.');
    } else {
      seen.add(parsed.address);
      const current = tracked.get(parsed.address);
      if (current === undefined) {
        status = 'new';
        add.push({ address: parsed.address, label: parsed.label, notify });
      } else if (parsed.label !== '' && parsed.label !== current.label) {
        status = 'relabel';
        notes.unshift(current.label ? `Already tracked as “${current.label}”: the label changes.` : 'Already tracked: the label is added.');
        relabel.push({ address: parsed.address, label: parsed.label });
      } else {
        status = 'exists';
        notes.unshift('Already tracked.');
      }
    }
    counts[status]++;
    lines.push({
      line: c.line,
      raw: c.raw,
      status,
      address: parsed.address,
      label: parsed.label,
      notify,
      note: notes.length > 0 ? notes.join(' ') : null,
    });
  }
  return { lines, add, relabel, counts };
}

/** The wallet list after an import: labels updated in place, new wallets appended in input order. */
export function applyImport(wallets: readonly TrackedWallet[], plan: Pick<ImportPlan, 'add' | 'relabel'>): TrackedWallet[] {
  const labels = new Map(plan.relabel.map((r) => [r.address, r.label]));
  const have = new Set(wallets.map((w) => w.address));
  const next = wallets.map((w) => {
    const label = labels.get(w.address);
    return label === undefined ? w : { ...w, label };
  });
  for (const w of plan.add) {
    if (have.has(w.address)) continue;
    have.add(w.address);
    next.push(w);
  }
  return next;
}

/** "label:address" lines (bare address when there is no label), the format the importer reads. */
export function formatAddressList(wallets: readonly TrackedWallet[]): string {
  return wallets
    .map((w) => {
      const label = w.label.replace(/[\r\n]+/g, ' ').trim();
      return label ? `${label}:${w.address}` : w.address;
    })
    .join('\n');
}
