import { describe, expect, it } from 'vitest';
import type { AlertRecord, AlertSettings, AppConfig, StakePosition, SubnetSummary } from '../../../shared/types';
import { ALERT_KIND_LABELS, DEFAULT_ALERT_FILTER, markRead, matchesAlert, mergeHistory, txBlock } from './alertsModel';
import { configJson, parseConfigFile } from './configFile';
import { exitTotal, exposureBars, positionRows, sortPositions } from './portfolio';
import { adjustedFields, alreadyPast, applyTexts, draftOf, levelDistance, numText, parseNum, sameJson, textsOf, writeNum } from './rules';
import { normalizeLabel, ownerGroups, ownerLabel, patchWallet, trackWallets, untrackWallet } from './walletOps';

const A = '5FRYKhbmfXPDoHdUUDMx27E3HuMvAzwjzFMMq3rNurUhAyS9';
const B = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';

const ALERTS: AlertSettings = {
  largeTx: { enabled: true, scope: 'watchlist', minTao: 25, minPoolPct: 0.005, push: true },
  whaleTao: 50,
  owner: { enabled: true, scope: 'watchlist', minTao: 1, sellsOnly: false, push: true },
  wallets: { enabled: true, minTao: 0, push: true },
  priceMove: { enabled: true, scope: 'watchlist', pct: 5, window: '1h', push: false },
  liquidity: { enabled: true, scope: 'watchlist', pct: 10, push: true },
  emissionGate: { enabled: true, scope: 'watchlist', push: false },
  priceLevels: [{ id: 'x', netuid: 64, direction: 'above', price: 0.06, once: true, enabled: true }],
  network: { enabled: true, push: false },
};

const CONFIG: AppConfig = {
  version: 1,
  watchlist: [{ netuid: 64, note: '', largeTxTao: null }],
  wallets: [{ address: A, label: 'Fund', notify: true }],
  alerts: ALERTS,
  updatedAt: 1_700_000_000_000,
};

function alert(id: number, over: Partial<AlertRecord> = {}): AlertRecord {
  return { id, ts: id * 1000, block: null, kind: 'large_tx', severity: 'info', netuid: 64, address: null, title: `#${id}`, body: '', txId: null, read: false, ...over };
}

function position(netuid: number, valueTao: number, over: Partial<StakePosition> = {}): StakePosition {
  return { netuid, hotkey: `5Hot${netuid}`, hotkeyName: null, alpha: valueTao * 10, valueTao, exitTao: valueTao * 0.9, lockedAlpha: null, ...over };
}

describe('wallet edits', () => {
  it('tracks new wallets once and leaves the config alone otherwise', () => {
    expect(trackWallets(CONFIG, [{ address: A, label: 'Other', notify: false }])).toBe(CONFIG);
    const next = trackWallets(CONFIG, [
      { address: B, label: '  Whale \n two ', notify: false },
      { address: B, label: 'dup', notify: true },
    ]);
    expect(next.wallets).toEqual([CONFIG.wallets[0], { address: B, label: 'Whale two', notify: false }]);
  });

  it('patches and removes wallets', () => {
    expect(patchWallet(CONFIG, A, { label: 'Fund' })).toBe(CONFIG);
    expect(patchWallet(CONFIG, B, { label: 'x' })).toBe(CONFIG);
    expect(patchWallet(CONFIG, A, { notify: false }).wallets[0]).toEqual({ address: A, label: 'Fund', notify: false });
    expect(patchWallet(CONFIG, A, { label: ` ${'x'.repeat(80)}` }).wallets[0].label).toHaveLength(64);
    expect(untrackWallet(CONFIG, B)).toBe(CONFIG);
    expect(untrackWallet(CONFIG, A).wallets).toEqual([]);
  });

  it('normalizes labels', () => {
    expect(normalizeLabel('  a \t b\n')).toBe('a b');
    expect([...normalizeLabel('🙂'.repeat(70))]).toHaveLength(64);
  });

  it('groups watched subnets by owner', () => {
    const s = (netuid: number, owner: string, name = ''): SubnetSummary => ({ netuid, ownerColdkey: owner, name }) as SubnetSummary;
    const map = new Map([s(0, A), s(4, B, 'Targon'), s(64, A, 'Chutes'), s(8, A)].map((x) => [x.netuid, x]));
    const groups = ownerGroups([64, 4, 0, 8, 99], map);
    expect(groups.map((g) => [g.address, g.subnets.map((x) => x.netuid)])).toEqual([
      [A, [64, 8]],
      [B, [4]],
    ]);
    expect(ownerLabel(groups[1].subnets)).toBe('SN4 Targon owner');
    expect(ownerLabel(groups[0].subnets)).toBe('SN64, SN8 owner');
  });
});

describe('portfolio', () => {
  const positions = [position(64, 100), position(4, 50, { exitTao: null }), position(0, 30, { exitTao: null }), position(64, 20, { hotkey: '5Other' })];

  it('computes exit, haircut and share per position', () => {
    const rows = positionRows(positions, 250);
    expect(rows[0]).toMatchObject({ exit: 90, share: 0.4 });
    expect(rows[0].haircut).toBeCloseTo(0.1);
    expect(rows[1]).toMatchObject({ exit: null, haircut: null });
    expect(rows[2]).toMatchObject({ exit: 30, haircut: 0 });
    expect(exitTotal(rows, 50)).toEqual({ exitTao: 50 + 90 + 50 + 30 + 18, approximate: true });
  });

  it('sorts with missing values last', () => {
    const rows = positionRows(positions, 250);
    expect(sortPositions(rows, 'exit', 'desc').map((r) => r.exit)).toEqual([90, 30, 18, null]);
    expect(sortPositions(rows, 'exit', 'asc').map((r) => r.exit)).toEqual([18, 30, 90, null]);
    expect(sortPositions(rows, 'netuid', 'asc').map((r) => r.netuid)).toEqual([0, 4, 64, 64]);
  });

  it('ranks exposure per subnet and folds the tail', () => {
    const bars = exposureBars(positions);
    expect(bars.map((b) => [b.netuid, b.valueTao])).toEqual([
      [64, 120],
      [4, 50],
      [0, 30],
    ]);
    const many = Array.from({ length: 12 }, (_, i) => position(i + 1, 12 - i));
    const folded = exposureBars(many, 8);
    expect(folded).toHaveLength(8);
    expect(folded[7]).toMatchObject({ netuid: null, count: 5, valueTao: 5 + 4 + 3 + 2 + 1 });
    expect(folded.reduce((a, b) => a + b.share, 0)).toBeCloseTo(1);
  });
});

describe('alert history', () => {
  it('filters by kind, minimum severity and unread', () => {
    const list = [alert(1), alert(2, { severity: 'warning', read: true }), alert(3, { severity: 'critical', kind: 'owner' })];
    const ids = (f: Partial<typeof DEFAULT_ALERT_FILTER>) => list.filter((a) => matchesAlert(a, { ...DEFAULT_ALERT_FILTER, ...f })).map((a) => a.id);
    expect(ids({})).toEqual([1, 2, 3]);
    expect(ids({ severity: 'warning' })).toEqual([2, 3]);
    expect(ids({ severity: 'critical' })).toEqual([3]);
    expect(ids({ kind: 'owner' })).toEqual([3]);
    expect(ids({ unreadOnly: true })).toEqual([1, 3]);
  });

  it('merges pages with live alerts and applies read marks', () => {
    const merged = mergeHistory([alert(1), alert(2)], [alert(2, { read: true }), alert(5)]);
    expect(merged.map((a) => [a.id, a.read])).toEqual([
      [5, false],
      [2, true],
      [1, false],
    ]);
    expect(markRead(merged, [1]).map((a) => a.read)).toEqual([false, true, true]);
    expect(markRead(merged, 'all').every((a) => a.read)).toBe(true);
  });

  it('reads the block of a transaction id', () => {
    expect(txBlock('9768133-12-0')).toBe(9768133);
    expect(txBlock('bogus')).toBeNull();
    expect(txBlock(null)).toBeNull();
    expect(Object.keys(ALERT_KIND_LABELS)).toHaveLength(9);
  });
});

describe('rules', () => {
  it('edits numbers in display units', () => {
    const d = draftOf(ALERTS);
    expect('priceLevels' in d).toBe(false);
    const texts = textsOf(d);
    expect(texts['largeTx.minPoolPct']).toBe('0.5');
    expect(numText('largeTx.minPoolPct', 0.0015)).toBe('0.15');
    expect(parseNum('largeTx.minPoolPct', '0.15')).toEqual({ value: 0.0015 });
    expect(parseNum('whaleTao', '1,000')).toEqual({ value: 1000 });
    expect(parseNum('priceMove.pct', '0')).toHaveProperty('error');
    expect(parseNum('owner.minTao', 'abc')).toHaveProperty('error');
    expect(parseNum('owner.minTao', '')).toHaveProperty('error');
  });

  it('applies all inputs or reports every error', () => {
    const d = draftOf(ALERTS);
    const ok = applyTexts(d, { ...textsOf(d), whaleTao: '75', 'largeTx.minPoolPct': '1' });
    expect(ok.errors).toEqual({});
    expect(ok.draft.whaleTao).toBe(75);
    expect(ok.draft.largeTx.minPoolPct).toBe(0.01);
    expect(ok.draft.largeTx.minTao).toBe(25);
    const bad = applyTexts(d, { ...textsOf(d), whaleTao: '-1', 'liquidity.pct': 'x' });
    expect(Object.keys(bad.errors).sort()).toEqual(['liquidity.pct', 'whaleTao']);
  });

  it('compares drafts and reports server adjustments', () => {
    const d = draftOf(ALERTS);
    expect(sameJson(d, draftOf(structuredClone(ALERTS)))).toBe(true);
    expect(sameJson(d, writeNum(d, 'whaleTao', 51))).toBe(false);
    expect(sameJson({ a: [1, 2] }, { a: [1, 2] })).toBe(true);
    expect(sameJson({ a: undefined }, { b: undefined })).toBe(false);
    expect(adjustedFields(d, d)).toEqual([]);
    expect(adjustedFields(writeNum(d, 'liquidity.pct', 500), d)).toEqual(['Liquidity drop: 500 → 10 %']);
  });

  it('places price levels against the current price', () => {
    expect(levelDistance(0.05, 0.06)).toBeCloseTo(0.2);
    expect(levelDistance(null, 0.06)).toBeNull();
    expect(alreadyPast({ direction: 'above', price: 0.06 }, 0.07)).toBe(true);
    expect(alreadyPast({ direction: 'above', price: 0.06 }, 0.05)).toBe(false);
    expect(alreadyPast({ direction: 'below', price: 0.06 }, 0.05)).toBe(true);
    expect(alreadyPast({ direction: 'below', price: 0.06 }, null)).toBe(false);
  });
});

describe('config files', () => {
  it('round-trips an exported config', () => {
    const r = parseConfigFile(configJson(CONFIG));
    expect(r).toEqual({ ok: true, config: CONFIG, summary: { watchlist: 1, wallets: 1, priceLevels: 1, updatedAt: CONFIG.updatedAt } });
    expect(parseConfigFile(JSON.stringify({ config: CONFIG })).ok).toBe(true);
  });

  it('explains files that are not a config', () => {
    const error = (text: string): string => {
      const r = parseConfigFile(text);
      return r.ok ? '' : r.error;
    };
    expect(error('{')).toMatch(/not valid JSON/);
    expect(error('[1,2]')).toMatch(/configuration object/);
    expect(error(JSON.stringify({ ...CONFIG, version: 2 }))).toMatch(/version/);
    expect(error(JSON.stringify({ ...CONFIG, wallets: null }))).toMatch(/wallets/);
    const { network: _n, ...partial } = ALERTS;
    expect(error(JSON.stringify({ ...CONFIG, alerts: partial }))).toMatch(/missing network/);
  });
});
