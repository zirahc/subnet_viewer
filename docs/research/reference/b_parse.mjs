// Reference block parser for Bittensor (finney, spec 600) stake / trade activity.
// parseBlock(api, blockNumber) -> normalized transaction records (amounts are BigInt in rao / alpha-rao, 9 decimals).
// Verified against live chain 2026-12-20 (see B_events.md).

const WRAPPERS = new Set([
  'proxy.proxy', 'proxy.proxyAnnounced', 'utility.asDerivative', 'utility.asProtectedDerivative', 'utility.asSafeDerivative',
  'utility.withWeight', 'utility.dispatchAs', 'utility.dispatchAsFallible', 'multisig.asMulti', 'multisig.asMultiThreshold1',
  'multisig.asMultiSafe', 'multisig.asMultiThreshold1Safe', 'sudo.sudo', 'sudo.sudoAs', 'sudo.sudoUncheckedWeight',
]);
const BATCHES = new Set(['utility.batch', 'utility.batchAll', 'utility.forceBatch']);
const MODL = [0x6d, 0x6f, 0x64, 0x6c]; // b"modl": PalletId-derived accounts (subnet pools "modlsubtensr..", lending custody, ...)

const isCall = (x) => x && typeof x === 'object' && typeof x.section === 'string' && x.callIndex !== undefined && x.args !== undefined;
const callName = (c) => `${c.section}.${c.method}`;
function innerCalls(call) {
  const out = [];
  for (const a of call.args) {
    if (isCall(a)) out.push(a);
    else if (Array.isArray(a) && a.length && isCall(a[0])) out.push(...a);
  }
  return out;
}
function firstLeaf(call) {
  const inner = innerCalls(call);
  return inner.length ? firstLeaf(inner[0]) : call;
}
function leafNames(call) {
  const inner = innerCalls(call);
  return inner.length ? inner.flatMap(leafNames) : [callName(call)];
}
function hasBatch(call) {
  return BATCHES.has(callName(call)) || innerCalls(call).some(hasBatch);
}
// Find the single batch node under wrappers; returns array of item leaf-call names, or null.
function batchItems(call) {
  const name = callName(call);
  if (BATCHES.has(name)) {
    const items = innerCalls(call);
    if (items.some(hasBatch)) return null; // nested batches: give up on per-item mapping
    return items.map((it) => callName(firstLeaf(it)));
  }
  if (WRAPPERS.has(name)) { const inner = innerCalls(call); return inner.length === 1 ? batchItems(inner[0]) : null; }
  return null;
}
const isModl = (acc) => { const u = acc.toU8a(); return MODL.every((b, i) => u[i] === b); };
const s = (x) => x.toString();
const big = (x) => x.toBigInt();
const num = (x) => x.toNumber();
const priceOf = (taoNet, alpha) => (alpha > 0n ? Number(taoNet) / Number(alpha) : null); // TAO per alpha

export async function parseBlock(api, blockNumber, opts = {}) {
  const hash = await api.rpc.chain.getBlockHash(blockNumber);
  if (hash.isEmpty) throw new Error(`block ${blockNumber} not found`);
  const apiAt = await api.at(hash); // decode events with the metadata valid at that block (runtime upgrades are frequent)
  const [signedBlock, records] = await Promise.all([api.rpc.chain.getBlock(hash), apiAt.query.system.events()]);
  const extrinsics = signedBlock.block.extrinsics;

  let timestamp = null;
  const exts = extrinsics.map((ex, i) => {
    const call = ex.method;
    const name = callName(call);
    if (name === 'timestamp.set') timestamp = Number(call.args[0].toString());
    return {
      i, call, name, hash: ex.hash.toHex(),
      signer: ex.isSigned ? ex.signer.toString() : null,
      nonce: ex.isSigned ? ex.nonce.toNumber() : null,
      leaves: [...new Set(leafNames(call))],
      items: batchItems(call),
    };
  });
  // MEV-shield: decrypted inner tx is placed right after its carrier (same signer, nonce+1)
  exts.forEach((x, i) => {
    const prev = exts[i - 1];
    x.shielded = !!(prev && prev.name === 'mevShield.submitEncrypted' && prev.signer === x.signer && prev.nonce + 1 === x.nonce);
  });

  // group events by phase
  const groups = new Map(); // key: extrinsic index | 'init' | 'final'
  records.forEach(({ phase, event }, idx) => {
    const key = phase.isApplyExtrinsic ? phase.asApplyExtrinsic.toNumber() : phase.isInitialization ? 'init' : 'final';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ idx, event });
  });

  const out = [];
  const stats = { stakeAdded: 0, stakeRemoved: 0, legsInComposite: 0, legsStandalone: 0, legsFee: 0, legsBurn: 0 };
  for (const [key, evs] of groups) {
    const x = typeof key === 'number' ? exts[key] : null;
    const failed = evs.some(({ event }) => event.section === 'system' && event.method === 'ExtrinsicFailed');
    const base = {
      block: blockNumber, timestamp, extrinsicIndex: x ? x.i : null, extrinsicHash: x ? x.hash : null,
      signer: x ? x.signer : null, outerCall: x ? x.name : `<${key === 'init' ? 'Initialization' : 'Finalization'}>`,
      shielded: x ? x.shielded : false, success: !failed,
    };
    // event -> leaf call (per batch item, counting utility.ItemCompleted/ItemFailed boundaries)
    let item = 0;
    const leafAt = new Map();
    for (const { idx, event } of evs) {
      leafAt.set(idx, x ? (x.items ? (x.items[item] ?? x.name) : x.leaves.length === 1 ? x.leaves[0] : x.leaves.join('+')) : base.outerCall);
      if (event.section === 'utility' && (event.method === 'ItemCompleted' || event.method === 'ItemFailed')) item++;
    }
    const legs = []; const burns = [];
    const rec = (idx, r) => out.push({ ...base, eventIndex: idx, call: leafAt.get(idx), ...r });
    const findLast = (arr, f) => { for (let i = arr.length - 1; i >= 0; i--) if (f(arr[i])) return arr[i]; return null; };
    const composite = (idx, kind, c) => {
      const rem = findLast(legs, (l) => l.type === 'rem' && !l.used && l.coldkey === c.coldkey && l.hotkey === c.hotkey && l.netuid === c.originNetuid);
      const add = findLast(legs, (l) => l.type === 'add' && !l.used && l.coldkey === c.destColdkey && l.hotkey === c.destHotkey && l.netuid === c.destNetuid);
      if (rem) { rem.used = true; stats.legsInComposite++; }
      if (add) { add.used = true; stats.legsInComposite++; }
      rec(idx, {
        kind, netuid: c.originNetuid, originNetuid: c.originNetuid, destNetuid: c.destNetuid,
        coldkey: c.coldkey, destColdkey: c.destColdkey, hotkey: c.hotkey, destHotkey: c.destHotkey,
        tao: c.tao, alpha: rem ? rem.alpha : null, destAlpha: add ? add.alpha : null,
        fee: rem ? rem.fee : null, feeUnit: 'alpha', destFee: add ? add.fee : null, destFeeUnit: 'tao',
        poolTrade: c.originNetuid !== c.destNetuid, // same-subnet move/transfer = bookkeeping only, no pool swap
      });
    };
    for (const { idx, event } of evs) {
      const k = `${event.section}.${event.method}`; const d = event.data;
      switch (k) {
        case 'subtensorModule.StakeAdded': // (coldkey, hotkey, tao_gross_incl_fee, alpha_received, netuid, fee_tao)
        case 'subtensorModule.StakeRemoved': // (coldkey, hotkey, tao_received, alpha_sold_net_of_fee, netuid, fee_alpha)
          if (k.endsWith('Added')) stats.stakeAdded++; else stats.stakeRemoved++;
          legs.push({ type: k.endsWith('Added') ? 'add' : 'rem', idx, coldkey: s(d[0]), hotkey: s(d[1]), tao: big(d[2]), alpha: big(d[3]), netuid: num(d[4]), fee: big(d[5]), used: false });
          break;
        case 'subtensorModule.StakeMoved': // (coldkey, origin_hotkey, origin_netuid, dest_hotkey, dest_netuid, tao)
          composite(idx, 'move', { coldkey: s(d[0]), destColdkey: s(d[0]), hotkey: s(d[1]), originNetuid: num(d[2]), destHotkey: s(d[3]), destNetuid: num(d[4]), tao: big(d[5]) });
          break;
        case 'subtensorModule.StakeTransferred': // (origin_coldkey, dest_coldkey, hotkey, origin_netuid, dest_netuid, tao)
          composite(idx, 'transfer', { coldkey: s(d[0]), destColdkey: s(d[1]), hotkey: s(d[2]), destHotkey: s(d[2]), originNetuid: num(d[3]), destNetuid: num(d[4]), tao: big(d[5]) });
          break;
        case 'subtensorModule.StakeSwapped': // (coldkey, hotkey, origin_netuid, dest_netuid, tao)
          composite(idx, 'swap', { coldkey: s(d[0]), destColdkey: s(d[0]), hotkey: s(d[1]), destHotkey: s(d[1]), originNetuid: num(d[2]), destNetuid: num(d[3]), tao: big(d[4]) });
          break;
        case 'subtensorModule.StakeAndHotkeyTransferred': // named fields
          composite(idx, 'transfer', { coldkey: s(d[0]), destColdkey: s(d[1]), hotkey: s(d[2]), destHotkey: s(d[3]), originNetuid: num(d[4]), destNetuid: num(d[5]), tao: big(d[6]) });
          break;
        case 'subtensorModule.AlphaBurned': // (coldkey, hotkey, alpha, netuid)
        case 'subtensorModule.AlphaRecycled':
          burns.push({ kind: k.endsWith('Burned') ? 'burn' : 'recycle', idx, coldkey: s(d[0]), hotkey: s(d[1]), alpha: big(d[2]), netuid: num(d[3]), used: false });
          break;
        case 'subtensorModule.AddStakeBurn': { // (netuid, hotkey, amount_tao, alpha) after StakeAdded + AlphaBurned
          const net = num(d[0]); const hk = s(d[1]); const a = big(d[3]);
          // NB: AlphaBurned.alpha can be 1 rao below the bought alpha (share-pool rounding) -> do not match on exact alpha
          const leg = findLast(legs, (l) => l.type === 'add' && !l.used && l.hotkey === hk && l.netuid === net);
          const b = findLast(burns, (y) => !y.used && y.kind === 'burn' && y.netuid === net && y.hotkey === hk);
          if (leg) { leg.used = true; stats.legsBurn++; }
          if (b) b.used = true;
          rec(idx, { kind: 'buy_burn', netuid: net, coldkey: leg ? leg.coldkey : null, hotkey: hk, tao: big(d[2]), alpha: a, burnedAlpha: b ? b.alpha : null, fee: leg ? leg.fee : null, feeUnit: 'tao', price: leg ? priceOf(leg.tao - leg.fee, a) : null, poolTrade: true });
          break;
        }
        case 'subtensorModule.TransactionFeePaidWithAlpha': { // (who, netuid, alpha_fee, tao_amount): tx fee paid by selling alpha
          const who = s(d[0]); const net = num(d[1]); const af = big(d[2]);
          // the fee sale runs in the tx extension (pre-dispatch) => it is the FIRST StakeRemoved of the extrinsic, fee field 0
          const leg = legs.find((l) => l.type === 'rem' && !l.used && l.coldkey === who && l.netuid === net && l.alpha === af)
            || legs.find((l) => l.type === 'rem' && !l.used && l.coldkey === who && l.netuid === net && l.fee === 0n);
          if (leg) { leg.used = true; leg.fee_sale = true; stats.legsFee++; rec(leg.idx, { kind: 'fee_sell', netuid: net, coldkey: who, hotkey: leg.hotkey, tao: leg.tao, alpha: af, fee: 0n, feeUnit: 'alpha', txFeeTao: big(d[3]), poolTrade: true }); }
          break;
        }
        case 'limitOrders.OrderExecuted': { // (order_id, signer, netuid, order_type, amount_in, amount_out)
          const who = s(d[1]); const net = num(d[2]); const ot = s(d[3]);
          const want = ot === 'LimitBuy' ? 'add' : 'rem';
          const leg = findLast(legs, (l) => l.type === want && !l.used && l.coldkey === who && l.netuid === net);
          if (leg) { leg.via = 'limitOrder'; leg.orderType = ot; leg.orderId = d[0].toHex(); leg.orderAmountIn = big(d[4]); leg.orderAmountOut = big(d[5]); }
          else rec(idx, { kind: 'limit_order', netuid: net, coldkey: who, orderType: ot, orderId: d[0].toHex(), amountIn: big(d[4]), amountOut: big(d[5]) }); // e.g. batched/netted execution (UNVERIFIED)
          break;
        }
        case 'subtensorModule.BasketSwapped': // (hotkey, origin_netuid, dest_netuid, alpha_sold, tao_mid, alpha_bought): validator basket rebalance, no StakeAdded/Removed
          rec(idx, { kind: 'basket_swap', netuid: num(d[1]), originNetuid: num(d[1]), destNetuid: num(d[2]), hotkey: s(d[0]), alpha: big(d[3]), tao: big(d[4]), destAlpha: big(d[5]), poolTrade: true });
          break;
        case 'subtensorModule.GammaMinted': // (netuid, coldkey, hotkey, cap, tao, alpha, value, gamma): TAO buys alpha that is burned for gamma
          rec(idx, { kind: 'gamma_mint', netuid: num(d[0]), coldkey: s(d[1]), hotkey: s(d[2]), tao: big(d[4]), alpha: big(d[5]), poolTrade: true });
          break;
        case 'lending.PositionOpened': // (who, netuid, q, proceeds, collateral): q alpha minted & sold for proceeds TAO
          rec(idx, { kind: 'short_open', netuid: num(d[1]), coldkey: s(d[0]), alpha: big(d[2]), tao: big(d[3]), collateral: big(d[4]), poolTrade: true });
          break;
        case 'lending.PositionClosed': // (who, netuid, alpha, cost, refund): alpha bought back for cost TAO and burned
          rec(idx, { kind: 'short_close', netuid: num(d[1]), coldkey: s(d[0]), alpha: big(d[2]), tao: big(d[3]), refund: big(d[4]), poolTrade: true });
          break;
        case 'lending.BuyLongOpened': // (who, netuid, lifted_tao, lifted_alpha, collateral_locked, alpha_bought)
          rec(idx, { kind: 'long_open', netuid: num(d[1]), coldkey: s(d[0]), tao: big(d[2]), alpha: big(d[5]), poolTrade: true });
          break;
        case 'lending.BuyLongClosed': // (who, netuid, lifted_tao, alpha_sold, collateral_returned, interest_burned)
          rec(idx, { kind: 'long_close', netuid: num(d[1]), coldkey: s(d[0]), tao: big(d[2]), alpha: big(d[3]), poolTrade: true });
          break;
        case 'balances.Transfer': { // plain TAO transfer between non-pallet accounts
          if (isModl(d[0]) || isModl(d[1])) break; // pool / fee / custody plumbing
          rec(idx, { kind: 'tao_transfer', netuid: null, coldkey: s(d[0]), destColdkey: s(d[1]), tao: big(d[2]) });
          break;
        }
        default: break;
      }
    }
    // failed extrinsic: call events were rolled back; surviving StakeRemoved = alpha sold to pay the tx fee
    for (const l of legs) {
      if (l.used) continue;
      if (failed && l.type === 'rem') { stats.legsFee++; rec(l.idx, { kind: 'fee_sell', netuid: l.netuid, coldkey: l.coldkey, hotkey: l.hotkey, tao: l.tao, alpha: l.alpha, fee: l.fee, feeUnit: 'alpha', poolTrade: true }); continue; }
      stats.legsStandalone++;
      const root = l.netuid === 0; // root: 1 TAO = 1 alpha, no pool, fee 0
      const kind = l.type === 'add' ? (root ? 'root_stake' : 'buy') : (root ? 'root_unstake' : 'sell');
      const r = {
        kind, netuid: l.netuid, coldkey: l.coldkey, hotkey: l.hotkey, tao: l.tao, alpha: l.alpha, fee: l.fee,
        feeUnit: l.type === 'add' ? 'tao' : 'alpha', poolTrade: !root,
        price: root ? 1 : l.type === 'add' ? priceOf(l.tao - l.fee, l.alpha) : priceOf(l.tao, l.alpha), // effective TAO/alpha incl. slippage, excl. fee
      };
      if (l.via) Object.assign(r, { via: l.via, orderType: l.orderType, orderId: l.orderId, orderAmountIn: l.orderAmountIn, orderAmountOut: l.orderAmountOut });
      rec(l.idx, r);
    }
    for (const b of burns) if (!b.used) rec(b.idx, { kind: b.kind, netuid: b.netuid, coldkey: b.coldkey, hotkey: b.hotkey, alpha: b.alpha, poolTrade: false });
  }
  out.sort((a, b) => a.eventIndex - b.eventIndex);
  if (opts.stats) Object.assign(opts.stats, stats, { hash: hash.toHex(), timestamp, specVersion: apiAt.runtimeVersion.specVersion.toNumber(), extrinsics: exts.length, events: records.length });
  return out;
}
