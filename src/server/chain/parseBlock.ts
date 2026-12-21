import type { ApiPromise } from '@polkadot/api';
import type { u64, Vec } from '@polkadot/types';
import type { EventRecord } from '@polkadot/types/interfaces';
import type { TxKind, TxRecord, TxSide } from '../../shared/types.js';
import { ROOT_NETUID } from '../../shared/types.js';
import { createLogger, errMsg } from '../log.js';
import { plainAt, type AtBlock } from './client.js';
import { bytesToStr, cleanChainText, isModl, rao, u64f64 } from './codec.js';

/**
 * Block -> normalized stake/trade records. TypeScript port of the reference
 * parser `b_parse.mjs` (B_events.md §8, verified on finney spec 600), followed by
 * leg splitting into API rows (`toTxRecords`).
 *
 * Event semantics (B_events.md §0):
 * - StakeAdded(coldkey, hotkey, tao_gross_incl_fee, alpha_received, netuid, fee_tao)
 * - StakeRemoved(coldkey, hotkey, tao_received, alpha_sold_net_of_fee, netuid, fee_alpha)
 * - Composites (move/transfer/swap) emit StakeRemoved(origin), StakeAdded(dest), then
 *   the composite event, which consumes both legs.
 * - The coldkey always comes from the event, never from the signer.
 */

const log = createLogger('parse');

export interface ChainNotice {
  block: number;
  kind: 'network_added' | 'network_removed' | 'owner_changed' | 'dissolve_scheduled' | 'registration_queued';
  netuid: number | null;
  data: Record<string, string | number | null>;
}

export interface ParseContext {
  /** netuid -> owner coldkey (SS58). */
  owners: Map<number, string>;
  /** netuid -> pool TAO (taoIn) used for poolPct. */
  poolTao: Map<number, number>;
  final: boolean;
}

/** Leg accounting; every StakeAdded/StakeRemoved is consumed exactly once when
 * stakeAdded + stakeRemoved === legsInComposite + legsStandalone + legsFee + legsBurn. */
export interface ParseStats {
  stakeAdded: number;
  stakeRemoved: number;
  legsInComposite: number;
  legsStandalone: number;
  legsFee: number;
  legsBurn: number;
  extrinsics: number;
  events: number;
  /** Events that failed to decode as expected (layout change) and were skipped. */
  skippedEvents: number;
}

export interface ParsedBlock {
  number: number;
  hash: string;
  ts: number;
  specVersion: number;
  txs: TxRecord[];
  notices: ChainNotice[];
  stats: ParseStats;
}

// ---------------------------------------------------------------------------
// Structural inputs: polkadot codecs satisfy these, tests use plain fakes.
// ---------------------------------------------------------------------------

export interface FieldCodec {
  toString(): string;
  toU8a(isBare?: boolean): Uint8Array;
  toHex(): string;
}

export interface CallLike {
  readonly section: string;
  readonly method: string;
  readonly callIndex: unknown;
  readonly args: readonly unknown[];
}

export interface ExtrinsicLike {
  readonly method: CallLike;
  readonly hash: { toHex(): string };
  readonly isSigned: boolean;
  readonly signer: { toString(): string };
  readonly nonce: { toNumber(): number };
}

export type EventData = ArrayLike<FieldCodec> & { readonly names?: string[] | null };

export interface EventRecordLike {
  readonly phase: {
    readonly isApplyExtrinsic: boolean;
    readonly asApplyExtrinsic: { toNumber(): number };
    readonly isInitialization: boolean;
  };
  readonly event: { readonly section: string; readonly method: string; readonly data: EventData };
}

export interface ExtInfo {
  i: number;
  name: string;
  hash: string;
  signer: string | null;
  nonce: number | null;
  /** Distinct leaf calls under wrappers and batches. */
  leaves: string[];
  /** Leaf call of each batch item when there is a single (non-nested) batch, else null. */
  items: string[] | null;
  /** Decrypted MEV-shield transaction (follows its carrier: same signer, nonce + 1). */
  shielded: boolean;
}

/** Parser output before leg splitting. Amounts are BigInt rao / alpha rao. */
export interface RawTx {
  block: number;
  timestamp: number;
  extrinsicIndex: number | null;
  extrinsicHash: string | null;
  signer: string | null;
  outerCall: string;
  shielded: boolean;
  success: boolean;
  eventIndex: number;
  /** Leaf call that produced the event. */
  call: string | null;
  kind: TxKind;
  netuid: number | null;
  originNetuid: number | null;
  destNetuid: number | null;
  coldkey: string | null;
  destColdkey: string | null;
  hotkey: string | null;
  destHotkey: string | null;
  /** Composites: TAO value of the origin (sell) leg. Basket swaps: tao_mid. */
  tao: bigint | null;
  alpha: bigint | null;
  fee: bigint | null;
  feeUnit: 'tao' | 'alpha' | null;
  /** Buy leg of a composite (gross TAO incl. fee, alpha received, TAO fee) or basket swap. */
  destTao: bigint | null;
  destAlpha: bigint | null;
  destFee: bigint | null;
  /** False for same-subnet bookkeeping, root and burns. */
  poolTrade: boolean;
  via: string | null;
  orderType: string | null;
  orderId: string | null;
  orderAmountIn: bigint | null;
  orderAmountOut: bigint | null;
  /** buy_burn: alpha actually burned (can be 1 rao below the alpha bought). */
  burnedAlpha: bigint | null;
  /** fee_sell from TransactionFeePaidWithAlpha: the TAO transaction fee it paid. */
  txFeeTao: bigint | null;
  /** short_open: collateral. */
  collateral: bigint | null;
  /** short_close: refund. */
  refund: bigint | null;
}

// ---------------------------------------------------------------------------
// Call trees
// ---------------------------------------------------------------------------

const WRAPPERS = new Set([
  'proxy.proxy',
  'proxy.proxyAnnounced',
  'utility.asDerivative',
  'utility.asProtectedDerivative',
  'utility.asSafeDerivative',
  'utility.withWeight',
  'utility.dispatchAs',
  'utility.dispatchAsFallible',
  'multisig.asMulti',
  'multisig.asMultiThreshold1',
  'multisig.asMultiSafe',
  'multisig.asMultiThreshold1Safe',
  'sudo.sudo',
  'sudo.sudoAs',
  'sudo.sudoUncheckedWeight',
]);
const BATCHES = new Set(['utility.batch', 'utility.batchAll', 'utility.forceBatch']);

function isCall(x: unknown): x is CallLike {
  if (typeof x !== 'object' || x === null) return false;
  const c = x as Partial<CallLike>;
  return typeof c.section === 'string' && c.callIndex !== undefined && c.args !== undefined;
}

const callName = (c: CallLike): string => `${c.section}.${c.method}`;

function innerCalls(call: CallLike): CallLike[] {
  const out: CallLike[] = [];
  for (const a of call.args) {
    if (isCall(a)) out.push(a);
    else if (Array.isArray(a) && a.length > 0 && isCall(a[0])) out.push(...(a as unknown[]).filter(isCall));
  }
  return out;
}

function firstLeaf(call: CallLike): CallLike {
  const inner = innerCalls(call);
  return inner.length > 0 ? firstLeaf(inner[0]) : call;
}

function leafNames(call: CallLike): string[] {
  const inner = innerCalls(call);
  return inner.length > 0 ? inner.flatMap(leafNames) : [callName(call)];
}

function hasBatch(call: CallLike): boolean {
  return BATCHES.has(callName(call)) || innerCalls(call).some(hasBatch);
}

/** Item leaf-call names of the single batch under wrappers; null for nested batches or none. */
function batchItems(call: CallLike): string[] | null {
  const name = callName(call);
  if (BATCHES.has(name)) {
    const items = innerCalls(call);
    if (items.some(hasBatch)) return null;
    return items.map((it) => callName(firstLeaf(it)));
  }
  if (WRAPPERS.has(name)) {
    const inner = innerCalls(call);
    return inner.length === 1 ? batchItems(inner[0]) : null;
  }
  return null;
}

/** Extrinsic summaries (leaf calls, batch items, MEV-shield pairing) and the block timestamp. */
export function describeExtrinsics(extrinsics: ArrayLike<ExtrinsicLike>): { exts: ExtInfo[]; timestamp: number | null } {
  let timestamp: number | null = null;
  const exts: ExtInfo[] = [];
  for (let i = 0; i < extrinsics.length; i++) {
    const ex = extrinsics[i];
    const call = ex.method;
    const name = callName(call);
    if (name === 'timestamp.set') timestamp = Number(String(call.args[0]));
    exts.push({
      i,
      name,
      hash: ex.hash.toHex(),
      signer: ex.isSigned ? ex.signer.toString() : null,
      nonce: ex.isSigned ? ex.nonce.toNumber() : null,
      leaves: [...new Set(leafNames(call))],
      items: batchItems(call),
      shielded: false,
    });
  }
  for (let i = 1; i < exts.length; i++) {
    const prev = exts[i - 1];
    const x = exts[i];
    x.shielded =
      prev.name === 'mevShield.submitEncrypted' &&
      prev.signer !== null &&
      prev.signer === x.signer &&
      prev.nonce !== null &&
      prev.nonce + 1 === x.nonce;
  }
  return { exts, timestamp };
}

// ---------------------------------------------------------------------------
// Events -> raw records
// ---------------------------------------------------------------------------

interface Leg {
  type: 'add' | 'rem';
  idx: number;
  coldkey: string;
  hotkey: string;
  tao: bigint;
  alpha: bigint;
  netuid: number;
  fee: bigint;
  used: boolean;
  via: string | null;
  orderType: string | null;
  orderId: string | null;
  orderAmountIn: bigint | null;
  orderAmountOut: bigint | null;
}

interface BurnEv {
  kind: 'burn' | 'recycle';
  idx: number;
  coldkey: string;
  hotkey: string;
  alpha: bigint;
  netuid: number;
  used: boolean;
}

interface CompositeEv {
  coldkey: string;
  destColdkey: string;
  hotkey: string;
  destHotkey: string;
  originNetuid: number;
  destNetuid: number;
  tao: bigint;
}

type RecFields = Partial<Omit<RawTx, 'kind'>> & { kind: TxKind };

const EMPTY_TX = {
  netuid: null,
  originNetuid: null,
  destNetuid: null,
  coldkey: null,
  destColdkey: null,
  hotkey: null,
  destHotkey: null,
  tao: null,
  alpha: null,
  fee: null,
  feeUnit: null,
  destTao: null,
  destAlpha: null,
  destFee: null,
  poolTrade: false,
  via: null,
  orderType: null,
  orderId: null,
  orderAmountIn: null,
  orderAmountOut: null,
  burnedAlpha: null,
  txFeeTao: null,
  collateral: null,
  refund: null,
} as const satisfies Partial<RawTx>;

function field(d: EventData, i: number): FieldCodec {
  const v = d[i];
  if (v === undefined) throw new Error(`missing event field ${i}`);
  return v;
}
const s = (d: EventData, i: number): string => field(d, i).toString();
const big = (d: EventData, i: number): bigint => BigInt(field(d, i).toString());
const num = (d: EventData, i: number): number => {
  const n = Number(field(d, i).toString());
  if (!Number.isInteger(n)) throw new Error(`event field ${i} is not an integer`);
  return n;
};
/** Named field when the runtime names it, else the positional fallback. */
const named = (d: EventData, name: string, i: number): number => {
  const at = d.names?.indexOf(name) ?? -1;
  return at >= 0 ? at : i;
};

function fixedU64F64(v: FieldCodec | undefined): number | null {
  if (!v) return null;
  try {
    const bits = (v as unknown as { bits?: unknown }).bits;
    return u64f64(BigInt(String(bits ?? v)));
  } catch {
    return null;
  }
}

/** subnetName from an Option<SubnetIdentity> event field, when present. */
function identityName(v: unknown): string | null {
  if (typeof v !== 'object' || v === null) return null;
  const opt = v as { isSome?: unknown; unwrap?: () => unknown };
  const inner = typeof opt.isSome === 'boolean' ? (opt.isSome && typeof opt.unwrap === 'function' ? opt.unwrap() : null) : v;
  const struct = inner as { get?: (k: string) => unknown } | null;
  const name = typeof struct?.get === 'function' ? struct.get('subnetName') : undefined;
  return name instanceof Uint8Array ? cleanChainText(bytesToStr(name), 64) || null : null;
}

function notice(block: number, key: string, d: EventData): ChainNotice | null {
  switch (key) {
    case 'subtensorModule.NetworkAdded': // (netuid, mechid)
      return { block, kind: 'network_added', netuid: num(d, named(d, 'netuid', 0)), data: { mechid: num(d, named(d, 'mechid', 1)) } };
    case 'subtensorModule.NetworkRemoved': // (netuid)
      return { block, kind: 'network_removed', netuid: num(d, named(d, 'netuid', 0)), data: {} };
    case 'subtensorModule.SubnetOwnerChanged': // (netuid, old_coldkey, new_coldkey)
      return {
        block,
        kind: 'owner_changed',
        netuid: num(d, named(d, 'netuid', 0)),
        data: { oldColdkey: s(d, named(d, 'oldColdkey', 1)), newColdkey: s(d, named(d, 'newColdkey', 2)) },
      };
    case 'subtensorModule.DissolveNetworkScheduled': // (account, netuid, execution_block)
      return {
        block,
        kind: 'dissolve_scheduled',
        netuid: num(d, named(d, 'netuid', 1)),
        data: { account: s(d, named(d, 'account', 0)), executionBlock: num(d, named(d, 'executionBlock', 2)) },
      };
    case 'subtensorModule.NetworkRegistrationQueued': // (coldkey, hotkey, mechid, identity, lock_amount, median_price, registration_block)
      return {
        block,
        kind: 'registration_queued',
        netuid: null,
        data: {
          coldkey: s(d, named(d, 'coldkey', 0)),
          hotkey: s(d, named(d, 'hotkey', 1)),
          mechid: num(d, named(d, 'mechid', 2)),
          name: identityName(d[named(d, 'identity', 3)]),
          lockTao: rao(big(d, named(d, 'lockAmount', 4))),
          medianAlphaPrice: fixedU64F64(d[named(d, 'medianSubnetAlphaPrice', 5)]),
          registrationBlock: num(d, named(d, 'registrationBlock', 6)),
        },
      };
    default:
      return null;
  }
}

export interface BlockInput {
  block: number;
  timestamp: number;
  exts: readonly ExtInfo[];
  records: ArrayLike<EventRecordLike>;
}

/**
 * Event matching of the reference parser, per extrinsic:
 * composites consume their StakeRemoved/StakeAdded legs; alpha-paid transaction
 * fees become fee_sell (including the surviving leg of a failed extrinsic);
 * AddStakeBurn takes its StakeAdded + AlphaBurned without an exact alpha match;
 * limit-order executions annotate their leg; basket/gamma/lending events map to
 * their kinds; TAO transfers touching a "modl" pallet account are plumbing.
 */
export function parseEvents(input: BlockInput): { raw: RawTx[]; notices: ChainNotice[]; stats: ParseStats } {
  const { block, timestamp, exts, records } = input;
  const groups = new Map<number | 'init' | 'final', Array<{ idx: number; event: EventRecordLike['event'] }>>();
  for (let idx = 0; idx < records.length; idx++) {
    const { phase, event } = records[idx];
    const key = phase.isApplyExtrinsic ? phase.asApplyExtrinsic.toNumber() : phase.isInitialization ? 'init' : 'final';
    let group = groups.get(key);
    if (!group) groups.set(key, (group = []));
    group.push({ idx, event });
  }

  const out: RawTx[] = [];
  const notices: ChainNotice[] = [];
  const stats: ParseStats = {
    stakeAdded: 0,
    stakeRemoved: 0,
    legsInComposite: 0,
    legsStandalone: 0,
    legsFee: 0,
    legsBurn: 0,
    extrinsics: exts.length,
    events: records.length,
    skippedEvents: 0,
  };

  for (const [key, evs] of groups) {
    const x = typeof key === 'number' ? (exts[key] ?? null) : null;
    const failed = evs.some(({ event }) => event.section === 'system' && event.method === 'ExtrinsicFailed');
    const base = {
      block,
      timestamp,
      extrinsicIndex: x ? x.i : null,
      extrinsicHash: x ? x.hash : null,
      signer: x ? x.signer : null,
      outerCall: x ? x.name : `<${key === 'init' ? 'Initialization' : 'Finalization'}>`,
      shielded: x ? x.shielded : false,
      success: !failed,
    };
    // event -> leaf call (per batch item, counting utility.ItemCompleted/ItemFailed boundaries)
    let item = 0;
    const leafAt = new Map<number, string>();
    for (const { idx, event } of evs) {
      leafAt.set(
        idx,
        x ? (x.items ? (x.items[item] ?? x.name) : x.leaves.length === 1 ? x.leaves[0] : x.leaves.join('+')) : base.outerCall,
      );
      if (event.section === 'utility' && (event.method === 'ItemCompleted' || event.method === 'ItemFailed')) item++;
    }
    const legs: Leg[] = [];
    const burns: BurnEv[] = [];
    const rec = (idx: number, r: RecFields): void => {
      out.push({ ...EMPTY_TX, ...base, eventIndex: idx, call: leafAt.get(idx) ?? null, ...r });
    };
    const composite = (idx: number, kind: 'move' | 'transfer' | 'swap', c: CompositeEv): void => {
      const rem = legs.findLast(
        (l) => l.type === 'rem' && !l.used && l.coldkey === c.coldkey && l.hotkey === c.hotkey && l.netuid === c.originNetuid,
      );
      const add = legs.findLast(
        (l) => l.type === 'add' && !l.used && l.coldkey === c.destColdkey && l.hotkey === c.destHotkey && l.netuid === c.destNetuid,
      );
      if (rem) {
        rem.used = true;
        stats.legsInComposite++;
      }
      if (add) {
        add.used = true;
        stats.legsInComposite++;
      }
      rec(idx, {
        kind,
        netuid: c.originNetuid,
        originNetuid: c.originNetuid,
        destNetuid: c.destNetuid,
        coldkey: c.coldkey,
        destColdkey: c.destColdkey,
        hotkey: c.hotkey,
        destHotkey: c.destHotkey,
        tao: c.tao,
        alpha: rem ? rem.alpha : null,
        fee: rem ? rem.fee : null,
        feeUnit: 'alpha',
        destTao: add ? add.tao : null,
        destAlpha: add ? add.alpha : null,
        destFee: add ? add.fee : null,
        poolTrade: c.originNetuid !== c.destNetuid, // same-subnet move/transfer = bookkeeping only
      });
    };

    for (const { idx, event } of evs) {
      const k = `${event.section}.${event.method}`;
      const d = event.data;
      try {
        switch (k) {
          case 'subtensorModule.StakeAdded':
          case 'subtensorModule.StakeRemoved': {
            const add = k === 'subtensorModule.StakeAdded';
            legs.push({
              type: add ? 'add' : 'rem',
              idx,
              coldkey: s(d, 0),
              hotkey: s(d, 1),
              tao: big(d, 2),
              alpha: big(d, 3),
              netuid: num(d, 4),
              fee: big(d, 5),
              used: false,
              via: null,
              orderType: null,
              orderId: null,
              orderAmountIn: null,
              orderAmountOut: null,
            });
            if (add) stats.stakeAdded++;
            else stats.stakeRemoved++;
            break;
          }
          case 'subtensorModule.StakeMoved': // (coldkey, origin_hotkey, origin_netuid, dest_hotkey, dest_netuid, tao)
            composite(idx, 'move', {
              coldkey: s(d, 0),
              destColdkey: s(d, 0),
              hotkey: s(d, 1),
              originNetuid: num(d, 2),
              destHotkey: s(d, 3),
              destNetuid: num(d, 4),
              tao: big(d, 5),
            });
            break;
          case 'subtensorModule.StakeTransferred': // (origin_coldkey, dest_coldkey, hotkey, origin_netuid, dest_netuid, tao)
            composite(idx, 'transfer', {
              coldkey: s(d, 0),
              destColdkey: s(d, 1),
              hotkey: s(d, 2),
              destHotkey: s(d, 2),
              originNetuid: num(d, 3),
              destNetuid: num(d, 4),
              tao: big(d, 5),
            });
            break;
          case 'subtensorModule.StakeSwapped': // (coldkey, hotkey, origin_netuid, dest_netuid, tao)
            composite(idx, 'swap', {
              coldkey: s(d, 0),
              destColdkey: s(d, 0),
              hotkey: s(d, 1),
              destHotkey: s(d, 1),
              originNetuid: num(d, 2),
              destNetuid: num(d, 3),
              tao: big(d, 4),
            });
            break;
          case 'subtensorModule.StakeAndHotkeyTransferred': // (origin_ck, dest_ck, origin_hk, dest_hk, origin_netuid, dest_netuid, amount)
            composite(idx, 'transfer', {
              coldkey: s(d, 0),
              destColdkey: s(d, 1),
              hotkey: s(d, 2),
              destHotkey: s(d, 3),
              originNetuid: num(d, 4),
              destNetuid: num(d, 5),
              tao: big(d, 6),
            });
            break;
          case 'subtensorModule.AlphaBurned': // (coldkey, hotkey, alpha, netuid)
          case 'subtensorModule.AlphaRecycled':
            burns.push({
              kind: k === 'subtensorModule.AlphaBurned' ? 'burn' : 'recycle',
              idx,
              coldkey: s(d, 0),
              hotkey: s(d, 1),
              alpha: big(d, 2),
              netuid: num(d, 3),
              used: false,
            });
            break;
          case 'subtensorModule.AddStakeBurn': {
            // (netuid, hotkey, amount_tao, alpha) after StakeAdded + AlphaBurned. AlphaBurned can be
            // 1 rao below the alpha bought (share-pool rounding): match on netuid + hotkey only.
            const net = num(d, 0);
            const hk = s(d, 1);
            const leg = legs.findLast((l) => l.type === 'add' && !l.used && l.hotkey === hk && l.netuid === net);
            const b = burns.findLast((y) => !y.used && y.kind === 'burn' && y.netuid === net && y.hotkey === hk);
            if (leg) {
              leg.used = true;
              stats.legsBurn++;
            }
            if (b) b.used = true;
            rec(idx, {
              kind: 'buy_burn',
              netuid: net,
              coldkey: leg ? leg.coldkey : null,
              hotkey: hk,
              tao: big(d, 2),
              alpha: big(d, 3),
              burnedAlpha: b ? b.alpha : null,
              fee: leg ? leg.fee : null,
              feeUnit: 'tao',
              poolTrade: true,
            });
            break;
          }
          case 'subtensorModule.TransactionFeePaidWithAlpha': {
            // (who, netuid, alpha_fee, tao_amount): the fee sale runs pre-dispatch, so it is the
            // first StakeRemoved of the extrinsic, with fee field 0.
            const who = s(d, 0);
            const net = num(d, 1);
            const af = big(d, 2);
            const leg =
              legs.find((l) => l.type === 'rem' && !l.used && l.coldkey === who && l.netuid === net && l.alpha === af) ??
              legs.find((l) => l.type === 'rem' && !l.used && l.coldkey === who && l.netuid === net && l.fee === 0n);
            if (leg) {
              leg.used = true;
              stats.legsFee++;
              rec(leg.idx, {
                kind: 'fee_sell',
                netuid: net,
                coldkey: who,
                hotkey: leg.hotkey,
                tao: leg.tao,
                alpha: af,
                fee: 0n,
                feeUnit: 'alpha',
                txFeeTao: big(d, 3),
                poolTrade: true,
              });
            }
            break;
          }
          case 'limitOrders.OrderExecuted': {
            // (order_id, signer, netuid, order_type, amount_in, amount_out); the leg's coldkey is the order signer
            const who = s(d, 1);
            const net = num(d, 2);
            const orderType = s(d, 3);
            const orderId = field(d, 0).toHex();
            const amountIn = big(d, 4);
            const amountOut = big(d, 5);
            const isBuy = orderType === 'LimitBuy';
            const want = isBuy ? 'add' : 'rem';
            const leg = legs.findLast((l) => l.type === want && !l.used && l.coldkey === who && l.netuid === net);
            if (leg) {
              leg.via = 'limitOrder';
              leg.orderType = orderType;
              leg.orderId = orderId;
              leg.orderAmountIn = amountIn;
              leg.orderAmountOut = amountOut;
            } else {
              // batched / netted execution without a matching leg
              rec(idx, {
                kind: 'limit_order',
                netuid: net,
                coldkey: who,
                tao: isBuy ? amountIn : amountOut,
                alpha: isBuy ? amountOut : amountIn,
                via: 'limitOrder',
                orderType,
                orderId,
                orderAmountIn: amountIn,
                orderAmountOut: amountOut,
              });
            }
            break;
          }
          case 'subtensorModule.BasketSwapped': // (hotkey, origin_netuid, dest_netuid, alpha_sold, tao_mid, alpha_bought)
            rec(idx, {
              kind: 'basket_swap',
              netuid: num(d, 1),
              originNetuid: num(d, 1),
              destNetuid: num(d, 2),
              hotkey: s(d, 0),
              alpha: big(d, 3),
              tao: big(d, 4),
              destTao: big(d, 4),
              destAlpha: big(d, 5),
              poolTrade: true,
            });
            break;
          case 'subtensorModule.GammaMinted': // (netuid, coldkey, hotkey, cap, tao, alpha, value, gamma)
            rec(idx, { kind: 'gamma_mint', netuid: num(d, 0), coldkey: s(d, 1), hotkey: s(d, 2), tao: big(d, 4), alpha: big(d, 5), poolTrade: true });
            break;
          case 'lending.PositionOpened': // (who, netuid, q, proceeds, collateral): q alpha minted and sold
            rec(idx, { kind: 'short_open', netuid: num(d, 1), coldkey: s(d, 0), alpha: big(d, 2), tao: big(d, 3), collateral: big(d, 4), poolTrade: true });
            break;
          case 'lending.PositionClosed': // (who, netuid, alpha, cost, refund): alpha bought back and burned
            rec(idx, { kind: 'short_close', netuid: num(d, 1), coldkey: s(d, 0), alpha: big(d, 2), tao: big(d, 3), refund: big(d, 4), poolTrade: true });
            break;
          case 'lending.BuyLongOpened': // (who, netuid, lifted_tao, lifted_alpha, collateral_locked, alpha_bought)
            rec(idx, { kind: 'long_open', netuid: num(d, 1), coldkey: s(d, 0), tao: big(d, 2), alpha: big(d, 5), poolTrade: true });
            break;
          case 'lending.BuyLongClosed': // (who, netuid, lifted_tao, alpha_sold, collateral_returned, interest_burned)
            rec(idx, { kind: 'long_close', netuid: num(d, 1), coldkey: s(d, 0), tao: big(d, 2), alpha: big(d, 3), poolTrade: true });
            break;
          case 'balances.Transfer': // (from, to, amount): skip pool / fee / custody plumbing
            if (isModl(field(d, 0)) || isModl(field(d, 1))) break;
            rec(idx, { kind: 'tao_transfer', coldkey: s(d, 0), destColdkey: s(d, 1), tao: big(d, 2) });
            break;
          default: {
            const n = notice(block, k, d);
            if (n) notices.push(n);
          }
        }
      } catch (e) {
        stats.skippedEvents++;
        log.warn(`block ${block} event ${idx} ${k} skipped: ${errMsg(e)}`);
      }
    }

    // Unconsumed legs. In a failed extrinsic the call's events were rolled back, so a
    // surviving StakeRemoved is the alpha sold to pay the transaction fee.
    for (const l of legs) {
      if (l.used) continue;
      if (failed && l.type === 'rem') {
        stats.legsFee++;
        rec(l.idx, {
          kind: 'fee_sell',
          netuid: l.netuid,
          coldkey: l.coldkey,
          hotkey: l.hotkey,
          tao: l.tao,
          alpha: l.alpha,
          fee: l.fee,
          feeUnit: 'alpha',
          poolTrade: true,
        });
        continue;
      }
      stats.legsStandalone++;
      const root = l.netuid === ROOT_NETUID; // root: 1 TAO = 1 alpha, no pool, fee 0
      rec(l.idx, {
        kind: l.type === 'add' ? (root ? 'root_stake' : 'buy') : root ? 'root_unstake' : 'sell',
        netuid: l.netuid,
        coldkey: l.coldkey,
        hotkey: l.hotkey,
        tao: l.tao,
        alpha: l.alpha,
        fee: l.fee,
        feeUnit: l.type === 'add' ? 'tao' : 'alpha',
        poolTrade: !root,
        via: l.via,
        orderType: l.orderType,
        orderId: l.orderId,
        orderAmountIn: l.orderAmountIn,
        orderAmountOut: l.orderAmountOut,
      });
    }
    for (const b of burns) {
      if (!b.used) rec(b.idx, { kind: b.kind, netuid: b.netuid, coldkey: b.coldkey, hotkey: b.hotkey, alpha: b.alpha, poolTrade: false });
    }
  }
  out.sort((a, b) => a.eventIndex - b.eventIndex);
  return { raw: out, notices, stats };
}

// ---------------------------------------------------------------------------
// Raw records -> API rows
// ---------------------------------------------------------------------------

const SIDE: Record<TxKind, TxSide> = {
  buy: 'buy',
  root_stake: 'buy',
  buy_burn: 'buy',
  gamma_mint: 'buy',
  short_close: 'buy',
  long_open: 'buy',
  sell: 'sell',
  root_unstake: 'sell',
  fee_sell: 'sell',
  short_open: 'sell',
  long_close: 'sell',
  burn: 'neutral',
  recycle: 'neutral',
  tao_transfer: 'neutral',
  limit_order: 'neutral',
  // composites: single neutral row when origin == dest, else split into a sell and a buy leg
  move: 'neutral',
  swap: 'neutral',
  transfer: 'neutral',
  basket_swap: 'neutral',
};

const SPLIT_KINDS = new Set<TxKind>(['move', 'swap', 'transfer', 'basket_swap']);

interface Leg2 {
  leg: number;
  side: TxSide;
  netuid: number | null;
  tao: bigint | null;
  alpha: bigint | null;
  fee: bigint | null;
  feeUnit: 'tao' | 'alpha' | null;
}

function legsOf(r: RawTx): Leg2[] {
  if (SPLIT_KINDS.has(r.kind) && r.originNetuid !== null && r.destNetuid !== null) {
    if (r.originNetuid !== r.destNetuid) {
      return [
        { leg: 0, side: 'sell', netuid: r.originNetuid, tao: r.tao, alpha: r.alpha, fee: r.fee, feeUnit: 'alpha' },
        { leg: 1, side: 'buy', netuid: r.destNetuid, tao: r.destTao ?? r.tao, alpha: r.destAlpha, fee: r.destFee, feeUnit: 'tao' },
      ];
    }
    return [{ leg: 0, side: 'neutral', netuid: r.originNetuid, tao: r.tao, alpha: r.alpha, fee: r.fee, feeUnit: r.feeUnit }];
  }
  return [{ leg: 0, side: SIDE[r.kind], netuid: r.netuid, tao: r.tao, alpha: r.alpha, fee: r.fee, feeUnit: r.feeUnit }];
}

function priceOf(side: TxSide, tao: number, alpha: number | null, fee: number | null, feeUnit: 'tao' | 'alpha' | null): number | null {
  if (side === 'neutral' || alpha === null || !(alpha > 0)) return null;
  const net = side === 'buy' && feeUnit === 'tao' && fee !== null ? tao - fee : tao;
  return net / alpha;
}

/**
 * API rows: cross-subnet move/swap/transfer and basket_swap become a sell leg on
 * the origin (leg 0, fee in alpha) and a buy leg on the destination (leg 1, gross
 * TAO, fee in TAO); same-subnet composites are one neutral row. Price is
 * (tao - fee) / alpha for buys and tao / alpha for sells.
 */
export function toTxRecords(raw: readonly RawTx[], ctx: ParseContext): TxRecord[] {
  const out: TxRecord[] = [];
  for (const r of raw) {
    const isTransfer = r.kind === 'transfer' || r.kind === 'tao_transfer';
    const split = legsOf(r);
    for (const l of split) {
      const tao = l.tao !== null ? rao(l.tao) : 0;
      const alpha = l.alpha !== null ? rao(l.alpha) : null;
      const fee = l.fee !== null ? rao(l.fee) : null;
      const feeUnit = fee !== null ? l.feeUnit : null;
      const pool = l.netuid !== null && l.netuid !== ROOT_NETUID ? ctx.poolTao.get(l.netuid) : undefined;
      const owner = l.netuid !== null ? ctx.owners.get(l.netuid) : undefined;
      // the receiving side of a transfer: the buy leg, or the single row of a same-subnet transfer
      const incoming = r.kind === 'transfer' && (l.leg === 1 || split.length === 1);
      out.push({
        id: `${r.block}-${r.eventIndex}-${l.leg}`,
        block: r.block,
        ts: r.timestamp,
        extIndex: r.extrinsicIndex,
        extHash: r.extrinsicHash,
        eventIndex: r.eventIndex,
        leg: l.leg,
        kind: r.kind,
        side: l.side,
        netuid: l.netuid,
        originNetuid: SPLIT_KINDS.has(r.kind) ? r.originNetuid : null,
        destNetuid: SPLIT_KINDS.has(r.kind) ? r.destNetuid : null,
        coldkey: r.coldkey,
        destColdkey: isTransfer ? r.destColdkey : null,
        hotkey: r.hotkey,
        destHotkey: r.destHotkey,
        tao,
        alpha,
        fee,
        feeUnit,
        price: priceOf(l.side, tao, alpha, fee, feeUnit),
        poolPct: pool !== undefined && pool > 0 ? tao / pool : null,
        call: r.call,
        signer: r.signer,
        shielded: r.shielded,
        success: r.success,
        via: r.via,
        orderType: r.orderType,
        isOwner: owner !== undefined && (r.coldkey === owner || (incoming && r.destColdkey === owner)),
        final: ctx.final,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Chain I/O
// ---------------------------------------------------------------------------

/**
 * Fetches block `blockNumber` (canonical hash at that height), decodes it with the
 * metadata valid at that block (`at`), and returns API rows and notices.
 * Throws when the block does not exist or its state is unavailable on `api`
 * (use ChainClient.withHistory for archive fallback).
 *
 * Pass ChainClient.at as `at`: with the block's runtime version known, a block
 * costs 3 RPCs (hash, body, events) instead of 5.
 */
export async function parseBlock(api: ApiPromise, blockNumber: number, ctx: ParseContext, at: AtBlock = plainAt): Promise<ParsedBlock> {
  const hash = await api.rpc.chain.getBlockHash(blockNumber);
  if (hash.isEmpty) throw new Error(`block ${blockNumber} not found`);
  const apiAt = await at(api, hash.toHex(), blockNumber);
  const [signedBlock, records] = await Promise.all([api.rpc.chain.getBlock(hash), apiAt.query.system.events<Vec<EventRecord>>()]);
  const { exts, timestamp } = describeExtrinsics(signedBlock.block.extrinsics);
  const ts = timestamp ?? Number((await apiAt.query.timestamp.now<u64>()).toBigInt());
  const { raw, notices, stats } = parseEvents({ block: blockNumber, timestamp: ts, exts, records });
  return {
    number: blockNumber,
    hash: hash.toHex(),
    ts,
    specVersion: apiAt.runtimeVersion.specVersion.toNumber(),
    txs: toTxRecords(raw, ctx),
    notices,
    stats,
  };
}
