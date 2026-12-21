import { describe, expect, it } from 'vitest';
import { InflightLimiter, busy } from './inflight.js';
import { HttpError } from './params.js';

/** A task that runs until released. */
function gate(): { promise: Promise<void>; release: () => void } {
  let release = (): void => undefined;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('InflightLimiter', () => {
  it('runs at most max at once and hands each freed slot to the next waiter in order', async () => {
    const limiter = new InflightLimiter(2, 1_000);
    const started: number[] = [];
    const gates = [gate(), gate(), gate(), gate()];
    const runs = gates.map((g, i) =>
      limiter.run(async () => {
        started.push(i);
        await g.promise;
        return i;
      }),
    );
    await tick();
    expect(started).toEqual([0, 1]);
    expect(limiter.load).toEqual({ active: 2, waiting: 2 });
    gates[1].release();
    await tick();
    expect(started).toEqual([0, 1, 2]);
    expect(limiter.load).toEqual({ active: 2, waiting: 1 });
    gates[0].release();
    gates[2].release();
    gates[3].release();
    expect(await Promise.all(runs)).toEqual([0, 1, 2, 3]);
    expect(limiter.load).toEqual({ active: 0, waiting: 0 });
  });

  it('turns a request away with 503 and Retry-After when no slot frees up in time', async () => {
    const limiter = new InflightLimiter(1, 20);
    const g = gate();
    const first = limiter.run(() => g.promise);
    const waited = limiter.run(async () => 'never');
    await expect(waited).rejects.toMatchObject({ status: 503, message: 'busy, try again in a moment', headers: { 'Retry-After': '2' } });
    expect(limiter.load).toEqual({ active: 1, waiting: 0 });
    g.release();
    await first;
    expect(await limiter.run(async () => 'next')).toBe('next');
  });

  it('turns requests away at once beyond the queue or without a wait', async () => {
    const g = gate();
    const queued = new InflightLimiter(1, 1_000, 1);
    const first = queued.run(() => g.promise);
    const second = queued.run(async () => 2);
    await expect(queued.run(async () => 3)).rejects.toBeInstanceOf(HttpError);
    const noWait = new InflightLimiter(1, 0);
    const held = noWait.run(() => g.promise);
    await expect(noWait.run(async () => 1)).rejects.toEqual(busy());
    g.release();
    await Promise.all([first, held]);
    expect(await second).toBe(2);
  });

  it('frees the slot when the task fails', async () => {
    const limiter = new InflightLimiter(1, 0);
    await expect(limiter.run(() => Promise.reject(new Error('rpc down')))).rejects.toThrow('rpc down');
    expect(limiter.load).toEqual({ active: 0, waiting: 0 });
    expect(await limiter.run(async () => 'ok')).toBe('ok');
  });
});
