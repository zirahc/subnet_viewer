import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ApiPromise } from '@polkadot/api';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ServerStatus, TxRecord } from '../../shared/types.js';
import { Bus } from '../bus.js';
import { parseBlock, type ParseContext, type ParsedBlock } from '../chain/parseBlock.js';
import { Db, META } from '../db.js';
import { ValidationError } from './configStore.js';
import { INDEX_GAPS_META, parseGaps } from './indexGaps.js';
import { HISTORY_SETTING, Indexer, fmtHours, historyOptions } from './indexer.js';

vi.mock('../chain/parseBlock.js', () => ({ parseBlock: vi.fn() }));
const parseMock = vi.mocked(parseBlock);

const OWNER = '5OwnerColdkey';
const T_REF = Date.now();
const tsOf = (n: number): number => T_REF - (1_000 - n) * 12_000;
const hashOf = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;

function tx(n: number, eventIndex: number, final: boolean): TxRecord {
  return {
    id: `${n}-${eventIndex}-0`,
    block: n,
    ts: tsOf(n),
    extIndex: 2,
    extHash: '0xabc',
    eventIndex,
    leg: 0,
    kind: 'buy',
    side: 'buy',
    netuid: 64,
    originNetuid: null,
    destNetuid: null,
    coldkey: '5Alice',
    destColdkey: null,
    hotkey: '5AliceHot',
    destHotkey: null,
    tao: 10,
    alpha: 200,
    fee: 0.005,
    feeUnit: 'tao',
    price: 0.05,
    poolPct: 0.01,
    call: 'subtensorModule.addStake',
    signer: '5Alice',
    shielded: false,
    success: true,
    via: null,
    orderType: null,
    isOwner: false,
    final,
  };
}

function parsed(n: number, ctx: ParseContext): ParsedBlock {
  return {
    number: n,
    hash: hashOf(n),
    ts: tsOf(n),
    specVersion: 600,
    txs: [tx(n, 0, ctx.final)],
    notices: n % 2 === 0 ? [{ block: n, kind: 'network_added', netuid: 5, data: {} }] : [],
    stats: {
      stakeAdded: 1,
      stakeRemoved: 0,
      legsInComposite: 0,
      legsStandalone: 1,
      legsFee: 0,
      legsBurn: 0,
      extrinsics: 3,
      events: 9,
      skippedEvents: 0,
    },
  };
}

/** Chain fake: every call goes to `api`, whose only RPC is getBlockHash. `cooldownMs`: archive cooldown it reports. */
function fakeChain(archive: boolean, cooldownMs = 0): ConstructorParameters<typeof Indexer>[0] {
  const api = { rpc: { chain: { getBlockHash: async (n: number) => ({ toHex: () => hashOf(n) }) } } } as unknown as ApiPromise;
  return {
    ready: true,
    api,
    withHistory: <T>(fn: (a: ApiPromise) => Promise<T>): Promise<T> => fn(api),
    archive: async () => (archive ? api : null),
    atBlock: async () => {
      throw new Error('parseBlock is mocked');
    },
    archiveCooldownMs: cooldownMs,
    learnVersions: async () => undefined,
    status: { finalizedBlock: null } as unknown as ServerStatus['chain'],
  } as unknown as ConstructorParameters<typeof Indexer>[0];
}

let dir: string;
let seq = 0;
const closers: Array<() => Promise<void>> = [];

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-indexer-test-'));
});

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  parseMock.mockReset();
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function setup(opts: { backfillBlocks: number; archive?: boolean; cooldownMs?: number; file?: string }) {
  const file = opts.file ?? path.join(dir, `t${++seq}`, 'index.db');
  const db = new Db(file);
  const bus = new Bus();
  const market = { ownerMap: () => new Map([[64, OWNER]]), poolTaoMap: () => new Map([[64, 1_000]]) };
  const chain = fakeChain(opts.archive ?? false, opts.cooldownMs ?? 0);
  const indexer = new Indexer(chain, db, bus, market, { backfillBlocks: opts.backfillBlocks, txRetentionDays: 14 });
  const events: Array<{ block: number; final: boolean; finalFlags: boolean[] }> = [];
  const notices: number[] = [];
  bus.on('txs', (e) => events.push({ block: e.block, final: e.final, finalFlags: e.txs.map((t) => t.final) }));
  bus.on('notices', (e) => notices.push(e.block));
  indexer.start();
  const close = async (): Promise<void> => {
    await indexer.stop();
    db.close();
  };
  closers.push(close);
  return { file, db, bus, indexer, events, notices, close };
}

const MINUTE = 60_000;

/** Polls until the assertion holds (generous timeout: a retry waits 1 s). */
const until = (assertion: () => void): Promise<void> => vi.waitFor(assertion, { timeout: 5_000, interval: 10 });
const finalize = (bus: Bus, n: number): void => bus.emit('finalized', { number: n, hash: hashOf(n) });
const head = (bus: Bus, n: number): void => bus.emit('head', { number: n, hash: hashOf(n) });

describe('Indexer final feed', () => {
  it('commits finalized blocks strictly in order, starting backfillBlocks below the finalized head', async () => {
    // later blocks finish parsing first
    parseMock.mockImplementation(async (_api, n, ctx) => {
      await delay((110 - n) * 10);
      return parsed(n, ctx);
    });
    const { db, bus, indexer, events, notices } = setup({ backfillBlocks: 5 });
    finalize(bus, 110);
    await until(() => expect(db.getMeta(META.lastBlock)).toBe('110'));

    expect(events.map((e) => e.block)).toEqual([105, 106, 107, 108, 109, 110]);
    expect(events.every((e) => e.final && e.finalFlags.every(Boolean))).toBe(true);
    expect(notices).toEqual([106, 108, 110]);
    expect(parseMock.mock.calls.every(([, , ctx]) => ctx.final && ctx.owners.get(64) === OWNER)).toBe(true);
    expect(db.queryTxs({}).txs.map((t) => t.block)).toEqual([110, 109, 108, 107, 106, 105]);
    expect(Number(db.getMeta(META.indexFromTs))).toBe(tsOf(105));
    expect(indexer.status).toMatchObject({ lastBlock: 110, backfilling: false, backfillRemaining: 0, oldestBlock: 105, txCount: 6 });
  });

  it('resumes after the saved block, and records a gap longer than the backfill window', async () => {
    parseMock.mockImplementation(async (_api, n, ctx) => parsed(n, ctx));
    const first = setup({ backfillBlocks: 5 });
    finalize(first.bus, 110);
    await until(() => expect(first.db.getMeta(META.lastBlock)).toBe('110'));
    await first.close();

    const second = setup({ backfillBlocks: 5, file: first.file });
    finalize(second.bus, 113);
    await until(() => expect(second.db.getMeta(META.lastBlock)).toBe('113'));
    expect(second.events.map((e) => e.block)).toEqual([111, 112, 113]);
    expect(second.db.getMeta(META.lastGap)).toBeNull();
    expect(Number(second.db.getMeta(META.indexFromTs))).toBe(tsOf(105)); // still one contiguous range
    await second.close();

    const third = setup({ backfillBlocks: 5, file: first.file });
    finalize(third.bus, 200);
    await until(() => expect(third.db.getMeta(META.lastBlock)).toBe('200'));
    expect(third.events.map((e) => e.block)).toEqual([195, 196, 197, 198, 199, 200]);
    expect(JSON.parse(third.db.getMeta(META.lastGap) ?? 'null')).toMatchObject({ from: 114, to: 194 });
    expect(Number(third.db.getMeta(META.indexFromTs))).toBe(tsOf(195));
  });

  it('retries a failed block without committing later ones first', async () => {
    let failures = 0;
    parseMock.mockImplementation(async (_api, n, ctx) => {
      if (n === 107 && failures++ === 0) throw new Error('socket hang up');
      return parsed(n, ctx);
    });
    const { db, bus, events } = setup({ backfillBlocks: 5 });
    finalize(bus, 110);
    await until(() => expect(db.getMeta(META.lastBlock)).toBe('110'));
    expect(events.map((e) => e.block)).toEqual([105, 106, 107, 108, 109, 110]);
    expect(db.getMeta(META.skippedCount)).toBeNull();
  });

  it('skips a block whose state is pruned when no archive is reachable, and records the gap', async () => {
    parseMock.mockImplementation(async (_api, n, ctx) => {
      if (n === 107) throw new Error('State already discarded for 0x1234');
      return parsed(n, ctx);
    });
    const { db, bus, events, indexer } = setup({ backfillBlocks: 5, archive: false });
    finalize(bus, 110);
    await until(() => expect(db.getMeta(META.lastBlock)).toBe('110'));
    expect(events.map((e) => e.block)).toEqual([105, 106, 108, 109, 110]);
    expect(parseGaps(db.getMeta(INDEX_GAPS_META))).toEqual([
      expect.objectContaining({ from: 107, to: 107, afterTs: tsOf(106), beforeTs: tsOf(108), attempts: 0, reason: 'state pruned and archive unavailable' }),
    ]);
    expect(db.getMeta(META.skippedCount)).toBe('1');
    expect(indexer.status).toMatchObject({ skippedBlocks: 1, gaps: [{ from: 107, to: 107, fromTs: tsOf(106), toTs: tsOf(108), attempts: 0 }] });
  });

  it('waits out rate limits without counting them as failed attempts', async () => {
    let limited = 0;
    parseMock.mockImplementation(async (_api, n, ctx) => {
      // more rate-limit answers in a row than the 5 attempts a block gets
      if (n === 107 && limited < 8) {
        limited++;
        throw new Error('-32004: Historical work rate limit exceeded: {"reason":"budget_exhausted"}');
      }
      return parsed(n, ctx);
    });
    const { db, bus, events } = setup({ backfillBlocks: 5, archive: true, cooldownMs: 1 });
    finalize(bus, 110);
    await until(() => expect(db.getMeta(META.lastBlock)).toBe('110'));
    expect(limited).toBe(8);
    expect(events.map((e) => e.block)).toEqual([105, 106, 107, 108, 109, 110]);
    expect(db.getMeta(META.skippedCount)).toBeNull();
    expect(parseGaps(db.getMeta(INDEX_GAPS_META))).toEqual([]);
  });
});

describe('Indexer history', () => {
  it('offers the periods within the retention, plus the configured default', () => {
    expect(historyOptions(14, 2)).toEqual([2, 6, 12, 24, 72, 168]);
    expect(historyOptions(1, 3)).toEqual([2, 3, 6, 12, 24]);
    expect(historyOptions(14, 0)).toEqual([2, 6, 12, 24, 72, 168]);
    expect([fmtHours(0.5), fmtHours(1), fmtHours(2), fmtHours(24), fmtHours(168)]).toEqual(['30 min', '1 hour', '2 hours', '1 day', '7 days']);
  });

  it('indexes older blocks newest first down to the period, without live events', async () => {
    const order: number[] = [];
    parseMock.mockImplementation(async (_api, n, ctx) => {
      if (n < 105) order.push(n);
      return parsed(n, ctx);
    });
    const { db, bus, indexer, events } = setup({ backfillBlocks: 5, archive: true });
    const history: number[] = [];
    bus.on('history', (e) => history.push(...e.txs.map((t) => t.block)));
    finalize(bus, 110);
    await until(() => expect(db.getMeta(META.lastBlock)).toBe('110'));
    expect(indexer.status.history).toMatchObject({ remainingBlocks: 0, state: 'idle' });

    expect(() => indexer.setHistoryHours(5)).toThrow(ValidationError);
    const set = indexer.setHistoryHours(2);
    expect(set).toMatchObject({ hours: 2, remainingBlocks: 104, state: 'filling', waitingFor: null });
    await indexer.fillHistory();

    expect(order.slice(0, 8)).toEqual([104, 103, 102, 101, 100, 99, 98, 97]);
    expect(history).toHaveLength(104);
    expect(events.map((e) => e.block)).toEqual([105, 106, 107, 108, 109, 110]);
    expect(db.queryTxs({ limit: 500 }).txs).toHaveLength(110);
    expect(db.getMeta(META.indexFromBlock)).toBe('1');
    expect(Number(db.getMeta(META.indexFromTs))).toBe(tsOf(1));
    expect(db.getSetting(HISTORY_SETTING)).toEqual({ hours: 2 });
    expect(indexer.status.history).toMatchObject({ hours: 2, remainingBlocks: 0, state: 'idle', fromTs: tsOf(1), problem: null });
    expect(indexer.status.history?.rate).toBeGreaterThan(0);
  });

  it('pauses with a reason when the archive cannot serve old blocks, and resumes after a restart', async () => {
    let archive = false;
    parseMock.mockImplementation(async (_api, n, ctx) => {
      if (n < 105 && !archive) throw new Error('State already discarded for 0x1234');
      return parsed(n, ctx);
    });
    const first = setup({ backfillBlocks: 5, archive: false });
    finalize(first.bus, 110);
    await until(() => expect(first.db.getMeta(META.lastBlock)).toBe('110'));
    first.indexer.setHistoryHours(2);
    await first.indexer.fillHistory();
    expect(first.indexer.status.history).toMatchObject({ remainingBlocks: 104, state: 'waiting', waitingFor: 'archive' });
    expect(first.indexer.status.history?.problem).toContain('archive');
    expect(first.db.getMeta(META.indexFromBlock)).toBe('105');
    expect(parseGaps(first.db.getMeta(INDEX_GAPS_META))).toEqual([]);
    await first.close();

    // the stored period survives a restart; with the archive back, the fill completes
    archive = true;
    const second = setup({ backfillBlocks: 5, archive: true, file: first.file });
    finalize(second.bus, 111);
    await until(() => expect(second.db.getMeta(META.lastBlock)).toBe('111'));
    await second.indexer.fillHistory();
    expect(second.indexer.status.history).toMatchObject({ hours: 2, remainingBlocks: 0 });
    expect(second.db.getMeta(META.indexFromBlock)).toBe('1');
  });

  it('a restart after downtime within the period catches up instead of starting over', async () => {
    parseMock.mockImplementation(async (_api, n, ctx) => parsed(n, ctx));
    const first = setup({ backfillBlocks: 5, archive: true });
    finalize(first.bus, 110);
    await until(() => expect(first.db.getMeta(META.lastBlock)).toBe('110'));
    first.indexer.setHistoryHours(2);
    await first.indexer.fillHistory();
    await first.close();

    const second = setup({ backfillBlocks: 5, archive: true, file: first.file });
    finalize(second.bus, 300);
    await until(() => expect(second.db.getMeta(META.lastBlock)).toBe('300'));
    expect(second.events[0]?.block).toBe(111);
    expect(second.db.getMeta(META.lastGap)).toBeNull();
    expect(second.db.getMeta(META.indexFromBlock)).toBe('1');
  });

  it('derives the start block of an older database from its first row', async () => {
    parseMock.mockImplementation(async (_api, n, ctx) => parsed(n, ctx));
    const first = setup({ backfillBlocks: 5, archive: true });
    finalize(first.bus, 110);
    await until(() => expect(first.db.getMeta(META.lastBlock)).toBe('110'));
    await first.close();
    const legacy = new Db(first.file);
    legacy.setMeta(META.indexFromBlock, 0);
    legacy.close();

    const second = setup({ backfillBlocks: 5, archive: true, file: first.file });
    finalize(second.bus, 111);
    await until(() => expect(second.db.getMeta(META.lastBlock)).toBe('111'));
    expect(second.indexer.status.history).toMatchObject({ remainingBlocks: 0 });
    second.indexer.setHistoryHours(2);
    await second.indexer.fillHistory();
    expect(second.db.getMeta(META.indexFromBlock)).toBe('1');
  });
});

describe('Indexer gaps', () => {
  it('fills skipped blocks in the background once the state is readable again', async () => {
    let pruned = true;
    parseMock.mockImplementation(async (_api, n, ctx) => {
      if (pruned && (n === 106 || n === 107)) throw new Error('State already discarded for 0x1234');
      return parsed(n, ctx);
    });
    const { db, bus, events, notices, indexer } = setup({ backfillBlocks: 5, archive: false });
    finalize(bus, 110);
    await until(() => expect(db.getMeta(META.lastBlock)).toBe('110'));
    expect(parseGaps(db.getMeta(INDEX_GAPS_META)).map((g) => [g.from, g.to])).toEqual([[106, 107]]);

    // not due yet (the first retry waits a minute), then due but still failing: backed off
    expect(await indexer.retryGaps()).toBe(0);
    expect(await indexer.retryGaps(Date.now() + 2 * MINUTE)).toBe(0);
    const deferred = parseGaps(db.getMeta(INDEX_GAPS_META));
    expect(deferred[0]).toMatchObject({ from: 106, to: 107, attempts: 1 });
    expect(deferred[0].retryAt).toBeGreaterThan(Date.now() + MINUTE);

    pruned = false;
    events.length = 0;
    notices.length = 0;
    expect(await indexer.retryGaps(Date.now() + 10 * MINUTE)).toBe(2);
    expect(parseGaps(db.getMeta(INDEX_GAPS_META))).toEqual([]);
    expect(events.map((e) => [e.block, e.final])).toEqual([
      [107, true],
      [106, true],
    ]);
    expect(notices).toEqual([106]);
    expect(db.queryTxs({}).txs.map((t) => t.block)).toEqual([110, 109, 108, 107, 106, 105]);
    expect(indexer.status).toMatchObject({ skippedBlocks: 0, gaps: [] });
  });

  it('keeps gaps across restarts and adopts the legacy list of skipped blocks', async () => {
    parseMock.mockImplementation(async (_api, n, ctx) => parsed(n, ctx));
    const first = setup({ backfillBlocks: 5 });
    first.db.setMeta(META.skippedBlocks, JSON.stringify([101, 102]));
    first.db.setMeta(META.lastBlock, 104);
    finalize(first.bus, 110);
    await until(() => expect(first.db.getMeta(META.lastBlock)).toBe('110'));
    expect(parseGaps(first.db.getMeta(INDEX_GAPS_META)).map((g) => [g.from, g.to])).toEqual([[101, 102]]);
    expect(first.indexer.status.skippedBlocks).toBe(2);
    await first.close();

    const second = setup({ backfillBlocks: 5, file: first.file });
    finalize(second.bus, 111);
    await until(() => expect(second.db.getMeta(META.lastBlock)).toBe('111'));
    expect(second.indexer.status.gaps?.map((g) => [g.from, g.to])).toEqual([[101, 102]]);
    expect(await second.indexer.retryGaps()).toBe(2);
    expect(second.indexer.status.skippedBlocks).toBe(0);
  });
});

describe('Indexer fast feed', () => {
  it('parses only the newest best head, emits non-final rows, and the final feed reuses that parse', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    parseMock.mockImplementation(async (_api, n, ctx) => {
      if (n === 200) await gate;
      return parsed(n, ctx);
    });
    const { db, bus, events } = setup({ backfillBlocks: 0 });
    head(bus, 200);
    head(bus, 201); // superseded by 202 while 200 is being parsed
    head(bus, 202);
    release();
    await until(() => expect(events.map((e) => e.block)).toEqual([200, 202]));
    expect(events.every((e) => !e.final && e.finalFlags.every((f) => !f))).toBe(true);
    expect(parseMock.mock.calls.map(([, n, ctx]) => [n, ctx.final])).toEqual([
      [200, false],
      [202, false],
    ]);
    expect(db.queryTxs({}).txs).toEqual([]); // nothing persisted from the fast feed

    finalize(bus, 202);
    await until(() => expect(db.getMeta(META.lastBlock)).toBe('202'));
    expect(events[events.length - 1]).toEqual({ block: 202, final: true, finalFlags: [true] });
    expect(parseMock).toHaveBeenCalledTimes(2);
    expect(db.queryTxs({}).txs.map((t) => [t.id, t.final])).toEqual([['202-0-0', true]]);

    head(bus, 202); // at or below the committed block: ignored
    await delay(20);
    expect(parseMock).toHaveBeenCalledTimes(2);
  });
});
