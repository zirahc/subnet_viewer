/**
 * Parser for the watchlist "add subnets" box. Input like "1, 4, 8-12" or
 * "sn64 sn3" is a list of netuids and ranges, validated against the subnets
 * that exist; anything with other words is a name search instead.
 *
 * Rules: a single netuid that does not exist is an error; inside a range,
 * missing netuids are skipped (dissolved subnets leave gaps) unless none of
 * the range exists.
 */

export const MAX_NETUID = 65535;
/** Largest range accepted in one go (there are ~140 subnets; more is a typo). */
export const MAX_RANGE_SPAN = 256;

export type NetuidIssue =
  | { kind: 'invalid'; token: string }
  | { kind: 'outOfRange'; token: string }
  | { kind: 'rangeTooLarge'; token: string; span: number }
  | { kind: 'emptyRange'; token: string }
  | { kind: 'unknown'; netuid: number };

export interface NetuidInputResult {
  /** 'list': numbers and ranges; 'search': other words (a name lookup); 'empty': blank. */
  mode: 'empty' | 'list' | 'search';
  /** Existing netuids not on the watchlist yet, in input order. */
  add: number[];
  /** Existing netuids that are already watched. */
  watched: number[];
  /** Range members that do not exist (skipped). */
  skipped: number[];
  errors: NetuidIssue[];
  /** The trimmed text, for 'search' mode. */
  query: string;
}

const TOKEN = /^(?:sn|#)?(\d+)(?:-(?:sn|#)?(\d+))?$/i;

/** Splits the input into tokens: "SN 4", "8 – 12" and "8—12" become "sn4" and "8-12". */
export function tokenizeNetuids(text: string): string[] {
  return text
    .replace(/[\u2012-\u2015\u2212]/g, '-')
    .replace(/\s*-\s*/g, '-')
    .replace(/\bsn\s+(?=\d)/gi, 'sn')
    .split(/[\s,;]+/)
    .filter(Boolean);
}

/** True when the text has letters besides "sn" prefixes: treat it as a name search. */
function isSearch(text: string): boolean {
  return /\p{L}/u.test(text.replace(/\bsn\s*(?=\d)/gi, ''));
}

export interface ParseOptions {
  /** Live typing: ignore a trailing range that is not finished yet ("8-"). */
  typing?: boolean;
}

export function parseNetuidInput(
  text: string,
  exists: (netuid: number) => boolean,
  isWatched: (netuid: number) => boolean,
  opts: ParseOptions = {},
): NetuidInputResult {
  const query = text.trim();
  const result: NetuidInputResult = { mode: 'empty', add: [], watched: [], skipped: [], errors: [], query };
  if (query === '') return result;
  if (isSearch(query)) {
    result.mode = 'search';
    return result;
  }
  result.mode = 'list';
  const seen = new Set<number>();
  const take = (n: number): void => {
    if (seen.has(n)) return;
    seen.add(n);
    (isWatched(n) ? result.watched : result.add).push(n);
  };

  const tokens = tokenizeNetuids(query);
  if (opts.typing && tokens.length > 0 && tokens[tokens.length - 1].endsWith('-')) tokens.pop();
  for (const token of tokens) {
    const m = TOKEN.exec(token);
    if (!m) {
      result.errors.push({ kind: 'invalid', token });
      continue;
    }
    const a = Number(m[1]);
    const b = m[2] === undefined ? null : Number(m[2]);
    if (a > MAX_NETUID || (b !== null && b > MAX_NETUID)) {
      result.errors.push({ kind: 'outOfRange', token });
      continue;
    }
    if (b === null) {
      if (exists(a)) take(a);
      else result.errors.push({ kind: 'unknown', netuid: a });
      continue;
    }
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const span = hi - lo + 1;
    if (span > MAX_RANGE_SPAN) {
      result.errors.push({ kind: 'rangeTooLarge', token, span });
      continue;
    }
    let found = 0;
    const missing: number[] = [];
    for (let n = lo; n <= hi; n++) {
      if (exists(n)) {
        found++;
        take(n);
      } else {
        missing.push(n);
      }
    }
    if (found === 0) result.errors.push({ kind: 'emptyRange', token });
    else for (const n of missing) if (!result.skipped.includes(n)) result.skipped.push(n);
  }
  return result;
}

export function netuidIssueMessage(issue: NetuidIssue): string {
  switch (issue.kind) {
    case 'invalid':
      return `“${issue.token}” is not a subnet number or range. Use numbers like 1, 4, 8-12.`;
    case 'outOfRange':
      return `${issue.token} is out of range: subnet numbers go from 0 to ${MAX_NETUID}.`;
    case 'rangeTooLarge':
      return `${issue.token} spans ${issue.span} numbers; a range can cover at most ${MAX_RANGE_SPAN}.`;
    case 'emptyRange':
      return `No subnet exists in ${issue.token}.`;
    case 'unknown':
      return `SN${issue.netuid} does not exist.`;
  }
}

/** "SN1, SN4 and SN8" / "12 subnets" for short confirmations. */
export function describeNetuids(netuids: readonly number[], max = 4): string {
  if (netuids.length === 0) return 'no subnets';
  if (netuids.length > max) return `${netuids.length} subnets`;
  const names = netuids.map((n) => `SN${n}`);
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
