import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig, BootstrapPayload, PublicUser, ServerStatus } from '../../shared/types';
import { ApiError } from './api';
import {
  acceptMergeOffer,
  authErrorField,
  authErrorText,
  changePassword,
  deleteAccount,
  dismissMergeOffer,
  mergeOfferText,
  newPasswordProblem,
  sentence,
  signIn,
  signOut,
  signUp,
  useMergeOffer,
  usernameProblem,
  waitText,
} from './auth';
import { toast } from './notify';
import { applyBootstrap, getState, GUEST_CONFIG_KEY, resetStore } from './store';
import { AUTH_EPOCH_KEY } from './stream';

vi.mock('./notify', async (importOriginal) => ({ ...(await importOriginal<typeof import('./notify')>()), toast: vi.fn(() => 0) }));
// The hook is a plain read outside React.
vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), useSyncExternalStore: (_s: unknown, get: () => unknown) => get() }));

const status = {
  version: 'test',
  startedAt: 0,
  chain: { connected: true, endpoint: null, archiveConnected: false, specVersion: 1, bestBlock: 100, finalizedBlock: 98 },
  indexer: { lastBlock: 98, lagBlocks: 0, backfilling: false, backfillRemaining: 0, oldestBlock: 1, oldestTs: 0, txCount: 0 },
  market: { lastSnapshotBlock: 100, lastSnapshotAt: 0, subnetCount: 1, historyReady: true, historyProgress: 1 },
  notify: { telegram: false, discord: true },
  auth: false,
} satisfies ServerStatus;

const ALICE: PublicUser = { id: 1, username: 'alice', createdAt: 0 };

function config(updatedAt: number, watch: number[], wallets: string[] = []): AppConfig {
  return {
    version: 1,
    watchlist: watch.map((netuid) => ({ netuid, note: '', largeTxTao: null })),
    wallets: wallets.map((address) => ({ address, label: '', notify: true })),
    alerts: {
      largeTx: { enabled: true, scope: 'watchlist', minTao: 25, minPoolPct: 0.005, push: true },
      whaleTao: 50,
      owner: { enabled: true, scope: 'watchlist', minTao: 1, sellsOnly: false, push: true },
      wallets: { enabled: true, minTao: 0, push: true },
      priceMove: { enabled: true, scope: 'watchlist', pct: 5, window: '1h', push: false },
      liquidity: { enabled: true, scope: 'watchlist', pct: 10, push: true },
      emissionGate: { enabled: true, scope: 'watchlist', push: false },
      priceLevels: [],
      network: { enabled: true, push: false },
    },
    updatedAt,
  };
}

function guestBootstrap(cfg: AppConfig): BootstrapPayload {
  return {
    status,
    network: null,
    config: cfg,
    subnets: [],
    unreadAlerts: 0,
    account: { user: null, signupOpen: true, limits: { watchlist: 64, wallets: 50, priceLevels: 50, notes: 200 }, password: { minLength: 8, maxLength: 128 } },
  };
}

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => {
      m.delete(k);
    },
    setItem: (k, v) => {
      m.set(k, String(v));
    },
  };
}

interface Call {
  method: string;
  url: string;
  body: unknown;
}

/** Answers each request with the next handler's result, recording what was sent. */
function fakeServer(handler: (call: Call) => { status?: number; body: unknown }): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const call = { method: init?.method ?? 'GET', url, body: init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined };
      calls.push(call);
      const r = handler(call);
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { 'Content-Type': 'application/json' } });
    }),
  );
  return calls;
}

const watched = (): number[] => getState().config?.watchlist.map((w) => w.netuid) ?? [];

describe('auth actions', () => {
  beforeEach(() => {
    resetStore();
    dismissMergeOffer();
    vi.mocked(toast).mockClear();
    vi.stubGlobal('localStorage', memoryStorage());
  });
  afterEach(() => vi.unstubAllGlobals());

  it('signs in: switches to the account, tells other tabs, and offers what this browser has that the account lacks', async () => {
    applyBootstrap(guestBootstrap(config(1, [1])));
    localStorage.setItem(GUEST_CONFIG_KEY, JSON.stringify(config(5, [1, 64, 8], ['5Guest'])));
    const calls = fakeServer(() => ({ body: { user: ALICE, config: config(3, [64]) } }));

    await signIn('  alice ', 'secret-pass');
    expect(calls[0]).toEqual({ method: 'POST', url: '/api/auth/signin', body: { username: 'alice', password: 'secret-pass' } });
    expect(getState().account?.user).toEqual(ALICE);
    expect(watched()).toEqual([64]);
    expect(Number(localStorage.getItem(AUTH_EPOCH_KEY))).toBeGreaterThan(0);

    const offer = useMergeOffer();
    expect(offer?.userId).toBe(1);
    expect(offer && mergeOfferText(offer.extras)).toBe('Add 2 subnets and 1 wallet from this browser to your account?');
  });

  it('merges the offer into the account with one save', async () => {
    applyBootstrap(guestBootstrap(config(1, [1])));
    localStorage.setItem(GUEST_CONFIG_KEY, JSON.stringify(config(5, [1, 64], ['5Guest'])));
    const calls = fakeServer((call) =>
      call.url === '/api/auth/signin'
        ? { body: { user: ALICE, config: config(3, [64]) } }
        : { body: { ...(call.body as AppConfig), updatedAt: 9 } },
    );
    await signIn('alice', 'secret-pass');
    await expect(acceptMergeOffer()).resolves.toBe(true);
    const put = calls.find((c) => c.method === 'PUT');
    expect((put?.body as AppConfig).watchlist.map((w) => w.netuid)).toEqual([64, 1]);
    expect((put?.body as AppConfig).wallets.map((w) => w.address)).toEqual(['5Guest']);
    expect(watched()).toEqual([64, 1]);
    expect(useMergeOffer()).toBeNull();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'success', title: 'Added 1 subnet and 1 wallet to your account' }));
    // The guest copy stays for when they sign out.
    expect(localStorage.getItem(GUEST_CONFIG_KEY)).not.toBeNull();
  });

  it('makes no offer when the account already has everything', async () => {
    applyBootstrap(guestBootstrap(config(1, [1])));
    localStorage.setItem(GUEST_CONFIG_KEY, JSON.stringify(config(5, [64])));
    fakeServer(() => ({ body: { user: ALICE, config: config(3, [64, 4]) } }));
    await signIn('alice', 'secret-pass');
    expect(useMergeOffer()).toBeNull();
  });

  it('signs up with or without the guest config', async () => {
    applyBootstrap(guestBootstrap(config(1, [1])));
    const guest = config(5, [7]);
    localStorage.setItem(GUEST_CONFIG_KEY, JSON.stringify(guest));
    const calls = fakeServer((call) => ({ status: 201, body: { user: ALICE, config: (call.body as { config?: AppConfig }).config ?? config(2, [0]) } }));

    await signUp('alice', 'secret-pass', { importGuest: true });
    expect(calls[0].body).toEqual({ username: 'alice', password: 'secret-pass', config: guest });
    expect(watched()).toEqual([7]);

    resetStore();
    applyBootstrap(guestBootstrap(config(1, [1])));
    await signUp('alice', 'secret-pass', { importGuest: false });
    expect(calls[1].body).toEqual({ username: 'alice', password: 'secret-pass' });
    expect(watched()).toEqual([0]);
  });

  it('signs out to the guest config, also when the session had already ended', async () => {
    localStorage.setItem(GUEST_CONFIG_KEY, JSON.stringify(config(5, [9])));
    applyBootstrap({ ...guestBootstrap(config(3, [64])), account: { ...guestBootstrap(config(3, [64])).account, user: ALICE } });
    fakeServer(() => ({ status: 401, body: { error: 'sign in first' } }));
    await signOut();
    expect(getState().account?.user).toBeNull();
    expect(watched()).toEqual([9]);
  });

  it('keeps the user signed in when signing out fails for another reason', async () => {
    applyBootstrap({ ...guestBootstrap(config(3, [64])), account: { ...guestBootstrap(config(3, [64])).account, user: ALICE } });
    fakeServer(() => ({ status: 500, body: { error: 'database is locked' } }));
    await expect(signOut()).rejects.toThrow('database is locked');
    expect(getState().account?.user).toEqual(ALICE);
  });

  it('changes the password and deletes the account', async () => {
    applyBootstrap({ ...guestBootstrap(config(3, [64])), account: { ...guestBootstrap(config(3, [64])).account, user: ALICE } });
    const calls = fakeServer(() => ({ body: { ok: true } }));
    await changePassword('old-pass-1', 'new-pass-2');
    expect(calls[0]).toEqual({ method: 'POST', url: '/api/auth/password', body: { current: 'old-pass-1', next: 'new-pass-2' } });
    expect(getState().account?.user).toEqual(ALICE);

    await deleteAccount('new-pass-2');
    expect(calls[1]).toEqual({ method: 'DELETE', url: '/api/account', body: { password: 'new-pass-2' } });
    expect(getState().account?.user).toBeNull();
  });
});

describe('auth error text', () => {
  it('rounds waits up to readable units', () => {
    expect(waitText(1)).toBe('1 second');
    expect(waitText(42)).toBe('42 seconds');
    expect(waitText(61)).toBe('2 minutes');
    expect(waitText(900)).toBe('15 minutes');
    expect(waitText(3600)).toBe('1 hour');
    expect(waitText(3601)).toBe('2 hours');
  });

  it('turns server errors into sentences for the form', () => {
    expect(sentence('username is taken')).toBe('Username is taken.');
    expect(sentence('Done!')).toBe('Done!');
    expect(authErrorText(new ApiError(429, 'too many failed attempts', 120))).toBe('Too many failed attempts. Try again in 2 minutes.');
    expect(authErrorText(new ApiError(429, 'too many new accounts'))).toBe('Too many new accounts. Try again later.');
    expect(authErrorText(new ApiError(429, '429 Too Many Requests', 5))).toBe('Too many attempts. Try again in 5 seconds.');
    expect(authErrorText(new ApiError(400, 'password must be 8 to 128 characters'))).toBe('Password must be 8 to 128 characters.');
    expect(authErrorText(new ApiError(403, 'cross-origin request refused'))).toMatch(/another site/);
    expect(authErrorText(new ApiError(403, 'current password is wrong'))).toBe('Current password is wrong.');
    expect(authErrorText(new ApiError(403, 'sign-up is closed on this server'))).toBe('Sign-up is closed on this server.');
    expect(authErrorText(new ApiError(0, 'Cannot reach the server'))).toBe('Cannot reach the server.');
  });

  it('finds the field a server answer is about', () => {
    expect(authErrorField(new ApiError(409, 'that username is taken'))).toBe('username');
    expect(authErrorField(new ApiError(400, 'that username is reserved; choose another'))).toBe('username');
    expect(authErrorField(new ApiError(400, 'password must not be the same as the username'))).toBe('password');
    expect(authErrorField(new ApiError(403, 'current password is wrong'))).toBe('password');
    expect(authErrorField(new ApiError(403, 'cross-origin request refused'))).toBeNull();
    expect(authErrorField(new ApiError(401, 'wrong username or password'))).toBeNull();
    expect(authErrorField(new ApiError(400, 'watchlist has more than 64 subnets'))).toBeNull();
  });
});

describe('form checks', () => {
  it('follows the server rules for new usernames', () => {
    expect(usernameProblem('alice')).toBeNull();
    expect(usernameProblem('  a.b-c_9  ')).toBeNull();
    expect(usernameProblem('')).toBe('Choose a username.');
    expect(usernameProblem('ab')).toMatch(/3 to 32/);
    expect(usernameProblem('a'.repeat(33))).toMatch(/3 to 32/);
    expect(usernameProblem('_alice')).toMatch(/Start with a letter or a digit/);
    expect(usernameProblem('al ice')).toMatch(/Use only letters/);
    expect(usernameProblem('Admin')).toMatch(/reserved/);
  });

  it('follows the server rules for new passwords', () => {
    const bounds = { minLength: 8, maxLength: 12 };
    expect(newPasswordProblem('correct-h', 'alice', bounds)).toBeNull();
    expect(newPasswordProblem('', 'alice', bounds)).toBe('Choose a password.');
    expect(newPasswordProblem('short', 'alice', bounds)).toBe('Use at least 8 characters.');
    expect(newPasswordProblem('much-too-long-1', 'alice', bounds)).toBe('Use at most 12 characters.');
    expect(newPasswordProblem(' Alice.Smith ', 'alice.smith', { minLength: 8, maxLength: 128 })).toMatch(/not your username/);
  });
});
