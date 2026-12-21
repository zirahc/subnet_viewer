import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig, BootstrapPayload, ServerStatus, SubnetSummary, TxRecord } from '../../shared/types';
import {
  addToWatchlist,
  applyAlert,
  applyBlockTxs,
  applyBootstrap,
  applyRemoteConfig,
  applyTxsMessage,
  dropOrphanPending,
  getState,
  mergeAlerts,
  mergeTxPage,
  resetStore,
  selectLivePrice,
  updateConfig,
} from './store';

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

function bootstrap(cfg: AppConfig): BootstrapPayload {
  return { status, network: null, config: cfg, subnets: [], unreadAlerts: 2 };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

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

    const alert = { id: 9, ts: 0, block: null, kind: 'owner' as const, severity: 'critical' as const, netuid: 64, address: null, title: 't', body: '', txId: null, read: false };
    applyAlert(alert);
    applyAlert(alert);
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
