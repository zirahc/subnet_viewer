import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlertRecord, AppConfig, BootstrapPayload, ConfigLimits, PublicUser, ServerStatus, SubnetSummary, TxRecord } from '../../shared/types';
import { toast } from './notify';
import {
  addToWatchlist,
  applyAlert,
  applyBlockTxs,
  applyBootstrap,
  applyGuestConfigStorage,
  applyRemoteConfig,
  applySignedIn,
  applySignedOut,
  applySnapshot,
  applyTabVisible,
  applyTxsMessage,
  dropOrphanPending,
  ensureTapeTxs,
  getState,
  GUEST_CONFIG_KEY,
  loadRecentAlerts,
  mergeAlerts,
  mergeTxPage,
  replaceConfig,
  resetStore,
  selectIsGuest,
  selectLivePrice,
  selectRoom,
  setSessionLostHandler,
  subnetsRefreshDelay,
  updateConfig,
} from './store';

// Toasts are asserted, not shown.
vi.mock('./notify', async (importOriginal) => ({ ...(await importOriginal<typeof import('./notify')>()), toast: vi.fn(() => 0) }));

function tx(block: number, eventIndex: number, over: Partial<TxRecord> = {}): TxRecord {
  const leg = over.leg ?? 0;
  return {
    id: `${block}-${eventIndex}-${leg}`,
    block,
    ts: block * 12_000,
    extIndex: 1,
    extHash: null,
    eventIndex,
    leg,
    kind: 'buy',
    side: 'buy',
    netuid: 64,
    originNetuid: null,
    destNetuid: null,
    coldkey: '5Coldkey',
    destColdkey: null,
    hotkey: null,
    destHotkey: null,
    tao: 1,
    alpha: 20,
    fee: 0,
    feeUnit: 'tao',
    price: 0.05,
    poolPct: 0.0001,
    call: null,
    signer: null,
    shielded: false,
    success: true,
    via: null,
    orderType: null,
    isOwner: false,
    final: true,
    ...over,
  };
}

const ids = (rows: readonly TxRecord[]): string[] => rows.map((r) => `${r.id}${r.final ? '' : '?'}`);

describe('applyBlockTxs', () => {
  it('inserts fast rows newest first', () => {
    const ring = [tx(100, 2), tx(99, 5)];
    const next = applyBlockTxs(ring, 101, false, [tx(101, 3, { final: false }), tx(101, 7, { final: false })], 10);
    expect(ids(next)).toEqual(['101-7-0?', '101-3-0?', '100-2-0', '99-5-0']);
  });

  it('replaces earlier fast rows of the same block with newer fast rows', () => {
    const ring = [tx(101, 3, { final: false }), tx(100, 2)];
    const next = applyBlockTxs(ring, 101, false, [tx(101, 4, { final: false })], 10);
    expect(ids(next)).toEqual(['101-4-0?', '100-2-0']);
  });

  it('replaces all rows of the block with final rows', () => {
    const ring = [tx(101, 3, { final: false }), tx(101, 9, { final: false }), tx(100, 2)];
    const next = applyBlockTxs(ring, 101, true, [tx(101, 3)], 10);
    expect(ids(next)).toEqual(['101-3-0', '100-2-0']);
  });

  it('ignores fast rows once the block is final', () => {
    const ring = [tx(101, 3), tx(100, 2)];
    expect(applyBlockTxs(ring, 101, false, [tx(101, 8, { final: false })], 10)).toBe(ring);
  });

  it('drops pending rows of older blocks (forks) but keeps newer pending rows', () => {
    const ring = [tx(103, 1, { final: false }), tx(101, 1, { final: false }), tx(100, 2)];
    const next = applyBlockTxs(ring, 102, true, [tx(102, 4)], 10);
    expect(ids(next)).toEqual(['103-1-0?', '102-4-0', '100-2-0']);
  });

  it('caps the ring and returns the same array when nothing changes', () => {
    const ring = [tx(100, 3), tx(100, 2), tx(100, 1)];
    expect(ids(applyBlockTxs(ring, 101, true, [tx(101, 1)], 3))).toEqual(['101-1-0', '100-3-0', '100-2-0']);
    expect(applyBlockTxs(ring, 105, true, [], 3)).toBe(ring);
  });
});

describe('applyTxsMessage', () => {
  it('routes rows to existing subnet rings and all rows to the global ring', () => {
    const sn64 = [tx(100, 1)];
    const sn4 = [tx(100, 2, { netuid: 4 })];
    const rings = { byNetuid: new Map([[64, sn64], [4, sn4]]), global: [] as TxRecord[] };
    const msg = { block: 101, final: true, txs: [tx(101, 1), tx(101, 2, { netuid: 8 }), tx(101, 3, { netuid: null, kind: 'tao_transfer' })] };
    const next = applyTxsMessage(rings, msg);
    expect(ids(next.byNetuid.get(64) ?? [])).toEqual(['101-1-0', '100-1-0']);
    expect(next.byNetuid.get(4)).toBe(sn4);
    expect(next.byNetuid.has(8)).toBe(false);
    expect(ids(next.global)).toEqual(['101-3-0', '101-2-0', '101-1-0']);
  });

  it('clears fast rows of a block on every ring when the final block has none for it', () => {
    const sn64 = [tx(101, 1, { final: false }), tx(100, 1)];
    const rings = { byNetuid: new Map([[64, sn64]]), global: [...sn64] };
    const next = applyTxsMessage(rings, { block: 101, final: true, txs: [tx(101, 5, { netuid: 4 })] });
    expect(ids(next.byNetuid.get(64) ?? [])).toEqual(['100-1-0']);
    expect(ids(next.global)).toEqual(['101-5-0', '100-1-0']);
  });
});

describe('applyTxsMessage: whale tape', () => {
  const msg = (txs: TxRecord[]) => ({ block: 101, final: true, txs });

  it('takes whale trades only: size or 1% of the pool, never transfers or root', () => {
    const rings = { byNetuid: new Map<number, readonly TxRecord[]>(), global: [] as TxRecord[], tape: [] as TxRecord[] };
    const next = applyTxsMessage(
      rings,
      msg([
        tx(101, 1, { tao: 60 }),
        tx(101, 2, { tao: 5, poolPct: 0.012 }),
        tx(101, 3, { tao: 10 }),
        tx(101, 4, { tao: 500, kind: 'tao_transfer', side: 'neutral', netuid: null }),
        tx(101, 5, { tao: 500, kind: 'root_stake', side: 'buy', netuid: 0 }),
        tx(101, 6, { tao: 80, success: false }),
      ]),
      50,
    );
    expect(ids(next.tape ?? [])).toEqual(['101-2-0', '101-1-0']);
    expect(next.global).toHaveLength(6);
  });

  it('follows the whale size it is given and leaves a missing tape alone', () => {
    const rings = { byNetuid: new Map<number, readonly TxRecord[]>(), global: [] as TxRecord[], tape: [] as TxRecord[] };
    expect(ids(applyTxsMessage(rings, msg([tx(101, 1, { tao: 60 })]), 100).tape ?? [])).toEqual([]);
    expect(applyTxsMessage({ byNetuid: rings.byNetuid, global: [] }, msg([tx(101, 1, { tao: 60 })])).tape).toBeUndefined();
  });
});

describe('subnetsRefreshDelay', () => {
  it('adds up to 3 s of jitter to the debounce', () => {
    expect(subnetsRefreshDelay(() => 0)).toBe(750);
    expect(subnetsRefreshDelay(() => 0.5)).toBe(2250);
    expect(subnetsRefreshDelay(() => 0.999)).toBeLessThanOrEqual(3750);
    expect(subnetsRefreshDelay(() => 0, 0)).toBe(0);
  });
});

describe('mergeTxPage / dropOrphanPending / mergeAlerts', () => {
  it('merges a fetched page, superseding pending rows of its blocks', () => {
    const ring = [tx(105, 1, { final: false }), tx(102, 1, { final: false }), tx(101, 1)];
    const page = [tx(102, 2), tx(101, 1), tx(99, 1)];
    expect(ids(mergeTxPage(ring, page, 10))).toEqual(['105-1-0?', '102-2-0', '101-1-0', '99-1-0']);
    expect(mergeTxPage(ring, [], 10)).toBe(ring);
  });

  it('drops pending rows the index has passed', () => {
    const ring = [tx(110, 1, { final: false }), tx(104, 1, { final: false }), tx(103, 1)];
    expect(ids(dropOrphanPending(ring, 105))).toEqual(['110-1-0?', '103-1-0']);
    const clean = [tx(103, 1)];
    expect(dropOrphanPending(clean, 105)).toBe(clean);
  });

  it('merges alerts by id, newest first', () => {
    const a = (id: number, read = false) => ({
      id,
      ts: id,
      block: null,
      kind: 'large_tx' as const,
      severity: 'info' as const,
      netuid: 64,
      address: null,
      title: `a${id}`,
      body: '',
      txId: null,
      read,
    });
    expect(mergeAlerts([a(3), a(1)], [a(2), a(3, true)]).map((x) => [x.id, x.read])).toEqual([
      [3, true],
      [2, false],
      [1, false],
    ]);
  });
});

const status: ServerStatus = {
  version: 'test',
  startedAt: 0,
  chain: { connected: true, endpoint: null, archiveConnected: false, specVersion: 1, bestBlock: 100, finalizedBlock: 98 },
  indexer: { lastBlock: 98, lagBlocks: 0, backfilling: false, backfillRemaining: 0, oldestBlock: 1, oldestTs: 0, txCount: 0 },
  market: { lastSnapshotBlock: 100, lastSnapshotAt: 0, subnetCount: 1, historyReady: true, historyProgress: 1 },
  notify: { telegram: false, discord: false },
  auth: false,
};

function config(updatedAt: number, watch: number[] = [64]): AppConfig {
  return {
    version: 1,
    watchlist: watch.map((netuid) => ({ netuid, note: '', largeTxTao: null })),
    wallets: [],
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

const ALICE: PublicUser = { id: 1, username: 'alice', createdAt: 0 };
const BOB: PublicUser = { id: 2, username: 'bob', createdAt: 0 };
const LIMITS: ConfigLimits = { watchlist: 64, wallets: 50, priceLevels: 50, notes: 200 };

/** A signed-in bootstrap by default; pass user null for a guest. */
function bootstrap(cfg: AppConfig, user: PublicUser | null = ALICE, opts: { unread?: number; limits?: ConfigLimits } = {}): BootstrapPayload {
  return {
    status,
    network: null,
    config: cfg,
    subnets: [],
    unreadAlerts: opts.unread ?? 2,
    account: { user, signupOpen: true, limits: opts.limits ?? LIMITS, password: { minLength: 8, maxLength: 128 } },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** In-memory localStorage (the tests run in node). */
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

function alert(id: number, read = false): AlertRecord {
  return { id, ts: 0, block: null, kind: 'owner', severity: 'critical', netuid: 64, address: null, title: `a${id}`, body: '', txId: null, read };
}

/** A fetch whose responses are released by hand, in call order. */
function deferredFetch(): { fetch: ReturnType<typeof vi.fn>; release: (body: unknown, status?: number) => void } {
  const pending: Array<(r: Response) => void> = [];
  const fetch = vi.fn(() => new Promise<Response>((resolve) => pending.push(resolve)));
  return { fetch, release: (body, code = 200) => pending.shift()?.(jsonResponse(body, code)) };
}

const watched = (): number[] => getState().config?.watchlist.map((w) => w.netuid) ?? [];

describe('store actions', () => {
  beforeEach(() => resetStore());
  afterEach(() => vi.unstubAllGlobals());

  it('applies the bootstrap payload', () => {
    applyBootstrap(bootstrap(config(1)));
    const s = getState();
    expect(s.boot).toBe('ready');
    expect(s.unreadAlerts).toBe(2);
    expect(s.bestBlock).toBe(100);
    expect(s.config?.watchlist.map((w) => w.netuid)).toEqual([64]);
  });

  it('saves config optimistically and adopts the server result', async () => {
    applyBootstrap(bootstrap(config(1)));
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body)) as AppConfig;
      return jsonResponse({ ...sent, updatedAt: 2 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const done = addToWatchlist([4, 64]);
    expect(getState().config?.watchlist.map((w) => w.netuid)).toEqual([64, 4]);
    expect(getState().configSaving).toBe(true);
    await expect(done).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getState().config?.updatedAt).toBe(2);
    expect(getState().configSaving).toBe(false);
  });

  it('rolls back to the last confirmed config when the save fails', async () => {
    applyBootstrap(bootstrap(config(1)));
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'watchlist too long' }, 400)));
    const ok = await updateConfig((c) => ({ ...c, watchlist: [] }));
    expect(ok).toBe(false);
    expect(getState().config?.watchlist.map((w) => w.netuid)).toEqual([64]);
  });

  it('ignores older remote configs and counts new unread alerts once', () => {
    applyBootstrap(bootstrap(config(5)));
    applyRemoteConfig(config(3, [1]));
    expect(getState().config?.updatedAt).toBe(5);
    applyRemoteConfig(config(6, [1]));
    expect(getState().config?.watchlist.map((w) => w.netuid)).toEqual([1]);

    applyAlert(alert(9));
    applyAlert(alert(9));
    expect(getState().unreadAlerts).toBe(3);
  });

  it('prefers the tick price unless the summary is newer', () => {
    const s = getState();
    const summary = { price: 0.05, updatedBlock: 200 } as unknown as SubnetSummary;
    const withSummary = { ...s, subnets: new Map([[64, summary]]) };
    expect(selectLivePrice({ ...withSummary, live: { block: 201, ts: 0, prices: new Map([[64, 0.06]]) } }, 64)).toBe(0.06);
    expect(selectLivePrice({ ...withSummary, live: { block: 199, ts: 0, prices: new Map([[64, 0.04]]) } }, 64)).toBe(0.05);
    expect(selectLivePrice(withSummary, 7)).toBeNull();
  });
});

describe('guest mode', () => {
  beforeEach(() => {
    resetStore();
    vi.mocked(toast).mockClear();
    vi.stubGlobal('localStorage', memoryStorage());
  });
  afterEach(() => vi.unstubAllGlobals());

  it('starts from the server guest default and stores nothing until the first edit', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    applyBootstrap(bootstrap(config(1, [1, 2]), null));
    expect(selectIsGuest(getState())).toBe(true);
    expect(getState().unreadAlerts).toBe(0);
    expect(watched()).toEqual([1, 2]);
    expect(localStorage.getItem(GUEST_CONFIG_KEY)).toBeNull();

    await expect(addToWatchlist([3])).resolves.toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getState().configSaving).toBe(false);
    expect(watched()).toEqual([1, 2, 3]);
    const stored = JSON.parse(localStorage.getItem(GUEST_CONFIG_KEY) ?? 'null') as AppConfig;
    expect(stored.watchlist.map((w) => w.netuid)).toEqual([1, 2, 3]);
    expect(stored.updatedAt).toBeGreaterThan(1);
  });

  it('starts from a stored copy when it is shape-valid, else from the default', () => {
    localStorage.setItem(GUEST_CONFIG_KEY, JSON.stringify(config(5, [9])));
    applyBootstrap(bootstrap(config(1, [1, 2]), null));
    expect(watched()).toEqual([9]);

    resetStore();
    localStorage.setItem(GUEST_CONFIG_KEY, JSON.stringify({ ...config(5, [9]), watchlist: [{ netuid: 'x' }] }));
    applyBootstrap(bootstrap(config(1, [1, 2]), null));
    expect(watched()).toEqual([1, 2]);
  });

  it('follows guest edits made in other tabs and ignores them when signed in', () => {
    applyBootstrap(bootstrap(config(1, [1]), null));
    applyGuestConfigStorage(JSON.stringify(config(7, [4, 5])));
    expect(watched()).toEqual([4, 5]);
    // A copy this tab cannot read is ignored; a removed copy falls back to the default.
    applyGuestConfigStorage('{"version":1}');
    expect(watched()).toEqual([4, 5]);
    applyGuestConfigStorage(null);
    expect(watched()).toEqual([1]);

    applyBootstrap(bootstrap(config(3, [64])));
    applyGuestConfigStorage(JSON.stringify(config(8, [8])));
    expect(watched()).toEqual([64]);
  });

  it('keeps the guest copy across sign-in and sign-out', async () => {
    applyBootstrap(bootstrap(config(1, [1]), null));
    await addToWatchlist([2]);
    applySignedIn(ALICE, config(10, [64]));
    expect(selectIsGuest(getState())).toBe(false);
    expect(watched()).toEqual([64]);
    expect(JSON.parse(localStorage.getItem(GUEST_CONFIG_KEY) ?? 'null')).not.toBeNull();
    applySignedOut();
    expect(selectIsGuest(getState())).toBe(true);
    expect(watched()).toEqual([1, 2]);
  });

  it('ignores server config messages and alerts while a guest', () => {
    applyBootstrap(bootstrap(config(1, [1]), null));
    applyRemoteConfig(config(99, [64]));
    applyAlert(alert(1));
    expect(watched()).toEqual([1]);
    expect(getState().alerts).toEqual([]);
    expect(getState().unreadAlerts).toBe(0);
  });

  it('checks a restored backup here: shape and limits', async () => {
    applyBootstrap(bootstrap(config(1, [1]), null, { limits: { ...LIMITS, watchlist: 2 } }));
    await expect(replaceConfig(config(5, [1, 2, 3]))).rejects.toThrow('It has 3 subnets. The watchlist holds up to 2.');
    await expect(replaceConfig({ ...config(5, [7]), wallets: [{ address: 5 }] } as unknown as AppConfig)).rejects.toThrow(/values/);
    await expect(replaceConfig(config(5, [7]))).resolves.toMatchObject({ version: 1 });
    expect(watched()).toEqual([7]);
    expect(JSON.parse(localStorage.getItem(GUEST_CONFIG_KEY) ?? 'null')).toMatchObject({ watchlist: [{ netuid: 7 }] });
  });
});

describe('account limits', () => {
  beforeEach(() => {
    resetStore();
    vi.mocked(toast).mockClear();
    vi.stubGlobal('localStorage', memoryStorage());
  });
  afterEach(() => vi.unstubAllGlobals());

  const small: ConfigLimits = { watchlist: 3, wallets: 1, priceLevels: 1, notes: 1 };

  it('refuses a guest edit that grows a list past its limit, with a toast', async () => {
    applyBootstrap(bootstrap(config(1, [1, 2]), null, { limits: small }));
    expect(selectRoom(getState(), 'watchlist')).toBe(1);
    await expect(addToWatchlist([3, 4])).resolves.toBe(false);
    expect(watched()).toEqual([1, 2]);
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ tone: 'warning', title: 'Watchlist is full', body: 'The watchlist holds up to 3 subnets, so 1 more fits.' }),
    );
    await expect(addToWatchlist([3])).resolves.toBe(true);
    expect(selectRoom(getState(), 'watchlist')).toBe(0);

    const wallet = { address: '5Fa', label: '', notify: true };
    await expect(updateConfig((c) => ({ ...c, wallets: [wallet] }))).resolves.toBe(true);
    await expect(updateConfig((c) => ({ ...c, wallets: [...c.wallets, { ...wallet, address: '5Fb' }] }))).resolves.toBe(false);
    const level = { id: 'l1', netuid: 1, direction: 'above' as const, price: 1, once: false, enabled: true };
    await expect(updateConfig((c) => ({ ...c, alerts: { ...c.alerts, priceLevels: [level, { ...level, id: 'l2' }] } }))).resolves.toBe(false);
    expect(getState().config?.alerts.priceLevels).toEqual([]);
  });

  it('refuses a signed-in edit before sending it, and still allows shrinking an over-limit list', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => jsonResponse({ ...(JSON.parse(String(init?.body)) as AppConfig), updatedAt: 9 }));
    vi.stubGlobal('fetch', fetchMock);
    applyBootstrap(bootstrap(config(1, [1, 2, 3, 4]), ALICE, { limits: small }));
    await expect(addToWatchlist([5])).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(updateConfig((c) => ({ ...c, watchlist: c.watchlist.slice(1) }))).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(watched()).toEqual([2, 3, 4]);
  });
});

describe('user switch', () => {
  beforeEach(() => {
    resetStore();
    vi.mocked(toast).mockClear();
    vi.stubGlobal('localStorage', memoryStorage());
  });
  afterEach(() => {
    setSessionLostHandler(null);
    vi.unstubAllGlobals();
  });

  it('resets alerts and the unread count when another user signs in', () => {
    applyBootstrap(bootstrap(config(1), ALICE, { unread: 2 }));
    applyAlert(alert(5));
    expect(getState().alerts).toHaveLength(1);
    expect(getState().unreadAlerts).toBe(3);

    // A reconnect for the same user keeps them.
    applyBootstrap(bootstrap(config(1), ALICE, { unread: 3 }));
    expect(getState().alerts).toHaveLength(1);

    applyBootstrap(bootstrap(config(1, [7]), BOB, { unread: 0 }));
    const s = getState();
    expect(s.account?.user?.username).toBe('bob');
    expect(s.alerts).toEqual([]);
    expect(s.alertsSeed).toBe('idle');
    expect(s.unreadAlerts).toBe(0);
    expect(watched()).toEqual([7]);
  });

  it("takes the new user's config even when the previous one was newer", () => {
    applyBootstrap(bootstrap(config(50, [1]), ALICE));
    applyBootstrap(bootstrap(config(10, [2]), BOB));
    expect(watched()).toEqual([2]);
    applyBootstrap(bootstrap(config(5, [3]), null));
    expect(watched()).toEqual([3]);
  });

  it('drops saves of the previous user: queued ones fail at once, the one in flight is ignored', async () => {
    const d = deferredFetch();
    vi.stubGlobal('fetch', d.fetch);
    applyBootstrap(bootstrap(config(1, [1]), ALICE));
    const first = addToWatchlist([2]);
    const queued = addToWatchlist([3]);
    expect(d.fetch).toHaveBeenCalledTimes(1);

    applyBootstrap(bootstrap(config(1, [9]), BOB));
    await expect(queued).resolves.toBe(false);
    expect(getState().configSaving).toBe(false);
    expect(watched()).toEqual([9]);

    d.release({ ...config(20, [1, 2]) });
    await expect(first).resolves.toBe(false);
    expect(watched()).toEqual([9]);

    // Bob's own saves run normally afterwards.
    const mine = addToWatchlist([10]);
    expect(getState().configSaving).toBe(true);
    d.release({ ...config(21, [9, 10]) });
    await expect(mine).resolves.toBe(true);
    expect(watched()).toEqual([9, 10]);
    expect(getState().configSaving).toBe(false);
  });

  it('ignores alerts loaded for the previous user', async () => {
    const d = deferredFetch();
    vi.stubGlobal('fetch', d.fetch);
    applyBootstrap(bootstrap(config(1), ALICE));
    const loading = loadRecentAlerts();
    applyBootstrap(bootstrap(config(1), BOB));
    d.release([alert(1), alert(2)]);
    await loading;
    expect(getState().alerts).toEqual([]);
    expect(getState().alertsSeed).toBe('idle');
  });

  it('switches at once on sign-in and sign-out in this tab', () => {
    applyBootstrap(bootstrap(config(1, [1]), null));
    applySignedIn(BOB, config(4, [4]));
    expect(getState().account?.user).toEqual(BOB);
    expect(getState().account?.limits).toEqual(LIMITS);
    expect(watched()).toEqual([4]);
    // The re-bootstrap for the same user changes nothing.
    applyAlert(alert(3));
    applyBootstrap(bootstrap(config(4, [4]), BOB, { unread: 1 }));
    expect(getState().alerts).toHaveLength(1);

    applySignedOut();
    expect(getState().account?.user).toBeNull();
    expect(getState().alerts).toEqual([]);
    expect(watched()).toEqual([1]);
  });

  it('reports a lost session when a save answers 401', async () => {
    const lost = vi.fn();
    setSessionLostHandler(lost);
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'sign in first' }, 401)));
    applyBootstrap(bootstrap(config(1, [1]), ALICE));
    await expect(addToWatchlist([2])).resolves.toBe(false);
    expect(watched()).toEqual([1]);
    expect(lost).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'You were signed out' }));
  });
});

describe('subnet summaries after a snapshot', () => {
  const network = { block: 100, ts: 5_000, taoUsd: null, taoUsdSource: null, blockEmission: 1, dailyEmission: 7200, totalIssuance: 0, subnetCount: 1, sumEmaPrices: 1 };
  let visibility: 'visible' | 'hidden' = 'visible';

  beforeEach(() => {
    resetStore();
    vi.useFakeTimers();
    visibility = 'visible';
    vi.stubGlobal('document', {
      get visibilityState() {
        return visibility;
      },
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const snapshot = (ts: number) => applySnapshot({ type: 'snapshot', block: 100, ts, network } as Parameters<typeof applySnapshot>[0]);

  it('reloads once after a jittered delay, without cache-busting the URL', async () => {
    const fetch = vi.fn(async (_url: string) => jsonResponse([]));
    vi.stubGlobal('fetch', fetch);
    snapshot(5_000);
    await vi.advanceTimersByTimeAsync(700);
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3_100);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('/api/subnets');
    expect(getState().subnetsSnapshotAt).toBe(5_000);
  });

  it('a hidden tab skips the reload and catches up once when shown', async () => {
    const fetch = vi.fn(async () => jsonResponse([]));
    vi.stubGlobal('fetch', fetch);
    visibility = 'hidden';
    snapshot(5_000);
    snapshot(6_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetch).not.toHaveBeenCalled();

    visibility = 'visible';
    applyTabVisible();
    applyTabVisible();
    await vi.advanceTimersByTimeAsync(3_100);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(getState().subnetsSnapshotAt).toBe(6_000);
  });

  it('showing a tab that missed nothing does not reload', async () => {
    const fetch = vi.fn(async () => jsonResponse([]));
    vi.stubGlobal('fetch', fetch);
    applyTabVisible();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('ensureTapeTxs', () => {
  beforeEach(() => resetStore());
  afterEach(() => vi.unstubAllGlobals());

  it('asks for pool trades of at least the whale size and keeps whale trades only', async () => {
    const page = { txs: [tx(101, 1, { tao: 60 }), tx(100, 1, { tao: 70, success: false })], next: null };
    const fetch = vi.fn(async (_url: string) => jsonResponse(page));
    vi.stubGlobal('fetch', fetch);
    await ensureTapeTxs(50);
    const url = new URL(String(fetch.mock.calls[0][0]), 'http://x');
    expect(url.pathname).toBe('/api/txs');
    expect(url.searchParams.get('minTao')).toBe('50');
    expect(url.searchParams.get('minPoolPct')).toBe('0.01');
    expect(url.searchParams.get('kinds')?.split(',')).toContain('buy');
    expect(url.searchParams.get('kinds')?.split(',')).not.toContain('tao_transfer');
    expect(ids(getState().txTape)).toEqual(['101-1-0']);
    expect(getState().txTapeSeed).toBe('ready');

    await ensureTapeTxs(50);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('loads again for a new whale size, also when it changes mid-load', async () => {
    const d = deferredFetch();
    vi.stubGlobal('fetch', d.fetch);
    const first = ensureTapeTxs(50);
    const second = ensureTapeTxs(200);
    d.release({ txs: [tx(101, 1, { tao: 60 })], next: null });
    await vi.waitFor(() => expect(d.fetch).toHaveBeenCalledTimes(2));
    d.release({ txs: [tx(102, 1, { tao: 300 })], next: null });
    await Promise.all([first, second]);
    expect(String(d.fetch.mock.calls[1][0])).toContain('minTao=200');
    expect(getState().txTapeWhaleTao).toBe(200);
  });
});
