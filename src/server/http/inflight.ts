import { HttpError } from './params.js';

/** Chain-backed reads of one route family running at once. */
export const INFLIGHT_MAX = 2;
/** How long a request waits for a slot before it is turned away. */
export const INFLIGHT_WAIT_MS = 2_000;
/** Requests waiting per family; more are turned away at once. */
const INFLIGHT_QUEUE_MAX = 16;
const RETRY_AFTER_S = 2;

/** 503 with Retry-After for a request turned away by an InflightLimiter. */
export function busy(): HttpError {
  return new HttpError(503, 'busy, try again in a moment', { 'Retry-After': String(RETRY_AFTER_S) });
}

interface Waiter {
  resolve: () => void;
  timer: NodeJS.Timeout;
}

/**
 * Caps the chain-backed work of one route family (quotes, account pages, uncached subnet
 * details): at most `max` run at once; up to 16 more wait for a slot for at most
 * `waitMs`, first come first served; the rest get busy() (503, Retry-After: 2). A slow
 * or rate-limited RPC node then holds a few requests instead of piling up hundreds.
 */
export class InflightLimiter {
  #active = 0;
  readonly #queue: Waiter[] = [];

  constructor(
    readonly max = INFLIGHT_MAX,
    readonly waitMs = INFLIGHT_WAIT_MS,
    readonly queueMax = INFLIGHT_QUEUE_MAX,
  ) {}

  /** Requests running and waiting (for tests and status). */
  get load(): { active: number; waiting: number } {
    return { active: this.#active, waiting: this.#queue.length };
  }

  /** Runs `fn` in a slot; rejects with busy() when none frees up in time. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.#acquire();
    try {
      return await fn();
    } finally {
      this.#release();
    }
  }

  #acquire(): Promise<void> {
    if (this.#active < this.max) {
      this.#active++;
      return Promise.resolve();
    }
    if (this.#queue.length >= this.queueMax || this.waitMs <= 0) return Promise.reject(busy());
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        timer: setTimeout(() => {
          const i = this.#queue.indexOf(waiter);
          if (i >= 0) this.#queue.splice(i, 1);
          reject(busy());
        }, this.waitMs),
      };
      this.#queue.push(waiter);
    });
  }

  #release(): void {
    const next = this.#queue.shift();
    if (next) {
      // the slot passes straight to the next waiter
      clearTimeout(next.timer);
      next.resolve();
      return;
    }
    this.#active--;
  }
}

/** One limiter per route family of chain-backed reads. */
export interface InflightLimits {
  /** GET /api/subnets/:netuid/quote (runtime-simulated swaps). */
  quote: InflightLimiter;
  /** GET /api/subnets/:netuid when its chain part is not cached. */
  subnets: InflightLimiter;
  /** GET /api/accounts/:address when the account is not cached. */
  accounts: InflightLimiter;
}

/** Fresh limiters with the defaults (2 at once, 2 s wait). */
export function createInflightLimits(): InflightLimits {
  return { quote: new InflightLimiter(), subnets: new InflightLimiter(), accounts: new InflightLimiter() };
}
