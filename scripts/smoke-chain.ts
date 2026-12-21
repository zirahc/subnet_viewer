/**
 * Live smoke test of the chain layer against finney (development tool):
 *
 *   npx tsx scripts/smoke-chain.ts
 *
 * Uses the server's endpoints (SUBTENSOR_WS / SUBTENSOR_ARCHIVE_WS). Takes a
 * snapshot, parses the latest finalized blocks through ChainClient.withHistory,
 * compares offline quotes with the runtime simulator, reads snapshots of old
 * blocks from the archive, watches the head subscriptions, then disconnects and
 * must exit on its own. Exit code 1 when a check fails.
 */
import type { ApiPromise } from '@polkadot/api';
import type { TxRecord } from '../src/shared/types.js';
import { Bus } from '../src/server/bus.js';
import { ChainClient } from '../src/server/chain/client.js';
import { parseBlock, type ParseContext, type ParsedBlock } from '../src/server/chain/parseBlock.js';
import { quoteChain, quoteOffline, type QuoteSide } from '../src/server/chain/quote.js';
import { takeLightSnapshot, takeSnapshot, type MarketSnapshot, type SubnetSnapshotRow } from '../src/server/chain/snapshot.js';
import { loadConfig } from '../src/server/config.js';

const START_TIMEOUT_MS = 90_000;
const PARSE_BLOCKS = 30;
const PARSE_CONCURRENCY = 5;
const QUOTE_SIZES_TAO = [1, 100, 1_000];
const QUOTE_TOLERANCE = 1e-5;
const HISTORY_OFFSETS = [7_200, 60_000];
const WATCH_MS = 40_000;

let failures = 0;

function check(ok: boolean, what: string): void {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}`);
}

const since = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;
const fmt = (v: number | null, digits = 2): string =>
  v === null ? '-' : v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });

function sleep(ms: number, keepAlive: boolean): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (!keepAlive) timer.unref();
  });
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const countBy = (values: readonly string[]): string =>
  [...values.reduce((m, v) => m.set(v, (m.get(v) ?? 0) + 1), new Map<string, number>())]
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k} ${n}`)
    .join(', ');

/** Largest, median and smallest (>= 100 TAO) pools by market cap. */
function sampleSubnets(snap: MarketSnapshot): SubnetSnapshotRow[] {
  const rows = snap.subnets
    .filter((r) => r.marketCap !== null && r.price > 0 && r.taoIn >= 100)
    .sort((a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0));
  return [rows[0], rows[Math.floor(rows.length / 2)], rows[rows.length - 1]].filter((r) => r !== undefined);
}

async function snapshotStep(api: ApiPromise): Promise<MarketSnapshot> {
  console.log('\n== takeSnapshot (finalized head)');
  const t0 = performance.now();
  const snap = await takeSnapshot(api);
  console.log(
    `  #${snap.block} spec ${snap.specVersion} in ${since(t0)}: ${snap.subnetCount} subnets, taoUsd ${fmt(snap.taoUsd)}, ` +
      `blockEmission ${fmt(snap.blockEmission, 6)}, sumEmaPrices ${fmt(snap.sumEmaPrices, 4)}, rootSellActive ${snap.rootSellActive}`,
  );
  console.log(`  missing: ${snap.missing.length > 0 ? snap.missing.join(', ') : 'none'}`);
  const shareSum = snap.subnets.reduce((a, r) => a + r.emissionShare, 0);
  check(Math.abs(shareSum - 1) < 1e-3, `sum of emissionShare = ${shareSum.toFixed(9)}`);
  check(snap.subnets.every((r) => Number.isFinite(r.price) && r.price >= 0), 'every price finite and >= 0');
  for (const r of sampleSubnets(snap)) {
    console.log(
      `  SN${r.netuid} ${r.name}: price ${fmt(r.price, 6)}, marketCap ${fmt(r.marketCap, 0)}, circMarketCap ${fmt(r.circMarketCap, 0)}, ` +
        `taoEmissionPerDay ${fmt(r.taoEmissionPerDay)}, emissionShare ${fmt(r.emissionShare, 5)}, ` +
        `gateDistance ${fmt(r.gate?.gateDistance ?? null, 3)}, impact buy/sell 100 ${fmt(r.impactPct?.buy100 ?? null, 3)}% / ${fmt(r.impactPct?.sell100 ?? null, 3)}%`,
    );
  }
  const gate = snap.emissionGate;
  if (gate?.priceGateEnabled && gate.gateBarTheta) {
    // Hill gate: mult = 1 / (1 + (theta / share1)^h) = 1 / (1 + gateDistance^-h)
    let worst = 0;
    for (const r of snap.subnets) {
      const d = r.gate?.gateDistance;
      if (r.gate && d) worst = Math.max(worst, Math.abs(r.gate.priceGateMult - 1 / (1 + d ** -gate.gateExponent)));
    }
    check(worst < 1e-3, `priceGateMult matches 1/(1 + gateDistance^-h), max |diff| ${worst.toExponential(2)}`);
  }
  return snap;
}

function blockSummary(blocks: readonly ParsedBlock[]): void {
  const txs: TxRecord[] = blocks.flatMap((b) => b.txs);
  const consumed = blocks.filter((b) => {
    const s = b.stats;
    return s.stakeAdded + s.stakeRemoved === s.legsInComposite + s.legsStandalone + s.legsFee + s.legsBurn;
  }).length;
  const sum = (k: keyof ParsedBlock['stats']): number => blocks.reduce((a, b) => a + b.stats[k], 0);
  console.log(`  ${txs.length} rows from ${sum('extrinsics')} extrinsics / ${sum('events')} events; notices ${blocks.reduce((a, b) => a + b.notices.length, 0)}`);
  console.log(`  by kind: ${countBy(txs.map((t) => t.kind)) || 'none'}`);
  console.log(`  by side: ${countBy(txs.map((t) => t.side)) || 'none'}`);
  console.log(
    `  legs: added ${sum('stakeAdded')} + removed ${sum('stakeRemoved')} = composite ${sum('legsInComposite')} + standalone ${sum('legsStandalone')} ` +
      `+ fee ${sum('legsFee')} + burn ${sum('legsBurn')}`,
  );
  check(consumed === blocks.length, `every StakeAdded/StakeRemoved consumed exactly once in ${consumed}/${blocks.length} blocks`);
  check(sum('skippedEvents') === 0, `no skipped events (${sum('skippedEvents')})`);
  check(new Set(txs.map((t) => t.id)).size === txs.length, 'row ids unique');
  const largest = txs.filter((t) => t.side !== 'neutral').sort((a, b) => b.tao - a.tao).slice(0, 3);
  for (const t of largest) {
    console.log(
      `  largest: #${t.block} SN${t.netuid} ${t.side} ${t.kind} ${fmt(t.tao, 3)} TAO @ ${fmt(t.price, 6)}, ` +
        `poolPct ${fmt(t.poolPct === null ? null : t.poolPct * 100, 3)}%, ${t.call ?? '-'}${t.isOwner ? ' (owner)' : ''}`,
    );
  }
}

async function parseStep(chain: ChainClient, snap: MarketSnapshot): Promise<void> {
  const ctx: ParseContext = {
    owners: new Map(snap.subnets.map((r) => [r.netuid, r.ownerColdkey])),
    poolTao: new Map(snap.subnets.map((r) => [r.netuid, r.taoIn])),
    final: true,
  };
  const numbers = Array.from({ length: PARSE_BLOCKS }, (_, i) => snap.block - PARSE_BLOCKS + 1 + i);
  console.log(`\n== parseBlock #${numbers[0]}..#${snap.block} via withHistory`);
  const t0 = performance.now();
  const blocks = await mapLimit(numbers, PARSE_CONCURRENCY, (n) => chain.withHistory((api) => parseBlock(api, n, ctx), n));
  console.log(`  ${blocks.length} blocks in ${since(t0)}`);
  blockSummary(blocks);

  const old = snap.block - HISTORY_OFFSETS[HISTORY_OFFSETS.length - 1];
  console.log(`\n== parseBlock #${old}, #${old + 1} via withHistory (state pruned on a non-archive node)`);
  const main = chain.api;
  const parsed: ParsedBlock[] = [];
  const routes: string[] = [];
  for (const n of [old, old + 1]) {
    const tried: string[] = [];
    const t1 = performance.now();
    const block = await chain.withHistory((api) => {
      tried.push(api === main ? 'main' : 'archive');
      return parseBlock(api, n, ctx);
    }, n);
    parsed.push(block);
    routes.push(tried.join(' -> '));
    console.log(`  #${n} spec ${block.specVersion}: ${routes[routes.length - 1]} in ${since(t1)}`);
  }
  check(routes[routes.length - 1] === 'archive', 'once the main node reported pruning, older blocks go straight to the archive');
  blockSummary(parsed);
}

async function quoteStep(api: ApiPromise, snap: MarketSnapshot): Promise<void> {
  console.log(`\n== quoteOffline vs quoteChain at #${snap.block}`);
  let worst = 0;
  for (const r of sampleSubnets(snap)) {
    const pool = { netuid: r.netuid, taoIn: r.taoIn, alphaIn: r.alphaIn, quoteWeight: r.quoteWeight, feeRate: r.feeRate };
    for (const tao of QUOTE_SIZES_TAO) {
      for (const side of ['buy', 'sell'] satisfies QuoteSide[]) {
        const amount = side === 'buy' ? tao : tao / r.price;
        const offline = quoteOffline(pool, side, amount);
        const chain = await quoteChain(api, r.netuid, side, amount, snap.hash);
        if (!chain) {
          check(false, `SN${r.netuid} ${side} ${tao} TAO: quoteChain returned null`);
          continue;
        }
        const rel = Math.abs(offline.amountOut - chain.amountOut) / chain.amountOut;
        worst = Math.max(worst, rel);
        console.log(
          `  SN${r.netuid} ${side.padEnd(4)} ${String(tao).padStart(5)} TAO: out ${fmt(offline.amountOut, 6)} vs ${fmt(chain.amountOut, 6)} ` +
            `(rel ${rel.toExponential(2)}), impact ${fmt(offline.impactPct, 4)}% vs ${fmt(chain.impactPct, 4)}%, ` +
            `priceAfter ${fmt(offline.priceAfter, 6)} vs ${fmt(chain.priceAfter, 6)}`,
        );
      }
    }
  }
  check(worst < QUOTE_TOLERANCE, `max relative amountOut difference ${worst.toExponential(2)} < ${QUOTE_TOLERANCE}`);
}

async function historyStep(chain: ChainClient, snap: MarketSnapshot): Promise<void> {
  const archive = await chain.archive();
  check(archive !== null, 'archive connected');
  if (!archive) return;
  const sample = sampleSubnets(snap).map((r) => r.netuid);
  for (const offset of HISTORY_OFFSETS) {
    const n = snap.block - offset;
    const t0 = performance.now();
    const light = await takeLightSnapshot(archive, (await archive.rpc.chain.getBlockHash(n)).toHex());
    console.log(
      `\n== takeLightSnapshot head-${offset} = #${light.block} (spec ${light.specVersion}, ${new Date(light.ts).toISOString()}) in ${since(t0)}: ${light.rows.length} rows`,
    );
    for (const netuid of sample) {
      const r = light.rows.find((row) => row.netuid === netuid);
      console.log(
        r
          ? `  SN${netuid}: price ${fmt(r.price, 6)}, taoIn ${fmt(r.taoIn, 0)}, alphaIn ${fmt(r.alphaIn, 0)}, alphaOut ${fmt(r.alphaOut, 0)}, ` +
              `cumVolumeTao ${fmt(r.cumVolumeTao, 0)}, cumNetUserFlowTao ${fmt(r.cumNetUserFlowTao, 0)}`
          : `  SN${netuid}: not present`,
      );
    }
    check(light.block === n && light.rows.length > 0 && light.rows.every((r) => Number.isFinite(r.price)), `light snapshot #${n} complete`);
  }

  const n = snap.block - HISTORY_OFFSETS[HISTORY_OFFSETS.length - 1];
  const t0 = performance.now();
  const full = await takeSnapshot(archive, (await archive.rpc.chain.getBlockHash(n)).toHex());
  const shareSum = full.subnets.reduce((a, r) => a + r.emissionShare, 0);
  console.log(`\n== takeSnapshot #${full.block} (spec ${full.specVersion}) on the archive in ${since(t0)}: ${full.subnetCount} subnets`);
  console.log(`  missing (degraded): ${full.missing.length > 0 ? full.missing.join(', ') : 'none'}`);
  check(Math.abs(shareSum - 1) < 1e-3, `old runtime: sum of emissionShare = ${shareSum.toFixed(9)}`);
}

async function watchStep(bus: Bus, chain: ChainClient): Promise<void> {
  console.log(`\n== head subscriptions for ${WATCH_MS / 1000} s`);
  const heads: number[] = [];
  const finalized: number[] = [];
  const offHead = bus.on('head', (h) => heads.push(h.number));
  const offFinalized = bus.on('finalized', (f) => finalized.push(f.number));
  await sleep(WATCH_MS, true);
  offHead();
  offFinalized();
  console.log(`  best: ${heads.join(', ')}`);
  console.log(`  finalized: ${finalized.join(', ')}`);
  console.log(`  status: ${JSON.stringify(chain.status)}`);
  check(heads.length >= 2, `${heads.length} best heads`);
  check(finalized.length >= 2 && finalized.every((n, i) => i === 0 || n > finalized[i - 1]), `${finalized.length} finalized heads, increasing`);
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const bus = new Bus();
  const chain = new ChainClient({ endpoints: cfg.wsEndpoints, archiveEndpoint: cfg.archiveEndpoint }, bus);
  const t0 = performance.now();
  try {
    const ready = await Promise.race([chain.start().then(() => chain.ready), sleep(START_TIMEOUT_MS, false).then(() => false)]);
    check(ready, `connected to ${chain.status.endpoint ?? cfg.wsEndpoints.join(', ')} in ${since(t0)}`);
    if (!ready) return;
    const snap = await snapshotStep(chain.api);
    await parseStep(chain, snap);
    await quoteStep(chain.api, snap);
    await historyStep(chain, snap);
    await watchStep(bus, chain);
  } finally {
    await chain.stop();
    console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`} in ${since(t0)}; disconnected`);
    process.exitCode = failures === 0 ? 0 : 1;
    // nothing may keep the process alive after stop()
    setTimeout(() => {
      console.error('still running 10 s after disconnect: an open handle was left behind');
      process.exit(2);
    }, 10_000).unref();
  }
}

main().catch((e: unknown) => {
  console.error('smoke test aborted:', e);
  process.exitCode = 1;
});
