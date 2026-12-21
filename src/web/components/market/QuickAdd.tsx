/**
 * One-click watchlist suggestions: the top 24h gainers, top 24h volume and top
 * emission among started subnets that are not watched yet.
 */
import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { fmtPct, fmtTao } from '../../lib/format';
import { useSubnet, useSubnets, useWatchlist } from '../../lib/hooks';
import { addToWatchlist } from '../../lib/store';
import { IconPlus } from '../icons';
import { cx, Delta } from '../ui';
import css from './Watchlist.module.css';
import { quickAddPicks } from './watchlistOps';
import type { QuickAddKind } from './watchlistOps';

interface Group {
  kind: QuickAddKind;
  title: string;
  /** Spoken with the chip's name. */
  describe: (v: number) => string;
  render: (v: number) => ReactNode;
}

const GROUPS: readonly Group[] = [
  { kind: 'gainers', title: 'Top 24h gainers', describe: (v) => `up ${fmtPct(v)} in 24 hours`, render: (v) => <Delta value={v} decimals={1} /> },
  {
    kind: 'volume',
    title: 'Top 24h volume',
    describe: (v) => `${fmtTao(v, { compact: true })} traded in 24 hours`,
    render: (v) => fmtTao(v, { compact: true }),
  },
  { kind: 'emission', title: 'Top emission', describe: (v) => `${fmtPct(v)} of emission`, render: (v) => fmtPct(v) },
];

export function QuickAdd({
  perGroup = 6,
  onAdded,
  fallback = null,
  className,
}: {
  perGroup?: number;
  onAdded?: (netuid: number) => void;
  /** Shown when there is nothing to suggest. */
  fallback?: ReactNode;
  className?: string;
}) {
  const subnets = useSubnets();
  const watch = useWatchlist();
  const groups = useMemo(() => {
    const watched = new Set(watch.map((w) => w.netuid));
    return GROUPS.map((g) => ({ group: g, picks: quickAddPicks(subnets, watched, g.kind, perGroup) })).filter((g) => g.picks.length > 0);
  }, [subnets, watch, perGroup]);

  if (groups.length === 0) return fallback;
  return (
    <div className={cx(css.quick, className)}>
      {groups.map(({ group, picks }) => (
        <div key={group.kind} className={css.quickGroup} role="group" aria-label={group.title}>
          <span className={css.quickTitle}>{group.title}</span>
          <div className={css.quickChips}>
            {picks.map((p) => (
              <QuickChip key={p.netuid} netuid={p.netuid} value={p.value} group={group} onAdded={onAdded} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function QuickChip({ netuid, value, group, onAdded }: { netuid: number; value: number; group: Group; onAdded?: (netuid: number) => void }) {
  const s = useSubnet(netuid);
  const name = s?.name.trim() ?? '';
  return (
    <button
      type="button"
      className={css.quickChip}
      aria-label={`SN${netuid}${name ? ` ${name}` : ''}: add to the watchlist, ${group.describe(value)}`}
      onClick={(e) => {
        // The chip disappears once the subnet is watched: keep focus in the group.
        const next = e.currentTarget.nextElementSibling ?? e.currentTarget.previousElementSibling;
        if (next instanceof HTMLElement) next.focus();
        void addToWatchlist([netuid]).then((ok) => {
          if (ok) onAdded?.(netuid);
        });
      }}
    >
      <IconPlus size={12} className={css.quickPlus} />
      <span className={css.quickId}>SN{netuid}</span>
      {name && <span className={css.quickName}>{name}</span>}
      <span className={css.quickValue}>{group.render(value)}</span>
    </button>
  );
}
