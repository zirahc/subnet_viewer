/**
 * Tracked-wallet edits as config transforms for updateConfig (each returns the
 * same config object when nothing changes, so no save is sent), and the
 * owner-coldkey suggestions of the watchlist. Pure.
 */
import type { AppConfig, SubnetSummary, TrackedWallet } from '../../../shared/types';
import { ROOT_NETUID } from '../../../shared/types';
import { MAX_LABEL_LENGTH } from './addressList';

/** One line, single spaces, at most MAX_LABEL_LENGTH characters. */
export function normalizeLabel(text: string): string {
  const label = text.replace(/\s+/g, ' ').trim();
  const chars = [...label];
  return chars.length <= MAX_LABEL_LENGTH ? label : chars.slice(0, MAX_LABEL_LENGTH).join('').trimEnd();
}

/** Appends the wallets that are not tracked yet, in order. */
export function trackWallets(c: AppConfig, wallets: readonly TrackedWallet[]): AppConfig {
  const have = new Set(c.wallets.map((w) => w.address));
  const add: TrackedWallet[] = [];
  for (const w of wallets) {
    if (have.has(w.address)) continue;
    have.add(w.address);
    add.push({ ...w, label: normalizeLabel(w.label) });
  }
  return add.length === 0 ? c : { ...c, wallets: [...c.wallets, ...add] };
}

export function untrackWallet(c: AppConfig, address: string): AppConfig {
  return c.wallets.some((w) => w.address === address) ? { ...c, wallets: c.wallets.filter((w) => w.address !== address) } : c;
}

export function patchWallet(c: AppConfig, address: string, patch: Partial<Pick<TrackedWallet, 'label' | 'notify'>>): AppConfig {
  const label = patch.label === undefined ? undefined : normalizeLabel(patch.label);
  let changed = false;
  const wallets = c.wallets.map((w) => {
    if (w.address !== address) return w;
    const next = { ...w, ...(label !== undefined && { label }), ...(patch.notify !== undefined && { notify: patch.notify }) };
    if (next.label === w.label && next.notify === w.notify) return w;
    changed = true;
    return next;
  });
  return changed ? { ...c, wallets } : c;
}

export interface OwnerGroup {
  address: string;
  subnets: SubnetSummary[];
}

/** Watched subnets (root excluded) grouped by owner coldkey, in watchlist order. */
export function ownerGroups(watch: readonly number[], subnets: ReadonlyMap<number, SubnetSummary>): OwnerGroup[] {
  const groups = new Map<string, OwnerGroup>();
  for (const n of watch) {
    const s = subnets.get(n);
    if (!s || s.netuid === ROOT_NETUID || !s.ownerColdkey) continue;
    const g = groups.get(s.ownerColdkey);
    if (g) g.subnets.push(s);
    else groups.set(s.ownerColdkey, { address: s.ownerColdkey, subnets: [s] });
  }
  return [...groups.values()];
}

/** Default label for an owner wallet: "SN64 Chutes owner" or "SN4, SN64 owner". */
export function ownerLabel(subnets: readonly Pick<SubnetSummary, 'netuid' | 'name'>[]): string {
  if (subnets.length === 1) {
    const s = subnets[0];
    return `SN${s.netuid}${s.name.trim() ? ` ${s.name.trim()}` : ''} owner`;
  }
  return `${subnets.map((s) => `SN${s.netuid}`).join(', ')} owner`;
}
