/**
 * Every validator on the network: the hotkeys holding a validator permit on any
 * subnet, root included, read straight from the chain (Taostats lists only part
 * of them). One selective metagraph per subnet at one finalized block (~3 s at
 * concurrency 4), then the hotkeys' own stake, parent keys, delegate takes and
 * the owner coldkeys' identities. The assembly is pure (unit-tested).
 *
 * The metagraph's stake fields are stake *weight*: a child hotkey inherits stake
 * from its parents, so summing them counts the same TAO many times over. A
 * validator's stake here is its own (TotalHotkeyAlpha); the weight is kept per
 * subnet next to the number of parent hotkeys.
 */
import type { ApiPromise } from '@polkadot/api';
import type { bool, Compact, Option, Struct, u16, u64, Vec } from '@polkadot/types';
import type { AccountId32 } from '@polkadot/types/interfaces';
import type { Codec, ITuple } from '@polkadot/types/types';
import { ROOT_NETUID, type ValidatorSubnet } from '../../shared/types.js';
import { createLogger, errMsg } from '../log.js';
import { fetchIdentities } from './accounts.js';
import { rao } from './codec.js';

const log = createLogger('validators');

/** Selective-metagraph field indexes (C_accounts.md §4.2): hotkeys, coldkeys, validatorPermit, dividends, blockAtRegistration, totalStake. */
const FIELDS = [52, 53, 57, 61, 66, 69];
const CONCURRENCY = 4;
/** Storage keys per multi query. */
const BATCH = 500;
const ATTEMPTS = 2;
const PER_U16 = 65_535;

interface ValidatorMetagraph extends Struct {
  readonly hotkeys: Option<Vec<AccountId32>>;
  readonly coldkeys: Option<Vec<AccountId32>>;
  readonly validatorPermit: Option<Vec<bool>>;
  readonly dividends: Option<Vec<Compact<u16>>>;
  readonly blockAtRegistration: Option<Vec<Compact<u64>>>;
  readonly totalStake: Option<Vec<Compact<u64>>>;
}

/** One UID holding a validator permit. */
export interface PermitRow {
  netuid: number;
  uid: number;
  hotkey: string;
  /** Owner coldkey of the hotkey (the metagraph's coldkeys). */
  coldkey: string;
  /** Alpha staked to the hotkey itself on this subnet (TAO on root). */
  stake: number;
  /** Stake weight from the metagraph, alpha: own and inherited alpha plus TAO-weighted root stake. */
  stakeWeight: number;
  /** Parent hotkeys it inherits stake from on this subnet. */
  parents: number;
  /** PerU16 parts of the subnet's validator dividends. */
  dividends: number;
  registeredBlock: number;
}

/** What one scan learns about a validator hotkey. */
export interface ScannedValidator {
  hotkey: string;
  coldkey: string;
  name: string | null;
  take: number | null;
  rootStakeTao: number;
  stakeTao: number;
  /** Permitted subnets by netuid. */
  subnets: ValidatorSubnet[];
}

export interface ValidatorScan {
  block: number;
  /** Block timestamp, ms. */
  ts: number;
  subnetCount: number;
  /** By stakeTao, largest first. */
  validators: ScannedValidator[];
}

/**
 * Groups permitted UIDs by hotkey: stake = its own root TAO (`rootStake`) + its own
 * alpha on each permitted subnet at `price` (a subnet without a price adds nothing).
 * Sorted by stake, largest first, then hotkey.
 */
export function assembleValidators(
  rows: readonly PermitRow[],
  rootStake: ReadonlyMap<string, number>,
  names: ReadonlyMap<string, string | null>,
  takes: ReadonlyMap<string, number>,
  price: (netuid: number) => number | null,
): ScannedValidator[] {
  const byHotkey = new Map<string, PermitRow[]>();
  for (const r of rows) {
    const list = byHotkey.get(r.hotkey);
    if (list) list.push(r);
    else byHotkey.set(r.hotkey, [r]);
  }
  const out: ScannedValidator[] = [];
  for (const [hotkey, list] of byHotkey) {
    list.sort((a, b) => a.netuid - b.netuid);
    const rootStakeTao = rootStake.get(hotkey) ?? list.find((r) => r.netuid === ROOT_NETUID)?.stake ?? 0;
    let stakeTao = rootStakeTao;
    for (const r of list) {
      if (r.netuid === ROOT_NETUID) continue;
      const p = price(r.netuid);
      if (p !== null && Number.isFinite(p)) stakeTao += r.stake * p;
    }
    const coldkey = list[0]!.coldkey;
    out.push({
      hotkey,
      coldkey,
      name: names.get(coldkey) ?? null,
      take: takes.get(hotkey) ?? null,
      rootStakeTao,
      stakeTao,
      subnets: list.map((r) => ({
        netuid: r.netuid,
        uid: r.uid,
        stake: r.stake,
        stakeWeight: r.stakeWeight,
        parents: r.parents,
        dividends: r.dividends / PER_U16,
        registeredBlock: r.registeredBlock,
      })),
    });
  }
  return out.sort((a, b) => b.stakeTao - a.stakeTao || (a.hotkey < b.hotkey ? -1 : a.hotkey > b.hotkey ? 1 : 0));
}

/** Elements of an Option<Vec<T>> selective-metagraph field (empty when not returned). */
function items<T extends Codec>(opt: Option<Vec<T>>): T[] {
  return opt.isSome ? [...opt.unwrap()] : [];
}

/** The permitted UIDs of one decoded metagraph (own stake and parents are filled in later). */
function permitRows(netuid: number, m: ValidatorMetagraph): PermitRow[] {
  const hotkeys = items(m.hotkeys);
  const coldkeys = items(m.coldkeys);
  const permits = items(m.validatorPermit);
  const dividends = items(m.dividends);
  const registered = items(m.blockAtRegistration);
  const weights = items(m.totalStake);
  const rows: PermitRow[] = [];
  permits.forEach((permit, uid) => {
    const hotkey = hotkeys[uid];
    if (!permit.isTrue || !hotkey) return;
    rows.push({
      netuid,
      uid,
      hotkey: hotkey.toString(),
      coldkey: coldkeys[uid]?.toString() ?? '',
      stake: 0,
      stakeWeight: weights[uid] ? rao(weights[uid].toBigInt()) : 0,
      parents: 0,
      dividends: dividends[uid] ? dividends[uid].toNumber() : 0,
      registeredBlock: registered[uid] ? Number(registered[uid].toBigInt()) : 0,
    });
  });
  return rows;
}

/** `query.multi` over many keys, BATCH keys per request. */
async function multiBatched<K, V>(keys: readonly K[], multi: (batch: K[]) => Promise<V[]>): Promise<V[]> {
  const out: V[] = [];
  for (let i = 0; i < keys.length; i += BATCH) out.push(...(await multi(keys.slice(i, i + BATCH))));
  return out;
}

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
 * Scans every subnet at the finalized head. Throws when a subnet cannot be read
 * (after a retry): a partial scan would make its validators look gone.
 */
export async function scanValidators(api: ApiPromise, price: (netuid: number) => number | null): Promise<ValidatorScan> {
  const hash = await api.rpc.chain.getFinalizedHead();
  const [header, at] = await Promise.all([api.rpc.chain.getHeader(hash), api.at(hash)]);
  const metagraph = at.call.subnetInfoRuntimeApi?.getSelectiveMetagraph;
  if (!metagraph) throw new Error('runtime has no subnetInfoRuntimeApi.getSelectiveMetagraph');
  const [now, added] = await Promise.all([
    at.query.timestamp.now<u64>(),
    at.query.subtensorModule.networksAdded.entries<bool, [u16]>(),
  ]);
  const netuids = added
    .filter(([, v]) => v.isTrue)
    .map(([k]) => k.args[0].toNumber())
    .sort((a, b) => a - b);

  const rows: PermitRow[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < netuids.length) {
      const netuid = netuids[next++]!;
      const opt = await retry(`metagraph SN${netuid}`, () => metagraph<Option<ValidatorMetagraph>>(netuid, FIELDS));
      if (opt.isSome) rows.push(...permitRows(netuid, opt.unwrap()));
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, netuids.length) }, worker));

  const hotkeys = [...new Set(rows.map((r) => r.hotkey))];
  const coldkeys = [...new Set(rows.map((r) => r.coldkey).filter(Boolean))];
  const S = at.query.subtensorModule;
  const slots: Array<[string, number]> = rows.map((r) => [r.hotkey, r.netuid]);
  const rootSlots: Array<[string, number]> = hotkeys.map((hk) => [hk, ROOT_NETUID]);
  const [own, ownRoot, parents] = await Promise.all([
    retry('own stake', () => multiBatched(slots, (keys) => S.totalHotkeyAlpha.multi<u64>(keys))),
    retry('root stake', () => multiBatched(rootSlots, (keys) => S.totalHotkeyAlpha.multi<u64>(keys))),
    retry('parent keys', () =>
      S.parentKeys ? multiBatched(slots, (keys) => S.parentKeys.multi<Vec<ITuple<[u64, AccountId32]>>>(keys)) : Promise.resolve(null),
    ),
  ]);
  rows.forEach((r, i) => {
    r.stake = rao(own[i]!.toBigInt());
    r.parents = parents?.[i]?.length ?? 0;
  });
  const rootStake = new Map(hotkeys.map((hk, i) => [hk, rao(ownRoot[i]!.toBigInt())]));
  const [identities, takes] = await Promise.all([
    retry('identities', () => fetchIdentities(api, coldkeys)),
    retry('delegate takes', async () => {
      const out = new Map<string, number>();
      const delegates = S.delegates;
      if (!delegates || hotkeys.length === 0) return out;
      // Delegates is a ValueQuery: a hotkey that never set a take reads the default, which is what applies to it
      const values = await delegates.multi<u16>(hotkeys);
      hotkeys.forEach((hk, i) => out.set(hk, values[i]!.toNumber() / PER_U16));
      return out;
    }),
  ]);
  const names = new Map([...identities].map(([ck, id]) => [ck, id?.name ?? null]));
  return {
    block: header.number.toNumber(),
    ts: Number(now.toBigInt()),
    subnetCount: netuids.length,
    validators: assembleValidators(rows, rootStake, names, takes, price),
  };
}
