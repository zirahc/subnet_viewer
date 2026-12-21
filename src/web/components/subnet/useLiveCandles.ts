/**
 * Candles of one subnet and timeframe: fetched (and refetched on the
 * timeframe's cadence) from GET /api/subnets/:netuid/candles, with live tick
 * prices folded into the last candle between fetches.
 */
import { useEffect, useState } from 'react';
import type { Candle, Timeframe } from '../../../shared/types';
import { api } from '../../lib/api';
import { useFetch } from '../../lib/hooks';
import { onStreamMessage } from '../../lib/stream';
import { applyTick, TF_REFRESH_MS } from './candles';

export interface LiveCandles {
  /** Oldest first. */
  candles: readonly Candle[];
  /** Timeframe of `candles`: the previous one while a newly picked timeframe loads. */
  tf: Timeframe;
  /** Nothing fetched yet. */
  loading: boolean;
  /** A different timeframe is loading; the shown candles are the previous one's. */
  switching: boolean;
  error: Error | null;
  reload: () => void;
}

const NO_CANDLES: readonly Candle[] = Object.freeze([]);

export function useLiveCandles(netuid: number, tf: Timeframe, liveTicks: boolean): LiveCandles {
  const { data, error, loading, reload } = useFetch(
    `candles:${netuid}:${tf}`,
    async (signal) => ({ tf, candles: await api.candles(netuid, { tf }, { signal }) }),
    { refreshMs: TF_REFRESH_MS[tf] },
  );
  const fetched = data?.candles;
  const shownTf = data?.tf ?? tf;

  // Ticks are folded into the fetched array they were applied to; a refetch starts over.
  const [ticked, setTicked] = useState<{ src: readonly Candle[]; candles: readonly Candle[] } | null>(null);
  const candles = ticked !== null && ticked.src === fetched ? ticked.candles : (fetched ?? NO_CANDLES);

  useEffect(() => {
    if (!liveTicks || fetched === undefined || fetched.length === 0) return undefined;
    return onStreamMessage('ticks', (msg) => {
      const hit = msg.ticks.find((t) => t[0] === netuid);
      if (hit === undefined) return;
      setTicked((prev) => {
        const base = prev !== null && prev.src === fetched ? prev.candles : fetched;
        const next = applyTick(base, shownTf, msg.ts, hit[1]);
        return next === base ? prev : { src: fetched, candles: next };
      });
    });
  }, [liveTicks, fetched, netuid, shownTf]);

  return { candles, tf: shownTf, loading, switching: data !== undefined && data.tf !== tf, error, reload };
}
