import { describe, expect, it } from 'vitest';
import { Bus } from '../bus.js';
import { ChainClient, isPrunedStateError } from './client.js';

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
    });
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
