import { describe, expect, it, vi } from 'vitest';
import type { HolderScan } from '../chain/holders.js';
import { HolderService, holdersPayload } from './holders.js';

const MIN = 60_000;

function scan(ts: number, block = 100): HolderScan {
  return {
    block,
    ts,
    positions: 3,
    subnets: new Map([
      [
        64,
        {
          netuid: 64,
          count: 3,
          total: 10,
          top: [
            { coldkey: '5EYCAe5fvqwE4eNE7ddxEfasPGZe11e6SWKvos7FUXP2LUrp', alpha: 6 },
            { coldkey: '5Alice', alpha: 3 },
            { coldkey: '5Bob', alpha: 1 },
          ],
        },
      ],
    ]),
    names: new Map([['5Alice', 'Alice']]),
  };
}

describe('holdersPayload', () => {
  it('lists the largest holders with names, protocol labels and shares', () => {
    const p = holdersPayload(scan(5), 64, 2, 30 * MIN);
    expect(p).toEqual({
      netuid: 64,
      scannedAt: 5,
      block: 100,
      scanEveryMinutes: 30,
      holderCount: 3,
      totalAlpha: 10,
      maxListed: 1_000,
      holders: [
        { coldkey: '5EYCAe5fvqwE4eNE7ddxEfasPGZe11e6SWKvos7FUXP2LUrp', name: null, protocol: 'Burn', alpha: 6, share: 0.6 },
        { coldkey: '5Alice', name: 'Alice', protocol: null, alpha: 3, share: 0.3 },
      ],
    });
  });

  it('is empty before the first scan and for a subnet without holders', () => {
    expect(holdersPayload(null, 64, 100, 30 * MIN)).toMatchObject({ scannedAt: null, block: null, holderCount: 0, totalAlpha: 0, holders: [] });
    expect(holdersPayload(scan(5), 9, 100, 30 * MIN)).toMatchObject({ scannedAt: 5, holderCount: 0, holders: [] });
  });
});

describe('HolderService', () => {
  function setup() {
    let now = 1_000_000;
    let ready = false;
    let snapshot: object | null = null;
    const scanner = vi.fn(async () => scan(now));
    const service = new HolderService(
      { get ready() { return ready; }, get api() { return {} as never; } },
      { getSnapshot: () => snapshot as never },
      { scan: scanner, now: () => now, firstDelayMs: MIN },
    );
    return {
      service,
      scanner,
      advance: (ms: number) => (now += ms),
      up: () => {
        ready = true;
        snapshot = {};
      },
    };
  }

  it('waits for the chain and a market snapshot, then a minute, then scans every 30 minutes', async () => {
    const t = setup();
    t.service.tick();
    expect(t.scanner).not.toHaveBeenCalled();
    t.up();
    t.service.tick();
    t.advance(30_000);
    t.service.tick();
    expect(t.scanner).not.toHaveBeenCalled();
    t.advance(31_000);
    t.service.tick();
    await vi.waitFor(() => expect(t.service.payload(64).holderCount).toBe(3));
    expect(t.scanner).toHaveBeenCalledTimes(1);
    t.advance(29 * MIN);
    t.service.tick();
    expect(t.scanner).toHaveBeenCalledTimes(1);
    t.advance(2 * MIN);
    t.service.tick();
    await vi.waitFor(() => expect(t.scanner).toHaveBeenCalledTimes(2));
  });

  it('keeps the last list when a scan fails and retries after 3 minutes', async () => {
    const t = setup();
    t.up();
    await t.service.scanNow();
    const before = t.service.payload(64);
    t.scanner.mockRejectedValueOnce(new Error('rpc down'));
    t.advance(31 * MIN);
    await t.service.scanNow();
    expect(t.service.payload(64)).toEqual(before);
    t.advance(MIN);
    t.service.tick();
    expect(t.scanner).toHaveBeenCalledTimes(2);
    t.advance(3 * MIN);
    t.service.tick();
    await vi.waitFor(() => expect(t.scanner).toHaveBeenCalledTimes(3));
  });

  it('caps the limit', async () => {
    const t = setup();
    await t.service.scanNow();
    expect(t.service.payload(64, 0).holders).toHaveLength(1);
    expect(t.service.payload(64, 5_000).holders).toHaveLength(3);
  });
});
