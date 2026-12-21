import { createLogger, type Logger } from './log.js';

/**
 * polkadot.js writes RPC and provider trouble straight to the console ("2026-12-21
 * 06:45:22        RPC-CORE: getStorage(...): 4003: ... State already discarded"), most of
 * it retries and answers the application handles itself (pruned state on a non-archive
 * node, archive rate limits). The filter routes the lines of the RPC-CORE, API-WS and
 * REGISTRY loggers through our logger instead: every line at debug; messages the
 * application handles (`expected`) at debug only; any other message at warn at most once
 * per minute, its repeats counted and reported with the next warning or after the minute.
 * All other console output passes through untouched.
 */

const ORIGINS: ReadonlySet<string> = new Set(['RPC-CORE:', 'API-WS:', 'REGISTRY:']);
/** polkadot.js formatDate(): "YYYY-MM-DD HH:MM:SS". */
const POLKADOT_DATE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const MAX_KEYS = 200;
const KEY_CHARS = 300;

type Method = 'log' | 'warn' | 'error';
const METHODS: readonly Method[] = ['log', 'warn', 'error'];

export interface ConsoleFilterOptions {
  /** The console to patch (default: the global console). */
  target?: Pick<Console, Method>;
  logger?: Logger;
  now?: () => number;
  /** Messages the application handles itself: logged at debug only. */
  expected?: (message: string) => boolean;
  /** At most one warning per distinct message per this long (default one minute). */
  windowMs?: number;
}

function text(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v instanceof Error) return v.message;
  try {
    return typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v);
  } catch {
    return String(v);
  }
}

/** Origin ("RPC-CORE") and message of a polkadot.js console line; null for any other output. */
export function polkadotLine(args: readonly unknown[]): { origin: string; message: string } | null {
  const [date, type] = args;
  if (typeof date !== 'string' || typeof type !== 'string' || !POLKADOT_DATE.test(date)) return null;
  const origin = type.trim();
  if (!ORIGINS.has(origin)) return null;
  return { origin: origin.slice(0, -1), message: args.slice(2).map(text).join(' ') };
}

/** Repeats of one problem share a key: block hashes and long numbers are blanked. */
export function repeatKey(origin: string, message: string): string {
  return `${origin}|${message.replace(/0x[0-9a-fA-F]{8,}/g, '0x…').replace(/\d{4,}/g, '#')}`.slice(0, KEY_CHARS);
}

interface Seen {
  at: number;
  line: string;
  repeats: number;
}

/** Installs the filter; returns a function that restores the console. */
export function installConsoleFilter(opts: ConsoleFilterOptions = {}): () => void {
  const target = opts.target ?? console;
  const log = opts.logger ?? createLogger('polkadot');
  const now = opts.now ?? Date.now;
  const windowMs = opts.windowMs ?? 60_000;
  const seen = new Map<string, Seen>();
  const originals = new Map<Method, Console[Method]>(METHODS.map((m) => [m, target[m]]));

  const reportRepeats = (s: Seen): void => {
    if (s.repeats > 0) log.warn(`${s.line} (repeated ${s.repeats} more time${s.repeats === 1 ? '' : 's'} within ${Math.round(windowMs / 1_000)} s)`);
  };

  const sweep = (): void => {
    const t = now();
    for (const [key, s] of seen) {
      if (t - s.at < windowMs) continue;
      reportRepeats(s);
      seen.delete(key);
    }
  };
  const timer = setInterval(sweep, windowMs);
  timer.unref();

  const handle = (args: readonly unknown[]): boolean => {
    const parsed = polkadotLine(args);
    if (!parsed) return false;
    const line = `${parsed.origin}: ${parsed.message}`;
    log.debug(line);
    if (opts.expected?.(parsed.message)) return true;
    const key = repeatKey(parsed.origin, parsed.message);
    const t = now();
    const s = seen.get(key);
    if (s && t - s.at < windowMs) {
      s.repeats++;
      return true;
    }
    if (s) {
      reportRepeats(s);
      seen.delete(key);
    }
    if (seen.size >= MAX_KEYS) {
      const oldest = seen.keys().next();
      if (!oldest.done) seen.delete(oldest.value);
    }
    seen.set(key, { at: t, line, repeats: 0 });
    log.warn(line);
    return true;
  };

  for (const m of METHODS) {
    const original = originals.get(m);
    if (!original) continue;
    target[m] = (...args: unknown[]): void => {
      if (!handle(args)) original.apply(target, args);
    };
  }
  return () => {
    clearInterval(timer);
    for (const s of seen.values()) reportRepeats(s);
    seen.clear();
    for (const [m, original] of originals) target[m] = original;
  };
}
