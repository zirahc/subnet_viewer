import { stringToU8a, u8aToHex } from '@polkadot/util';
import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';
import { describe, expect, it } from 'vitest';
import type { TxKind } from '../../shared/types.js';
import {
  describeExtrinsics,
  parseEvents,
  toTxRecords,
  type CallLike,
  type EventRecordLike,
  type ExtrinsicLike,
  type FieldCodec,
  type ParseContext,
  type ParseStats,
  type RawTx,
} from './parseBlock.js';

// ---------------------------------------------------------------------------
// Fakes: just the codec surface the parser reads
// ---------------------------------------------------------------------------

const account = (seed: number): string => encodeAddress(new Uint8Array(32).fill(seed), 42);
const POOL = encodeAddress(new Uint8Array([...stringToU8a('modlsubtensr'), 53, ...new Uint8Array(19)]), 42);
const CK = account(1);
const CK2 = account(2);
const HK = account(3);
const HK2 = account(4);
const RELAYER = account(5);
const FEE_RECIPIENT = account(6);
const OWNER53 = account(7);

const acc = (addr: string): FieldCodec => ({
  toString: () => addr,
  toU8a: () => decodeAddress(addr),
  toHex: () => u8aToHex(decodeAddress(addr)),
});
const n = (v: number | bigint): FieldCodec => ({
  toString: () => v.toString(),
  toU8a: () => new Uint8Array(),
  toHex: () => `0x${v.toString(16)}`,
});
const txt = (v: string): FieldCodec => ({ toString: () => v, toU8a: () => stringToU8a(v), toHex: () => u8aToHex(stringToU8a(v)) });

type Phase = number | 'init';

function ev(phase: Phase, key: string, data: FieldCodec[], names: string[] | null = null): EventRecordLike {
  const [section, method] = key.split('.');
  return {
    phase: {
      isApplyExtrinsic: phase !== 'init',
      asApplyExtrinsic: { toNumber: () => (phase === 'init' ? -1 : phase) },
      isInitialization: phase === 'init',
    },
    event: { section, method, data: Object.assign([...data], { names }) },
  };
}

const added = (x: Phase, ck: string, hk: string, tao: bigint, alpha: bigint, netuid: number, fee: bigint) =>
  ev(x, 'subtensorModule.StakeAdded', [acc(ck), acc(hk), n(tao), n(alpha), n(netuid), n(fee)]);
const removed = (x: Phase, ck: string, hk: string, tao: bigint, alpha: bigint, netuid: number, fee: bigint) =>
  ev(x, 'subtensorModule.StakeRemoved', [acc(ck), acc(hk), n(tao), n(alpha), n(netuid), n(fee)]);
const filler = (x: Phase) => ev(x, 'balances.Withdraw', [acc(CK), n(1)]);
const success = (x: number) => ev(x, 'system.ExtrinsicSuccess', [txt('{}')]);

function call(name: string, ...args: unknown[]): CallLike {
  const [section, method] = name.split('.');
  return { section, method, callIndex: new Uint8Array(2), args };
}

let extSeq = 0;
function ext(c: CallLike, signer?: string, nonce = 0): ExtrinsicLike {
  const hash = `0x${(++extSeq).toString(16).padStart(64, '0')}`;
  return {
    method: c,
    hash: { toHex: () => hash },
    isSigned: signer !== undefined,
    signer: { toString: () => signer ?? '' },
    nonce: { toNumber: () => nonce },
  };
}

const TS = 1_797_821_748_000;
const BLOCK = 9_767_840;

function parse(calls: ExtrinsicLike[], records: EventRecordLike[]) {
  const { exts, timestamp } = describeExtrinsics([ext(call('timestamp.set', n(TS))), ...calls]);
  return parseEvents({ block: BLOCK, timestamp: timestamp ?? 0, exts, records });
}

function consumedOnce(s: ParseStats): boolean {
  return s.stakeAdded + s.stakeRemoved === s.legsInComposite + s.legsStandalone + s.legsFee + s.legsBurn;
}

const CTX: ParseContext = {
  owners: new Map([
    [53, OWNER53],
    [68, CK2],
    [4, CK],
  ]),
  poolTao: new Map([
    [53, 36_467],
    [4, 133_159],
    [94, 1_000],
    [68, 5_000],
    [116, 12_000],
    [107, 2_000],
    [64, 178_883],
    [8, 900],
  ]),
  final: true,
};

// ---------------------------------------------------------------------------
// parseEvents: leg matching of the reference parser
// ---------------------------------------------------------------------------

describe('parseEvents', () => {
  it('same-subnet move with alpha-paid fee: fee_sell + bookkeeping move (block 9767840)', () => {
    const x = 1;
    const { raw, stats } = parse(
      [ext(call('subtensorModule.moveStake', acc(HK), acc(HK2), n(2), n(2), n(5_449_269_750n)), CK, 7)],
      [
        filler('init'),
        removed(x, CK, HK, 388_380n, 134_190_313n, 2, 0n), // fee sale (pre-dispatch)
        removed(x, CK, HK, 15_771_575n, 5_449_269_750n, 2, 0n), // leg
        added(x, CK, HK2, 15_771_575n, 5_449_269_750n, 2, 0n), // leg
        ev(x, 'subtensorModule.StakeMoved', [acc(CK), acc(HK), n(2), acc(HK2), n(2), n(15_771_575n)]),
        ev(x, 'subtensorModule.TransactionFeePaidWithAlpha', [acc(CK), n(2), n(134_190_313n), n(388_380n)]),
        success(x),
      ],
    );
    expect(raw.map((r) => [r.kind, r.eventIndex])).toEqual([
      ['fee_sell', 1],
      ['move', 4],
    ]);
    expect(raw[0]).toMatchObject({ tao: 388_380n, alpha: 134_190_313n, fee: 0n, txFeeTao: 388_380n, call: 'subtensorModule.moveStake' });
    expect(raw[1]).toMatchObject({
      netuid: 2,
      originNetuid: 2,
      destNetuid: 2,
      coldkey: CK,
      hotkey: HK,
      destHotkey: HK2,
      tao: 15_771_575n,
      alpha: 5_449_269_750n,
      destAlpha: 5_449_269_750n,
      poolTrade: false,
      signer: CK,
      success: true,
      timestamp: TS,
    });
    expect(stats).toMatchObject({ stakeAdded: 1, stakeRemoved: 2, legsInComposite: 2, legsFee: 1, legsStandalone: 0 });
    expect(consumedOnce(stats)).toBe(true);
  });

  it('cross-subnet move from root keeps both legs, including the gross TAO of the buy leg', () => {
    const x = 1;
    const { raw, stats } = parse(
      [ext(call('subtensorModule.moveStakeLimit'), CK, 1)],
      [
        removed(x, CK, HK, 20_000_000_000n, 20_000_000_000n, 0, 0n),
        ev(x, 'balances.Transfer', [acc(CK), acc(POOL), n(20_000_000_000n)]),
        added(x, CK, HK2, 20_000_000_000n, 720_648_937_336n, 53, 10_070_954n),
        ev(x, 'subtensorModule.StakeMoved', [acc(CK), acc(HK), n(0), acc(HK2), n(53), n(20_000_000_000n)]),
      ],
    );
    expect(raw).toHaveLength(1);
    expect(raw[0]).toMatchObject({
      kind: 'move',
      originNetuid: 0,
      destNetuid: 53,
      tao: 20_000_000_000n,
      alpha: 20_000_000_000n,
      fee: 0n,
      destTao: 20_000_000_000n,
      destAlpha: 720_648_937_336n,
      destFee: 10_070_954n,
      poolTrade: true,
    });
    expect(consumedOnce(stats)).toBe(true);
  });

  it('cross-subnet swap and transfer composites consume the matching legs only', () => {
    const x = 1;
    const { raw, stats } = parse(
      [ext(call('subtensorModule.swapStakeLimit'), CK, 1)],
      [
        added(x, CK, HK, 1_000_000_000n, 20_000_000_000n, 4, 503_547n), // unrelated buy in the same batch
        removed(x, CK, HK, 35_593_073n, 726_106_018n, 4, 365_813n),
        added(x, CK, HK, 35_593_073n, 10_495_968_962n, 94, 0n),
        ev(x, 'subtensorModule.StakeSwapped', [acc(CK), acc(HK), n(4), n(94), n(35_593_073n)]),
        removed(x, CK, HK, 661_261_792n, 50_220_000_000n, 68, 0n),
        added(x, CK2, HK, 661_261_792n, 50_220_000_000n, 68, 0n),
        ev(x, 'subtensorModule.StakeTransferred', [acc(CK), acc(CK2), acc(HK), n(68), n(68), n(661_261_792n)]),
      ],
    );
    expect(raw.map((r) => r.kind)).toEqual(['buy', 'swap', 'transfer']);
    expect(raw[1]).toMatchObject({ alpha: 726_106_018n, fee: 365_813n, destAlpha: 10_495_968_962n, destTao: 35_593_073n, destFee: 0n });
    expect(raw[2]).toMatchObject({ coldkey: CK, destColdkey: CK2, netuid: 68, poolTrade: false });
    expect(stats).toMatchObject({ legsInComposite: 4, legsStandalone: 1 });
    expect(consumedOnce(stats)).toBe(true);
  });

  it('AddStakeBurn takes its StakeAdded and AlphaBurned even when the burn is 1 rao short', () => {
    const x = 1;
    const { raw, stats } = parse(
      [ext(call('utility.batchAll', [call('subtensorModule.addStakeBurn'), call('system.remarkWithEvent')]), HK, 3)],
      [
        added(x, HK, HK, 12_500_000n, 908_977_990n, 116, 6_294n),
        ev(x, 'subtensorModule.AlphaBurned', [acc(HK), acc(HK), n(908_977_989n), n(116)]),
        ev(x, 'subtensorModule.AddStakeBurn', [n(116), acc(HK), n(12_500_000n), n(908_977_990n)]),
        ev(x, 'utility.ItemCompleted', []),
        ev(x, 'system.Remarked', [acc(HK), txt('0x01')]),
        ev(x, 'utility.ItemCompleted', []),
        ev(x, 'utility.BatchCompleted', []),
      ],
    );
    expect(raw).toHaveLength(1);
    expect(raw[0]).toMatchObject({
      kind: 'buy_burn',
      eventIndex: 2,
      netuid: 116,
      coldkey: HK,
      tao: 12_500_000n,
      alpha: 908_977_990n,
      burnedAlpha: 908_977_989n,
      fee: 6_294n,
      feeUnit: 'tao',
      call: 'subtensorModule.addStakeBurn',
    });
    expect(stats.legsBurn).toBe(1);
    expect(consumedOnce(stats)).toBe(true);
  });

  it('a failed extrinsic leaves only the alpha fee sale (block 9766053)', () => {
    const x = 1;
    const { raw, stats } = parse(
      [ext(call('subtensorModule.removeStakeLimit'), CK, 9)],
      [removed(x, CK, HK, 663_867n, 150_967_807n, 50, 0n), ev(x, 'system.ExtrinsicFailed', [txt('{"module":{"index":7}}'), txt('{}')])],
    );
    expect(raw).toHaveLength(1);
    expect(raw[0]).toMatchObject({ kind: 'fee_sell', netuid: 50, success: false, alpha: 150_967_807n, tao: 663_867n });
    expect(consumedOnce(stats)).toBe(true);
  });

  it('limit-order execution annotates the order signer leg; unmatched executions are kept', () => {
    const x = 1;
    const orderId = `0x${'a6'.repeat(32)}`;
    const { raw, stats } = parse(
      [ext(call('limitOrders.executeOrders'), RELAYER, 40)],
      [
        ev(x, 'balances.Transfer', [acc(POOL), acc(CK), n(5_088_885_199n)]),
        removed(x, CK, HK, 5_088_885_199n, 184_404_579_078n, 53, 92_903_287n),
        ev(x, 'balances.Transfer', [acc(CK), acc(FEE_RECIPIENT), n(7_633_327n)]),
        ev(x, 'limitOrders.OrderExecuted', [{ ...txt(orderId), toHex: () => orderId }, acc(CK), n(53), txt('TakeProfit'), n(184_497_482_365n), n(5_081_251_872n)]),
        ev(x, 'limitOrders.OrderExecuted', [txt(orderId), acc(CK2), n(64), txt('LimitBuy'), n(2_000_000_000n), n(38_000_000_000n)]),
      ],
    );
    expect(raw.map((r) => r.kind)).toEqual(['sell', 'tao_transfer', 'limit_order']);
    expect(raw[0]).toMatchObject({
      coldkey: CK,
      signer: RELAYER,
      via: 'limitOrder',
      orderType: 'TakeProfit',
      orderId,
      orderAmountIn: 184_497_482_365n,
      orderAmountOut: 5_081_251_872n,
    });
    expect(raw[1]).toMatchObject({ coldkey: CK, destColdkey: FEE_RECIPIENT, tao: 7_633_327n, netuid: null });
    expect(raw[2]).toMatchObject({ coldkey: CK2, netuid: 64, tao: 2_000_000_000n, alpha: 38_000_000_000n, via: 'limitOrder', orderType: 'LimitBuy' });
    expect(consumedOnce(stats)).toBe(true);
  });

  it('maps basket, gamma, lending and burn events to their kinds', () => {
    const x = 1;
    const { raw, stats } = parse(
      [ext(call('subtensorModule.swapBasket'), HK, 1)],
      [
        ev(x, 'subtensorModule.BasketSwapped', [acc(HK), n(107), n(0), n(959_383_039_452n), n(20_278_106_498n), n(20_278_106_498n)]),
        ev(x, 'subtensorModule.GammaMinted', [n(64), acc(CK), acc(HK), txt('null'), n(99_223_650n), n(1_840_269_148n), n(98_952_759n), n(17_100_408_883n)]),
        ev(x, 'lending.PositionOpened', [acc(CK), n(116), n(741_026_376_965n), n(9_957_655_892n), n(32_795_137_230n)]),
        ev(x, 'lending.PositionClosed', [acc(CK), n(116), n(741_026_376_965n), n(9_783_093_060n), n(32_775_535_313n)]),
        ev(x, 'lending.BuyLongOpened', [acc(CK), n(3), n(1_000_000_000n), n(5_000_000_000n), n(1_000_000_000n), n(40_000_000_000n)]),
        ev(x, 'lending.BuyLongClosed', [acc(CK), n(3), n(1_000_000_000n), n(40_000_000_000n), n(1_000_000_000n), n(1_000_000n)]),
        ev(x, 'subtensorModule.AlphaBurned', [acc(CK), acc(HK), n(29_496_794_581n), n(8)]),
        ev(x, 'subtensorModule.AlphaRecycled', [acc(CK), acc(HK), n(1_000_000_000n), n(9)]),
      ],
    );
    expect(raw.map((r) => r.kind)).toEqual(['basket_swap', 'gamma_mint', 'short_open', 'short_close', 'long_open', 'long_close', 'burn', 'recycle']);
    expect(raw[0]).toMatchObject({ originNetuid: 107, destNetuid: 0, alpha: 959_383_039_452n, tao: 20_278_106_498n, destTao: 20_278_106_498n, destAlpha: 20_278_106_498n });
    expect(raw[1]).toMatchObject({ netuid: 64, tao: 99_223_650n, alpha: 1_840_269_148n });
    expect(raw[2]).toMatchObject({ netuid: 116, alpha: 741_026_376_965n, tao: 9_957_655_892n, collateral: 32_795_137_230n });
    expect(raw[3]).toMatchObject({ refund: 32_775_535_313n, tao: 9_783_093_060n });
    expect(raw[6]).toMatchObject({ netuid: 8, alpha: 29_496_794_581n, tao: null, poolTrade: false });
    expect(stats.stakeAdded + stats.stakeRemoved).toBe(0);
  });

  it('drops TAO transfers that touch a pallet (modl) account', () => {
    const x = 1;
    const { raw } = parse(
      [ext(call('balances.transferKeepAlive'), CK, 1)],
      [
        ev(x, 'balances.Transfer', [acc(POOL), acc(CK), n(5n)]),
        ev(x, 'balances.Transfer', [acc(CK), acc(POOL), n(5n)]),
        ev(x, 'balances.Transfer', [acc(CK), acc(CK2), n(115_610_000_000n)]),
      ],
    );
    expect(raw).toHaveLength(1);
    expect(raw[0]).toMatchObject({ kind: 'tao_transfer', eventIndex: 2, coldkey: CK, destColdkey: CK2, tao: 115_610_000_000n });
  });

  it('maps batch items to their leaf calls by ItemCompleted boundaries', () => {
    const x = 1;
    const batch = call('utility.batchAll', [
      call('proxy.proxy', acc(CK), txt('Staking'), call('subtensorModule.addStakeLimit')),
      call('subtensorModule.removeStake'),
    ]);
    const { raw } = parse(
      [ext(batch, CK, 1)],
      [
        added(x, CK, HK, 4_086_628_206n, 387_808_189_379n, 80, 2_057_812n),
        ev(x, 'proxy.ProxyExecuted', [txt('Ok')]),
        ev(x, 'utility.ItemCompleted', []),
        removed(x, CK, HK, 99_899_373n, 2_386_886_571n, 120, 1_202_516n),
        ev(x, 'utility.ItemCompleted', []),
      ],
    );
    expect(raw.map((r) => [r.kind, r.call])).toEqual([
      ['buy', 'subtensorModule.addStakeLimit'],
      ['sell', 'subtensorModule.removeStake'],
    ]);
    expect(raw[0].outerCall).toBe('utility.batchAll');
  });

  it('collects network notices from any phase, using field names when present', () => {
    const { raw, notices } = parse(
      [ext(call('subtensorModule.registerNetwork'), CK, 1)],
      [
        ev('init', 'subtensorModule.NetworkAdded', [n(142), n(0)]),
        ev(1, 'subtensorModule.SubnetOwnerChanged', [acc(CK), n(64), acc(CK2)], ['oldColdkey', 'netuid', 'newColdkey']),
        ev(1, 'subtensorModule.DissolveNetworkScheduled', [acc(CK), n(77), n(9_800_000)]),
        ev(1, 'subtensorModule.NetworkRemoved', [n(77)]),
        ev(1, 'subtensorModule.NetworkRegistrationQueued', [acc(CK), acc(HK), n(1), txt('null'), n(218_860_000_000n), n(1n << 62n), n(9_768_000)]),
      ],
    );
    expect(raw).toHaveLength(0);
    expect(notices).toEqual([
      { block: BLOCK, kind: 'network_added', netuid: 142, data: { mechid: 0 } },
      { block: BLOCK, kind: 'owner_changed', netuid: 64, data: { oldColdkey: CK, newColdkey: CK2 } },
      { block: BLOCK, kind: 'dissolve_scheduled', netuid: 77, data: { account: CK, executionBlock: 9_800_000 } },
      { block: BLOCK, kind: 'network_removed', netuid: 77, data: {} },
      {
        block: BLOCK,
        kind: 'registration_queued',
        netuid: null,
        data: { coldkey: CK, hotkey: HK, mechid: 1, name: null, lockTao: 218.86, medianAlphaPrice: 0.25, registrationBlock: 9_768_000 },
      },
    ]);
  });

  it('skips an event whose layout does not match instead of failing the block', () => {
    const x = 1;
    const { raw, stats } = parse(
      [ext(call('subtensorModule.addStake'), CK, 1)],
      [ev(x, 'subtensorModule.StakeAdded', [acc(CK), acc(HK), n(1n)]), added(x, CK, HK, 1_000_000_000n, 19_000_000_000n, 64, 503_547n)],
    );
    expect(stats.skippedEvents).toBe(1);
    expect(raw.map((r) => r.kind)).toEqual(['buy']);
  });
});

describe('describeExtrinsics', () => {
  it('pairs decrypted MEV-shield transactions with their carrier and reads the timestamp', () => {
    const { exts, timestamp } = describeExtrinsics([
      ext(call('timestamp.set', n(TS))),
      ext(call('mevShield.submitEncrypted', txt('0x00')), CK, 329),
      ext(call('subtensorModule.removeStakeLimit'), CK, 330),
      ext(call('subtensorModule.addStake'), CK, 332),
      ext(call('mevShield.submitEncrypted', txt('0x00')), CK2, 10),
      ext(call('subtensorModule.addStake'), CK, 11),
    ]);
    expect(timestamp).toBe(TS);
    expect(exts.map((e) => e.shielded)).toEqual([false, false, true, false, false, false]);
    expect(exts[2]).toMatchObject({ i: 2, name: 'subtensorModule.removeStakeLimit', signer: CK, nonce: 330 });
    expect(exts[0]).toMatchObject({ signer: null, nonce: null });
  });

  it('resolves batch items under wrappers and gives up on nested batches', () => {
    const forceBatch = call(
      'proxy.proxy',
      acc(CK),
      txt('Staking'),
      call('utility.forceBatch', [
        call('proxy.proxy', acc(CK2), txt('Staking'), call('subtensorModule.removeStakeLimit')),
        call('proxy.proxy', acc(CK2), txt('Staking'), call('subtensorModule.swapStakeLimit')),
      ]),
    );
    const nested = call('utility.batchAll', [call('utility.batch', [call('subtensorModule.addStake')]), call('subtensorModule.removeStake')]);
    const { exts } = describeExtrinsics([ext(forceBatch, CK, 1), ext(nested, CK, 2)]);
    expect(exts[0].items).toEqual(['subtensorModule.removeStakeLimit', 'subtensorModule.swapStakeLimit']);
    expect(exts[0].leaves).toEqual(['subtensorModule.removeStakeLimit', 'subtensorModule.swapStakeLimit']);
    expect(exts[1].items).toBeNull();
    expect(exts[1].leaves).toEqual(['subtensorModule.addStake', 'subtensorModule.removeStake']);
  });
});

// ---------------------------------------------------------------------------
// toTxRecords: leg splitting, side mapping, price, poolPct, owner flag, ids
// ---------------------------------------------------------------------------

function mkRaw(p: Partial<RawTx> & { kind: TxKind; eventIndex: number }): RawTx {
  return {
    block: BLOCK,
    timestamp: TS,
    extrinsicIndex: 7,
    extrinsicHash: '0xabc',
    signer: CK,
    outerCall: 'utility.batchAll',
    shielded: false,
    success: true,
    call: 'subtensorModule.addStake',
    netuid: null,
    originNetuid: null,
    destNetuid: null,
    coldkey: CK,
    destColdkey: null,
    hotkey: HK,
    destHotkey: null,
    tao: null,
    alpha: null,
    fee: null,
    feeUnit: null,
    destTao: null,
    destAlpha: null,
    destFee: null,
    poolTrade: true,
    via: null,
    orderType: null,
    orderId: null,
    orderAmountIn: null,
    orderAmountOut: null,
    burnedAlpha: null,
    txFeeTao: null,
    collateral: null,
    refund: null,
    ...p,
  };
}

describe('toTxRecords', () => {
  it('splits a cross-subnet move into a sell leg on the origin and a buy leg on the destination', () => {
    const rows = toTxRecords(
      [
        mkRaw({
          kind: 'move',
          eventIndex: 385,
          netuid: 0,
          originNetuid: 0,
          destNetuid: 53,
          destHotkey: HK2,
          destColdkey: CK,
          tao: 20_000_000_000n,
          alpha: 20_000_000_000n,
          fee: 0n,
          feeUnit: 'alpha',
          destTao: 20_000_000_000n,
          destAlpha: 720_648_937_336n,
          destFee: 10_070_954n,
        }),
      ],
      CTX,
    );
    expect(rows).toHaveLength(2);
    const [sell, buy] = rows;
    expect(sell).toMatchObject({
      id: `${BLOCK}-385-0`,
      leg: 0,
      kind: 'move',
      side: 'sell',
      netuid: 0,
      originNetuid: 0,
      destNetuid: 53,
      tao: 20,
      alpha: 20,
      fee: 0,
      feeUnit: 'alpha',
      price: 1,
      poolPct: null,
      destColdkey: null,
      destHotkey: HK2,
      ts: TS,
      final: true,
    });
    expect(buy).toMatchObject({ id: `${BLOCK}-385-1`, leg: 1, kind: 'move', side: 'buy', netuid: 53, originNetuid: 0, destNetuid: 53, tao: 20, fee: 0.010070954, feeUnit: 'tao' });
    expect(buy.alpha).toBeCloseTo(720.648937336, 9);
    expect(buy.price).toBeCloseTo((20 - 0.010070954) / 720.648937336, 15);
    expect(buy.poolPct).toBeCloseTo(20 / 36_467, 15);
  });

  it('uses the buy leg gross TAO and alpha fee units for a cross-subnet swap', () => {
    const [sell, buy] = toTxRecords(
      [
        mkRaw({
          kind: 'swap',
          eventIndex: 362,
          netuid: 4,
          originNetuid: 4,
          destNetuid: 94,
          tao: 35_593_073n,
          alpha: 726_106_018n,
          fee: 365_813n,
          feeUnit: 'alpha',
          destTao: 36_000_000n,
          destAlpha: 10_495_968_962n,
          destFee: 0n,
        }),
      ],
      CTX,
    );
    expect(sell).toMatchObject({ side: 'sell', netuid: 4, tao: 0.035593073, alpha: 0.726106018, fee: 0.000365813, feeUnit: 'alpha', isOwner: true });
    expect(sell.price).toBeCloseTo(0.035593073 / 0.726106018, 15);
    expect(buy).toMatchObject({ side: 'buy', netuid: 94, tao: 0.036, fee: 0, feeUnit: 'tao', isOwner: false });
    expect(buy.price).toBeCloseTo(0.036 / 10.495968962, 15);
  });

  it('keeps a same-subnet transfer as one neutral row and flags the receiving owner', () => {
    const rows = toTxRecords(
      [
        mkRaw({
          kind: 'transfer',
          eventIndex: 359,
          netuid: 68,
          originNetuid: 68,
          destNetuid: 68,
          coldkey: CK,
          destColdkey: CK2,
          destHotkey: HK,
          tao: 661_261_792n,
          alpha: 50_220_000_000n,
          fee: 0n,
          feeUnit: 'alpha',
          destTao: 661_261_792n,
          destAlpha: 50_220_000_000n,
          destFee: 0n,
          poolTrade: false,
        }),
      ],
      CTX,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: `${BLOCK}-359-0`, side: 'neutral', netuid: 68, price: null, destColdkey: CK2, isOwner: true });
    expect(rows[0].poolPct).toBeCloseTo(0.661261792 / 5_000, 15);
  });

  it('flags the owner on the incoming leg of a cross-subnet transfer only', () => {
    const rows = toTxRecords(
      [
        mkRaw({
          kind: 'transfer',
          eventIndex: 10,
          netuid: 64,
          originNetuid: 64,
          destNetuid: 53,
          coldkey: CK,
          destColdkey: OWNER53,
          tao: 1_000_000_000n,
          alpha: 19_000_000_000n,
          fee: 9_000_000n,
          feeUnit: 'alpha',
          destTao: 1_000_000_000n,
          destAlpha: 27_000_000_000n,
          destFee: 0n,
        }),
      ],
      { ...CTX, owners: new Map([[64, OWNER53], [53, OWNER53]]) },
    );
    expect(rows.map((r) => [r.leg, r.side, r.netuid, r.isOwner])).toEqual([
      [0, 'sell', 64, false],
      [1, 'buy', 53, true],
    ]);
  });

  it('splits a basket swap on tao_mid', () => {
    const rows = toTxRecords(
      [
        mkRaw({
          kind: 'basket_swap',
          eventIndex: 400,
          netuid: 107,
          originNetuid: 107,
          destNetuid: 0,
          coldkey: null,
          tao: 20_278_106_498n,
          alpha: 959_383_039_452n,
          destTao: 20_278_106_498n,
          destAlpha: 20_278_106_498n,
        }),
      ],
      CTX,
    );
    expect(rows.map((r) => [r.id, r.side, r.netuid, r.tao, r.fee, r.feeUnit, r.isOwner])).toEqual([
      [`${BLOCK}-400-0`, 'sell', 107, 20.278106498, null, null, false],
      [`${BLOCK}-400-1`, 'buy', 0, 20.278106498, null, null, false],
    ]);
    expect(rows[0].price).toBeCloseTo(20.278106498 / 959.383039452, 15);
    expect(rows[1].price).toBe(1);
    expect(rows[1].poolPct).toBeNull();
  });

  it('maps single kinds to sides and prices', () => {
    const cases: Array<[TxKind, 'buy' | 'sell' | 'neutral', Partial<RawTx>]> = [
      ['buy', 'buy', { netuid: 80, tao: 4_086_628_206n, alpha: 387_808_189_379n, fee: 2_057_812n, feeUnit: 'tao' }],
      ['sell', 'sell', { netuid: 120, tao: 99_899_373n, alpha: 2_386_886_571n, fee: 1_202_516n, feeUnit: 'alpha' }],
      ['root_stake', 'buy', { netuid: 0, tao: 5_000_000_000n, alpha: 5_000_000_000n, fee: 0n, feeUnit: 'tao', poolTrade: false }],
      ['root_unstake', 'sell', { netuid: 0, tao: 5_000_000_000n, alpha: 5_000_000_000n, fee: 0n, feeUnit: 'alpha', poolTrade: false }],
      ['fee_sell', 'sell', { netuid: 2, tao: 388_380n, alpha: 134_190_313n, fee: 0n, feeUnit: 'alpha' }],
      ['buy_burn', 'buy', { netuid: 116, tao: 12_500_000n, alpha: 908_977_990n, fee: 6_294n, feeUnit: 'tao' }],
      ['gamma_mint', 'buy', { netuid: 64, tao: 99_223_650n, alpha: 1_840_269_148n }],
      ['short_open', 'sell', { netuid: 116, tao: 9_957_655_892n, alpha: 741_026_376_965n }],
      ['short_close', 'buy', { netuid: 116, tao: 9_783_093_060n, alpha: 741_026_376_965n }],
      ['long_open', 'buy', { netuid: 3, tao: 1_000_000_000n, alpha: 40_000_000_000n }],
      ['long_close', 'sell', { netuid: 3, tao: 1_000_000_000n, alpha: 40_000_000_000n }],
      ['burn', 'neutral', { netuid: 8, alpha: 29_496_794_581n, poolTrade: false }],
      ['recycle', 'neutral', { netuid: 9, alpha: 1_000_000_000n, poolTrade: false }],
      ['tao_transfer', 'neutral', { netuid: null, destColdkey: CK2, hotkey: null, tao: 12_413_323n }],
      ['limit_order', 'neutral', { netuid: 64, tao: 2_000_000_000n, alpha: 38_000_000_000n, via: 'limitOrder', orderType: 'LimitBuy' }],
    ];
    const rows = toTxRecords(
      cases.map(([kind, , p], i) => mkRaw({ kind, eventIndex: i, ...p })),
      { ...CTX, final: false },
    );
    expect(rows).toHaveLength(cases.length);
    rows.forEach((row, i) => {
      const [kind, side, p] = cases[i];
      expect(row).toMatchObject({ kind, side, id: `${BLOCK}-${i}-0`, leg: 0, final: false, originNetuid: null, destNetuid: null });
      const tao = p.tao !== undefined && p.tao !== null ? Number(p.tao) / 1e9 : 0;
      const alpha = p.alpha !== undefined && p.alpha !== null ? Number(p.alpha) / 1e9 : null;
      const fee = p.fee !== undefined && p.fee !== null ? Number(p.fee) / 1e9 : null;
      expect(row.tao).toBeCloseTo(tao, 12);
      if (side === 'neutral' || alpha === null) expect(row.price).toBeNull();
      else if (side === 'buy') expect(row.price).toBeCloseTo((tao - (p.feeUnit === 'tao' && fee !== null ? fee : 0)) / alpha, 14);
      else expect(row.price).toBeCloseTo(tao / alpha, 14);
    });
    const byKind = new Map(rows.map((r) => [r.kind, r]));
    expect(byKind.get('root_stake')?.price).toBe(1);
    expect(byKind.get('root_stake')?.poolPct).toBeNull();
    expect(byKind.get('burn')).toMatchObject({ tao: 0, alpha: 29.496794581, poolPct: 0 });
    expect(byKind.get('tao_transfer')).toMatchObject({ netuid: null, destColdkey: CK2, poolPct: null, isOwner: false });
    expect(byKind.get('limit_order')).toMatchObject({ via: 'limitOrder', orderType: 'LimitBuy' });
    expect(byKind.get('sell')?.destColdkey).toBeNull();
    expect(byKind.get('gamma_mint')?.poolPct).toBeCloseTo(0.09922365 / 178_883, 15);
    expect(byKind.get('long_open')?.poolPct).toBeNull(); // pool of SN3 unknown in ctx
  });

  it('flags trades by the subnet owner coldkey', () => {
    const rows = toTxRecords(
      [
        mkRaw({ kind: 'sell', eventIndex: 1, netuid: 53, coldkey: OWNER53, tao: 1n, alpha: 1n }),
        mkRaw({ kind: 'sell', eventIndex: 2, netuid: 64, coldkey: OWNER53, tao: 1n, alpha: 1n }),
        mkRaw({ kind: 'buy', eventIndex: 3, netuid: 53, coldkey: CK, tao: 1n, alpha: 1n }),
      ],
      CTX,
    );
    expect(rows.map((r) => r.isOwner)).toEqual([true, false, false]);
  });

  it('carries extrinsic metadata through', () => {
    const [row] = toTxRecords(
      [mkRaw({ kind: 'sell', eventIndex: 5, netuid: 53, tao: 1n, alpha: 2n, shielded: true, success: true, via: 'limitOrder', orderType: 'StopLoss', call: 'limitOrders.executeOrders', signer: RELAYER })],
      CTX,
    );
    expect(row).toMatchObject({ extIndex: 7, extHash: '0xabc', eventIndex: 5, call: 'limitOrders.executeOrders', signer: RELAYER, shielded: true, via: 'limitOrder', orderType: 'StopLoss' });
  });
});
