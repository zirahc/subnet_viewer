/**
 * Alert titles and bodies as the server stores them, turned into what the app
 * shows. Pure (unit-tested in alertText.test.ts).
 *
 * - URLs (the explorer link of a trade) become link parts with a short label,
 *   never raw URL text; toasts and desktop notifications leave them out.
 * - The finality note written when the alert fired (" (unconfirmed)") goes
 *   stale once the block is finalized, so the history drops it and shows
 *   finality at view time instead (alertFinality).
 * - An ASCII hyphen used as a minus sign ("impact ≈-0.12%", "(-234 τ)",
 *   "LIQUIDITY -5.0%") becomes the true minus sign, as everywhere else.
 */
import { MINUS } from './format';
import { EXPLORER_NAME } from './links';

export type AlertTextPart = { kind: 'text'; text: string } | { kind: 'link'; href: string; label: string };

const URL_SOURCE = String.raw`https?:\/\/[^\s<>"'\x60]+`;
/** Punctuation that ends a sentence rather than the URL before it. */
const URL_TAIL = /[.,;:!?)\]]+$/;
const HAS_UNCONFIRMED = /\(unconfirmed\)/i;
/** A hyphen that starts a number (after a space, an opening bracket, ≈, ~, = or :), not one inside a word or an id. */
const SIGN_HYPHEN = /(^|[\s([≈~=:])-(?=\.?\d)/g;

/** True minus signs instead of hyphen-minus in front of numbers. */
export function fixMinus(text: string): string {
  return text.replace(SIGN_HYPHEN, `$1${MINUS}`);
}

/** Alert titles as shown in the app ("SN64: LIQUIDITY −5.0% IN 1H"). */
export function alertTitleText(title: string): string {
  return fixMinus(title);
}

/** Short visible label of a link in an alert: "Open in taostats" for the explorer, else its host. */
export function alertLinkLabel(href: string): string {
  let host: string;
  try {
    host = new URL(href).hostname.replace(/^www\./, '');
  } catch {
    return 'Open link';
  }
  if (host === 'taostats.io' || host.endsWith('.taostats.io')) return `Open in ${EXPLORER_NAME}`;
  return `Open ${host}`;
}

function cleanText(text: string, keepFinality: boolean): string {
  return fixMinus(keepFinality ? text : text.replace(/[ \t]*\(unconfirmed\)/gi, ''));
}

/**
 * The body as text and link parts, for the alert history. The stored finality
 * note is dropped (see alertFinality); trailing blank space is trimmed.
 */
export function alertBodyParts(body: string): AlertTextPart[] {
  const parts: AlertTextPart[] = [];
  const pushText = (text: string): void => {
    if (text === '') return;
    const last = parts[parts.length - 1];
    if (last?.kind === 'text') last.text += text;
    else parts.push({ kind: 'text', text });
  };
  let at = 0;
  for (const m of body.matchAll(new RegExp(URL_SOURCE, 'g'))) {
    const start = m.index;
    const tail = URL_TAIL.exec(m[0])?.[0] ?? '';
    const href = tail ? m[0].slice(0, -tail.length) : m[0];
    pushText(cleanText(body.slice(at, start), false));
    parts.push({ kind: 'link', href, label: alertLinkLabel(href) });
    at = start + href.length;
  }
  pushText(cleanText(body.slice(at), false));
  // Nothing blank left dangling at the end (the link line usually comes last).
  const last = parts[parts.length - 1];
  if (last?.kind === 'text') {
    last.text = last.text.replace(/\s+$/, '');
    if (last.text === '') parts.pop();
  }
  return parts;
}

/**
 * The body's lines without URLs, for toasts and desktop notifications.
 * `keepFinality` keeps " (unconfirmed)": right for a live alert, where it is current.
 */
export function alertBodyLines(body: string, opts: { keepFinality?: boolean } = {}): string[] {
  return body
    .split(/\r\n|\r|\n/)
    .map((line) =>
      cleanText(line.replace(new RegExp(URL_SOURCE, 'g'), ''), opts.keepFinality ?? false)
        .replace(/\s+/g, ' ')
        .replace(/^[\s·]+|[\s·]+$/g, ''),
    )
    .filter((line) => line !== '');
}

/**
 * The body as one line for a toast, where line breaks would collapse into
 * spaces: a line that ends a sentence is followed by a space, others by " · ".
 */
export function alertToastText(body: string, opts: { keepFinality?: boolean } = {}): string {
  return joinToastLines(alertBodyLines(body, opts));
}

/** Lines joined into one toast line: after a sentence end a space, else " · ". */
export function joinToastLines(lines: readonly string[]): string {
  let out = '';
  for (const line of lines) {
    if (out === '') out = line;
    else out += /[.!?:]$/.test(out) ? ` ${line}` : ` · ${line}`;
  }
  return out;
}

export type AlertFinality = 'final' | 'unconfirmed';

/**
 * Finality of an alert now, worked out when it is shown: unconfirmed while its
 * block is above the finalized head. Without a known head, an old stored body's
 * note decides (new alerts carry none). null for alerts without a block.
 */
export function alertFinality(alert: { body: string }, block: number | null, finalizedBlock: number | null): AlertFinality | null {
  if (block === null) return null;
  if (finalizedBlock !== null) return block > finalizedBlock ? 'unconfirmed' : 'final';
  return HAS_UNCONFIRMED.test(alert.body) ? 'unconfirmed' : null;
}
