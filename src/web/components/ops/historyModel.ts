/** Wording for the activity-history setting: period labels, how far back the index reaches, and the fill progress. Pure. */
import type { HistoryStatus } from '../../../shared/types';
import { fmtDateTime, fmtDuration, fmtNum } from '../../lib/format';

const HOUR_MS = 3_600_000;

/** "30 min", "1 hour", "6 hours", "1 day", "7 days" (matches the server's log wording). */
export function hoursLabel(hours: number): string {
  if (hours < 1) return `${Math.round(hours * 60)} min`;
  if (hours >= 24 && hours % 24 === 0) return hours === 24 ? '1 day' : `${hours / 24} days`;
  const h = Math.round(hours * 10) / 10;
  return h === 1 ? '1 hour' : `${h} hours`;
}

/** Minutes until the fill reaches the period at the recent rate; null when unknown or done. */
export function historyEtaMs(h: HistoryStatus): number | null {
  if (h.remainingBlocks <= 0 || h.rate === null || h.rate <= 0) return null;
  return (h.remainingBlocks / h.rate) * 60_000;
}

/** "Since 21 Dec, 09:14 (6 hours back)"; "Nothing indexed yet" before the first block. */
export function reachText(h: HistoryStatus, now: number): string {
  if (h.fromTs === null) return 'Nothing indexed yet';
  const back = Math.max(0, now - h.fromTs);
  return `Since ${fmtDateTime(h.fromTs)} (${back < HOUR_MS ? fmtDuration(back) : hoursLabel(Math.round((back / HOUR_MS) * 10) / 10)} back)`;
}

export type HistoryTone = 'good' | 'busy' | 'problem';

/** One line on the fill toward the chosen period. */
export function progressText(h: HistoryStatus): { tone: HistoryTone; text: string } {
  if (h.remainingBlocks <= 0) return { tone: 'good', text: `Covers the full ${hoursLabel(h.hours)}.` };
  const left = `${fmtNum(h.remainingBlocks)} older ${h.remainingBlocks === 1 ? 'block' : 'blocks'} to go`;
  if (h.problem) return { tone: 'problem', text: `${left}. ${h.problem}` };
  if (h.state === 'waiting') {
    return h.waitingFor === 'archive'
      ? { tone: 'busy', text: `${left}; the archive node is limiting reads, so this resumes in a moment.` }
      : { tone: 'busy', text: `${left}; starts once the live index has caught up.` };
  }
  const eta = historyEtaMs(h);
  return { tone: 'busy', text: eta === null ? `Loading: ${left}.` : `Loading: ${left}, about ${fmtDuration(eta)} left.` };
}

/** Share of the chosen period the index covers, 0..1; null before anything is indexed. */
export function coverage(h: HistoryStatus, now: number): number | null {
  if (h.fromTs === null) return null;
  const span = now - h.targetTs;
  if (span <= 0) return 1;
  return Math.min(1, Math.max(0, (now - h.fromTs) / span));
}
