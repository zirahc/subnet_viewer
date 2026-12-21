/**
 * Pausing a live list: rows of blocks after the pause are held back (and
 * counted) until it resumes, so the list stops moving while it is read.
 */
import { useCallback, useMemo, useState } from 'react';
import type { TxRecord } from '../../../shared/types';
import { getState } from '../../lib/store';

export interface Pause {
  paused: boolean;
  /** Chain time of the pause (ms), for views that freeze with the list. */
  pausedAt: number | null;
  visible: readonly TxRecord[];
  /** Rows held back. */
  held: number;
  toggle: () => void;
  resume: () => void;
}

export function usePause(rows: readonly TxRecord[]): Pause {
  const [mark, setMark] = useState<{ block: number; at: number } | null>(null);
  const toggle = useCallback(() => {
    setMark((m) => {
      if (m !== null) return null;
      const s = getState();
      return { block: rows[0]?.block ?? s.bestBlock ?? 0, at: Date.now() + s.serverOffsetMs };
    });
  }, [rows]);
  const resume = useCallback(() => setMark(null), []);
  const visible = useMemo(() => (mark === null ? rows : rows.filter((r) => r.block <= mark.block)), [rows, mark]);
  return { paused: mark !== null, pausedAt: mark?.at ?? null, visible, held: rows.length - visible.length, toggle, resume };
}
