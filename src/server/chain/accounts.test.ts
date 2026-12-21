import { describe, expect, it } from 'vitest';
import { ROOT_NETUID } from '../../shared/types.js';
import { buildPortfolio, buildPositions, type PositionInputs, type RawPosition, type SubnetAvailability, type SubnetLock } from './accounts.js';
import { quoteOffline, spotPrice, type PoolState } from './quote.js';

// SN64 reserves at a finney block (same pool as quote.test.ts)
const SN64: PoolState = { netuid: 64, taoIn: 178_883.464764205, alphaIn: 3_418_315.290618653, quoteWeight: 0.4999999942345821, feeRate: 33 };
const SN64_PRICE = spotPrice(SN64);

function inputs(positions: RawPosition[], over: Partial<PositionInputs> = {}): PositionInputs {
  return {
    positions,
    price: (n) => (n === 64 ? SN64_PRICE : null),
    pool: (n) => (n === 64 ? SN64 : null),
    locks: new Map<number, SubnetLock>(),
    hotkeyNames: new Map([['5HotA', 'Validator A']]),
    ...over,
  };
}

const sell = (alpha: number): number => quoteOffline(SN64, 'sell', alpha).amountOut;
const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);

describe('buildPortfolio', () => {
  const three: RawPosition[] = [
    { netuid: 64, hotkey: '5HotA', alpha: 20_000 },
    { netuid: 64, hotkey: '5HotB', alpha: 30_000 },
    { netuid: 64, hotkey: '5HotC', alpha: 50_000 },
  ];

  it('quotes a subnet once for all positions there, not once per position', () => {
    const p = buildPortfolio(inputs(three));
    const separately = sum(three.map((x) => sell(x.alpha)));
    const once = sell(100_000);
    // the bug: three separate sales each against the full pool overstate the exit
    expect(separately).toBeGreaterThan(once + 50);
    expect(p.exitTao).toBeCloseTo(once, 6);
    expect(sum(p.positions.map((x) => x.exitTao ?? 0))).toBeCloseTo(once, 6);
    expect(p.exitApproximate).toBe(false);
    expect(p.exits).toEqual([
      { netuid: 64, alpha: 100_000, lockedAlpha: 0, collateralAlpha: 0, sellableAlpha: 100_000, valueTao: 100_000 * SN64_PRICE, exitTao: once },
    ]);
  });

  it('allocates the exit pro rata by alpha, largest position first', () => {
    const p = buildPortfolio(inputs(three));
    expect(p.positions.map((x) => x.hotkey)).toEqual(['5HotC', '5HotB', '5HotA']);
    const once = sell(100_000);
    expect(p.positions.map((x) => x.exitTao)).toEqual([0.5 * once, 0.3 * once, 0.2 * once].map((v) => expect.closeTo(v, 6)));
    expect(p.positions.map((x) => x.sellableAlpha)).toEqual([50_000, 30_000, 20_000].map((v) => expect.closeTo(v, 6)));
    expect(p.positions.find((x) => x.hotkey === '5HotA')?.hotkeyName).toBe('Validator A');
    expect(buildPositions(inputs(three))).toEqual(p.positions);
  });

  it('sells only what is neither locked nor collateral', () => {
    const locks = new Map<number, SubnetLock>([[64, { locked: 15_000, hotkey: '5HotB' }]]);
    // availability: 15,000 locked, 5,000 held back as miner collateral
    const availability = new Map<number, SubnetAvailability>([[64, { total: 100_000, locked: 15_000, available: 80_000 }]]);
    const p = buildPortfolio(inputs(three, { locks, availability }));
    const once = sell(80_000);
    expect(p.exits[0]).toMatchObject({ alpha: 100_000, lockedAlpha: 15_000, collateralAlpha: 5_000, sellableAlpha: 80_000 });
    expect(p.exitTao).toBeCloseTo(once, 6);
    const byHotkey = new Map(p.positions.map((x) => [x.hotkey, x]));
    // the lock sits on 5HotB; collateral is spread over the unlocked 85,000 alpha
    expect(byHotkey.get('5HotB')?.lockedAlpha).toBe(15_000);
    expect(byHotkey.get('5HotA')?.lockedAlpha).toBeNull();
    expect(byHotkey.get('5HotA')?.sellableAlpha).toBeCloseTo((20_000 * 80_000) / 85_000, 6);
    expect(byHotkey.get('5HotB')?.sellableAlpha).toBeCloseTo((15_000 * 80_000) / 85_000, 6);
    expect(byHotkey.get('5HotC')?.sellableAlpha).toBeCloseTo((50_000 * 80_000) / 85_000, 6);
    expect(sum(p.positions.map((x) => x.exitTao ?? 0))).toBeCloseTo(once, 6);
    // spot value still counts every alpha
    expect(sum(p.positions.map((x) => x.valueTao))).toBeCloseTo(100_000 * SN64_PRICE, 6);
  });

  it('puts the lock on the largest position when its hotkey is unknown, and caps it at that position', () => {
    const locks = new Map<number, SubnetLock>([[64, { locked: 60_000, hotkey: null }]]);
    const p = buildPortfolio(inputs(three, { locks }));
    const byHotkey = new Map(p.positions.map((x) => [x.hotkey, x]));
    expect(byHotkey.get('5HotC')?.lockedAlpha).toBe(50_000);
    expect(byHotkey.get('5HotC')?.sellableAlpha).toBe(0);
    expect(p.exits[0].sellableAlpha).toBe(40_000);
    // the 10,000 locked beyond 5HotC come out of the other positions pro rata
    expect(byHotkey.get('5HotA')?.sellableAlpha).toBeCloseTo(16_000, 6);
    expect(byHotkey.get('5HotB')?.sellableAlpha).toBeCloseTo(24_000, 6);
    expect(p.exitTao).toBeCloseTo(sell(40_000), 6);
  });

  it('exits root 1:1, approximates subnets without a pool at spot, and drops dust', () => {
    const p = buildPortfolio(
      inputs(
        [
          { netuid: ROOT_NETUID, hotkey: '5HotA', alpha: 12 },
          { netuid: 7, hotkey: '5HotA', alpha: 1_000 },
          { netuid: 64, hotkey: '5HotA', alpha: 1e-9 },
        ],
        { price: (n) => (n === 7 ? 0.02 : null) },
      ),
    );
    expect(p.positions.map((x) => [x.netuid, x.exitTao])).toEqual([
      [7, null],
      [ROOT_NETUID, 12],
    ]);
    expect(p.exitApproximate).toBe(true);
    expect(p.exitTao).toBeCloseTo(12 + 1_000 * 0.02, 9);
    expect(p.exits.map((e) => e.netuid)).toEqual([7, ROOT_NETUID]);
  });

  it('exits nothing from a fully locked subnet', () => {
    const locks = new Map<number, SubnetLock>([[64, { locked: 25_000, hotkey: '5HotA' }]]);
    const p = buildPortfolio(inputs([{ netuid: 64, hotkey: '5HotA', alpha: 20_000 }], { locks }));
    expect(p.positions[0]).toMatchObject({ lockedAlpha: 20_000, sellableAlpha: 0, exitTao: 0 });
    expect(p.exitTao).toBe(0);
  });
});
