/**
 * Live smoke test of the data layer against finney (development tool):
 *
 *   npx tsx scripts/smoke-data.ts [seconds=180]
 *
 * Wires ChainClient + Db (in a temporary directory) + Bus + MarketService + Indexer
 * with BACKFILL_BLOCKS=60 and HISTORY_BOOTSTRAP_HOURS=6 and lets them run. Then
 * prints what the API will serve (summaries, candles, index status) and checks the
 * cadence: a price tick per best head, snapshots, backfill caught up, history
 * bootstrap complete, fast-feed rows ahead of final ones. Stops everything,
 * deletes the database and must exit on its own. Exit code 1 when a check fails.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SubnetSummary, TxRecord, WindowKey, WindowStats } from '../src/shared/types.js';
import { Bus } from '../src/server/bus.js';
import { ChainClient } from '../src/server/chain/client.js';
import { loadConfig, type ServerConfig } from '../src/server/config.js';
import { Db } from '../src/server/db.js';
import { Indexer } from '../src/server/services/indexer.js';
import { MarketService } from '../src/server/services/market.js';

const RUN_MS = (Number(process.argv[2]) > 0 ? Number(process.argv[2]) : 180) * 1_000;
const START_TIMEOUT_MS = 90_000;
const PROGRESS_EVERY_MS = 30_000;
const BACKFILL_BLOCKS = 60;
const BOOTSTRAP_HOURS = 6;
const MIN = 60_000;
const HOUR = 60 * MIN;

let failures = 0;

function check(ok: boolean, what: string): void {
  if (!ok) failures++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}`);
}

const fmt = (v: number | null | undefined, digits = 2): string =>
  v === null || v === undefined ? '-' : v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const pct = (v: number | null): string => (v === null ? '-' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(2)}%`);
const clock = (ts: number | null): string => (ts === null ? '-' : new Date(ts).toISOString().slice(11, 19));
const secs = (ms: number): string => `${(ms / 1_000).toFixed(1)} s`;

function sleep(ms: number, keepAlive: boolean): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (!keepAlive) timer.unref();
  });
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

/** Everything the services publish on the bus, with arrival times (performance.now()). */
class Observer {
  heads: Array<{ n: number; at: number }> = [];
  readonly headAt = new Map<number, number>();
  firstFinalized: number | null = null;
  ticks: Array<{ block: number; at: number; latency: number | null; prices: number }> = [];
  snapshots: Array<{ block: number; at: number }> = [];
  readonly fastAt = new Map<number, number>();
  readonly fastIds = new Map<string, number>();
  fastRows = 0;
  finalBlocks: number[] = [];
  readonly finalAt = new Map<number, number>();
  readonly finalIds = new Set<string>();
  finalRows = 0;
  readonly kinds = new Map<string, number>();
  largest: TxRecord[] = [];
  notices = 0;
  historyDoneAt: number | null = null;

  constructor(bus: Bus) {
    bus.on('head', (h) => {
      const at = performance.now();
      this.heads.push({ n: h.number, at });
      if (!this.headAt.has(h.number)) this.headAt.set(h.number, at);
    });
    bus.on('finalized', (f) => {
      this.firstFinalized ??= f.number;
    });
    bus.on('ticks', (t) => {
      const at = performance.now();
      const head = this.headAt.get(t.block);
      this.ticks.push({ block: t.block, at, latency: head === undefined ? null : at - head, prices: t.prices.size });
    });
    bus.on('snapshot', (s) => this.snapshots.push({ block: s.snapshot.block, at: performance.now() }));
    bus.on('txs', (e) => {
      const at = performance.now();
      if (!e.final) {
        if (!this.fastAt.has(e.block)) this.fastAt.set(e.block, at);
        this.fastRows += e.txs.length;
        for (const t of e.txs) this.fastIds.set(t.id, t.block);
        return;
      }
      this.finalBlocks.push(e.block);
      this.finalAt.set(e.block, at);
      this.finalRows += e.txs.length;
      for (const t of e.txs) {
        this.finalIds.add(t.id);
        this.kinds.set(t.kind, (this.kinds.get(t.kind) ?? 0) + 1);
      }
      this.largest = [...this.largest, ...e.txs.filter((t) => t.side !== 'neutral')].sort((a, b) => b.tao - a.tao).slice(0, 3);
    });
    bus.on('notices', (e) => {
      this.notices += e.notices.length;
    });
  }
}

function windowLine(key: WindowKey, w: WindowStats): string {
  return (
    `    ${key.padEnd(3)} change ${pct(w.priceChange)}, high/low ${fmt(w.high, 6)}/${fmt(w.low, 6)}, volume ${fmt(w.volumeTao)} TAO, ` +
    `net flow ${fmt(w.netFlowTao)} TAO, buy ${fmt(w.buyTao)} (${w.buys ?? '-'}) / sell ${fmt(w.sellTao)} (${w.sells ?? '-'}) TAO, ` +
    `largest ${fmt(w.largestTradeTao)}, indexedFrom ${w.indexedFrom === null ? 'null (fully covered or no index)' : clock(w.indexedFrom)}`
  );
}

function summaryBlock(s: SubnetSummary): void {
  console.log(
    `  SN${s.netuid} ${s.name}: price ${fmt(s.price, 6)} TAO ($${fmt(s.priceUsd)}), marketCap ${fmt(s.marketCap, 0)} TAO, ` +
      `circ ${fmt(s.circMarketCap, 0)}, pool ${fmt(s.taoIn, 0)} TAO, emission ${fmt(s.taoEmissionPerDay)} TAO/day, ` +
      `short interest ${fmt(s.shortInterestAlpha, 0)} alpha, borrow ${s.borrowRateBps ?? '-'} bps, lastTrade ${clock(s.lastTradeAt)}, #${s.updatedBlock}`,
  );
  for (const key of ['1h', '24h', '7d'] as const) console.log(windowLine(key, s.windows[key]));
  console.log(`    spark24h ${s.spark24h.length} points: ${s.spark24h.map((v) => v.toFixed(5)).join(' ')}`);
}

async function main(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-smoke-data-'));
  const cfg: ServerConfig = {
    ...loadConfig(),
    dataDir: dir,
    dbFile: path.join(dir, 'smoke.db'),
    backfillBlocks: BACKFILL_BLOCKS,
    historyBootstrap: true,
    historyBootstrapHours: BOOTSTRAP_HOURS,
  };
  const bus = new Bus();
  const db = new Db(cfg.dbFile);
  const chain = new ChainClient({ endpoints: cfg.wsEndpoints, archiveEndpoint: cfg.archiveEndpoint }, bus);
  const market = new MarketService(chain, db, bus, cfg);
  const indexer = new Indexer(chain, db, bus, market, cfg);
  const obs = new Observer(bus);
  const startedAt = Date.now();
  const t0 = performance.now();
  const rel = (at: number): string => `+${secs(at - t0)}`;
  const timers: NodeJS.Timeout[] = [];

  market.start();
  indexer.start();
  try {
    console.log(`== run ${secs(RUN_MS)}: backfill ${BACKFILL_BLOCKS} blocks, history bootstrap ${BOOTSTRAP_HOURS} h, database ${cfg.dbFile}`);
    const ready = await Promise.race([chain.start().then(() => chain.ready), sleep(START_TIMEOUT_MS, false).then(() => false)]);
    check(ready, `connected to ${chain.status.endpoint ?? cfg.wsEndpoints.join(', ')} in ${secs(performance.now() - t0)}`);
    if (!ready) return;
    const readyAt = performance.now();

    timers.push(
      setInterval(() => {
        const m = market.status;
        if (obs.historyDoneAt === null && m.historyReady && m.historyProgress === 1) obs.historyDoneAt = performance.now();
      }, 1_000),
      setInterval(() => {
        const i = indexer.status;
        const m = market.status;
        console.log(
          `-- ${rel(performance.now())}: heads ${obs.heads.length}, ticks ${obs.ticks.length}, snapshots ${obs.snapshots.length} | ` +
            `indexer #${i.lastBlock ?? '-'} lag ${i.lagBlocks ?? '-'} remaining ${i.backfillRemaining} rows ${i.txCount} | ` +
            `fast blocks ${obs.fastAt.size} | history ${(m.historyProgress * 100).toFixed(0)}%`,
        );
      }, PROGRESS_EVERY_MS),
    );
    await sleep(RUN_MS, true);
    for (const t of timers.splice(0)) clearInterval(t);
    const m = market.status;
    if (obs.historyDoneAt === null && m.historyReady && m.historyProgress === 1) obs.historyDoneAt = performance.now();

    console.log('\n== price ticks (one per best head)');
    for (const t of obs.ticks.slice(0, 5)) {
      console.log(`  tick #${t.block} at ${rel(t.at)}, ${t.latency === null ? 'head not seen' : `${Math.round(t.latency)} ms after its head`}, ${t.prices} prices`);
    }
    const headsAfterReady = new Set(obs.heads.filter((h) => h.at >= readyAt).map((h) => h.n));
    const ticked = new Set(obs.ticks.map((t) => t.block));
    const missed = [...headsAfterReady].filter((n) => !ticked.has(n));
    const latencies = obs.ticks.flatMap((t) => (t.latency === null ? [] : [t.latency]));
    console.log(
      `  ${obs.ticks.length} ticks for ${headsAfterReady.size} best heads; latency median ${Math.round(median(latencies) ?? 0)} ms, ` +
        `max ${Math.round(Math.max(0, ...latencies))} ms; heads without a tick: ${missed.join(', ') || 'none'}`,
    );
    const firstTick = obs.ticks[0];
    check(firstTick !== undefined && firstTick.at - readyAt < 30_000, `first tick ${firstTick ? `${secs(firstTick.at - readyAt)} after connecting` : 'never'}`);
    check(headsAfterReady.size > 0 && missed.length <= Math.max(1, Math.floor(headsAfterReady.size * 0.1)), `ticks cover the best heads (${missed.length} missed)`);
    check(new Set(obs.ticks.map((t) => t.block)).size === obs.ticks.length, 'no duplicate ticks (no overlap)');

    console.log('\n== snapshots');
    console.log(`  ${obs.snapshots.map((s) => `#${s.block} at ${rel(s.at)}`).join(', ')}`);
    check(obs.snapshots.length >= Math.floor(RUN_MS / 60_000), `${obs.snapshots.length} snapshots in ${secs(RUN_MS)} (every 5 heads or 60 s)`);
    const net = market.getNetwork();
    console.log(
      `  network #${net?.block ?? '-'}: TAO $${fmt(net?.taoUsd)} (${net?.taoUsdSource ?? '-'}), ${net?.subnetCount ?? '-'} subnets, ` +
        `blockEmission ${fmt(net?.blockEmission, 6)}, sumEmaPrices ${fmt(net?.sumEmaPrices, 4)}, registration cost ${fmt(net?.registrationCostTao)} TAO`,
    );
    check(net !== null && net.taoUsd !== null && net.taoUsd > 0, `TAO/USD available (${net?.taoUsdSource ?? 'none'})`);
    check(net !== null && net.registrationCostTao !== null, 'registration cost loaded');

    console.log('\n== subnet summaries (top 3 by market cap)');
    const summaries = market.getSummaries();
    check(summaries.length > 0 && summaries.length === market.getSnapshot()?.subnetCount, `${summaries.length} summaries, one per subnet`);
    const top = summaries
      .filter((s) => s.netuid !== 0 && s.marketCap !== null)
      .sort((a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0))
      .slice(0, 3);
    for (const s of top) summaryBlock(s);
    const now = Date.now();
    check(top.length === 3 && top.every((s) => s.windows['1h'].priceChange !== null && s.windows['1h'].volumeTao !== null), '1h price change and volume from the bootstrapped history');
    check(top.every((s) => s.windows['24h'].priceChange === null && s.windows['24h'].volumeTao === null), `24h chain-counter fields null: no baseline with ${BOOTSTRAP_HOURS} h of history`);
    check(
      top.every((s) => {
        const w = s.windows['1h'];
        return w.buyTao !== null && w.sellTao !== null && w.indexedFrom !== null && w.indexedFrom > now - HOUR;
      }),
      '1h index fields present with indexedFrom marking the partial coverage',
    );
    check(top.every((s) => s.spark24h.length >= BOOTSTRAP_HOURS), `spark24h has >= ${BOOTSTRAP_HOURS} hourly points`);
    check(top.every((s) => s.shortInterestAlpha !== null && s.borrowRateBps !== null), 'lending data merged into summaries');

    console.log('\n== transaction index');
    const st = indexer.status;
    console.log(`  status: ${JSON.stringify(st)}`);
    console.log(`  final rows by kind: ${[...obs.kinds].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}; notices ${obs.notices}`);
    for (const t of obs.largest) {
      console.log(`  largest: #${t.block} SN${t.netuid} ${t.side} ${t.kind} ${fmt(t.tao, 3)} TAO, poolPct ${fmt(t.poolPct === null ? null : t.poolPct * 100, 3)}%${t.isOwner ? ' (owner)' : ''}`);
    }
    const first = obs.finalBlocks[0];
    const contiguous = obs.finalBlocks.every((n, i) => i === 0 || n === obs.finalBlocks[i - 1] + 1);
    console.log(`  committed #${first ?? '-'}..#${obs.finalBlocks[obs.finalBlocks.length - 1] ?? '-'} (${obs.finalBlocks.length} blocks); first finalized head seen #${obs.firstFinalized ?? '-'}`);
    check(
      first !== undefined && obs.firstFinalized !== null && first >= obs.firstFinalized - BACKFILL_BLOCKS && first <= obs.firstFinalized - BACKFILL_BLOCKS + 10,
      `backfill started ${BACKFILL_BLOCKS} blocks below the finalized head`,
    );
    check(contiguous, 'final blocks committed strictly in order, none missing');
    check(!st.backfilling && st.lagBlocks !== null && st.lagBlocks <= 3, `backfill done, lag ${st.lagBlocks ?? '-'} blocks`);
    check(st.txCount === obs.finalRows, `database holds every final row (${st.txCount} / ${obs.finalRows})`);

    console.log('\n== fast feed vs final feed');
    const both = [...obs.fastAt].filter(([n]) => obs.finalAt.has(n));
    const leads = both.map(([n, fastAt]) => (obs.finalAt.get(n) ?? 0) - fastAt);
    const fastFirst = leads.filter((l) => l > 0).length;
    const settled = [...obs.fastIds].filter(([, block]) => st.lastBlock !== null && block <= st.lastBlock);
    const confirmed = settled.filter(([id]) => obs.finalIds.has(id)).length;
    console.log(
      `  fast feed: ${obs.fastRows} rows in ${obs.fastAt.size} blocks; ${both.length} blocks seen on both feeds, fast first in ${fastFirst}, ` +
        `median lead ${secs(median(leads) ?? 0)}; ${confirmed}/${settled.length} fast rows of finalized blocks confirmed with the same id`,
    );
    check(obs.fastAt.size > 0, 'fast feed emitted rows (final=false)');
    check(both.length > 0 && fastFirst === both.length, 'every block seen on both feeds arrived on the fast feed first');

    console.log('\n== candles and history bootstrap');
    const cov = db.candleCoverage();
    console.log(`  coverage: ${cov.rows} rows in ${cov.buckets} buckets, ${clock(cov.oldestT)}..${clock(cov.newestT)} UTC`);
    console.log(`  history ${(m.historyProgress * 100).toFixed(0)}% (ready ${m.historyReady})${obs.historyDoneAt === null ? '' : `, complete at ${rel(obs.historyDoneAt)}`}`);
    check(m.historyReady && m.historyProgress === 1, 'history bootstrap progress reached 1.0');
    check(cov.oldestT !== null && cov.oldestT <= startedAt - BOOTSTRAP_HOURS * HOUR + 10 * MIN, `candles reach back ${BOOTSTRAP_HOURS} h`);
    if (top[0]) {
      const netuid = top[0].netuid;
      const hourly = market.getCandles(netuid, '1h');
      const fiveMin = market.getCandles(netuid, '5m');
      const last = hourly[hourly.length - 1];
      console.log(
        `  SN${netuid}: ${hourly.length} 1h candles, ${fiveMin.length} 5m candles; last 1h ${clock(last?.t ?? null)} ` +
          `o ${fmt(last?.o, 6)} h ${fmt(last?.h, 6)} l ${fmt(last?.l, 6)} c ${fmt(last?.c, 6)} vol ${fmt(last?.volTao)} buy ${fmt(last?.buyTao)} sell ${fmt(last?.sellTao)}`,
      );
      check(hourly.length >= BOOTSTRAP_HOURS && fiveMin.length >= BOOTSTRAP_HOURS * 4, 'chart candles served from the bootstrapped history');
      const series = market.compare(top.map((s) => s.netuid), '24h');
      console.log(`  compare 24h: ${series.map((s) => `SN${s.netuid} ${s.points.length} points, last ${fmt(s.points[s.points.length - 1]?.v)}`).join('; ')}`);
      check(series.length === top.length && series.every((s) => s.points.length > 1 && s.points[0].v === 100), 'compare series rebased to 100');
      const q = await market.quote(netuid, 'buy', 10);
      console.log(`  quote buy 10 TAO on SN${netuid}: ${fmt(q?.amountOut, 4)} alpha, impact ${fmt(q?.impactPct, 4)}%, source ${q?.source ?? '-'}`);
      check(q !== null && q.amountOut > 0, 'quote available');
    }
  } finally {
    for (const t of timers.splice(0)) clearInterval(t);
    const s0 = performance.now();
    await indexer.stop();
    await market.stop();
    await chain.stop();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(`\nstopped in ${secs(performance.now() - s0)}; temporary database removed`);
    console.log(`${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`} in ${secs(performance.now() - t0)}`);
    process.exitCode = failures === 0 ? 0 : 1;
    // nothing may keep the process alive after stop()
    setTimeout(() => {
      console.error('still running 10 s after stop: an open handle was left behind');
      process.exit(2);
    }, 10_000).unref();
  }
}

main().catch((e: unknown) => {
  console.error('smoke test aborted:', e);
  process.exitCode = 1;
});
