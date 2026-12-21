import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ServerStatus, SubnetSummary, TxRecord } from '../../shared/types.js';
import type { MarketSnapshot } from '../chain/snapshot.js';
import { ConfigStore } from '../services/configStore.js';
import { createApp, type AppDeps } from './app.js';

class FakeSettings {
  readonly values = new Map<string, unknown>();
  getSetting(key: string): unknown {
    return this.values.get(key) ?? null;
  }
  setSetting(key: string, value: unknown): void {
    this.values.set(key, value);
  }
}

const TX: TxRecord = {
  id: '100-5-0',
  block: 100,
  ts: 0,
  extIndex: null,
  extHash: null,
  eventIndex: 5,
  leg: 0,
  kind: 'sell',
  side: 'sell',
  netuid: 64,
  originNetuid: null,
  destNetuid: null,
  coldkey: null,
  destColdkey: null,
  hotkey: null,
  destHotkey: null,
  tao: 1,
  alpha: 20,
  fee: null,
  feeUnit: null,
  price: 0.05,
  poolPct: null,
  call: '=cmd()',
  signer: null,
  shielded: false,
  success: true,
  via: null,
  orderType: null,
  isOwner: false,
  final: true,
};

interface State {
  snapshot: MarketSnapshot | null;
  txsError: Error | null;
}

function deps(state: State, appPassword: string | null): AppDeps {
  const summary = { netuid: 64 } as SubnetSummary;
  return {
    cfg: { appUser: 'admin', appPassword, webDir: path.join(os.tmpdir(), `subnet-viewer-no-web-${process.pid}`) },
    db: {
      queryTxs: () => {
        if (state.txsError) throw state.txsError;
        return { txs: [TX], next: null };
      },
      listAlerts: () => [],
      markAlertsRead: () => 0,
      unreadCount: () => 0,
      clearAlerts: () => undefined,
      ownerStats: () => ({ buyTao: 0, sellTao: 0, transfersOut: 0, lastActionAt: null }),
      addressStats: () => ({ buyTao: 0, sellTao: 0, buys: 0, sells: 0, lastSeen: null }),
    },
    chain: { ready: false, api: undefined as never },
    market: {
      getSummaries: () => [summary],
      getSummary: (n) => (n === 64 && state.snapshot ? summary : null),
      getNetwork: () => null,
      getSnapshot: () => state.snapshot,
      getCandles: () => [],
      compare: () => [],
      quote: async () => null,
      ownerMap: () => new Map(),
      price: () => null,
      pool: () => null,
    },
    config: new ConfigStore(new FakeSettings(), { emit: () => undefined }, { defaultWatchlist: [64], defaultWallets: [] }),
    notifier: { test: async (channel) => ({ ok: false, error: `${channel} is not configured on the server` }) },
    stream: { handler: (_req, res) => void res.end() },
    status: () => ({ auth: appPassword !== null }) as ServerStatus,
  };
}

async function serve(d: AppDeps): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(createApp(d));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

describe('createApp', () => {
  const state: State = { snapshot: null, txsError: null };
  let open: Awaited<ReturnType<typeof serve>>;
  let locked: Awaited<ReturnType<typeof serve>>;

  beforeAll(async () => {
    open = await serve(deps(state, null));
    locked = await serve(deps(state, 'pw'));
  });

  afterAll(async () => {
    await open.close();
    await locked.close();
  });

  it('hides the details of unexpected errors', async () => {
    state.txsError = new Error('secret database detail');
    try {
      const res = await fetch(`${open.url}/api/txs`);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'internal server error' });
    } finally {
      state.txsError = null;
    }
  });

  it('answers 503 until market data has loaded, then 404 for unknown subnets', async () => {
    const loading = await fetch(`${open.url}/api/subnets/64/candles`);
    expect(loading.status).toBe(503);
    expect(((await loading.json()) as { error: string }).error).toContain('still loading');
    state.snapshot = {} as MarketSnapshot;
    try {
      expect((await fetch(`${open.url}/api/subnets/64/candles?tf=4h`)).status).toBe(200);
      expect((await fetch(`${open.url}/api/subnets/65/candles`)).status).toBe(404);
      expect((await fetch(`${open.url}/api/subnets/64/quote?side=buy&amount=1`)).status).toBe(404);
    } finally {
      state.snapshot = null;
    }
  });

  it('rejects invalid configs and oversized or malformed bodies', async () => {
    const put = (body: string): Promise<Response> => fetch(`${open.url}/api/config`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body });
    const invalid = await put(JSON.stringify({ watchlist: [{ netuid: -1 }] }));
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: 'watchlist[0].netuid must be an integer from 0 to 65535' });
    expect((await put('{')).status).toBe(400);
    const huge = await put(JSON.stringify({ watchlist: [{ netuid: 1, note: 'x'.repeat(300_000) }] }));
    expect(huge.status).toBe(413);
    expect(((await huge.json()) as { error: string }).error).toContain('larger than');
  });

  it('exports CSV as a download with formula cells neutralized', async () => {
    const res = await fetch(`${open.url}/api/txs.csv`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="subnet-viewer-txs-[\d-]+\.csv"$/);
    expect(await res.text()).toContain("'=cmd()");
  });

  it('serves a plain page while the web app is not built', async () => {
    const page = await fetch(`${open.url}/subnet/64`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(await page.text()).toContain('has not been built yet');
    expect((await fetch(`${open.url}/main.js`)).status).toBe(404);
    expect((await fetch(`${open.url}/`, { method: 'POST' })).status).toBe(404);
  });

  it('sets security headers on every response', async () => {
    for (const p of ['/api/health', '/', '/nope.css']) {
      const res = await fetch(`${open.url}${p}`);
      expect(res.headers.get('content-security-policy')).toContain("script-src 'self'");
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('x-powered-by')).toBeNull();
    }
  });

  it('requires the password everywhere except the health check', async () => {
    const basic = (user: string, pass: string): Record<string, string> => ({ Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` });
    expect((await fetch(`${locked.url}/api/health`)).status).toBe(200);
    expect((await fetch(`${locked.url}/api/config`)).status).toBe(401);
    expect((await fetch(`${locked.url}/`)).status).toBe(401);
    expect((await fetch(`${locked.url}/api/stream`)).status).toBe(401);
    expect((await fetch(`${locked.url}/api/config`, { headers: basic('admin', 'wrong') })).status).toBe(401);
    expect((await fetch(`${locked.url}/api/config`, { headers: basic('admin', 'pw') })).status).toBe(200);
  });
});
