import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from 'node:sqlite';
import type { AlertKind, AlertRecord, AlertSeverity, TxKind, TxPage, TxQuery, TxRecord, TxSide } from '../shared/types.js';
import { createLogger, errMsg } from './log.js';

const log = createLogger('db');

/** Candle bucket length: every candle row covers [t, t + CANDLE_MS). */
export const CANDLE_MS = 5 * 60_000;

export const DEFAULT_TX_LIMIT = 100;
export const MAX_TX_LIMIT = 10_000;
const MAX_ALERT_LIMIT = 1_000;

/** Meta keys shared by the services. */
export const META = {
  schemaVersion: 'schema_version',
  /** Last finalized block whose transactions are committed. */
  lastBlock: 'lastBlock',
  /** ms timestamp from which the transaction index is contiguous (null: nothing indexed yet). */
  indexFromTs: 'indexFromTs',
  /** JSON number[]: most recent blocks the indexer gave up on. */
  skippedBlocks: 'skippedBlocks',
  skippedCount: 'skippedCount',
  /** JSON { from, to, at }: the last range left unindexed after downtime longer than the backfill. */
  lastGap: 'lastGap',
} as const;

/**
 * Pool trades: what the market statistics count. Root (a 1:1 stake ledger),
 * neutral bookkeeping rows and alpha sold to pay transaction fees are excluded.
 * `isPoolTrade` is the same predicate for in-memory rows.
 */
const POOL_TRADE_SQL = `netuid IS NOT NULL AND netuid != 0 AND side != 'neutral' AND kind != 'fee_sell'`;

export function isPoolTrade(t: Pick<TxRecord, 'netuid' | 'side' | 'kind'>): boolean {
  return t.netuid !== null && t.netuid !== 0 && t.side !== 'neutral' && t.kind !== 'fee_sell';
}

// ---------------------------------------------------------------------------
// Row shapes
// ---------------------------------------------------------------------------

/** Index statistics of one subnet (pool trades only). */
export interface TxStats {
  buyTao: number;
  sellTao: number;
  buys: number;
  sells: number;
  /** null when there was no trade. */
  largestTradeTao: number | null;
  lastTradeAt: number | null;
}

export interface AddressStats {
  buyTao: number;
  sellTao: number;
  buys: number;
  sells: number;
  /** Latest row (any kind, any time in the index) where the address is the coldkey or the receiver. */
  lastSeen: number | null;
}

export interface OwnerStats {
  buyTao: number;
  sellTao: number;
  /** Stake transfers from the owner to another coldkey. */
  transfersOut: number;
  lastActionAt: number | null;
}

export interface TxCoverage {
  oldestBlock: number | null;
  oldestTs: number | null;
  count: number;
}

/**
 * One 5-minute bucket of one subnet. Prices are TAO per alpha; reserves and
 * counters are the values at the last market snapshot inside the bucket (null
 * when no snapshot landed in it). The buy/sell counters are derived from the
 * transaction index (`refreshCandleCounters`).
 */
export interface CandleRow {
  netuid: number;
  t: number;
  o: number | null;
  h: number | null;
  l: number | null;
  c: number | null;
  taoIn: number | null;
  alphaIn: number | null;
  alphaOut: number | null;
  /** Cumulative pool volume counter (subnet_volume), TAO. */
  cumVol: number | null;
  /** Cumulative net user flow counter (SubnetTaoFlow), TAO. */
  cumFlow: number | null;
  /** Market cap (btcli convention), TAO; null for root. */
  mcap: number | null;
  buyTao: number;
  sellTao: number;
  buys: number;
  sells: number;
}

export interface BucketCounters {
  netuid: number;
  t: number;
  buyTao: number;
  sellTao: number;
  buys: number;
  sells: number;
}

export interface CandleCoverage {
  oldestT: number | null;
  newestT: number | null;
  rows: number;
  /** Distinct bucket times. */
  buckets: number;
}

export type NewAlert = Omit<AlertRecord, 'id' | 'read'>;

// ---------------------------------------------------------------------------
// Value helpers (node:sqlite returns numbers for INTEGER/REAL, strings for TEXT)
// ---------------------------------------------------------------------------

type Row = Record<string, SQLOutputValue>;

function num(v: SQLOutputValue | undefined): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint' || typeof v === 'string') return Number(v);
  return 0;
}

function numOrNull(v: SQLOutputValue | undefined): number | null {
  return v === null || v === undefined ? null : num(v);
}

function strOrNull(v: SQLOutputValue | undefined): string | null {
  if (v === null || v === undefined) return null;
  return typeof v === 'string' ? v : String(v);
}

/** SQLite stores NaN as NULL; keep non-finite values out explicitly. */
function finite(v: number | null): number | null {
  return v !== null && Number.isFinite(v) ? v : null;
}

const bit = (b: boolean): number => (b ? 1 : 0);

function clampInt(v: number | undefined, min: number, max: number, def: number): number {
  if (v === undefined || !Number.isFinite(v)) return def;
  return Math.min(max, Math.max(min, Math.trunc(v)));
}

/** `${block}-${eventIndex}-${leg}` -> parts; null when malformed. */
export function parseTxId(id: string): { block: number; eventIndex: number; leg: number } | null {
  const m = /^(\d{1,10})-(\d{1,6})-(\d{1,3})$/.exec(id);
  if (!m) return null;
  return { block: Number(m[1]), eventIndex: Number(m[2]), leg: Number(m[3]) };
}

function toTx(r: Row): TxRecord {
  return {
    id: String(r.id),
    block: num(r.block),
    ts: num(r.ts),
    extIndex: numOrNull(r.ext_index),
    extHash: strOrNull(r.ext_hash),
    eventIndex: num(r.event_index),
    leg: num(r.leg),
    kind: String(r.kind) as TxKind,
    side: String(r.side) as TxSide,
    netuid: numOrNull(r.netuid),
    originNetuid: numOrNull(r.origin_netuid),
    destNetuid: numOrNull(r.dest_netuid),
    coldkey: strOrNull(r.coldkey),
    destColdkey: strOrNull(r.dest_coldkey),
    hotkey: strOrNull(r.hotkey),
    destHotkey: strOrNull(r.dest_hotkey),
    tao: num(r.tao),
    alpha: numOrNull(r.alpha),
    fee: numOrNull(r.fee),
    feeUnit: strOrNull(r.fee_unit) as TxRecord['feeUnit'],
    price: numOrNull(r.price),
    poolPct: numOrNull(r.pool_pct),
    call: strOrNull(r.call),
    signer: strOrNull(r.signer),
    shielded: r.shielded === 1,
    success: r.success === 1,
    via: strOrNull(r.via),
    orderType: strOrNull(r.order_type),
    isOwner: r.is_owner === 1,
    final: true, // only finalized blocks are persisted
  };
}

function txValues(t: TxRecord): SQLInputValue[] {
  return [
    t.id,
    t.block,
    t.ts,
    t.extIndex,
    t.extHash,
    t.eventIndex,
    t.leg,
    t.kind,
    t.side,
    t.netuid,
    t.originNetuid,
    t.destNetuid,
    t.coldkey,
    t.destColdkey,
    t.hotkey,
    t.destHotkey,
    finite(t.tao) ?? 0,
    finite(t.alpha),
    finite(t.fee),
    t.feeUnit,
    finite(t.price),
    finite(t.poolPct),
    t.call,
    t.signer,
    bit(t.shielded),
    bit(t.success),
    t.via,
    t.orderType,
    bit(t.isOwner),
  ];
}

function toCandle(r: Row): CandleRow {
  return {
    netuid: num(r.netuid),
    t: num(r.t),
    o: numOrNull(r.o),
    h: numOrNull(r.h),
    l: numOrNull(r.l),
    c: numOrNull(r.c),
    taoIn: numOrNull(r.tao_in),
    alphaIn: numOrNull(r.alpha_in),
    alphaOut: numOrNull(r.alpha_out),
    cumVol: numOrNull(r.cum_vol),
    cumFlow: numOrNull(r.cum_flow),
    mcap: numOrNull(r.mcap),
    buyTao: num(r.buy_tao),
    sellTao: num(r.sell_tao),
    buys: num(r.buys),
    sells: num(r.sells),
  };
}

function candleValues(c: CandleRow): SQLInputValue[] {
  return [
    c.netuid,
    c.t,
    finite(c.o),
    finite(c.h),
    finite(c.l),
    finite(c.c),
    finite(c.taoIn),
    finite(c.alphaIn),
    finite(c.alphaOut),
    finite(c.cumVol),
    finite(c.cumFlow),
    finite(c.mcap),
    finite(c.buyTao) ?? 0,
    finite(c.sellTao) ?? 0,
    c.buys,
    c.sells,
  ];
}

function toAlert(r: Row): AlertRecord {
  return {
    id: num(r.id),
    ts: num(r.ts),
    block: numOrNull(r.block),
    kind: String(r.kind) as AlertKind,
    severity: String(r.severity) as AlertSeverity,
    netuid: numOrNull(r.netuid),
    address: strOrNull(r.address),
    title: String(r.title),
    body: String(r.body),
    txId: strOrNull(r.tx_id),
    read: r.read === 1,
  };
}

function toStats(r: Row): TxStats {
  return {
    buyTao: num(r.buy_tao),
    sellTao: num(r.sell_tao),
    buys: num(r.buys),
    sells: num(r.sells),
    largestTradeTao: numOrNull(r.largest),
    lastTradeAt: numOrNull(r.last_ts),
  };
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS txs (
  id TEXT PRIMARY KEY, block INTEGER NOT NULL, ts INTEGER NOT NULL, ext_index INTEGER, ext_hash TEXT,
  event_index INTEGER NOT NULL, leg INTEGER NOT NULL, kind TEXT NOT NULL, side TEXT NOT NULL,
  netuid INTEGER, origin_netuid INTEGER, dest_netuid INTEGER, coldkey TEXT, dest_coldkey TEXT,
  hotkey TEXT, dest_hotkey TEXT, tao REAL NOT NULL, alpha REAL, fee REAL, fee_unit TEXT, price REAL,
  pool_pct REAL, call TEXT, signer TEXT, shielded INTEGER NOT NULL, success INTEGER NOT NULL,
  via TEXT, order_type TEXT, is_owner INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS txs_netuid_block ON txs (netuid, block DESC, event_index DESC);
CREATE INDEX IF NOT EXISTS txs_coldkey_block ON txs (coldkey, block DESC);
CREATE INDEX IF NOT EXISTS txs_dest_coldkey_block ON txs (dest_coldkey, block DESC);
CREATE INDEX IF NOT EXISTS txs_ts ON txs (ts);
CREATE INDEX IF NOT EXISTS txs_block ON txs (block);

CREATE TABLE IF NOT EXISTS candles (
  netuid INTEGER, t INTEGER, o REAL, h REAL, l REAL, c REAL, tao_in REAL, alpha_in REAL, alpha_out REAL,
  cum_vol REAL, cum_flow REAL, mcap REAL, buy_tao REAL DEFAULT 0, sell_tao REAL DEFAULT 0,
  buys INTEGER DEFAULT 0, sells INTEGER DEFAULT 0,
  PRIMARY KEY (netuid, t)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS candles_t ON candles (t);

CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, block INTEGER, kind TEXT NOT NULL,
  severity TEXT NOT NULL, netuid INTEGER, address TEXT, title TEXT NOT NULL, body TEXT NOT NULL,
  tx_id TEXT, read INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

/** Migration i brings the schema from version i to i + 1. Append only. */
const MIGRATIONS: ReadonlyArray<(db: DatabaseSync) => void> = [(db) => db.exec(SCHEMA_V1)];

export const SCHEMA_VERSION = MIGRATIONS.length;

const TX_COLUMNS =
  'id, block, ts, ext_index, ext_hash, event_index, leg, kind, side, netuid, origin_netuid, dest_netuid, ' +
  'coldkey, dest_coldkey, hotkey, dest_hotkey, tao, alpha, fee, fee_unit, price, pool_pct, call, signer, ' +
  'shielded, success, via, order_type, is_owner';
const CANDLE_VALUES = 'o, h, l, c, tao_in, alpha_in, alpha_out, cum_vol, cum_flow, mcap, buy_tao, sell_tao, buys, sells';
const CANDLE_COLUMNS = `netuid, t, ${CANDLE_VALUES}`;
const placeholders = (n: number): string => Array.from({ length: n }, () => '?').join(', ');

/** Pool-trade aggregates per subnet over rows matching `where` (which must bind its own parameters). */
const STATS_SELECT = `
  COALESCE(SUM(CASE WHEN side = 'buy' THEN tao END), 0) AS buy_tao,
  COALESCE(SUM(CASE WHEN side = 'sell' THEN tao END), 0) AS sell_tao,
  COUNT(CASE WHEN side = 'buy' THEN 1 END) AS buys,
  COUNT(CASE WHEN side = 'sell' THEN 1 END) AS sells,
  MAX(tao) AS largest,
  MAX(ts) AS last_ts`;

/*
 * Query plans. Without ANALYZE statistics SQLite satisfies GROUP BY netuid with
 * the (netuid, ...) index or primary key and walks the whole table (measured
 * 0.3-0.8 s on synthetic 14-day / 90-day data). Time-range aggregates over txs
 * therefore name the time index. Candles are clustered by (netuid, t), so their
 * aggregates enumerate the subnets with a skip-scan (one primary-key seek per
 * netuid) and range-scan each subnet on the primary key: 4-5x faster than
 * going through candles_t, which needs a row lookup per entry.
 */
const CANDLE_NETUIDS = `
  WITH RECURSIVE n(id) AS (
    SELECT MIN(netuid) FROM candles
    UNION ALL SELECT (SELECT MIN(netuid) FROM candles WHERE netuid > n.id) FROM n WHERE n.id IS NOT NULL)`;

const BUCKET_COUNTERS_SQL = `
  SELECT netuid, (ts / ${CANDLE_MS}) * ${CANDLE_MS} AS t,
    COALESCE(SUM(CASE WHEN side = 'buy' THEN tao END), 0) AS buy_tao,
    COALESCE(SUM(CASE WHEN side = 'sell' THEN tao END), 0) AS sell_tao,
    COUNT(CASE WHEN side = 'buy' THEN 1 END) AS buys,
    COUNT(CASE WHEN side = 'sell' THEN 1 END) AS sells
  FROM txs INDEXED BY txs_ts WHERE ts >= ? AND ts < ? AND ${POOL_TRADE_SQL}
  GROUP BY netuid, (ts / ${CANDLE_MS})`;

/** Every fixed statement, prepared once per connection. */
function prepareStatements(db: DatabaseSync) {
  const p = (sql: string): StatementSync => db.prepare(sql);
  return {
    getMeta: p('SELECT value FROM meta WHERE key = ?'),
    setMeta: p('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)'),
    insertTx: p(`INSERT OR REPLACE INTO txs (${TX_COLUMNS}) VALUES (${placeholders(29)})`),
    deleteBlockTxs: p('DELETE FROM txs WHERE block = ?'),
    txStats: p(`SELECT netuid, ${STATS_SELECT} FROM txs INDEXED BY txs_ts WHERE ts >= ? AND ${POOL_TRADE_SQL} GROUP BY netuid`),
    txStatsAfterBlock: p(`SELECT netuid, ${STATS_SELECT} FROM txs INDEXED BY txs_block WHERE block > ? AND ${POOL_TRADE_SQL} GROUP BY netuid`),
    txStatsNetuid: p(`SELECT netuid, ${STATS_SELECT} FROM txs WHERE netuid = ? AND ts >= ? AND ${POOL_TRADE_SQL} GROUP BY netuid`),
    addressStats: p(`SELECT ${STATS_SELECT} FROM txs WHERE coldkey = ? AND ts >= ? AND ${POOL_TRADE_SQL}`),
    lastAsColdkey: p('SELECT ts FROM txs WHERE coldkey = ? ORDER BY block DESC LIMIT 1'),
    lastAsDest: p('SELECT ts FROM txs WHERE dest_coldkey = ? ORDER BY block DESC LIMIT 1'),
    ownerStats: p(`
      SELECT
        COALESCE(SUM(CASE WHEN side = 'buy' THEN tao END), 0) AS buy_tao,
        COALESCE(SUM(CASE WHEN side = 'sell' AND kind != 'fee_sell' THEN tao END), 0) AS sell_tao,
        COUNT(CASE WHEN kind = 'transfer' AND leg = 0 AND dest_coldkey IS NOT NULL AND dest_coldkey != coldkey THEN 1 END) AS transfers_out,
        MAX(ts) AS last_ts
      FROM txs WHERE coldkey = ? AND netuid = ? AND ts >= ?`),
    oldestTx: p('SELECT block, ts FROM txs ORDER BY block LIMIT 1'),
    maxTxBlock: p('SELECT MAX(block) AS block FROM txs'),
    countTxs: p('SELECT COUNT(*) AS n FROM txs'),
    pruneTxs: p('DELETE FROM txs WHERE ts < ?'),
    upsertCandle: p(`INSERT OR REPLACE INTO candles (${CANDLE_COLUMNS}) VALUES (${placeholders(16)})`),
    insertCandle: p(`INSERT OR IGNORE INTO candles (${CANDLE_COLUMNS}) VALUES (${placeholders(16)})`),
    candlesAtOrBefore: p(`${CANDLE_NETUIDS}
      SELECT ${CANDLE_COLUMNS} FROM n JOIN candles ON candles.netuid = n.id
        AND candles.t = (SELECT MAX(t) FROM candles WHERE netuid = n.id AND t <= ? AND t >= ? AND c IS NOT NULL)`),
    candleRange: p(`SELECT ${CANDLE_COLUMNS} FROM candles WHERE netuid = ? AND t >= ? AND t <= ? ORDER BY t`),
    highLowSince: p(`${CANDLE_NETUIDS}
      SELECT netuid, MAX(h) AS h, MIN(l) AS l FROM candles
      WHERE netuid IN (SELECT id FROM n) AND t >= ? AND h IS NOT NULL GROUP BY netuid`),
    // node:sqlite binds every JS number as REAL: cast the step so t / step is an integer division
    // the bare column c of a single MAX() aggregate comes from the row holding the maximum (documented SQLite behaviour)
    closesSince: p(`${CANDLE_NETUIDS}
      SELECT netuid, MAX(t) AS max_t, c FROM candles
      WHERE netuid IN (SELECT id FROM n) AND t >= ? AND c IS NOT NULL
      GROUP BY netuid, t / CAST(? AS INTEGER) ORDER BY netuid, max_t`),
    bucketsSince: p('SELECT DISTINCT t FROM candles INDEXED BY candles_t WHERE t >= ?'),
    candleCoverage: p('SELECT MIN(t) AS oldest, MAX(t) AS newest, COUNT(*) AS n, COUNT(DISTINCT t) AS buckets FROM candles'),
    bucketCounters: p(BUCKET_COUNTERS_SQL),
    refreshCounters: p(`
      UPDATE candles SET buy_tao = agg.buy_tao, sell_tao = agg.sell_tao, buys = agg.buys, sells = agg.sells
      FROM (${BUCKET_COUNTERS_SQL}) AS agg
      WHERE candles.netuid = agg.netuid AND candles.t = agg.t`),
    pruneCandles: p('DELETE FROM candles WHERE t < ?'),
    getSetting: p('SELECT value FROM settings WHERE key = ?'),
    setSetting: p('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)'),
    insertAlert: p(
      'INSERT INTO alerts (ts, block, kind, severity, netuid, address, title, body, tx_id, read) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
    ),
    listAlerts: p('SELECT * FROM alerts ORDER BY id DESC LIMIT ?'),
    listAlertsBefore: p('SELECT * FROM alerts WHERE id < ? ORDER BY id DESC LIMIT ?'),
    markRead: p('UPDATE alerts SET read = 1 WHERE id = ? AND read = 0'),
    markAllRead: p('UPDATE alerts SET read = 1 WHERE read = 0'),
    unreadCount: p('SELECT COUNT(*) AS n FROM alerts WHERE read = 0'),
    clearAlerts: p('DELETE FROM alerts'),
  };
}

type Statements = ReturnType<typeof prepareStatements>;

// ---------------------------------------------------------------------------
// Db
// ---------------------------------------------------------------------------

/**
 * SQLite persistence (node:sqlite, WAL). Every method is synchronous; writes run
 * in explicit transactions. Rows are mapped to the camelCase API shapes of
 * src/shared/types.ts (booleans stored as 0/1).
 */
export class Db {
  readonly file: string;
  readonly #db: DatabaseSync;
  #depth = 0;
  #closed = false;
  readonly #dynamic = new Map<string, StatementSync>();
  readonly #s: Statements;

  /** Opens (creating the directory and schema if needed) `file`; ':memory:' for an in-memory database. */
  constructor(file: string) {
    this.file = file;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.#db = new DatabaseSync(file);
    try {
      this.#db.exec('PRAGMA journal_mode = WAL');
      this.#db.exec('PRAGMA synchronous = NORMAL');
      this.#db.exec('PRAGMA busy_timeout = 5000');
      this.#db.exec('PRAGMA journal_size_limit = 67108864');
      this.migrate();
      this.#s = prepareStatements(this.#db);
    } catch (e) {
      this.#db.close();
      throw e;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#db.exec('PRAGMA optimize');
    } catch (e) {
      log.debug(`optimize on close: ${errMsg(e)}`);
    }
    this.#db.close();
  }

  /**
   * Runs `fn` atomically: a transaction at the top level, a savepoint when nested.
   * `fn` must be synchronous.
   */
  transaction<T>(fn: () => T): T {
    const top = this.#depth === 0;
    const sp = `sp${this.#depth}`;
    this.#db.exec(top ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
    this.#depth++;
    try {
      const result = fn();
      if (result instanceof Promise) throw new TypeError('Db.transaction callback must be synchronous');
      this.#db.exec(top ? 'COMMIT' : `RELEASE ${sp}`);
      return result;
    } catch (e) {
      try {
        this.#db.exec(top ? 'ROLLBACK' : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
      } catch (rollbackError) {
        log.error(`rollback failed: ${errMsg(rollbackError)}`);
      }
      throw e;
    } finally {
      this.#depth--;
    }
  }

  private migrate(): void {
    this.#db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const row = this.#db.prepare('SELECT value FROM meta WHERE key = ?').get(META.schemaVersion);
    const version = row ? Number(row.value) : 0;
    if (!Number.isInteger(version) || version < 0) throw new Error(`invalid schema_version ${String(row?.value)}`);
    if (version > SCHEMA_VERSION) throw new Error(`database schema v${version} is newer than this build (v${SCHEMA_VERSION})`);
    for (let v = version; v < SCHEMA_VERSION; v++) {
      this.transaction(() => {
        MIGRATIONS[v](this.#db);
        this.#db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(META.schemaVersion, String(v + 1));
      });
      log.info(`schema migrated to v${v + 1}`);
    }
  }

  // -------------------------------------------------------------------------
  // Meta
  // -------------------------------------------------------------------------

  getMeta(key: string): string | null {
    return strOrNull(this.#s.getMeta.get(key)?.value);
  }

  setMeta(key: string, value: string | number): void {
    this.#s.setMeta.run(key, String(value));
  }

  // -------------------------------------------------------------------------
  // Transactions
  // -------------------------------------------------------------------------

  insertTxs(rows: readonly TxRecord[]): void {
    if (rows.length === 0) return;
    this.transaction(() => {
      for (const t of rows) this.#s.insertTx.run(...txValues(t));
    });
  }

  /** Replaces every stored row of `block` with `rows` (idempotent re-indexing). */
  replaceBlockTxs(block: number, rows: readonly TxRecord[]): void {
    this.transaction(() => {
      this.#s.deleteBlockTxs.run(block);
      this.insertTxs(rows);
    });
  }

  /**
   * Newest first: block DESC, event_index DESC, leg DESC. `before` is a row id;
   * the page holds rows strictly older than it. Throws a RangeError for a malformed cursor.
   */
  queryTxs(q: TxQuery): TxPage {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (q.netuid !== undefined) {
      where.push('netuid = ?');
      params.push(q.netuid);
    }
    if (q.address !== undefined) {
      where.push('(coldkey = ? OR dest_coldkey = ?)');
      params.push(q.address, q.address);
    }
    if (q.kinds !== undefined && q.kinds.length > 0) {
      where.push('kind IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(q.kinds));
    }
    if (q.side !== undefined) {
      where.push('side = ?');
      params.push(q.side);
    }
    if (q.minTao !== undefined && Number.isFinite(q.minTao)) {
      where.push('tao >= ?');
      params.push(q.minTao);
    }
    if (q.ownerOnly) where.push('is_owner = 1');
    if (q.before !== undefined) {
      const c = parseTxId(q.before);
      if (!c) throw new RangeError(`invalid cursor "${q.before}"`);
      // (block, event_index, leg) < cursor, with a sargable bound on block
      where.push('block <= ? AND (block < ? OR event_index < ? OR (event_index = ? AND leg < ?))');
      params.push(c.block, c.block, c.eventIndex, c.eventIndex, c.leg);
    }
    const limit = clampInt(q.limit, 1, MAX_TX_LIMIT, DEFAULT_TX_LIMIT);
    const sql =
      `SELECT * FROM txs${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''} ` +
      'ORDER BY block DESC, event_index DESC, leg DESC LIMIT ?';
    const rows = this.dynamic(sql).all(...params, limit + 1);
    const txs = rows.slice(0, limit).map(toTx);
    return { txs, next: rows.length > limit ? txs[txs.length - 1].id : null };
  }

  /** Pool-trade statistics per subnet since `sinceTs` (root, neutral rows and fee_sell excluded). */
  txStatsSince(sinceTs: number, netuid?: number): Map<number, TxStats> {
    const rows = netuid === undefined ? this.#s.txStats.all(sinceTs) : this.#s.txStatsNetuid.all(netuid, sinceTs);
    return new Map(rows.map((r) => [num(r.netuid), toStats(r)]));
  }

  /** Pool-trade statistics per subnet over rows of blocks after `block` (the fresh tail of a cached window). */
  txStatsAfterBlock(block: number): Map<number, TxStats> {
    return new Map(this.#s.txStatsAfterBlock.all(block).map((r) => [num(r.netuid), toStats(r)]));
  }

  /** Pool trades made by `address` (as the acting coldkey) since `sinceTs`. */
  addressStats(address: string, sinceTs: number): AddressStats {
    const s = toStats(this.#s.addressStats.get(address, sinceTs) ?? {});
    const asColdkey = numOrNull(this.#s.lastAsColdkey.get(address)?.ts);
    const asDest = numOrNull(this.#s.lastAsDest.get(address)?.ts);
    const lastSeen = asColdkey === null ? asDest : asDest === null ? asColdkey : Math.max(asColdkey, asDest);
    return { buyTao: s.buyTao, sellTao: s.sellTao, buys: s.buys, sells: s.sells, lastSeen };
  }

  /** Activity of the owner coldkey `owner` on subnet `netuid` since `sinceTs`. */
  ownerStats(netuid: number, owner: string, sinceTs: number): OwnerStats {
    const r = this.#s.ownerStats.get(owner, netuid, sinceTs) ?? {};
    return {
      buyTao: num(r.buy_tao),
      sellTao: num(r.sell_tao),
      transfersOut: num(r.transfers_out),
      lastActionAt: numOrNull(r.last_ts),
    };
  }

  /** Oldest row and row count (COUNT(*) walks an index: cache the result in hot paths). */
  txCoverage(): TxCoverage {
    const oldest = this.#s.oldestTx.get();
    return { oldestBlock: numOrNull(oldest?.block), oldestTs: numOrNull(oldest?.ts), count: num(this.#s.countTxs.get()?.n) };
  }

  /** Highest block with stored rows (null when empty). Rows are committed in block order. */
  maxTxBlock(): number | null {
    return numOrNull(this.#s.maxTxBlock.get()?.block);
  }

  /** Deletes rows older than `beforeTs`; returns the number removed. */
  pruneTxs(beforeTs: number): number {
    return this.transaction(() => Number(this.#s.pruneTxs.run(beforeTs).changes));
  }

  // -------------------------------------------------------------------------
  // Candles
  // -------------------------------------------------------------------------

  /** Inserts or fully replaces rows (keyed by netuid and t). */
  upsertCandles(rows: readonly CandleRow[]): void {
    if (rows.length === 0) return;
    this.transaction(() => {
      for (const c of rows) this.#s.upsertCandle.run(...candleValues(c));
    });
  }

  /** Inserts rows whose bucket does not exist yet; existing rows are left alone. Returns the number inserted. */
  insertMissingCandles(rows: readonly CandleRow[]): number {
    let inserted = 0;
    this.transaction(() => {
      for (const c of rows) inserted += Number(this.#s.insertCandle.run(...candleValues(c)).changes);
    });
    return inserted;
  }

  /** Latest priced row per subnet with `notBefore <= t <= ts`. */
  candlesAtOrBefore(ts: number, notBefore = 0): Map<number, CandleRow> {
    return new Map(this.#s.candlesAtOrBefore.all(ts, notBefore).map((r) => [num(r.netuid), toCandle(r)]));
  }

  /** Rows of one subnet with `from <= t <= to`, oldest first. */
  candleRange(netuid: number, from: number, to: number): CandleRow[] {
    return this.#s.candleRange.all(netuid, from, to).map(toCandle);
  }

  /** Highest high and lowest low per subnet over buckets starting at or after `ts`. */
  highLowSince(ts: number): Map<number, { high: number; low: number }> {
    return new Map(this.#s.highLowSince.all(ts).map((r) => [num(r.netuid), { high: num(r.h), low: num(r.l) }]));
  }

  /** Last close of every `stepMs` interval (default hourly) per subnet since `ts`, oldest first. */
  closesSince(ts: number, stepMs = 3_600_000): Map<number, Array<{ t: number; c: number }>> {
    const out = new Map<number, Array<{ t: number; c: number }>>();
    for (const r of this.#s.closesSince.all(ts, stepMs)) {
      const netuid = num(r.netuid);
      let list = out.get(netuid);
      if (!list) out.set(netuid, (list = []));
      list.push({ t: num(r.max_t), c: num(r.c) });
    }
    return out;
  }

  /** Bucket times since `ts` that hold at least one row (every stored row carries a price). */
  bucketsSince(ts: number): Set<number> {
    return new Set(this.#s.bucketsSince.all(ts).map((r) => num(r.t)));
  }

  candleCoverage(): CandleCoverage {
    const r = this.#s.candleCoverage.get() ?? {};
    return { oldestT: numOrNull(r.oldest), newestT: numOrNull(r.newest), rows: num(r.n), buckets: num(r.buckets) };
  }

  /** Pool-trade counters per subnet and 5-minute bucket, from the transaction index, for `from <= ts < to`. */
  tradeCountersByBucket(from: number, to: number): BucketCounters[] {
    return this.#s.bucketCounters.all(from, to).map((r) => ({
      netuid: num(r.netuid),
      t: num(r.t),
      buyTao: num(r.buy_tao),
      sellTao: num(r.sell_tao),
      buys: num(r.buys),
      sells: num(r.sells),
    }));
  }

  /** Recomputes the buy/sell counters of existing candles from the index for trades in `from <= ts < to`. */
  refreshCandleCounters(from: number, to: number): number {
    return this.transaction(() => Number(this.#s.refreshCounters.run(from, to).changes));
  }

  pruneCandles(beforeTs: number): number {
    return this.transaction(() => Number(this.#s.pruneCandles.run(beforeTs).changes));
  }

  // -------------------------------------------------------------------------
  // Settings (JSON values)
  // -------------------------------------------------------------------------

  /** Parsed JSON value of `key`; null when missing or unreadable. */
  getSetting(key: string): unknown {
    const raw = strOrNull(this.#s.getSetting.get(key)?.value);
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as unknown;
    } catch (e) {
      log.warn(`setting "${key}" is not valid JSON, ignoring it: ${errMsg(e)}`);
      return null;
    }
  }

  /** Stores `value` as JSON. */
  setSetting(key: string, value: unknown): void {
    const json = JSON.stringify(value);
    if (json === undefined) throw new TypeError(`setting "${key}" is not JSON-serializable`);
    this.#s.setSetting.run(key, json);
  }

  // -------------------------------------------------------------------------
  // Alerts
  // -------------------------------------------------------------------------

  insertAlert(a: NewAlert): AlertRecord {
    const r = this.#s.insertAlert.run(a.ts, a.block, a.kind, a.severity, a.netuid, a.address, a.title, a.body, a.txId);
    return {
      id: Number(r.lastInsertRowid),
      ts: a.ts,
      block: a.block,
      kind: a.kind,
      severity: a.severity,
      netuid: a.netuid,
      address: a.address,
      title: a.title,
      body: a.body,
      txId: a.txId,
      read: false,
    };
  }

  /** Newest first; `beforeId` pages to older alerts. */
  listAlerts(limit = 100, beforeId?: number): AlertRecord[] {
    const n = clampInt(limit, 1, MAX_ALERT_LIMIT, 100);
    const rows = beforeId === undefined ? this.#s.listAlerts.all(n) : this.#s.listAlertsBefore.all(beforeId, n);
    return rows.map(toAlert);
  }

  /** Marks alerts read; returns how many changed. */
  markAlertsRead(ids: readonly number[] | 'all'): number {
    return this.transaction(() => {
      if (ids === 'all') return Number(this.#s.markAllRead.run().changes);
      let changed = 0;
      for (const id of new Set(ids)) changed += Number(this.#s.markRead.run(id).changes);
      return changed;
    });
  }

  unreadCount(): number {
    return num(this.#s.unreadCount.get()?.n);
  }

  clearAlerts(): void {
    this.#s.clearAlerts.run();
  }

  // -------------------------------------------------------------------------

  /** Prepared statement for SQL built from a fixed set of fragments (cached by text). */
  private dynamic(sql: string): StatementSync {
    let stmt = this.#dynamic.get(sql);
    if (!stmt) {
      stmt = this.#db.prepare(sql);
      this.#dynamic.set(sql, stmt);
    }
    return stmt;
  }
}
