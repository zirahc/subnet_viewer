import { describe, expect, it } from 'vitest';
import { Bus } from '../bus.js';
import {
  ChainClient,
  Cooldown,
  isPrunedStateError,
  isRateLimitError,
  rateLimitRetryMs,
  redactEndpoint,
  RuntimeVersionCache,
  type KnownVersion,
} from './client.js';

describe('isPrunedStateError', () => {
  it('recognises the pruned-state errors of finney nodes', () => {
    for (const msg of [
      '4003: Client error: Api called for an unknown Block: State already discarded for 0x3a24cdff7380b1282941ff656ec2089ea8c60b0924ad3952cf7eef1ae94da3ec',
      '4003: Client error: UnknownBlock: State already discarded for 0x3a24',
      'Unable to retrieve header and parent from supplied hash',
      'Unknown block',
    ]) {
      expect(isPrunedStateError(new Error(msg))).toBe(true);
      expect(isPrunedStateError(msg)).toBe(true);
    }
  });

  it('leaves other failures alone', () => {
    for (const e of [new Error('1010: Invalid Transaction'), new Error('chain not connected'), 'timeout after 60s', null, 40030]) {
      expect(isPrunedStateError(e)).toBe(false);
    }
  });
});

describe('ChainClient before start', () => {
  const client = (): ChainClient => new ChainClient({ endpoints: ['ws://127.0.0.1:9'], archiveEndpoint: null }, new Bus());

  it('reports a disconnected status', () => {
    expect(client().status).toEqual({
      connected: false,
      endpoint: null,
      archiveConnected: false,
      specVersion: null,
      bestBlock: null,
      finalizedBlock: null,
      archiveIdle: false,
      archiveThrottledUntil: null,
    });
    expect(client().archiveCooldownMs).toBe(0);
  });

  it('refuses API access and history reads without a node', async () => {
    const c = client();
    expect(c.ready).toBe(false);
    expect(() => c.api).toThrow('chain not connected');
    expect(await c.archive()).toBeNull();
    await expect(c.withHistory(async () => 1, 100)).rejects.toThrow('chain not connected and archive unavailable');
    await c.stop();
  });

  it('resolves start() when stopped before connecting', async () => {
    const c = client();
    await c.stop();
    await expect(c.start()).resolves.toBeUndefined();
    expect(c.ready).toBe(false);
  });
});

describe('redactEndpoint', () => {
  it('keeps scheme, host and port and drops paths and query strings that may hold API keys', () => {
    expect(redactEndpoint('wss://entrypoint-finney.opentensor.ai:443')).toBe('wss://entrypoint-finney.opentensor.ai'); // default port dropped
    expect(redactEndpoint('wss://node.example.com/ws/v1/SECRET-KEY')).toBe('wss://node.example.com');
    expect(redactEndpoint('wss://node.example.com:9944/?apikey=SECRET')).toBe('wss://node.example.com:9944');
    expect(redactEndpoint('not a url')).toBe('(invalid URL)');
  });
});

describe('isRateLimitError', () => {
  it('recognises the archive budget answer and common rate-limit wording', () => {
    for (const msg of [
      '-32004: Historical work rate limit exceeded: {"budget":"historical_references","limit":2000,"window_s":60,"reason":"budget_exhausted"}',
      'RPC-CORE: getBlockHash(blockNumber?: BlockNumber): BlockHash:: -32004: Historical work rate limit exceeded',
      '{"reason":"budget_exhausted"}',
      '429 Too Many Requests',
      'rate-limited, retry later',
    ]) {
      expect(isRateLimitError(new Error(msg))).toBe(true);
    }
  });

  it('leaves pruned state, timeouts and other errors alone', () => {
    for (const e of [
      new Error('4003: Client error: UnknownBlock: State already discarded for 0x3a24'),
      new Error('No response received from RPC endpoint in 60s'),
      new Error('-32000: Client error: Execution failed'),
      'chain not connected',
      null,
      32004,
    ]) {
      expect(isRateLimitError(e)).toBe(false);
    }
  });
});

describe('rateLimitRetryMs', () => {
  it('doubles from 1 s and stops at 30 s', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 50].map(rateLimitRetryMs)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
    expect(rateLimitRetryMs(0)).toBe(1_000);
  });
});

describe('Cooldown', () => {
  it('starts at the minimum, doubles per throttled retry up to the maximum, and resets on success', () => {
    const c = new Cooldown(5_000, 120_000);
    expect(c.remaining(0)).toBe(0);
    const delays: number[] = [];
    let now = 0;
    for (let i = 0; i < 7; i++) {
      const d = c.fail(c.epoch, now);
      expect(d).not.toBeNull();
      delays.push(d!);
      expect(c.remaining(now)).toBe(d);
      now += d!;
      expect(c.remaining(now)).toBe(0);
    }
    expect(delays).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 120_000, 120_000]);
    expect(c.throttled).toBe(true);
    expect(c.succeed(c.epoch)).toBe(true);
    expect(c.throttled).toBe(false);
    expect(c.fail(c.epoch, now)).toBe(5_000);
  });

  it('counts a burst of requests that started together as one failure', () => {
    const c = new Cooldown(5_000, 120_000);
    const epoch = c.epoch; // four requests in flight
    expect(c.fail(epoch, 1_000)).toBe(5_000);
    expect(c.fail(epoch, 1_010)).toBeNull();
    expect(c.fail(epoch, 1_020)).toBeNull();
    expect(c.until).toBe(6_000);
    // a straggler of the burst that succeeds does not end the throttled period ...
    expect(c.succeed(epoch)).toBe(false);
    expect(c.throttled).toBe(true);
    // ... a request that started after the cooldown does
    expect(c.succeed(c.epoch)).toBe(true);
    expect(c.succeed(c.epoch)).toBe(false); // already reset
  });
});

describe('RuntimeVersionCache', () => {
  const v = (specVersion: number): KnownVersion => ({ specName: 'node-subtensor', specVersion });

  it('knows nothing until told', () => {
    const c = new RuntimeVersionCache();
    expect(c.lookup(100, 1_000)).toBeNull();
    expect(c.currentSpec).toBeNull();
  });

  it('extends a range between two blocks of the same spec (specs only increase)', () => {
    const c = new RuntimeVersionCache();
    c.observe(1_000, v(290));
    expect(c.lookup(1_000, 0)).toEqual(v(290));
    expect(c.lookup(1_001, 0)).toBeNull();
    c.observe(5_000, v(290));
    expect(c.lookup(3_000, 0)).toEqual(v(290));
    expect(c.lookup(999, 0)).toBeNull();
    expect(c.lookup(5_001, 0)).toBeNull();
  });

  it('answers for the current runtime from its anchor up to the limit, and learns older blocks of it', () => {
    const c = new RuntimeVersionCache();
    c.setCurrent(v(300), 10_001);
    expect(c.currentSpec).toBe(300);
    expect(c.lookup(10_001, 10_050)).toEqual(v(300));
    expect(c.lookup(10_050, 10_050)).toEqual(v(300));
    expect(c.lookup(10_051, 10_050)).toBeNull(); // beyond the limit (not seen yet)
    expect(c.lookup(9_000, 10_050)).toBeNull(); // before the anchor: may be an older runtime
    c.observe(9_000, v(300)); // a plain api.at found the current runtime there
    expect(c.lookup(9_500, 10_050)).toEqual(v(300));
    expect(c.lookup(8_999, 10_050)).toBeNull();
  });

  it('never gives the current version to blocks before the upgrade that introduced it', () => {
    const c = new RuntimeVersionCache();
    c.setCurrent(v(300), 10_001);
    c.observe(9_000, v(300));
    c.observe(5_000, v(290));
    c.observe(8_000, v(290));
    // the upgrade happened somewhere in 8_001..8_999
    expect(c.lookup(7_000, 10_050)).toEqual(v(290));
    expect(c.lookup(8_500, 10_050)).toBeNull();
    expect(c.lookup(9_100, 10_050)).toEqual(v(300));
    // a probe inside the gap narrows it from either side
    c.observe(8_700, v(300));
    expect(c.lookup(8_800, 10_050)).toEqual(v(300));
    expect(c.lookup(8_600, 10_050)).toBeNull();
  });

  it('closes the claim at an announced upgrade and keeps the blocks before it', () => {
    const c = new RuntimeVersionCache();
    c.setCurrent(v(300), 10_001);
    // upgrade announced while the best head was 10_200: 10_199 and before ran the old code
    c.endCurrent(10_199);
    expect(c.currentSpec).toBeNull();
    expect(c.lookup(10_100, 20_000)).toEqual(v(300));
    expect(c.lookup(10_199, 20_000)).toEqual(v(300));
    expect(c.lookup(10_200, 20_000)).toBeNull();
    c.setCurrent(v(301), 10_203);
    expect(c.lookup(10_203, 10_210)).toEqual(v(301));
    expect(c.lookup(10_201, 10_210)).toBeNull();
    c.observe(10_201, v(301));
    expect(c.lookup(10_201, 10_210)).toEqual(v(301));
    expect(c.lookup(10_200, 10_210)).toBeNull();
    expect(c.lookup(10_199, 10_210)).toEqual(v(300));
  });

  it('drops a claim that turns out to be stale, without turning it into facts', () => {
    const c = new RuntimeVersionCache();
    // anchored on a head that had already set new code (the report of it was still on its way)
    c.setCurrent(v(300), 10_001);
    c.observe(10_001, v(301));
    expect(c.currentSpec).toBeNull();
    expect(c.lookup(10_001, 10_005)).toEqual(v(301));
    expect(c.lookup(10_002, 10_005)).toBeNull();
    // an upgrade report that ends a claim before it started keeps nothing of it
    const d = new RuntimeVersionCache();
    d.setCurrent(v(300), 10_001);
    d.endCurrent(9_999);
    expect(d.lookup(10_001, 10_005)).toBeNull();
  });

  it('moves the start of the claim past an older runtime seen after it', () => {
    const c = new RuntimeVersionCache();
    c.setCurrent(v(300), 100);
    c.observe(50, v(290)); // fine: before the claim
    expect(c.lookup(50, 200)).toEqual(v(290));
    expect(c.lookup(150, 200)).toEqual(v(300));
    // an older runtime seen after the claim's start moves the start past it
    c.observe(120, v(299));
    expect(c.lookup(110, 200)).toBeNull();
    expect(c.lookup(121, 200)).toEqual(v(300));
  });

  it('forgets a dropped claim (its upgrade block left the best chain) but keeps the facts', () => {
    const c = new RuntimeVersionCache();
    c.setCurrent(v(300), 10_001);
    c.endCurrent(10_199);
    c.setCurrent(v(301), 10_201);
    expect(c.lookup(10_205, 10_210)).toEqual(v(301));
    // a reorg: the node reports 300 again; nothing of the 301 claim survives
    c.dropCurrent();
    expect(c.currentSpec).toBeNull();
    expect(c.lookup(10_205, 10_210)).toBeNull();
    expect(c.lookup(10_100, 10_210)).toEqual(v(300));
    // anchoring 300 again joins its facts
    c.setCurrent(v(300), 10_209);
    expect(c.lookup(10_205, 10_210)).toEqual(v(300));
  });
});
