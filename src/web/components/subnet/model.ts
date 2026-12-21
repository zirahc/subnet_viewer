/**
 * Pure helpers for the subnet page: safe identity links, supply and emission
 * composition, epoch timing, ranges and ratios. No React, no DOM.
 */
import type { SubnetDetail, SubnetIdentity, SubnetSummary, ValidatorInfo } from '../../../shared/types';
import { BLOCK_TIME_MS, ROOT_NETUID } from '../../../shared/types';
import { DASH, isFiniteNum } from '../../lib/format';

/** SS58 (prefix 42) of the all-zero account: "no owner" (root). */
export const ZERO_ACCOUNT = '5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM';

export function hasOwner(s: Pick<SubnetSummary, 'netuid' | 'ownerColdkey'>): boolean {
  return s.netuid !== ROOT_NETUID && s.ownerColdkey.trim() !== '' && s.ownerColdkey !== ZERO_ACCOUNT;
}

// ---------------------------------------------------------------------------
// Identity links (owner-supplied text: only http(s) URLs become links)
// ---------------------------------------------------------------------------

const MAX_URL_LENGTH = 300;

/** An http(s) URL from identity text ("example.com" gets https://); null when unsafe or unparsable. */
export function safeUrl(raw: string | null | undefined): string | null {
  const s = raw?.trim();
  if (!s || s.length > MAX_URL_LENGTH || /\s/.test(s)) return null;
  let candidate: string | null = null;
  if (/^https?:\/\//i.test(s)) candidate = s;
  else if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?([/?#].*)?$/i.test(s)) candidate = `https://${s}`;
  if (candidate === null) return null;
  try {
    const u = new URL(candidate);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

/** A GitHub link from a URL or an "owner/repo" (or "owner") path. */
export function githubUrl(raw: string | null | undefined): string | null {
  const s = raw?.trim().replace(/\/+$/, '');
  if (!s) return null;
  if (/^[a-z0-9-]+(\/[a-z0-9._-]+)?$/i.test(s)) return `https://github.com/${s}`;
  return safeUrl(s);
}

const DISCORD_HOSTS = new Set(['discord.gg', 'discord.com', 'discordapp.com']);

/** A Discord invite or channel URL; null for anything else (e.g. a username). */
export function discordUrl(raw: string | null | undefined): string | null {
  const u = safeUrl(raw);
  if (u === null) return null;
  return DISCORD_HOSTS.has(new URL(u).hostname.replace(/^www\./, '')) ? u : null;
}

/** Logo image URL: https only (anything else would be mixed content or not an image). */
export function logoUrl(identity: SubnetIdentity | null): string | null {
  const u = safeUrl(identity?.logoUrl);
  return u !== null && u.startsWith('https://') ? u : null;
}

export type LinkKind = 'website' | 'github' | 'discord' | 'contact';

export interface IdentityLink {
  kind: LinkKind;
  /** Accessible name, e.g. "Website". */
  label: string;
  /** Visible text, e.g. "chutes.ai". */
  text: string;
  /** null: show the text without a link. */
  href: string | null;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function shortText(s: string, max = 48): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function identityLinks(identity: SubnetIdentity | null): IdentityLink[] {
  if (identity === null) return [];
  const out: IdentityLink[] = [];
  const web = safeUrl(identity.subnetUrl);
  if (web !== null) {
    const u = new URL(web);
    const path = u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '');
    out.push({ kind: 'website', label: 'Website', text: shortText(u.hostname.replace(/^www\./, '') + path), href: web });
  }
  const gh = githubUrl(identity.githubRepo);
  if (gh !== null) {
    const u = new URL(gh);
    const text = u.hostname.replace(/^www\./, '') === 'github.com' ? u.pathname.replace(/^\/|\/$/g, '') : u.hostname;
    out.push({ kind: 'github', label: 'GitHub', text: shortText(text || 'GitHub'), href: gh });
  }
  const discord = identity.discord.trim();
  if (discord !== '') {
    const href = discordUrl(discord);
    out.push({ kind: 'discord', label: 'Discord', text: href !== null ? 'Discord' : shortText(discord), href });
  }
  const contact = identity.subnetContact.trim();
  if (contact !== '') {
    const href = EMAIL.test(contact) ? `mailto:${contact}` : safeUrl(contact);
    out.push({ kind: 'contact', label: 'Contact', text: shortText(contact), href });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Composition (segmented bars). `slot` is the fixed categorical color of the
// entity (--series-N), so a part that drops out never repaints the others.
// ---------------------------------------------------------------------------

export interface Part {
  key: string;
  label: string;
  value: number;
  /** value / total of the parts, 0..1. */
  share: number;
  slot: number | 'other';
}

function withShares(parts: Array<Omit<Part, 'share'>>): Part[] {
  const clean = parts.map((p) => ({ ...p, value: isFiniteNum(p.value) && p.value > 0 ? p.value : 0 }));
  const total = clean.reduce((sum, p) => sum + p.value, 0);
  return clean.map((p) => ({ ...p, share: total > 0 ? p.value / total : 0 }));
}

/** Alpha supply: pool reserve, holders, protocol-owned and burned (they sum to alphaIn + alphaOut). */
export function supplyParts(s: Pick<SubnetSummary, 'alphaIn' | 'alphaCirculating' | 'protocolAlpha' | 'alphaBurned'>): Part[] {
  return withShares([
    { key: 'pool', label: 'In pool', value: s.alphaIn, slot: 1 },
    { key: 'holders', label: 'Holders', value: s.alphaCirculating, slot: 2 },
    { key: 'protocol', label: 'Protocol-owned', value: s.protocolAlpha, slot: 3 },
    { key: 'burned', label: 'Burned', value: s.alphaBurned, slot: 'other' },
  ]);
}

export type EmissionSplit = NonNullable<SubnetDetail['emissionSplit']>;

/** Alpha emission split, validators first (fixed slots, so burn and recycle keep their colors). */
export function emissionParts(split: EmissionSplit): Part[] {
  return withShares([
    { key: 'validator', label: 'Validators', value: split.validator, slot: 1 },
    { key: 'owner', label: 'Owner', value: split.owner, slot: 2 },
    { key: 'miner', label: 'Miners', value: split.miner, slot: 3 },
    { key: 'burn', label: 'Burned', value: split.burn, slot: 4 },
    { key: 'recycle', label: 'Recycled', value: split.recycle, slot: 5 },
  ]);
}

// ---------------------------------------------------------------------------
// Ratios, ranges, time
// ---------------------------------------------------------------------------

/** a / b, or null when either is unknown or b is not positive. */
export function ratio(a: number | null | undefined, b: number | null | undefined): number | null {
  return isFiniteNum(a) && isFiniteNum(b) && b > 0 ? a / b : null;
}

/** Where `v` sits between `low` and `high`, clamped to 0..1; null when the range is unknown or empty. */
export function rangePosition(v: number | null | undefined, low: number | null | undefined, high: number | null | undefined): number | null {
  if (!isFiniteNum(v) || !isFiniteNum(low) || !isFiniteNum(high) || !(high > low)) return null;
  return Math.min(1, Math.max(0, (v - low) / (high - low)));
}

export interface EpochEta {
  blocks: number;
  ms: number;
}

/** Blocks and time until `target`, from the chain head (or the snapshot block). */
export function epochEta(target: number | null, head: number | null): EpochEta | null {
  if (!isFiniteNum(target) || !isFiniteNum(head)) return null;
  const blocks = Math.max(0, target - head);
  return { blocks, ms: blocks * BLOCK_TIME_MS };
}

/** Subnet age: "<1 day", "1 day", "45 days", "8 months", "2.3 years". */
export function fmtAge(days: number | null | undefined): string {
  if (!isFiniteNum(days) || days < 0) return DASH;
  if (days < 1) return '<1 day';
  if (days < 2) return '1 day';
  if (days < 60) return `${Math.floor(days)} days`;
  if (days < 730) return `${Math.floor(days / 30.44)} months`;
  return `${(days / 365.25).toFixed(1)} years`;
}

export interface ValidatorRow extends ValidatorInfo {
  rank: number;
  /** Share of the listed validators' total stake weight, 0..1. */
  share: number;
}

/** Validators by stake weight, ranked, with their share of the listed total. */
export function rankValidators(validators: readonly ValidatorInfo[]): ValidatorRow[] {
  const total = validators.reduce((sum, v) => sum + (isFiniteNum(v.stakeAlpha) && v.stakeAlpha > 0 ? v.stakeAlpha : 0), 0);
  return [...validators]
    .sort((a, b) => b.stakeAlpha - a.stakeAlpha || a.uid - b.uid)
    .map((v, i) => ({ ...v, rank: i + 1, share: total > 0 && v.stakeAlpha > 0 ? v.stakeAlpha / total : 0 }));
}
