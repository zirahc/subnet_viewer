/**
 * Who holds each subnet's alpha (C_accounts.md §5): a coldkey's stake on a subnet,
 * summed over every hotkey it stakes to. The chain keys stake by (hotkey, coldkey,
 * netuid), with the netuid last, so a subnet cannot be read by prefix. Instead, at
 * one finalized block:
 *
 * 1. `DelegateInfoRuntimeApi_get_delegates`: every delegate hotkey with its
 *    nominators' stake per subnet (exact; ~283k positions, 5.6 MB). The bytes are
 *    decoded here by hand: polkadot.js's decoder needs ~230 MB of heap for this
 *    answer, too much for a 512 MB instance, while this pass needs ~70 MB.
 * 2. `TotalHotkeyAlpha` (all ~46k rows): stake on hotkeys that are not delegates,
 *    mostly miners staking to themselves, credited to the hotkey's owner coldkey.
 *
 * Together they cover at least 99.999% of every subnet's staked alpha (measured
 * December 2026), in about 35 s. Names come from IdentitiesV2 (all entries, ~1k).
 */
import type { ApiPromise } from '@polkadot/api';
import type { Bytes, Option, Struct, u16, u64 } from '@polkadot/types';
import type { AccountId32 } from '@polkadot/types/interfaces';
import { encodeAddress } from '@polkadot/util-crypto';
import { createLogger, errMsg } from '../log.js';
import { bytesToStr, cleanChainText, isModl, rao } from './codec.js';

const log = createLogger('holders');

/** Holders kept per subnet (the largest). */
export const HOLDERS_KEPT = 1_000;
const PAGE = 1_000;
const OWNER_BATCH = 1_000;
const ATTEMPTS = 2;
const SS58_PREFIX = 42;
const NAME_CHARS = 64;

interface IdentityName extends Struct {
  readonly name: Bytes;
}

/** Protocol accounts worth naming (C_accounts.md §5.2); any other "modl" account is a generic protocol account. */
export const PROTOCOL_ACCOUNTS: Readonly<Record<string, string>> = Object.freeze({
  '5EYCAe5fvqwE4eNE7ddxEfasPGZe11e6SWKvos7FUXP2LUrp': 'Burn',
  '5EYCAe5fvncY7H37SodPa4mjJ8mZwrx1SNofxQCeQ5bedKAw': 'Lending',
  '5EYCAe5fvncY7Q8kfKUv3CcjBX3GjPFR5qKrdG53mYvQGX8d': 'Limit orders',
  '5EYCAe5fvncWtwXjyNAdoCJk9VrtAEBeZMhqDYjehWX97cWb': 'Crowdloan',
  '5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F': 'Subtensor',
});

/** Label of a protocol (pallet) account, null for anyone else. */
export function protocolLabel(coldkey: string): string | null {
  return PROTOCOL_ACCOUNTS[coldkey] ?? (isModl(coldkey) ? 'Protocol account' : null);
}

export interface HolderRow {
  coldkey: string;
  /** Alpha (TAO on root). */
  alpha: number;
}

export interface SubnetHolders {
  netuid: number;
  /** Coldkeys with stake on the subnet. */
  count: number;
  /** Their stake, alpha (TAO on root). */
  total: number;
  /** The largest HOLDERS_KEPT, largest first. */
  top: HolderRow[];
}

export interface HolderScan {
  block: number;
  /** Block timestamp, ms. */
  ts: number;
  /** (subnet, coldkey) positions counted. */
  positions: number;
  subnets: Map<number, SubnetHolders>;
  /** Identity names of the coldkeys listed in any `top`. */
  names: Map<string, string>;
}

// ---------------------------------------------------------------------------
// SCALE (pure)
// ---------------------------------------------------------------------------

/** A SCALE compact integer at `o`: [value, offset after it]. Throws past the end. */
export function readCompact(u8: Uint8Array, o: number): [bigint, number] {
  if (o >= u8.length) throw new RangeError('compact past the end of the input');
  const b = u8[o]!;
  const mode = b & 3;
  if (mode === 0) return [BigInt(b >> 2), o + 1];
  if (mode === 1) {
    if (o + 2 > u8.length) throw new RangeError('compact past the end of the input');
    return [BigInt((b | (u8[o + 1]! << 8)) >>> 2), o + 2];
  }
  if (mode === 2) {
    if (o + 4 > u8.length) throw new RangeError('compact past the end of the input');
    return [BigInt((b | (u8[o + 1]! << 8) | (u8[o + 2]! << 16) | (u8[o + 3]! << 24)) >>> 2), o + 4];
  }
  const len = (b >> 2) + 4;
  if (o + 1 + len > u8.length) throw new RangeError('compact past the end of the input');
  let v = 0n;
  for (let i = len; i >= 1; i--) v = (v << 8n) | BigInt(u8[o + i]!);
  return [v, o + 1 + len];
}

/**
 * Walks the SCALE bytes of `Vec<DelegateInfo>`:
 * `{ delegateSs58: AccountId32, take: Compact<PerU16>, nominators: Vec<(AccountId32,
 * Vec<(Compact<u16>, Compact<u64>)>)>, ownerSs58: AccountId32, registrations:
 * Vec<Compact<u16>>, validatorPermits: Vec<Compact<u16>>, returnPer1000: Compact<u64>,
 * totalDailyReturn: Compact<u64> }`. Calls `onStake(netuid, coldkey, rao)` for every
 * nominator position and returns the delegate hotkeys. Throws when the bytes do not
 * end exactly where the layout does (the runtime changed it).
 */
export function decodeDelegates(
  u8: Uint8Array,
  account: (bytes: Uint8Array) => string,
  onStake: (netuid: number, coldkey: string, amount: bigint) => void,
): string[] {
  let o = 0;
  const compact = (): bigint => {
    const [v, next] = readCompact(u8, o);
    o = next;
    return v;
  };
  const count = (): number => {
    const n = compact();
    if (n > BigInt(u8.length)) throw new RangeError('impossible length');
    return Number(n);
  };
  const id = (): string => {
    if (o + 32 > u8.length) throw new RangeError('account past the end of the input');
    const s = account(u8.subarray(o, o + 32));
    o += 32;
    return s;
  };
  const delegates: string[] = [];
  const n = count();
  for (let i = 0; i < n; i++) {
    delegates.push(id());
    compact(); // take
    const nominators = count();
    for (let j = 0; j < nominators; j++) {
      const coldkey = id();
      const positions = count();
      for (let k = 0; k < positions; k++) {
        const netuid = Number(compact());
        const amount = compact();
        if (amount > 0n) onStake(netuid, coldkey, amount);
      }
    }
    id(); // owner
    for (let k = count(); k > 0; k--) compact(); // registrations
    for (let k = count(); k > 0; k--) compact(); // validator permits
    compact(); // return per 1000
    compact(); // total daily return
  }
  if (o !== u8.length) throw new Error(`unexpected DelegateInfo layout: ${u8.length - o} bytes left over`);
  return delegates;
}

/** SS58 (prefix 42) of raw 32-byte accounts, each distinct account encoded once. */
export function accountCache(): (bytes: Uint8Array) => string {
  const cache = new Map<string, string>();
  return (bytes) => {
    const key = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
    let s = cache.get(key);
    if (s === undefined) {
      s = encodeAddress(bytes, SS58_PREFIX);
      cache.set(key, s);
    }
    return s;
  };
}

// ---------------------------------------------------------------------------
// Ledger (pure)
// ---------------------------------------------------------------------------

/** Stake per (subnet, coldkey), in rao. */
export class HolderLedger {
  readonly #subnets = new Map<number, Map<string, bigint>>();
  #positions = 0;

  add(netuid: number, coldkey: string, amount: bigint): void {
    if (amount <= 0n) return;
    let m = this.#subnets.get(netuid);
    if (!m) this.#subnets.set(netuid, (m = new Map()));
    const prev = m.get(coldkey);
    if (prev === undefined) this.#positions++;
    m.set(coldkey, (prev ?? 0n) + amount);
  }

  get positions(): number {
    return this.#positions;
  }

  /** Per subnet: holder count, total and the largest `keep` holders (ties by coldkey). */
  summarize(keep = HOLDERS_KEPT): Map<number, SubnetHolders> {
    const out = new Map<number, SubnetHolders>();
    for (const [netuid, m] of this.#subnets) {
      let total = 0n;
      for (const v of m.values()) total += v;
      const top = [...m]
        .sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .slice(0, keep)
        .map(([coldkey, v]) => ({ coldkey, alpha: rao(v) }));
      out.set(netuid, { netuid, count: m.size, total: rao(total), top });
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Chain
// ---------------------------------------------------------------------------

async function retry<T>(what: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= ATTEMPTS) throw e;
      log.debug(`${what} failed, retrying: ${errMsg(e)}`);
    }
  }
}

/**
 * Owner coldkeys of hotkeys, kept between scans. Owners change only with a coldkey
 * swap, so the service clears it once a day.
 */
export type OwnerCache = Map<string, string>;

/** Scans every subnet's holders at the finalized head. Throws when a read fails after a retry. */
export async function scanHolders(api: ApiPromise, owners: OwnerCache = new Map()): Promise<HolderScan> {
  const hash = await api.rpc.chain.getFinalizedHead();
  const [header, at] = await Promise.all([api.rpc.chain.getHeader(hash), api.at(hash)]);
  const S = at.query.subtensorModule;
  const ledger = new HolderLedger();

  // 1. delegates and their nominators, decoded from the raw answer
  const raw = await retry('delegates', () => api.rpc.state.call('DelegateInfoRuntimeApi_get_delegates', '0x', hash));
  const delegates = new Set(decodeDelegates(raw.toU8a(true), accountCache(), (n, ck, a) => ledger.add(n, ck, a)));

  // 2. stake on every other hotkey, credited to its owner
  const loose: Array<[string, number, bigint]> = [];
  let startKey: string | undefined;
  for (;;) {
    const page = await retry('hotkey stake', () => S.totalHotkeyAlpha.entriesPaged<u64, [AccountId32, u16]>({ args: [], pageSize: PAGE, startKey }));
    for (const [k, v] of page) {
      const hotkey = k.args[0].toString();
      const amount = v.toBigInt();
      if (amount > 0n && !delegates.has(hotkey)) loose.push([hotkey, k.args[1].toNumber(), amount]);
    }
    if (page.length < PAGE) break;
    startKey = page[page.length - 1]![0].toHex();
  }
  const unknown = [...new Set(loose.map(([hk]) => hk))].filter((hk) => !owners.has(hk));
  for (let i = 0; i < unknown.length; i += OWNER_BATCH) {
    const batch = unknown.slice(i, i + OWNER_BATCH);
    const values = await retry('hotkey owners', () => S.owner.multi<AccountId32>(batch));
    batch.forEach((hk, j) => owners.set(hk, values[j]!.toString()));
  }
  for (const [hk, netuid, amount] of loose) {
    const owner = owners.get(hk);
    if (owner) ledger.add(netuid, owner, amount);
  }

  const subnets = ledger.summarize();
  const listed = new Set<string>();
  for (const s of subnets.values()) for (const h of s.top) listed.add(h.coldkey);
  const names = new Map<string, string>();
  const identities = S.identitiesV2;
  if (identities) {
    const entries = await retry('identities', () => identities.entries<Option<IdentityName>, [AccountId32]>());
    for (const [k, v] of entries) {
      const coldkey = k.args[0].toString();
      if (!listed.has(coldkey) || !v.isSome) continue;
      const name = cleanChainText(bytesToStr(v.unwrap().name), NAME_CHARS);
      if (name) names.set(coldkey, name);
    }
  }
  const now = await at.query.timestamp.now<u64>();
  return { block: header.number.toNumber(), ts: Number(now.toBigInt()), positions: ledger.positions, subnets, names };
}
