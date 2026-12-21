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
  /** First block of that contiguous range (the history fill extends it downward). */
  indexFromBlock: 'indexFromBlock',
  /** JSON number[]: most recent blocks the indexer gave up on. */
  skippedBlocks: 'skippedBlocks',
  skippedCount: 'skippedCount',
  /** JSON { from, to, at }: the last range left unindexed after downtime longer than the backfill. */
  lastGap: 'lastGap',
  /** JSON IndexGap[]: block ranges missing from the index, retried in the background (services/indexGaps.ts). */
  indexGaps: 'indexGaps',
  /**
   * ms, hour boundary: candles before it are compacted to one row per subnet and hour
   * (services/compaction.ts); rows written behind it move it back.
   */
  candlesCompactedTo: 'candlesCompactedTo',
  /** ms: the latest successful validator scan (services/validators.ts). */
  validatorsScannedAt: 'validatorsScannedAt',
  /** Block of that scan. */
  validatorsBlock: 'validatorsBlock',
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
 * transaction index (`refreshCandleCounters`). Rows older than about 8 days are
 * compacted: one row per subnet and hour, at the time of the hour's last bucket
 * (services/compaction.ts).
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

/** An account row (users table). `usernameKey` is the lowercased username (unique). */
export interface UserRow {
  id: number;
  username: string;
  usernameKey: string;
  /** `scrypt$N$r$p$salt$hash` (see services/users.ts). */
  passHash: string;
  createdAt: number;
  lastLoginAt: number | null;
  telegramChatId: string | null;
  discordWebhook: string | null;
}

export type NewUser = Pick<UserRow, 'username' | 'usernameKey' | 'passHash' | 'createdAt'>;

/** A sign-in session; only the SHA-256 of the cookie token is stored. */
export interface SessionRow {
  tokenHash: string;
  userId: number;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
}

/** A stored user config: the parsed JSON (null when unreadable), validated by ConfigStore. */
export interface StoredUserConfig {
  userId: number;
  config: unknown;
  updatedAt: number;
}

/** A validator hotkey seen with a permit by a scan (services/validators.ts). */
export interface StoredValidator {
  hotkey: string;
  coldkey: string;
  /** First scan that saw it (ms). */
  firstSeen: number;
  /**
   * It was already a validator when tracking (re)started (the first scan, or the first
   * after a long pause), so firstSeen only bounds when it became one.
   */
  baseline: boolean;
  /** Latest scan that saw it (ms) and its block. */
  lastSeen: number;
  lastBlock: number;
  /** What that scan read (JSON). */
  data: unknown;
}

export interface ValidatorSighting {
  hotkey: string;
  coldkey: string;
  /** JSON-serializable scan data. */
  data: unknown;
}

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

/**
 * SQL of a transaction page (Db.queryTxs): the filters of `q`, newest first, one row
 * more than `limit` (the last parameter) to tell whether a next page exists. The
 * ownerOnly filter is written as `is_owner = 1` so the partial owner index applies.
 * Throws a RangeError for a malformed cursor.
 */
export function txQuerySql(q: TxQuery): { sql: string; params: SQLInputValue[]; limit: number } {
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
  const minTao = q.minTao !== undefined && Number.isFinite(q.minTao) ? q.minTao : undefined;
  const minPoolPct = q.minPoolPct !== undefined && Number.isFinite(q.minPoolPct) ? q.minPoolPct : undefined;
  if (minTao !== undefined && minPoolPct !== undefined) {
    // a large trade by size or by share of its pool (the whale rule)
    where.push('(tao >= ? OR pool_pct >= ?)');
    params.push(minTao, minPoolPct);
  } else if (minTao !== undefined) {
    where.push('tao >= ?');
    params.push(minTao);
  } else if (minPoolPct !== undefined) {
    where.push('pool_pct >= ?');
    params.push(minPoolPct);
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
  return { sql, params: [...params, limit + 1], limit };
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

function toCounters(netuid: number, r: Row): BucketCounters {
  return { netuid, t: num(r.t), buyTao: num(r.buy_tao), sellTao: num(r.sell_tao), buys: num(r.buys), sells: num(r.sells) };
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

function toUser(r: Row): UserRow {
  return {
    id: num(r.id),
    username: String(r.username),
    usernameKey: String(r.username_key),
    passHash: String(r.pass_hash),
    createdAt: num(r.created_at),
    lastLoginAt: numOrNull(r.last_login_at),
    telegramChatId: strOrNull(r.telegram_chat_id),
    discordWebhook: strOrNull(r.discord_webhook),
  };
}

function toSession(r: Row): SessionRow {
  return {
    tokenHash: String(r.token_hash),
    userId: num(r.user_id),
    createdAt: num(r.created_at),
    expiresAt: num(r.expires_at),
    lastSeenAt: num(r.last_seen_at),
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

/**
 * Accounts. Alerts become per user; the alerts recorded before accounts existed
 * belong to no one (nobody could see them any more), so they are deleted.
 * The legacy single-user config stays in settings ('config') but is no longer read.
 */
const SCHEMA_V2 = `
CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, username_key TEXT NOT NULL UNIQUE,
  pass_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_login_at INTEGER,
  telegram_chat_id TEXT, discord_webhook TEXT
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id, created_at);
CREATE INDEX sessions_expires ON sessions (expires_at);

CREATE TABLE user_configs (
  user_id INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  config TEXT NOT NULL, updated_at INTEGER NOT NULL
);

DELETE FROM alerts;
ALTER TABLE alerts ADD COLUMN user_id INTEGER REFERENCES users (id) ON DELETE CASCADE;
CREATE INDEX alerts_user_id ON alerts (user_id, id DESC);
CREATE INDEX alerts_ts ON alerts (ts);
`;

/**
 * Owner feed: the ownerOnly transaction queries (dashboard owner activity, the feed's
 * owner scope) walk this partial index newest first instead of the whole table.
 */
const SCHEMA_V3 = `
CREATE INDEX IF NOT EXISTS txs_owner_block ON txs (block DESC, event_index DESC, leg DESC) WHERE is_owner = 1;
`;

/** Validator registry: every hotkey a scan saw with a validator permit, with when it was first and last seen. */
const SCHEMA_V4 = `
CREATE TABLE validators (
  hotkey TEXT PRIMARY KEY, coldkey TEXT NOT NULL, first_seen INTEGER NOT NULL, baseline INTEGER NOT NULL,
  last_seen INTEGER NOT NULL, last_block INTEGER NOT NULL, data TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX validators_last_seen ON validators (last_seen);
`;

/** Migration i brings the schema from version i to i + 1. Append only. */
const MIGRATIONS: ReadonlyArray<(db: DatabaseSync) => void> = [
  (db) => db.exec(SCHEMA_V1),
  (db) => db.exec(SCHEMA_V2),
  (db) => db.exec(SCHEMA_V3),
  (db) => db.exec(SCHEMA_V4),
];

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

const COUNTER_SUMS = `
    COALESCE(SUM(CASE WHEN side = 'buy' THEN tao END), 0) AS buy_tao,
    COALESCE(SUM(CASE WHEN side = 'sell' THEN tao END), 0) AS sell_tao,
    COUNT(CASE WHEN side = 'buy' THEN 1 END) AS buys,
    COUNT(CASE WHEN side = 'sell' THEN 1 END) AS sells`;

/** Bucket lengths are written into the SQL: node:sqlite binds every number as REAL, and ts / step must divide integers. */
function bucketStep(stepMs: number): number {
  if (!Number.isSafeInteger(stepMs) || stepMs <= 0) throw new RangeError(`invalid bucket length ${stepMs}`);
  return stepMs;
}

/** Pool-trade counters per subnet and `step` bucket for ts in [?, ?), through the time index. */
const bucketCountersSql = (step: number): string => `
  SELECT netuid, (ts / ${step}) * ${step} AS t, ${COUNTER_SUMS}
  FROM txs INDEXED BY txs_ts WHERE ts >= ? AND ts < ? AND ${POOL_TRADE_SQL}
  GROUP BY netuid, (ts / ${step})`;

const BUCKET_COUNTERS_SQL = bucketCountersSql(CANDLE_MS);

/**
 * Pool-trade counters of one subnet (?) per `step` bucket for ts in [?, ?) (the range
 * bound twice more). Only the subnet's rows of the range are read: the (netuid, block)
 * index is range-scanned between the blocks the time index finds at both ends (block
 * times grow with the block number; the ts filter stays authoritative).
 */
const subnetCountersSql = (step: number): string => `
  SELECT (ts / ${step}) * ${step} AS t, ${COUNTER_SUMS}
  FROM txs INDEXED BY txs_netuid_block
  WHERE netuid = ?
    AND block >= (SELECT block FROM txs INDEXED BY txs_ts WHERE ts >= ? ORDER BY ts LIMIT 1)
    AND block <= (SELECT block FROM txs INDEXED BY txs_ts WHERE ts < ? ORDER BY ts DESC LIMIT 1)
    AND ts >= ? AND ts < ? AND ${POOL_TRADE_SQL}
  GROUP BY ts / ${step} ORDER BY t`;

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
    newestTx: p('SELECT block, ts FROM txs ORDER BY block DESC LIMIT 1'),
    maxTxBlock: p('SELECT MAX(block) AS block FROM txs'),
    firstTxBlockSince: p('SELECT MIN(block) AS block FROM txs WHERE ts >= ?'),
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
    firstCandleAt: p('SELECT MIN(t) AS t FROM candles INDEXED BY candles_t WHERE t >= ?'),
    candlesBetween: p(`${CANDLE_NETUIDS}
      SELECT ${CANDLE_COLUMNS} FROM n JOIN candles ON candles.netuid = n.id AND candles.t >= ? AND candles.t < ?
      ORDER BY candles.netuid, candles.t`),
    deleteCandles: p('DELETE FROM candles WHERE netuid = ? AND t >= ? AND t < ?'),
    bucketCounters: p(BUCKET_COUNTERS_SQL),
    refreshCounters: p(`
      UPDATE candles SET buy_tao = agg.buy_tao, sell_tao = agg.sell_tao, buys = agg.buys, sells = agg.sells
      FROM (${BUCKET_COUNTERS_SQL}) AS agg
      WHERE candles.netuid = agg.netuid AND candles.t = agg.t`),
    pruneCandles: p('DELETE FROM candles WHERE t < ?'),
    getSetting: p('SELECT value FROM settings WHERE key = ?'),
    setSetting: p('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)'),
    insertAlert: p(
      'INSERT INTO alerts (user_id, ts, block, kind, severity, netuid, address, title, body, tx_id, read) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
    ),
    listAlerts: p('SELECT * FROM alerts WHERE user_id = ? ORDER BY id DESC LIMIT ?'),
    listAlertsBefore: p('SELECT * FROM alerts WHERE user_id = ? AND id < ? ORDER BY id DESC LIMIT ?'),
    markRead: p('UPDATE alerts SET read = 1 WHERE id = ? AND user_id = ? AND read = 0'),
    markAllRead: p('UPDATE alerts SET read = 1 WHERE user_id = ? AND read = 0'),
    unreadCount: p('SELECT COUNT(*) AS n FROM alerts WHERE user_id = ? AND read = 0'),
    clearAlerts: p('DELETE FROM alerts WHERE user_id = ?'),
    pruneAlertsBefore: p('DELETE FROM alerts WHERE ts < ?'),
    recentTxAlerts: p('SELECT user_id, tx_id, kind FROM alerts WHERE ts > ? AND tx_id IS NOT NULL AND user_id IS NOT NULL'),
    alertCountsOver: p('SELECT user_id, COUNT(*) AS n FROM alerts GROUP BY user_id HAVING COUNT(*) > ?'),
    // everything older than the user's newest `keep` alerts (the OFFSET row is the newest one to drop)
    trimUserAlerts: p('DELETE FROM alerts WHERE user_id = ? AND id <= (SELECT id FROM alerts WHERE user_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)'),
    deleteUserAlerts: p('DELETE FROM alerts WHERE user_id = ?'),

    insertUser: p('INSERT INTO users (username, username_key, pass_hash, created_at) VALUES (?, ?, ?, ?)'),
    userById: p('SELECT * FROM users WHERE id = ?'),
    userByKey: p('SELECT * FROM users WHERE username_key = ?'),
    countUsers: p('SELECT COUNT(*) AS n FROM users'),
    setPassHash: p('UPDATE users SET pass_hash = ? WHERE id = ?'),
    setLastLogin: p('UPDATE users SET last_login_at = ? WHERE id = ?'),
    setTelegramChat: p('UPDATE users SET telegram_chat_id = ? WHERE id = ?'),
    setDiscordWebhook: p('UPDATE users SET discord_webhook = ? WHERE id = ?'),
    deleteUser: p('DELETE FROM users WHERE id = ?'),

    insertSession: p('INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)'),
    getSession: p('SELECT * FROM sessions WHERE token_hash = ?'),
    touchSession: p('UPDATE sessions SET expires_at = ?, last_seen_at = ? WHERE token_hash = ?'),
    deleteSession: p('DELETE FROM sessions WHERE token_hash = ?'),
    deleteUserSessions: p('DELETE FROM sessions WHERE user_id = ? RETURNING token_hash'),
    deleteOtherSessions: p('DELETE FROM sessions WHERE user_id = ? AND token_hash != ? RETURNING token_hash'),
    trimSessions: p(`
      DELETE FROM sessions WHERE user_id = ? AND token_hash NOT IN (
        SELECT token_hash FROM sessions WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)
      RETURNING token_hash`),
    pruneSessions: p('DELETE FROM sessions WHERE expires_at <= ? RETURNING token_hash'),

    listUserConfigs: p('SELECT user_id, config, updated_at FROM user_configs ORDER BY user_id'),
    setUserConfig: p('INSERT OR REPLACE INTO user_configs (user_id, config, updated_at) VALUES (?, ?, ?)'),
    deleteUserConfig: p('DELETE FROM user_configs WHERE user_id = ?'),

    // first_seen and baseline are set once, when the hotkey first appears
    upsertValidator: p(`
      INSERT INTO validators (hotkey, coldkey, first_seen, baseline, last_seen, last_block, data) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (hotkey) DO UPDATE SET
        coldkey = excluded.coldkey, last_seen = excluded.last_seen, last_block = excluded.last_block, data = excluded.data`),
    validatorsSince: p('SELECT * FROM validators WHERE last_seen >= ? ORDER BY hotkey'),
    pruneValidators: p('DELETE FROM validators WHERE last_seen < ?'),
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
    const { sql, params, limit } = txQuerySql(q);
    const rows = this.dynamic(sql).all(...params);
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

  /** Time of the newest stored row (null when empty). */
  newestTxTs(): number | null {
    return numOrNull(this.#s.newestTx.get()?.ts);
  }

  /** Highest block with stored rows (null when empty). Rows are committed in block order. */
  maxTxBlock(): number | null {
    return numOrNull(this.#s.maxTxBlock.get()?.block);
  }

  /** Lowest block with a row at or after `ts` (null when none). */
  firstTxBlockSince(ts: number): number | null {
    return numOrNull(this.#s.firstTxBlockSince.get(ts)?.block);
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

  /**
   * Pool-trade counters per subnet and `stepMs` bucket (default 5 minutes), from the
   * transaction index, for `from <= ts < to`.
   */
  tradeCountersByBucket(from: number, to: number, stepMs = CANDLE_MS): BucketCounters[] {
    const stmt = stepMs === CANDLE_MS ? this.#s.bucketCounters : this.dynamic(bucketCountersSql(bucketStep(stepMs)));
    return stmt.all(from, to).map((r) => toCounters(num(r.netuid), r));
  }

  /**
   * Pool-trade counters of one subnet per `stepMs` bucket for `from <= ts < to`, oldest
   * first (buckets without trades are absent). Reads only that subnet's rows of the range.
   */
  tradeCounters(netuid: number, from: number, to: number, stepMs: number): BucketCounters[] {
    const rows = this.dynamic(subnetCountersSql(bucketStep(stepMs))).all(netuid, from, to, from, to);
    return rows.map((r) => toCounters(netuid, r));
  }

  /** Recomputes the buy/sell counters of existing candles from the index for trades in `from <= ts < to`. */
  refreshCandleCounters(from: number, to: number): number {
    return this.transaction(() => Number(this.#s.refreshCounters.run(from, to).changes));
  }

  pruneCandles(beforeTs: number): number {
    return this.transaction(() => Number(this.#s.pruneCandles.run(beforeTs).changes));
  }

  /** Earliest bucket time at or after `ts` that holds a row (null when none). */
  firstCandleAt(ts: number): number | null {
    return numOrNull(this.#s.firstCandleAt.get(ts)?.t);
  }

  /** Rows of every subnet with `from <= t < to`, by netuid, then oldest first. */
  candlesBetween(from: number, to: number): CandleRow[] {
    return this.#s.candlesBetween.all(from, to).map(toCandle);
  }

  /** Deletes the rows of one subnet with `from <= t < to`; returns how many. */
  deleteCandles(netuid: number, from: number, to: number): number {
    return Number(this.#s.deleteCandles.run(netuid, from, to).changes);
  }

  // -------------------------------------------------------------------------
  // Settings (JSON values: alert engine state; 'config' is the unused single-user config)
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
  // Alerts (every alert belongs to one user)
  // -------------------------------------------------------------------------

  insertAlert(userId: number, a: NewAlert): AlertRecord {
    const r = this.#s.insertAlert.run(userId, a.ts, a.block, a.kind, a.severity, a.netuid, a.address, a.title, a.body, a.txId);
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

  /** The user's alerts, newest first; `beforeId` pages to older ones. */
  listAlerts(userId: number, limit = 100, beforeId?: number): AlertRecord[] {
    const n = clampInt(limit, 1, MAX_ALERT_LIMIT, 100);
    const rows = beforeId === undefined ? this.#s.listAlerts.all(userId, n) : this.#s.listAlertsBefore.all(userId, beforeId, n);
    return rows.map(toAlert);
  }

  /** Marks the user's alerts read (ids of other users are ignored); returns how many changed. */
  markAlertsRead(userId: number, ids: readonly number[] | 'all'): number {
    return this.transaction(() => {
      if (ids === 'all') return Number(this.#s.markAllRead.run(userId).changes);
      let changed = 0;
      for (const id of new Set(ids)) changed += Number(this.#s.markRead.run(id, userId).changes);
      return changed;
    });
  }

  unreadCount(userId: number): number {
    return num(this.#s.unreadCount.get(userId)?.n);
  }

  clearAlerts(userId: number): void {
    this.#s.clearAlerts.run(userId);
  }

  /** User, transaction id and kind of every transaction alert stored with a time after `sinceTs`. */
  recentTxAlerts(sinceTs: number): Array<{ userId: number; txId: string; kind: AlertKind }> {
    return this.#s.recentTxAlerts.all(sinceTs).map((r) => ({ userId: num(r.user_id), txId: String(r.tx_id), kind: String(r.kind) as AlertKind }));
  }

  /** Retention: deletes alerts older than `beforeTs`, then all but the newest `maxPerUser` of each user. Returns the number removed. */
  pruneAlerts(beforeTs: number, maxPerUser: number): number {
    return this.transaction(() => {
      let removed = Number(this.#s.pruneAlertsBefore.run(beforeTs).changes);
      for (const r of this.#s.alertCountsOver.all(maxPerUser)) {
        const userId = num(r.user_id);
        removed += Number(this.#s.trimUserAlerts.run(userId, userId, maxPerUser).changes);
      }
      return removed;
    });
  }

  // -------------------------------------------------------------------------
  // Users
  // -------------------------------------------------------------------------

  /** Inserts an account and returns its id. Throws on a duplicate username_key (SQLite UNIQUE constraint). */
  insertUser(u: NewUser): number {
    return Number(this.#s.insertUser.run(u.username, u.usernameKey, u.passHash, u.createdAt).lastInsertRowid);
  }

  getUserById(id: number): UserRow | null {
    const r = this.#s.userById.get(id);
    return r ? toUser(r) : null;
  }

  getUserByKey(usernameKey: string): UserRow | null {
    const r = this.#s.userByKey.get(usernameKey);
    return r ? toUser(r) : null;
  }

  countUsers(): number {
    return num(this.#s.countUsers.get()?.n);
  }

  setUserPassHash(id: number, passHash: string): void {
    this.#s.setPassHash.run(passHash, id);
  }

  setUserLastLogin(id: number, ts: number): void {
    this.#s.setLastLogin.run(ts, id);
  }

  setUserTelegramChat(id: number, chatId: string | null): void {
    this.#s.setTelegramChat.run(chatId, id);
  }

  setUserDiscordWebhook(id: number, url: string | null): void {
    this.#s.setDiscordWebhook.run(url, id);
  }

  /** Deletes an account with its alerts, sessions and config; returns the ended session hashes. */
  deleteUser(id: number): string[] {
    return this.transaction(() => {
      this.#s.deleteUserAlerts.run(id);
      const ended = this.#s.deleteUserSessions.all(id).map((r) => String(r.token_hash));
      this.#s.deleteUserConfig.run(id);
      this.#s.deleteUser.run(id);
      return ended;
    });
  }

  // -------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------

  insertSession(s: SessionRow): void {
    this.#s.insertSession.run(s.tokenHash, s.userId, s.createdAt, s.expiresAt, s.lastSeenAt);
  }

  getSession(tokenHash: string): SessionRow | null {
    const r = this.#s.getSession.get(tokenHash);
    return r ? toSession(r) : null;
  }

  touchSession(tokenHash: string, expiresAt: number, lastSeenAt: number): void {
    this.#s.touchSession.run(expiresAt, lastSeenAt, tokenHash);
  }

  /** True when the session existed. */
  deleteSession(tokenHash: string): boolean {
    return Number(this.#s.deleteSession.run(tokenHash).changes) > 0;
  }

  /** Ends every session of the user except `keepTokenHash`; returns the ended hashes. */
  deleteOtherSessions(userId: number, keepTokenHash: string): string[] {
    return this.#s.deleteOtherSessions.all(userId, keepTokenHash).map((r) => String(r.token_hash));
  }

  /** Keeps the user's `keep` newest sessions; returns the hashes of the ones dropped. */
  trimSessions(userId: number, keep: number): string[] {
    return this.#s.trimSessions.all(userId, userId, keep).map((r) => String(r.token_hash));
  }

  /** Deletes sessions that expired at or before `now`; returns their hashes. */
  pruneSessions(now: number): string[] {
    return this.#s.pruneSessions.all(now).map((r) => String(r.token_hash));
  }

  // -------------------------------------------------------------------------
  // User configs (AppConfig JSON per user)
  // -------------------------------------------------------------------------

  /** Every stored config; unreadable JSON is returned as null (ConfigStore falls back to defaults). */
  listUserConfigs(): StoredUserConfig[] {
    return this.#s.listUserConfigs.all().map((r) => {
      const userId = num(r.user_id);
      let config: unknown = null;
      try {
        config = JSON.parse(String(r.config)) as unknown;
      } catch (e) {
        log.warn(`config of user ${userId} is not valid JSON, ignoring it: ${errMsg(e)}`);
      }
      return { userId, config, updatedAt: num(r.updated_at) };
    });
  }

  setUserConfig(userId: number, config: unknown, updatedAt: number): void {
    const json = JSON.stringify(config);
    if (json === undefined) throw new TypeError(`config of user ${userId} is not JSON-serializable`);
    this.#s.setUserConfig.run(userId, json, updatedAt);
  }

  deleteUserConfig(userId: number): void {
    this.#s.deleteUserConfig.run(userId);
  }

  // -------------------------------------------------------------------------
  // Validators
  // -------------------------------------------------------------------------

  /**
   * Records one scan's validators in one transaction: new hotkeys get first_seen = `seenAt`
   * (flagged `baseline` when tracking just (re)started), known ones their new data.
   */
  recordValidators(rows: readonly ValidatorSighting[], seenAt: number, block: number, baseline: boolean): void {
    this.transaction(() => {
      for (const r of rows) {
        this.#s.upsertValidator.run(r.hotkey, r.coldkey, seenAt, baseline ? 1 : 0, seenAt, block, JSON.stringify(r.data));
      }
    });
  }

  /** Validators last seen at or after `ts`, by hotkey. */
  validatorsSeenSince(ts: number): StoredValidator[] {
    const out: StoredValidator[] = [];
    for (const r of this.#s.validatorsSince.all(ts)) {
      const hotkey = String(r.hotkey);
      let data: unknown;
      try {
        data = JSON.parse(String(r.data)) as unknown;
      } catch (e) {
        log.warn(`stored validator ${hotkey} is not valid JSON, skipping it: ${errMsg(e)}`);
        continue;
      }
      out.push({
        hotkey,
        coldkey: String(r.coldkey),
        firstSeen: num(r.first_seen),
        baseline: num(r.baseline) !== 0,
        lastSeen: num(r.last_seen),
        lastBlock: num(r.last_block),
        data,
      });
    }
    return out;
  }

  /** Forgets validators last seen before `beforeTs`; returns how many. */
  pruneValidators(beforeTs: number): number {
    return Number(this.#s.pruneValidators.run(beforeTs).changes);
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
