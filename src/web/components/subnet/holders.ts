/** Holders tab: figures and search over a subnet's largest holders. Pure. */
import type { HoldersPayload, SubnetHolder } from '../../../shared/types';

/** How many more rows "Show more" asks for. */
export const HOLDERS_PAGE = 100;

export interface RankedHolder extends SubnetHolder {
  /** 1 = largest. */
  rank: number;
}

export interface HolderFigures {
  /** Share of all stake held by the 10 largest. */
  top10: number | null;
  /** Share held by the subnet owner's coldkey; null when it is not listed (or there is no owner). */
  owner: number | null;
  /** Share of the largest holder that is not a protocol account. */
  largest: number | null;
}

export function rankHolders(holders: readonly SubnetHolder[]): RankedHolder[] {
  return holders.map((h, i) => ({ ...h, rank: i + 1 }));
}

export function holderFigures(p: HoldersPayload, ownerColdkey: string | null): HolderFigures {
  if (p.holders.length === 0) return { top10: null, owner: null, largest: null };
  const top10 = p.holders.slice(0, 10).reduce((sum, h) => sum + h.share, 0);
  const owner = ownerColdkey ? (p.holders.find((h) => h.coldkey === ownerColdkey)?.share ?? null) : null;
  const largest = p.holders.find((h) => h.protocol === null)?.share ?? null;
  return { top10, owner, largest };
}

/** Rows whose address, name or protocol label contains `query` (case-insensitive); all rows for an empty query. */
export function filterHolders(rows: readonly RankedHolder[], query: string): RankedHolder[] {
  const q = query.trim().toLowerCase();
  if (q === '') return [...rows];
  return rows.filter((h) => h.coldkey.toLowerCase().includes(q) || (h.name ?? '').toLowerCase().includes(q) || (h.protocol ?? '').toLowerCase().includes(q));
}

/** The next limit to ask for, or null when every kept holder is shown. */
export function nextHolderLimit(p: HoldersPayload, limit: number): number | null {
  const available = Math.min(p.holderCount, p.maxListed);
  if (p.holders.length >= available) return null;
  return Math.min(p.maxListed, limit + HOLDERS_PAGE);
}
