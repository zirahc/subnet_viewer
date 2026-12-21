import { describe, expect, it } from 'vitest';
import type { AlertSettings, AppConfig, SubnetSummary, TrackedWallet, TxRecord, WatchItem } from '../../shared/types.js';
import { fmtAmount, fmtChange, liquidityText, priceMoveText, shortAddress, subnetLabel, txAlertText, txExplorerLink } from './alertFormat.js';
import {
  MARKET_SEVERITY,
  diffSubnets,
  gateCrossings,
  gateSide,
  groupTxs,
  levelKey,
  liquidityDrops,
  matchTx,
  noticeSeverity,
  priceMoves,
  ruleContext,
  stepLevel,
  subnetChangeSeverity,
  txSeverity,
  type KnownSubnet,
  type RuleContext,
  type TxGroup,
} from './alertRules.js';
import { defaultConfig } from './configStore.js';

const OWNER = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const TRADER = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty';
const WALLET = '5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y';

let seq = 0;
function tx(over: Partial<TxRecord> = {}): TxRecord {
  const eventIndex = seq++;
  return {
    id: `100-${eventIndex}-0`,
    block: 100,
    ts: 1_000,
    extIndex: 3,
    extHash: '0xabc',
    eventIndex,
    leg: 0,
    kind: 'sell',
    side: 'sell',
    netuid: 64,
    originNetuid: null,
    destNetuid: null,
    coldkey: TRADER,
    destColdkey: null,
    hotkey: '5HotkeyOfTrader',
    destHotkey: null,
    tao: 10,
    alpha: 200,
    fee: 0.01,
    feeUnit: 'tao',
    price: 0.05,
    poolPct: 0.001,
    call: 'subtensorModule.removeStake',
    signer: TRADER,
    shielded: false,
    success: true,
    via: null,
    orderType: null,
    isOwner: false,
    final: true,
    ...over,
  };
}

/** The single group of `rows` (all rows must group together). */
function group(...rows: TxRecord[]): TxGroup {
  const groups = groupTxs(rows);
  expect(groups).toHaveLength(1);
  return groups[0];
}

interface CtxOptions {
  alerts?: Partial<AlertSettings>;
  watch?: Array<number | WatchItem>;
  wallets?: TrackedWallet[];
  owners?: Record<number, string>;
}

function ctx(opts: CtxOptions = {}): RuleContext {
  const base = defaultConfig({ watchlist: [], wallets: [] });
  const config: AppConfig = {
    ...base,
    watchlist: (opts.watch ?? [64]).map((w) => (typeof w === 'number' ? { netuid: w, note: '', largeTxTao: null } : w)),
    wallets: opts.wallets ?? [],
    alerts: { ...base.alerts, ...opts.alerts },
  };
  const owners = new Map(Object.entries(opts.owners ?? { 64: OWNER }).map(([k, v]) => [Number(k), v]));
  return ruleContext(config, (n) => owners.get(n) ?? null);
}

const defaults = defaultConfig({ watchlist: [], wallets: [] }).alerts;

describe('groupTxs', () => {
  it('drops failed rows and fee sells', () => {
    expect(groupTxs([tx({ success: false }), tx({ kind: 'fee_sell' })])).toEqual([]);
  });

  it('sums a split order of one coldkey in one block', () => {
    const g = group(tx({ tao: 10, alpha: 100, price: 0.1, poolPct: 0.001, ts: 5 }), tx({ tao: 30, alpha: 300, price: 0.2, poolPct: 0.003, ts: 9, isOwner: true }));
    expect(g.rows).toHaveLength(2);
    expect(g.tao).toBe(40);
    expect(g.alpha).toBe(400);
    expect(g.poolPct).toBeCloseTo(0.004);
    expect(g.price).toBeCloseTo((0.1 * 100 + 0.2 * 300) / 400);
    expect(g.ts).toBe(9);
    expect(g.isOwnerFlag).toBe(true);
  });

  it('keeps different traders, directions, subnets and non-pool rows apart', () => {
    const groups = groupTxs([
      tx(),
      tx({ coldkey: WALLET }),
      tx({ kind: 'buy', side: 'buy' }),
      tx({ netuid: 3 }),
      tx({ kind: 'transfer', side: 'neutral', destColdkey: WALLET }),
      tx({ kind: 'transfer', side: 'neutral', destColdkey: WALLET }),
    ]);
    expect(groups).toHaveLength(6);
  });

  it('marks a group final only when every row is final', () => {
    expect(group(tx({ final: true }), tx({ final: false })).final).toBe(false);
  });
});

describe('matchTx: large trades', () => {
  it('flags a trade above minTao on a watched subnet (info below the whale size)', () => {
    const m = matchTx(group(tx({ tao: 30 })), ctx());
    expect(m).toMatchObject({ kind: 'large_tx', severity: 'info', push: defaults.largeTx.push, address: TRADER, large: true, whale: false, incoming: false });
  });

  it('ignores small trades', () => {
    expect(matchTx(group(tx({ tao: 5, poolPct: 0.0001 })), ctx())).toBeNull();
  });

  it('flags a small trade that is a large part of the pool', () => {
    expect(matchTx(group(tx({ tao: 5, poolPct: 0.006 })), ctx())?.kind).toBe('large_tx');
  });

  it('turns the pool-size criterion off with minPoolPct 0', () => {
    const c = ctx({ alerts: { largeTx: { ...defaults.largeTx, minPoolPct: 0 } } });
    expect(matchTx(group(tx({ tao: 5, poolPct: 0.006 })), c)).toBeNull();
  });

  it('is a warning for whales by size or by pool share', () => {
    expect(matchTx(group(tx({ tao: defaults.whaleTao })), ctx())).toMatchObject({ severity: 'warning', whale: true });
    expect(matchTx(group(tx({ tao: 5, poolPct: 0.02 })), ctx())).toMatchObject({ severity: 'warning', whale: true });
  });

  it('respects the scope', () => {
    expect(matchTx(group(tx({ tao: 30, netuid: 5 })), ctx())).toBeNull();
    const all = ctx({ alerts: { largeTx: { ...defaults.largeTx, scope: 'all' } } });
    expect(matchTx(group(tx({ tao: 30, netuid: 5 })), all)?.kind).toBe('large_tx');
  });

  it('uses the per-subnet override', () => {
    const c = ctx({ watch: [{ netuid: 64, note: '', largeTxTao: 5 }] });
    expect(matchTx(group(tx({ tao: 6, poolPct: null })), c)?.kind).toBe('large_tx');
    expect(matchTx(group(tx({ tao: 4, poolPct: null })), c)).toBeNull();
  });

  it('counts the sum of a split order', () => {
    expect(matchTx(group(tx({ tao: 15, poolPct: null }), tx({ tao: 15, poolPct: null })), ctx())?.kind).toBe('large_tx');
  });

  it('never treats transfers or root stakes as large trades', () => {
    expect(matchTx(group(tx({ kind: 'transfer', side: 'neutral', tao: 500, destColdkey: WALLET })), ctx())).toBeNull();
    expect(matchTx(group(tx({ kind: 'root_stake', side: 'buy', netuid: 0, tao: 500 })), ctx({ alerts: { largeTx: { ...defaults.largeTx, scope: 'all' } } }))).toBeNull();
  });

  it('does nothing when the rule is off', () => {
    expect(matchTx(group(tx({ tao: 30 })), ctx({ alerts: { largeTx: { ...defaults.largeTx, enabled: false } } }))).toBeNull();
  });
});

describe('matchTx: owner', () => {
  it('reports an owner sell as a critical exit', () => {
    const m = matchTx(group(tx({ coldkey: OWNER, tao: 2 })), ctx());
    expect(m).toMatchObject({ kind: 'owner', severity: 'critical', ownerExit: true, address: OWNER, push: defaults.owner.push });
  });

  it('reports an owner buy as a warning', () => {
    expect(matchTx(group(tx({ coldkey: OWNER, kind: 'buy', side: 'buy', tao: 2 })), ctx())).toMatchObject({ kind: 'owner', severity: 'warning', ownerExit: false });
  });

  it('treats a transfer of stake to another coldkey as an exit', () => {
    const m = matchTx(group(tx({ coldkey: OWNER, kind: 'transfer', side: 'neutral', destColdkey: TRADER, tao: 2 })), ctx());
    expect(m).toMatchObject({ kind: 'owner', ownerExit: true, severity: 'critical' });
  });

  it('only reports exits with sellsOnly', () => {
    const c = ctx({ alerts: { owner: { ...defaults.owner, sellsOnly: true } } });
    expect(matchTx(group(tx({ coldkey: OWNER, kind: 'buy', side: 'buy', tao: 2 })), c)).toBeNull();
    expect(matchTx(group(tx({ coldkey: OWNER, tao: 2 })), c)?.kind).toBe('owner');
  });

  it('reports stake the owner receives (info)', () => {
    const m = matchTx(group(tx({ kind: 'transfer', side: 'buy', leg: 1, coldkey: TRADER, destColdkey: OWNER, tao: 2 })), ctx());
    expect(m).toMatchObject({ kind: 'owner', incoming: true, ownerExit: false, address: OWNER, severity: 'info' });
  });

  it('applies minTao', () => {
    expect(matchTx(group(tx({ coldkey: OWNER, tao: 0.5, poolPct: null })), ctx())).toBeNull();
  });

  it('falls back to the row flag when the owner is unknown', () => {
    const m = matchTx(group(tx({ coldkey: TRADER, isOwner: true, tao: 2 })), ctx({ owners: {} }));
    expect(m).toMatchObject({ kind: 'owner', ownerExit: true });
  });

  it('pushes when any matched rule pushes', () => {
    const c = ctx({ alerts: { owner: { ...defaults.owner, push: false } } });
    expect(matchTx(group(tx({ coldkey: OWNER, tao: 2, poolPct: null })), c)?.push).toBe(false);
    expect(matchTx(group(tx({ coldkey: OWNER, tao: 30 })), c)).toMatchObject({ kind: 'owner', push: true });
  });

  it('wins over the wallet rule', () => {
    const c = ctx({ wallets: [{ address: OWNER, label: 'owner', notify: true }] });
    expect(matchTx(group(tx({ coldkey: OWNER, tao: 2 })), c)?.kind).toBe('owner');
  });
});

describe('matchTx: tracked wallets', () => {
  const wallet: TrackedWallet = { address: WALLET, label: 'Fund', notify: true };

  it('reports a tracked wallet on any subnet', () => {
    const m = matchTx(group(tx({ coldkey: WALLET, netuid: 99, tao: 1, poolPct: null })), ctx({ wallets: [wallet] }));
    expect(m).toMatchObject({ kind: 'wallet', wallet, address: WALLET, severity: 'info', incoming: false });
  });

  it('reports incoming TAO transfers', () => {
    const m = matchTx(group(tx({ kind: 'tao_transfer', side: 'neutral', netuid: null, coldkey: TRADER, destColdkey: WALLET, tao: 3, alpha: null, price: null, poolPct: null })), ctx({ wallets: [wallet] }));
    expect(m).toMatchObject({ kind: 'wallet', incoming: true, address: WALLET });
  });

  it('ignores wallets with notify off', () => {
    expect(matchTx(group(tx({ coldkey: WALLET, netuid: 99, tao: 1 })), ctx({ wallets: [{ ...wallet, notify: false }] }))).toBeNull();
  });

  it('applies the wallet minTao', () => {
    const c = ctx({ wallets: [wallet], alerts: { wallets: { ...defaults.wallets, minTao: 2 } } });
    expect(matchTx(group(tx({ coldkey: WALLET, netuid: 99, tao: 1 })), c)).toBeNull();
  });

  it('is a warning for a tracked wallet trading at least whaleTao', () => {
    const c = ctx({ wallets: [wallet] });
    expect(matchTx(group(tx({ coldkey: WALLET, netuid: 99, tao: defaults.whaleTao, poolPct: null })), c)).toMatchObject({ kind: 'wallet', severity: 'warning' });
    expect(matchTx(group(tx({ coldkey: WALLET, netuid: 99, tao: defaults.whaleTao - 1, poolPct: null })), c)).toMatchObject({ kind: 'wallet', severity: 'info' });
    // a transfer is not a trade
    const transfer = tx({ kind: 'transfer', side: 'neutral', coldkey: WALLET, destColdkey: TRADER, netuid: 99, tao: 10 * defaults.whaleTao, poolPct: null });
    expect(matchTx(group(transfer), c)).toMatchObject({ kind: 'wallet', severity: 'info' });
  });
});

function summary(netuid: number, over: { change1h?: number | null; change24h?: number | null; taoIn?: number; gateDistance?: number | null; registeredAt?: number } = {}): SubnetSummary {
  const window = (priceChange: number | null) => ({
    priceChange,
    high: 0.06,
    low: 0.04,
    volumeTao: null,
    netFlowTao: null,
    buyTao: null,
    sellTao: null,
    buys: null,
    sells: null,
    largestTradeTao: null,
    indexedFrom: null,
  });
  const partial: Partial<SubnetSummary> = {
    netuid,
    name: `Net ${netuid}`,
    price: 0.05,
    taoIn: over.taoIn ?? 1_000,
    registeredAt: over.registeredAt ?? 0,
    gate: over.gateDistance === undefined ? null : { effectivePrice: 0.05, maturityDiscount: null, priceGateMult: 1, flowRank: 0, unmaturedTao: 0, gateDistance: over.gateDistance },
    windows: { '1h': window(over.change1h ?? null), '24h': window(over.change24h ?? null), '7d': window(null) },
  };
  return partial as SubnetSummary;
}

describe('priceMoves', () => {
  it('reports moves of at least pct over the window, up or down', () => {
    const hits = priceMoves([summary(64, { change1h: 0.06 }), summary(4, { change1h: -0.07 }), summary(8, { change1h: 0.04 })], ctx({ watch: [64, 4, 8] }));
    expect(hits.map((h) => [h.netuid, h.change])).toEqual([
      [64, 0.06],
      [4, -0.07],
    ]);
  });

  it('uses the configured window and skips root, unwatched subnets and missing history', () => {
    const c = ctx({ watch: [0, 64, 4], alerts: { priceMove: { ...defaults.priceMove, window: '24h' } } });
    const hits = priceMoves([summary(0, { change24h: 0.5 }), summary(64, { change1h: 0.5, change24h: null }), summary(4, { change24h: 0.1 }), summary(9, { change24h: 0.9 })], c);
    expect(hits.map((h) => h.netuid)).toEqual([4]);
  });
});

describe('liquidityDrops', () => {
  const born = (s: SubnetSummary): number => s.registeredAt;

  it('reports pools that lost at least pct percent', () => {
    const base = new Map([
      [64, { t: 100, taoIn: 1_000 }],
      [4, { t: 100, taoIn: 1_000 }],
    ]);
    const hits = liquidityDrops([summary(64, { taoIn: 850 }), summary(4, { taoIn: 950 })], base, born, ctx({ watch: [64, 4] }));
    expect(hits).toEqual([{ netuid: 64, fromTao: 1_000, toTao: 850, drop: 0.15 }]);
  });

  it('ignores baselines from before the registration, tiny pools and root', () => {
    const base = new Map([
      [64, { t: 100, taoIn: 1_000 }],
      [4, { t: 100, taoIn: 0.5 }],
      [0, { t: 100, taoIn: 1_000 }],
    ]);
    const hits = liquidityDrops([summary(64, { taoIn: 10, registeredAt: 200 }), summary(4, { taoIn: 0.1 }), summary(0, { taoIn: 10 })], base, born, ctx({ watch: [0, 64, 4] }));
    expect(hits).toEqual([]);
  });
});

describe('emission gate', () => {
  it('flips sides only past the hysteresis band', () => {
    expect(gateSide(1, undefined)).toBe('above');
    expect(gateSide(0.99, undefined)).toBe('below');
    expect(gateSide(1.005, 'below')).toBe('below');
    expect(gateSide(1.02, 'below')).toBe('above');
    expect(gateSide(0.995, 'above')).toBe('above');
    expect(gateSide(0.98, 'above')).toBe('below');
  });

  it('records the first sighting and reports later crossings', () => {
    const first = gateCrossings([summary(64, { gateDistance: 1.2 }), summary(4, { gateDistance: null })], new Map());
    expect(first.crossings).toEqual([]);
    expect([...first.next]).toEqual([[64, 'above']]);
    const second = gateCrossings([summary(64, { gateDistance: 0.8 })], first.next);
    expect(second.crossings).toEqual([{ netuid: 64, side: 'below', distance: 0.8 }]);
  });
});

describe('price levels', () => {
  it('fires once on crossing and re-arms 1% back', () => {
    const rule = { direction: 'above' as const, price: 0.1 };
    let s = stepLevel(rule, 0.09, undefined);
    expect(s).toEqual({ armed: true, fired: false });
    s = stepLevel(rule, 0.1, s.armed);
    expect(s).toEqual({ armed: false, fired: true });
    s = stepLevel(rule, 0.105, s.armed);
    expect(s).toEqual({ armed: false, fired: false });
    s = stepLevel(rule, 0.0995, s.armed);
    expect(s).toEqual({ armed: false, fired: false });
    s = stepLevel(rule, 0.0985, s.armed);
    expect(s).toEqual({ armed: true, fired: false });
    expect(stepLevel(rule, 0.2, s.armed)).toEqual({ armed: false, fired: true });
  });

  it('needs a crossing when first seen past the level', () => {
    expect(stepLevel({ direction: 'below', price: 0.1 }, 0.05, undefined)).toEqual({ armed: false, fired: false });
    expect(stepLevel({ direction: 'below', price: 0.1 }, 0.102, false)).toEqual({ armed: true, fired: false });
    expect(stepLevel({ direction: 'below', price: 0.1 }, 0.1, true)).toEqual({ armed: false, fired: true });
  });

  it('keys the state by id, subnet, direction and price', () => {
    expect(levelKey({ id: 'a', netuid: 64, direction: 'above', price: 0.1, once: false, enabled: true })).toBe('a|64|above|0.1');
  });
});

describe('diffSubnets', () => {
  const row = (netuid: number, over: Partial<{ name: string; ownerColdkey: string; registeredAt: number }> = {}) => ({
    netuid,
    name: `Net ${netuid}`,
    ownerColdkey: OWNER,
    registeredAt: 10,
    ...over,
  });
  const known = (rows: ReturnType<typeof row>[]): Map<number, KnownSubnet> => new Map(rows.map((r) => [r.netuid, { registeredAt: r.registeredAt, owner: r.ownerColdkey, name: r.name }]));

  it('reports nothing on the first snapshot', () => {
    const { next, changes } = diffSubnets(new Map(), [row(1), row(2)]);
    expect(changes).toEqual([]);
    expect(next.size).toBe(2);
  });

  it('reports registrations, re-registrations, removals and owner changes', () => {
    const prev = known([row(0), row(1), row(2), row(3)]);
    const { changes } = diffSubnets(prev, [row(0, { ownerColdkey: TRADER }), row(1, { registeredAt: 99, name: 'Fresh' }), row(2, { ownerColdkey: TRADER }), row(4)]);
    expect(changes).toEqual([
      { type: 'added', netuid: 1, name: 'Fresh', owner: OWNER, registeredAt: 99, replaced: 'Net 1' },
      { type: 'owner', netuid: 2, name: 'Net 2', from: OWNER, to: TRADER },
      { type: 'added', netuid: 4, name: 'Net 4', owner: OWNER, registeredAt: 10, replaced: null },
      { type: 'removed', netuid: 3, name: 'Net 3' },
    ]);
  });

  it('keeps the previous state when the list shrank by more than half', () => {
    const prev = known([row(1), row(2), row(3), row(4), row(5)]);
    const { next, changes } = diffSubnets(prev, [row(1), row(2)]);
    expect(changes).toEqual([]);
    expect([...next.keys()]).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('alert text', () => {
  const text = { subnetName: (n: number) => (n === 64 ? 'Chutes' : ''), label: (a: string) => (a === WALLET ? 'MyFund' : null), impactPct: -1.234 };

  it('formats an owner sell', () => {
    const g = group(tx({ coldkey: OWNER, tao: 64.5, alpha: 1_234, price: 0.05, poolPct: 0.001 }));
    const m = matchTx(g, ctx());
    expect(m).not.toBeNull();
    const { title, body } = txAlertText(g, m!, text);
    expect(title).toBe('SN64 Chutes: OWNER SOLD 1,234 α (64.5 τ)');
    // a real minus sign, and no URL in the stored body: the explorer link is added to pushes
    expect(body.split('\n')).toEqual(['Price 0.05 τ/α · impact ≈\u22121.23% · 0.10% of pool', 'Coldkey 5Grwva…utQY', 'Block #100']);
    expect(txExplorerLink(g)).toEqual({ label: 'Transaction on Taostats', url: 'https://taostats.io/extrinsic/100-0003' });
    expect(txExplorerLink(group(tx({ extIndex: null })))).toEqual({ label: 'Block on Taostats', url: 'https://taostats.io/block/100/extrinsics' });
  });

  it('keeps wallet labels as written and stores the same body before and after finality', () => {
    const row = tx({ coldkey: WALLET, kind: 'buy', side: 'buy', tao: 10, alpha: 200, final: false, netuid: 64 });
    const c = ctx({ wallets: [{ address: WALLET, label: 'MyFund', notify: true }] });
    const g = group(row);
    const { title, body } = txAlertText(g, matchTx(g, c)!, text);
    expect(title).toBe('SN64 Chutes: MyFund BOUGHT 10 τ (200 α)');
    expect(body).toContain('Coldkey 5FLSig…S59Y (MyFund)');
    expect(body).not.toMatch(/unconfirmed/i);
    const final = group({ ...row, final: true });
    expect(txAlertText(final, matchTx(final, c)!, text).body).toBe(body);
  });

  it('names whale and large trades', () => {
    const whale = group(tx({ tao: 80, alpha: 1_600 }));
    expect(txAlertText(whale, matchTx(whale, ctx())!, text).title).toBe('SN64 Chutes: WHALE SELL 1,600 α (80 τ)');
    const large = group(tx({ tao: 30, alpha: 600 }));
    expect(txAlertText(large, matchTx(large, ctx())!, text).title).toBe('SN64 Chutes: LARGE SELL 600 α (30 τ)');
  });

  it('formats numbers, changes, addresses and labels', () => {
    expect(fmtAmount(12_345.6)).toBe('12,346');
    expect(fmtAmount(0.001234)).toBe('0.00123');
    expect(fmtChange(0.0623)).toBe('+6.2%');
    expect(fmtChange(-0.1)).toBe('\u221210.0%');
    expect(liquidityText({ netuid: 64, fromTao: 1_000, toTao: 850, drop: 0.15 }, 'Chutes')).toEqual({
      title: 'SN64 Chutes: LIQUIDITY \u221215.0% IN 1H',
      body: 'Pool TAO 1,000 τ → 850 τ (\u2212150 τ) within an hour.\nSlippage on this subnet is higher now.',
    });
    expect(shortAddress(OWNER)).toBe('5Grwva…utQY');
    expect(subnetLabel(0, 'root')).toBe('Root');
    expect(subnetLabel(7, '  ')).toBe('SN7');
    const hit = { netuid: 64, window: '1h' as const, change: 0.06, price: 0.053, high: null, low: null };
    expect(priceMoveText(hit, 'Chutes').title).toBe('SN64 Chutes: PRICE UP 6.0% IN 1H');
  });
});

describe('severities', () => {
  it('ranks trades: owner exits critical, whales and owner buys warnings, the rest info', () => {
    expect(txSeverity({ ownerExit: true, ownerBuy: false, whale: false })).toBe('critical');
    expect(txSeverity({ ownerExit: true, ownerBuy: false, whale: true })).toBe('critical');
    expect(txSeverity({ ownerExit: false, ownerBuy: false, whale: true })).toBe('warning');
    expect(txSeverity({ ownerExit: false, ownerBuy: true, whale: false })).toBe('warning');
    expect(txSeverity({ ownerExit: false, ownerBuy: false, whale: false })).toBe('info');
  });

  it('ranks market and network rules', () => {
    expect(MARKET_SEVERITY).toEqual({ priceMove: 'warning', priceLevel: 'warning', emissionGate: 'warning', liquidity: 'critical' });
    expect(subnetChangeSeverity({ type: 'removed' })).toBe('critical');
    expect(subnetChangeSeverity({ type: 'owner' })).toBe('warning');
    expect(subnetChangeSeverity({ type: 'added' })).toBe('info');
    expect(noticeSeverity({ kind: 'dissolve_scheduled' })).toBe('critical');
    expect(noticeSeverity({ kind: 'registration_queued' })).toBe('info');
  });
});
