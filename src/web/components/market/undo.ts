/**
 * Watchlist removal with undo. A removed item (with its note and threshold)
 * is kept for UNDO_MS so <UndoBar> can put it back at its old position.
 */
import { useSyncExternalStore } from 'react';
import type { WatchItem } from '../../../shared/types';
import { getState, removeFromWatchlist, updateConfig } from '../../lib/store';
import { restoreItem } from './watchlistOps';

export const UNDO_MS = 10_000;

export interface Removal {
  item: WatchItem;
  index: number;
  /** Increments per removal (React key, timer identity). */
  id: number;
}

let current: Removal | null = null;
let nextId = 1;
let timer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function set(next: Removal | null): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  current = next;
  if (next !== null) timer = setTimeout(() => set(null), UNDO_MS);
  for (const l of listeners) l();
}

/** Removes a subnet from the watchlist and offers an undo. Resolves true once saved. */
export async function removeWatchItem(netuid: number): Promise<boolean> {
  const list = getState().config?.watchlist ?? [];
  const index = list.findIndex((w) => w.netuid === netuid);
  if (index < 0) return true;
  const removal: Removal = { item: list[index], index, id: nextId++ };
  set(removal);
  const ok = await removeFromWatchlist(netuid);
  // A failed save rolled the removal back already: nothing to undo.
  if (!ok && current?.id === removal.id) set(null);
  return ok;
}

/** Puts the last removed item back where it was. */
export function undoRemoval(): Promise<boolean> {
  const r = current;
  set(null);
  if (r === null) return Promise.resolve(true);
  return updateConfig((c) => {
    const watchlist = restoreItem(c.watchlist, r.item, r.index);
    return watchlist === c.watchlist ? c : { ...c, watchlist: [...watchlist] };
  });
}

export function dismissRemoval(): void {
  set(null);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const getCurrent = (): Removal | null => current;

export function useLastRemoval(): Removal | null {
  return useSyncExternalStore(subscribe, getCurrent, getCurrent);
}
