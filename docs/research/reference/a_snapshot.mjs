// DynamicSnapshot: one consistent, block-pinned snapshot of per-subnet market data + economics.
// Usage as a script:  node a_snapshot.mjs [wsUrl]   (prints summary + validates offline quotes vs runtime sims)
// Usage as a module:  import { takeSnapshot, quoteBuy, quoteSell, quoteBuyOffline, quoteSellOffline } from './a_snapshot.mjs'
import { ApiPromise, WsProvider } from '@polkadot/api';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';

export const RAO = 1e9;                 // 1 TAO = 1e9 rao; alpha also has 9 decimals
const Q32 = 2 ** 32;                    // I96F32 / U96F32 fractional bits
const Q64 = 2 ** 64;                    // U64F64 fractional bits
const U64_MAX = 18446744073709551615;   // "u64::MAX parts" normalisation (emission weights)
const PERQUINTILL = 1e18;               // swap balancer weights
export const BLOCKS_PER_DAY = 7200;     // 12 s blocks

export const rao = (big) => Number(big) / RAO;                       // bigint rao -> float TAO/alpha
export const i96f32 = (bits) => Number(bits) / Q32;                  // FixedI128<U32>  e.g. moving_price
export const u64f64 = (bits) => Number(bits) / Q64;                  // FixedU128<U64>  e.g. gate info, fast EMA price
export const vecCompactU8ToStr = (v) => Buffer.from(v.toArray().map((c) => c.toNumber())).toString('utf8');
export const bytesToStr = (b) => Buffer.from(b.toU8a(true)).toString('utf8');
const opt = (v) => (v && typeof v.isSome === 'boolean' ? (v.isSome ? v.unwrap() : null) : v);
const mapEntries = async (q) => new Map((await q.entries()).map(([k, v]) => [k.args[0].toNumber(), opt(v)]));

// ---------- swap quotes ----------
// Pool: weighted (Balancer) pool. x = alphaIn (base), y = taoIn (quote), wq = quote(TAO) weight, wb = 1 - wq.
// Spot p = (wb * y) / (wq * x). Fee is charged on the INPUT: fee = floor(amount * feeRate / 65535).
// buy : alphaOut = x * (1 - (y / (y + dy))^(wq/wb)),  dy = tao   - fee
// sell: taoOut   = y * (1 - (x / (x + dx))^(wb/wq)),  dx = alpha - fee
export function spotPrice(pool) {
  return ((1 - pool.wq) * pool.taoIn) / (pool.wq * pool.alphaIn);
}
export function quoteBuyOffline(pool, tao) {
  const fee = Math.floor(tao * RAO * pool.feeRate / 65535) / RAO;
  const dy = tao - fee;
  const alphaOut = pool.alphaIn * (1 - Math.pow(pool.taoIn / (pool.taoIn + dy), pool.wq / (1 - pool.wq)));
  const spot = spotPrice(pool);
  const effPrice = tao / alphaOut;
  return { taoIn: tao, fee, alphaOut, effPrice, spot, impactPct: (effPrice / spot - 1) * 100 };
}
export function quoteSellOffline(pool, alpha) {
  const fee = Math.floor(alpha * RAO * pool.feeRate / 65535) / RAO;
  const dx = alpha - fee;
  const taoOut = pool.taoIn * (1 - Math.pow(pool.alphaIn / (pool.alphaIn + dx), (1 - pool.wq) / pool.wq));
  const spot = spotPrice(pool);
  const effPrice = taoOut / alpha;
  return { alphaIn: alpha, fee, taoOut, effPrice, spot, impactPct: (effPrice / spot - 1) * 100 };
}
// Authoritative quotes from the runtime (one RPC each). Amounts in whole TAO / alpha (floats).
export async function quoteBuy(apiOrAt, netuid, tao) {
  const r = await apiOrAt.call.swapRuntimeApi.simSwapTaoForAlpha(netuid, BigInt(Math.round(tao * RAO)));
  const spot = rao((await apiOrAt.call.swapRuntimeApi.currentAlphaPrice(netuid)).toBigInt());
  const alphaOut = rao(r.alphaAmount.toBigInt());
  if (alphaOut === 0) return null; // invalid netuid / failed sim -> all zeros
  const effPrice = tao / alphaOut;
  return { taoIn: tao, taoSwapped: rao(r.taoAmount.toBigInt()), fee: rao(r.taoFee.toBigInt()), alphaOut, alphaShortfallVsSpot: rao(r.alphaSlippage.toBigInt()), effPrice, spot, impactPct: (effPrice / spot - 1) * 100 };
}
export async function quoteSell(apiOrAt, netuid, alpha) {
  const r = await apiOrAt.call.swapRuntimeApi.simSwapAlphaForTao(netuid, BigInt(Math.round(alpha * RAO)));
  const spot = rao((await apiOrAt.call.swapRuntimeApi.currentAlphaPrice(netuid)).toBigInt());
  const taoOut = rao(r.taoAmount.toBigInt());
  if (taoOut === 0) return null;
  const effPrice = taoOut / alpha;
  return { alphaIn: alpha, alphaSwapped: rao(r.alphaAmount.toBigInt()), fee: rao(r.alphaFee.toBigInt()), taoOut, taoShortfallVsSpot: rao(r.taoSlippage.toBigInt()), effPrice, spot, impactPct: (effPrice / spot - 1) * 100 };
}

// ---------- snapshot ----------
export async function takeSnapshot(api, blockHash) {
  const hash = blockHash ?? (await api.rpc.chain.getFinalizedHead());
  const at = await api.at(hash);
  const S = at.query.subtensorModule;
  const C = at.call.subnetInfoRuntimeApi;
  const [header, now, dyn, prices, gates, credited, blockEmission, flowParams, gateBar, usdOpt, totalIssuance,
    balancer, feeRates, excess, taoFlow, yieldEma, fastPrice, states, emEnabled, firstEm, staked, protocolAlpha, burned] = await Promise.all([
    api.rpc.chain.getHeader(hash), at.query.timestamp.now(),
    C.getAllDynamicInfo(), at.call.swapRuntimeApi.currentAlphaPriceAll(), C.getAllEmissionGateInfo(), C.getAllCreditedFlow(),
    C.getBlockEmission(), C.getFlowParams(), S.emissionGateBar(), S.taoUsdPrice(), S.totalIssuance(),
    mapEntries(at.query.swap.swapBalancer), mapEntries(at.query.swap.feeRate), mapEntries(S.subnetExcessTao), mapEntries(S.subnetTaoFlow),
    mapEntries(S.subnetStakerYieldEma), mapEntries(S.subnetFastMovingPrice), mapEntries(S.subnetState), mapEntries(S.subnetEmissionEnabled),
    mapEntries(S.firstEmissionBlockNumber), mapEntries(S.totalAlphaStaked), mapEntries(S.subnetProtocolAlpha), mapEntries(at.query.alphaAssets.alphaBurned),
  ]);
  const block = header.number.toNumber();
  // effective fee = FeeRate[netuid] override, else global default (DefaultFeeRateStore on newer runtimes, else FeeRate type default 33)
  const defaultFeeRate = at.query.swap.defaultFeeRateStore ? (await at.query.swap.defaultFeeRateStore()).toNumber() : (await at.query.swap.feeRate(65535)).toNumber();
  const usd = opt(usdOpt);
  const taoUsd = usd ? rao(usd.feed.toBigInt()) : null;               // latest oracle feed, USD per TAO
  const taoUsdAccepted = usd ? rao(usd.accepted.toBigInt()) : null;   // smoothed on-chain value (rises <= ~2%/h, falls at once)
  const blockEm = rao(blockEmission.toBigInt());                       // TAO per block (0.5 now); NOT storage blockEmission (stale 1.0)
  const priceMap = new Map(prices.map((p) => [p.netuid.toNumber(), rao(p.price.toBigInt())]));
  const gateMap = new Map(gates.map((g) => [g.netuid.toNumber(), g]));
  const flowMap = new Map(credited.map(([n, N, U, R, rank]) => [n.toNumber(), { N: N.toBigInt(), U: U.toBigInt(), R: R.toBigInt(), rank: rank.toNumber() }]));

  const subnets = [];
  let sumSpot = 0, sumEma = 0;
  for (const o of dyn) {
    if (o.isNone) continue;
    const d = o.unwrap();
    const netuid = d.netuid.toNumber();                // key by this, never by vector index
    const price = priceMap.get(netuid) ?? 0;
    const taoIn = rao(d.taoIn.toBigInt());
    const alphaIn = rao(d.alphaIn.toBigInt());
    const alphaOut = rao(d.alphaOut.toBigInt());
    const wq = balancer.has(netuid) ? Number(balancer.get(netuid).quote.toBigInt()) / PERQUINTILL : 0.5;
    const feeRate = feeRates.get(netuid)?.toNumber() ?? defaultFeeRate;
    const g = gateMap.get(netuid);
    const f = flowMap.get(netuid);
    const taoInjected = rao(d.taoInEmission.toBigInt());
    const chainBuy = excess.has(netuid) ? rao(excess.get(netuid).toBigInt()) : 0;
    const idt = d.subnetIdentity.isSome ? d.subnetIdentity.unwrap() : null;
    const finalWeight = g ? u64f64(g.finalWeight.toBigInt()) : 0;
    const marketCap = price * (alphaIn + alphaOut);
    const alphaStaked = staked.has(netuid) ? rao(staked.get(netuid).toBigInt()) : 0;      // TotalAlphaStaked: alpha held by stakers
    const protAlpha = protocolAlpha.has(netuid) ? rao(protocolAlpha.get(netuid).toBigInt()) : 0; // chain-bought, protocol-owned (inside alpha_out)
    const alphaBurned = burned.has(netuid) ? rao(burned.get(netuid).toBigInt()) : 0;      // burned alpha, STILL counted inside alpha_out
    const alphaCirc = Math.max(0, alphaOut - protAlpha - alphaBurned);                      // = staked + pending emissions + escrow
    const pool = { taoIn, alphaIn, wq, feeRate };
    const isRoot = netuid === 0;
    const row = {
      netuid,
      name: vecCompactU8ToStr(d.subnetName),
      symbol: vecCompactU8ToStr(d.tokenSymbol),
      state: states.get(netuid)?.toString() ?? null,          // Registered | Started | PendingDissolution | Dissolving
      ownerColdkey: d.ownerColdkey.toString(),
      ownerHotkey: d.ownerHotkey.toString(),
      identity: idt ? Object.fromEntries([...idt.entries()].map(([k, v]) => [k, bytesToStr(v)])) : null,
      registeredAt: Number(d.networkRegisteredAt.toBigInt()),
      startedAt: firstEm.get(netuid) ? Number(firstEm.get(netuid).toBigInt()) : null, // null => start_call not done, no emissions
      ageDays: (block - Number(d.networkRegisteredAt.toBigInt())) / BLOCKS_PER_DAY,
      emissionEnabled: emEnabled.has(netuid) ? emEnabled.get(netuid).isTrue : true,
      tempo: d.tempo.toNumber(),
      lastStep: Number(d.lastStep.toBigInt()),
      blocksSinceLastStep: Number(d.blocksSinceLastStep.toBigInt()),
      nextEpochBlock: isRoot ? null : Number(d.lastStep.toBigInt()) + d.tempo.toNumber(), // matches getNextEpochStartBlock in normal cadence
      // ---- price ----
      price,                                                   // TAO per alpha (spot)
      priceUsd: taoUsd != null ? price * taoUsd : null,
      emaPrice: i96f32(d.movingPrice.bits.toBigInt()),         // slow EMA (clamped <= 1.0), drives emission
      fastEmaPrice: fastPrice.get(netuid) ? u64f64(fastPrice.get(netuid).bits.toBigInt()) : null,
      // ---- reserves / supply ----
      taoIn, alphaIn, alphaOut, alphaTotal: alphaIn + alphaOut, alphaStaked, protocolAlpha: protAlpha, alphaBurned, alphaCirculating: alphaCirc,
      quoteWeight: wq, feeRate, feePct: feeRate / 65535 * 100,
      // ---- valuation (null for root: netuid 0 is a 1:1 stake ledger, not a pool) ----
      marketCap: isRoot ? null : marketCap,                    // TAO, btcli convention price*(alpha_in+alpha_out)
      marketCapUsd: isRoot || taoUsd == null ? null : marketCap * taoUsd,
      outMarketCap: isRoot ? null : price * alphaOut,          // TAO, alpha outside the pool (incl. protocol-owned + burned)
      circMarketCap: isRoot ? null : price * alphaCirc,        // TAO, holder-owned alpha only (recommended for trading)
      fdv: isRoot ? null : price * 21_000_000,                 // TAO, alpha max supply 21M
      poolTvlTao: isRoot ? null : taoIn + alphaIn * price,
      exitLiquidityTao: isRoot || alphaIn + alphaOut === 0 ? null : taoIn * alphaOut / (alphaIn + alphaOut), // max TAO from dumping all alpha_out
      rootStakeTao: isRoot ? taoIn : undefined,                // total TAO staked on root
      // ---- emissions (per block unless noted) ----
      emissionShare: finalWeight,                              // fraction of block TAO emission
      taoEmission: taoInjected + chainBuy,                     // = blockEmission * emissionShare
      taoEmissionPerDay: (taoInjected + chainBuy) * BLOCKS_PER_DAY,
      taoInjected,                                             // tao_in_emission: added to pool as liquidity (price-neutral)
      chainBuyTao: chainBuy,                                   // SubnetExcessTao: TAO swapped into alpha by protocol (buy pressure)
      chainBuyTaoPerDay: chainBuy * BLOCKS_PER_DAY,
      alphaEmission: rao(d.alphaOutEmission.toBigInt()),       // alpha minted to owner/validators/miners per block
      alphaInjected: rao(d.alphaInEmission.toBigInt()),        // alpha added to pool per block
      emittedAlphaValuePerDay: rao(d.alphaOutEmission.toBigInt()) * BLOCKS_PER_DAY * price, // TAO value of daily alpha emission (potential sell flow)
      pendingAlphaEmission: rao(d.pendingAlphaEmission.toBigInt()),                         // accrued validator+miner alpha, paid at next epoch
      stakerApr: yieldEma.get(netuid) ? Number(yieldEma.get(netuid).toBigInt()) / 1e9 / 1e4 : null, // measured alpha-staker yield, fraction/yr
      // ---- emission-gate diagnostics ----
      gate: g ? {
        rawEmaPrice: u64f64(g.rawPrice.toBigInt()),
        effectivePrice: u64f64(g.effectivePrice.toBigInt()),
        maturityDiscount: u64f64(g.rawPrice.toBigInt()) > 0 ? u64f64(g.effectivePrice.toBigInt()) / u64f64(g.rawPrice.toBigInt()) : null,
        priceGateMult: u64f64(g.priceGateMult.toBigInt()),
        flowRank: g.flowRank.toNumber(),
        unmaturedTao: u64f64(g.unmaturedU.toBigInt()) / RAO,
        initialFundingTao: u64f64(g.initialFundingU.toBigInt()) / RAO,
      } : null,                                                // null => not emission-eligible (root / not started)
      // ---- flows ----
      flow: f ? {
        creditedFlowTao: i96f32(f.R) / RAO,                    // R = N - U (I96F32 bits)
        decayingNetFlowTao: Number(f.N) / RAO,                 // N, decays with tau = flowDecayRate blocks
        unmaturedTao: u64f64(f.U) / RAO,                       // U (U64F64 bits)
        rank: f.rank,
      } : null,
      cumNetUserFlowTao: taoFlow.has(netuid) ? Number(taoFlow.get(netuid).toBigInt()) / RAO : 0, // SubnetTaoFlow, never reset -> diff snapshots
      cumVolumeTao: rao(d.subnetVolume.toBigInt()),           // all swaps incl. protocol chain buys -> diff snapshots
      // ---- liquidity depth (offline balancer math) ----
      impactPct: isRoot ? null : {
        buy10: quoteBuyOffline(pool, 10).impactPct, buy100: quoteBuyOffline(pool, 100).impactPct, buy1000: quoteBuyOffline(pool, 1000).impactPct,
        sell10: quoteSellOffline(pool, 10 / price).impactPct, sell100: quoteSellOffline(pool, 100 / price).impactPct, sell1000: quoteSellOffline(pool, 1000 / price).impactPct,
      },
    };
    if (!isRoot) { sumSpot += price; }
    if (g) sumEma += row.gate.rawEmaPrice;
    subnets.push(row);
  }
  return {
    block, hash: hash.toHex(), timestamp: Number(now.toBigInt()),
    taoUsd, taoUsdAccepted, taoUsdFedAt: usd ? Number(usd.fedAt.toBigInt()) : null,
    blockEmission: blockEm, dailyEmission: blockEm * BLOCKS_PER_DAY,
    totalIssuance: rao(totalIssuance.toBigInt()),
    subnetCount: subnets.length,
    sumSpotPrices: sumSpot, sumEmaPrices: sumEma, rootSellActive: sumEma > 1,
    emissionGate: {
      priceGateEnabled: flowParams.priceGateEnabled.isTrue, flowGateEnabled: flowParams.flowGateEnabled.isTrue,
      maturityLambda: u64f64(flowParams.priceMaturityLambda.toBigInt()), gateBarTheta: u64f64(gateBar.bits.toBigInt()),
      gateExponent: u64f64(flowParams.gateExponent.toBigInt()), barRank: flowParams.barRank.toNumber(),
      flowDecayRateBlocks: Number(flowParams.decayRate.toBigInt()), flowMaturityRateBlocks: Number(flowParams.maturityRate.toBigInt()),
    },
    subnets,
  };
}

// Window deltas between two snapshots of the same netuid (e.g. now vs 24h ago from archive or your DB)
export function diffSnapshots(now, past) {
  const p = new Map(past.subnets.map((s) => [s.netuid, s]));
  return now.subnets.map((s) => {
    const o = p.get(s.netuid);
    if (!o || o.registeredAt !== s.registeredAt) return { netuid: s.netuid, newOrReRegistered: true };
    return {
      netuid: s.netuid,
      blocks: now.block - past.block,
      priceChangePct: o.price > 0 ? (s.price / o.price - 1) * 100 : null,
      volumeTao: s.cumVolumeTao - o.cumVolumeTao,             // includes protocol chain buys
      netUserFlowTao: s.cumNetUserFlowTao - o.cumNetUserFlowTao, // stakes in - unstakes out
      taoInChange: s.taoIn - o.taoIn,
      marketCapChangePct: o.marketCap > 0 ? (s.marketCap / o.marketCap - 1) * 100 : null,
    };
  });
}

// ---------- script mode ----------
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.argv[2] || 'wss://entrypoint-finney.opentensor.ai:443';
  const api = await ApiPromise.create({ provider: new WsProvider(url, 2500, {}, 60000), noInitWarn: true });
  const t0 = Date.now();
  const snap = await takeSnapshot(api);
  console.log('snapshot block', snap.block, 'took', Date.now() - t0, 'ms;', snap.subnetCount, 'subnets');
  const { subnets, ...globals } = snap;
  console.log('globals', JSON.stringify(globals, null, 2));
  for (const n of [0, 64, 120, 141]) console.log(JSON.stringify(subnets.find((s) => s.netuid === n), null, 2));
  const sumShare = subnets.reduce((a, s) => a + s.emissionShare, 0);
  const sumEm = subnets.reduce((a, s) => a + s.taoEmission, 0);
  console.log('sum emissionShare', sumShare, 'sum taoEmission/block', sumEm, 'vs blockEmission', snap.blockEmission);
  // validate offline quotes against runtime sims at the same block
  const at = await api.at(snap.hash);
  for (const n of [64, 9, 141]) {
    const s = subnets.find((x) => x.netuid === n);
    const pool = { taoIn: s.taoIn, alphaIn: s.alphaIn, wq: s.quoteWeight, feeRate: s.feeRate };
    for (const tao of [1, 100, 1000, 10000]) {
      const off = quoteBuyOffline(pool, tao);
      const rpc = await quoteBuy(at, n, tao);
      const offS = quoteSellOffline(pool, tao / s.price);
      const rpcS = await quoteSell(at, n, tao / s.price);
      console.log(`netuid ${n} ${tao} TAO: buy alphaOut offline=${off.alphaOut.toFixed(6)} rpc=${rpc.alphaOut.toFixed(6)} impact=${rpc.impactPct.toFixed(4)}% | sell taoOut offline=${offS.taoOut.toFixed(6)} rpc=${rpcS.taoOut.toFixed(6)} impact=${rpcS.impactPct.toFixed(4)}%`);
    }
  }
  fs.writeFileSync('C:/Users/Administrator/AppData/Local/Temp/2/claude/s/480798674204/scratchpad/probe/a_snapshot_sample.json', JSON.stringify(snap, null, 1));
  await api.disconnect();
}
