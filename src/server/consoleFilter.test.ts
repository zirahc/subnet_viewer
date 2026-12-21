import { describe, expect, it } from 'vitest';
import { installConsoleFilter, polkadotLine, repeatKey } from './consoleFilter.js';
import type { Logger } from './log.js';

const DATE = '2026-12-21 06:45:23';
const RPC = '       RPC-CORE:';
const PRUNED = 'getStorage(key: StorageKey, at?: BlockHash): StorageData:: 4003: Client error: UnknownBlock: State already discarded for 0x';

function harness() {
  const passed: Array<[string, unknown[]]> = [];
  const target = {
    log: (...a: unknown[]) => passed.push(['log', a]),
    warn: (...a: unknown[]) => passed.push(['warn', a]),
    error: (...a: unknown[]) => passed.push(['error', a]),
  };
  const logged: Array<[string, string]> = [];
  const logger: Logger = {
    debug: (m: unknown) => logged.push(['debug', String(m)]),
    info: (m: unknown) => logged.push(['info', String(m)]),
    warn: (m: unknown) => logged.push(['warn', String(m)]),
    error: (m: unknown) => logged.push(['error', String(m)]),
  };
  let t = 1_000_000;
  const clock = { advance: (ms: number) => (t += ms) };
  const uninstall = installConsoleFilter({ target, logger, now: () => t, windowMs: 60_000, expected: (m) => /State already discarded/.test(m) });
  return { target, passed, logged, clock, uninstall };
}

describe('console filter', () => {
  it('recognises polkadot.js lines of the RPC-CORE, API-WS and REGISTRY loggers only', () => {
    expect(polkadotLine([DATE, RPC, 'call(...):: -32004: rate limit'])).toEqual({ origin: 'RPC-CORE', message: 'call(...):: -32004: rate limit' });
    expect(polkadotLine([DATE, '         API-WS:', 'disconnected', { code: 1006 }])).toEqual({ origin: 'API-WS', message: 'disconnected {"code":1006}' });
    expect(polkadotLine([DATE, '       REGISTRY:', new Error('Unable to resolve type')])?.message).toBe('Unable to resolve type');
    expect(polkadotLine([DATE, '       API/INIT:', 'metadata versions'])).toBeNull();
    expect(polkadotLine(['2026-12-21T06:45:22.567Z INFO  [db]', 'schema migrated'])).toBeNull();
    expect(polkadotLine(['hello'])).toBeNull();
  });

  it('collapses hashes and block numbers into one repeat key', () => {
    expect(repeatKey('RPC-CORE', `${PRUNED}abcdef0123456789 at #7654321`)).toBe(repeatKey('RPC-CORE', `${PRUNED}99999999aaaaaaaa at #7654399`));
  });

  it('logs every line at debug, warns once per message per minute and counts the repeats', () => {
    const h = harness();
    const line = (msg: string) => h.target.error(DATE, RPC, msg);
    line('subscribeNewHeads(): 1006: abnormal closure 0xaaaaaaaaaa');
    line('subscribeNewHeads(): 1006: abnormal closure 0xbbbbbbbbbb');
    line('subscribeNewHeads(): 1006: abnormal closure 0xcccccccccc');
    expect(h.passed).toEqual([]);
    expect(h.logged.filter(([l]) => l === 'debug')).toHaveLength(3);
    expect(h.logged.filter(([l]) => l === 'warn')).toEqual([['warn', 'RPC-CORE: subscribeNewHeads(): 1006: abnormal closure 0xaaaaaaaaaa']]);
    h.clock.advance(61_000);
    line('subscribeNewHeads(): 1006: abnormal closure 0xdddddddddd');
    expect(h.logged.filter(([l]) => l === 'warn').map(([, m]) => m)).toEqual([
      'RPC-CORE: subscribeNewHeads(): 1006: abnormal closure 0xaaaaaaaaaa',
      'RPC-CORE: subscribeNewHeads(): 1006: abnormal closure 0xaaaaaaaaaa (repeated 2 more times within 60 s)',
      'RPC-CORE: subscribeNewHeads(): 1006: abnormal closure 0xdddddddddd',
    ]);
    line('subscribeNewHeads(): 1006: abnormal closure 0xeeeeeeeeee');
    h.uninstall(); // reports the pending repeat
    expect(h.logged.at(-1)).toEqual(['warn', 'RPC-CORE: subscribeNewHeads(): 1006: abnormal closure 0xdddddddddd (repeated 1 more time within 60 s)']);
  });

  it('keeps messages the application handles at debug', () => {
    const h = harness();
    h.target.error(DATE, RPC, `${PRUNED}abcdef0123456789`);
    h.target.warn(DATE, RPC, `${PRUNED}abcdef0123456789`);
    expect(h.logged.map(([l]) => l)).toEqual(['debug', 'debug']);
    expect(h.passed).toEqual([]);
    h.uninstall();
  });

  it('passes other output through and restores the console', () => {
    const h = harness();
    h.target.log('2026-12-21T06:45:22.567Z INFO  [db]', 'schema migrated to v3');
    h.target.error('plain', 42);
    h.target.warn(DATE, '       API/INIT:', 'error with state_call::Metadata_metadata_versions');
    expect(h.passed.map(([m]) => m)).toEqual(['log', 'error', 'warn']);
    const patched = h.target.error;
    h.uninstall();
    expect(h.target.error).not.toBe(patched);
    h.target.error(DATE, RPC, 'after uninstall');
    expect(h.passed).toHaveLength(4);
    expect(h.logged).toEqual([]);
  });
});
