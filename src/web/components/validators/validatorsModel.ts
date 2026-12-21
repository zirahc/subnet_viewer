/**
 * Validators page model: which validators are new, search, filters and a
 * stable sort with missing values last. Pure functions.
 */
import type { ValidatorEntry, ValidatorsPayload } from '../../../shared/types';

const HOUR_MS = 3_600_000;

/** Became a validator within the window of the latest scan. */
export function isNew(v: Pick<ValidatorEntry, 'firstSeenAt'>, p: Pick<ValidatorsPayload, 'scannedAt' | 'windowHours'>): boolean {
  return v.firstSeenAt !== null && p.scannedAt !== null && v.firstSeenAt >= p.scannedAt - p.windowHours * HOUR_MS;
}

/**
 * Validates only as a child key: it inherits stake weight from parent hotkeys on
 * every subnet where it holds a permit. (Large validators often also accept
 * parents on a few subnets; that does not make them child keys.)
 */
export function isChildKey(v: Pick<ValidatorEntry, 'subnets'>): boolean {
  return v.subnets.length > 0 && v.subnets.every((s) => s.parents > 0);
}

export interface ValidatorCounts {
  /** Holding a permit in the latest scan. */
  active: number;
  /** New within the window. */
  fresh: number;
  /** Held a permit within the window but not now. */
  lost: number;
  /** Subnet permits held now (root included). */
  permits: number;
}

export function countValidators(p: ValidatorsPayload): ValidatorCounts {
  const c: ValidatorCounts = { active: 0, fresh: 0, lost: 0, permits: 0 };
  for (const v of p.validators) {
    if (v.active) {
      c.active++;
      c.permits += v.subnets.length;
    } else {
      c.lost++;
    }
    if (isNew(v, p)) c.fresh++;
  }
  return c;
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

export interface ValidatorFilter {
  query: string;
  newOnly: boolean;
  activeOnly: boolean;
}

export const DEFAULT_VALIDATOR_FILTER: ValidatorFilter = { query: '', newOnly: false, activeOnly: false };

export function parseValidatorFilter(raw: unknown): ValidatorFilter | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  return {
    query: '',
    newOnly: typeof o.newOnly === 'boolean' ? o.newOnly : DEFAULT_VALIDATOR_FILTER.newOnly,
    activeOnly: typeof o.activeOnly === 'boolean' ? o.activeOnly : DEFAULT_VALIDATOR_FILTER.activeOnly,
  };
}

/**
 * "64", "sn64" or "#64": validators with a permit on that subnet. Anything else
 * matches the name, hotkey or coldkey (case ignored).
 */
export function matchesValidator(v: Pick<ValidatorEntry, 'name' | 'hotkey' | 'coldkey' | 'subnets'>, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q === '') return true;
  const num = /^(?:sn|#)?\s*(\d{1,5})$/.exec(q);
  if (num) return v.subnets.some((s) => s.netuid === Number(num[1]));
  return [v.name ?? '', v.hotkey, v.coldkey].some((t) => t.toLowerCase().includes(q));
}

export function passesValidatorFilter(v: ValidatorEntry, f: ValidatorFilter, p: Pick<ValidatorsPayload, 'scannedAt' | 'windowHours'>): boolean {
  if (f.activeOnly && !v.active) return false;
  if (f.newOnly && !isNew(v, p)) return false;
  return matchesValidator(v, f.query);
}

// ---------------------------------------------------------------------------
// Sorting
// ---------------------------------------------------------------------------

export type ValidatorSortKey = 'name' | 'stake' | 'root' | 'subnets' | 'take' | 'firstSeen';
export type SortDir = 'asc' | 'desc';

export interface ValidatorSort {
  key: ValidatorSortKey;
  dir: SortDir;
}

export const DEFAULT_VALIDATOR_SORT: ValidatorSort = { key: 'stake', dir: 'desc' };

const SORT_KEYS: readonly ValidatorSortKey[] = ['name', 'stake', 'root', 'subnets', 'take', 'firstSeen'];

export function parseValidatorSort(raw: unknown): ValidatorSort | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const key = SORT_KEYS.find((k) => k === o.key);
  const dir = o.dir === 'asc' || o.dir === 'desc' ? o.dir : undefined;
  return key && dir ? { key, dir } : undefined;
}

function sortValue(v: ValidatorEntry, key: ValidatorSortKey): number | string | null {
  switch (key) {
    case 'name':
      return v.name?.trim().toLowerCase() || null;
    case 'stake':
      return v.stakeTao;
    case 'root':
      return v.rootStakeTao;
    case 'subnets':
      return v.subnets.length;
    case 'take':
      return v.take;
    case 'firstSeen':
      return v.firstSeenAt;
  }
}

/** New array sorted by `sort`; missing values go last in both directions; ties by stake, then hotkey. */
export function sortValidators(rows: readonly ValidatorEntry[], sort: ValidatorSort): ValidatorEntry[] {
  const sign = sort.dir === 'asc' ? 1 : -1;
  const tie = (a: ValidatorEntry, b: ValidatorEntry): number => b.stakeTao - a.stakeTao || (a.hotkey < b.hotkey ? -1 : a.hotkey > b.hotkey ? 1 : 0);
  return [...rows].sort((a, b) => {
    const va = sortValue(a, sort.key);
    const vb = sortValue(b, sort.key);
    if (va === null || vb === null) return va === vb ? tie(a, b) : va === null ? 1 : -1;
    const cmp = typeof va === 'string' || typeof vb === 'string' ? String(va).localeCompare(String(vb)) : va - vb;
    return cmp !== 0 ? sign * cmp : tie(a, b);
  });
}

/** Clicking a header: the same column flips; another starts ascending for names, largest first otherwise. */
export function nextValidatorSort(current: ValidatorSort, key: ValidatorSortKey): ValidatorSort {
  if (current.key === key) return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' };
  return { key, dir: key === 'name' ? 'asc' : 'desc' };
}
