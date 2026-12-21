/** Minimal leveled logger. LOG_LEVEL=debug|info|warn|error (default info). */
type Level = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const envLevel = (process.env.LOG_LEVEL ?? 'info').toLowerCase() as Level;
const threshold = ORDER[envLevel] ?? ORDER.info;

function fmtArg(a: unknown): unknown {
  if (a instanceof Error) return a.stack ?? `${a.name}: ${a.message}`;
  return a;
}

function emit(level: Level, scope: string, args: unknown[]): void {
  if (ORDER[level] < threshold) return;
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}]`;
  const out = level === 'error' || level === 'warn' ? console.error : console.log;
  out(line, ...args.map(fmtArg));
}

export interface Logger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export function createLogger(scope: string): Logger {
  return {
    debug: (...a) => emit('debug', scope, a),
    info: (...a) => emit('info', scope, a),
    warn: (...a) => emit('warn', scope, a),
    error: (...a) => emit('error', scope, a),
  };
}

/** Error message without the stack, for logs that would otherwise spam. */
export function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
