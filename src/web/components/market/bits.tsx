/**
 * Small pieces shared by the dashboard, watchlist and explorer: signed flow
 * values, the watch star, subnet state badges, filter chips and the
 * "removed from watchlist" undo bar.
 */
import type { ReactNode } from 'react';
import { ROOT_NETUID } from '../../../shared/types';
import type { SubnetSummary } from '../../../shared/types';
import { isFiniteNum } from '../../lib/format';
import type { AmountOpts } from '../../lib/format';
import { useIsWatched, useMoney, useSubnet } from '../../lib/hooks';
import { addToWatchlist } from '../../lib/store';
import { IconCheck, IconStar, IconX } from '../icons';
import { Badge, Button, cx, IconButton } from '../ui';
import css from './common.module.css';
import { dismissRemoval, removeWatchItem, undoRemoval, useLastRemoval } from './undo';

/**
 * A signed TAO amount in the display currency: "▲ τ1.2K" (inflow, up ink) or
 * "▼ τ880" (outflow, down ink). The arrow carries the sign, so direction never
 * depends on color.
 */
export function SignedValue({
  tao,
  opts = { compact: true },
  upWord = 'inflow',
  downWord = 'outflow',
  className,
}: {
  tao: number | null | undefined;
  opts?: AmountOpts;
  upWord?: string;
  downWord?: string;
  className?: string;
}) {
  const money = useMoney();
  if (!isFiniteNum(tao)) return <span className={cx('delta', 'delta-flat', className)}>—</span>;
  const text = money(Math.abs(tao), opts);
  const dir = !/[1-9]/.test(text) ? 'flat' : tao > 0 ? 'up' : 'down';
  return (
    <span className={cx('delta', `delta-${dir}`, className)}>
      {dir !== 'flat' && (
        <span className="delta-mark" aria-hidden="true">
          {dir === 'up' ? '▲' : '▼'}
        </span>
      )}
      {dir !== 'flat' && <span className="sr-only">{dir === 'up' ? `${upWord} ` : `${downWord} `}</span>}
      {text}
    </span>
  );
}

/** Star button: adds the subnet to the watchlist, or removes it (with undo). */
export function StarToggle({ netuid, size = 'sm', className }: { netuid: number; size?: 'sm' | 'md'; className?: string }) {
  const watched = useIsWatched(netuid);
  const s = useSubnet(netuid);
  const name = s?.name.trim() ? ` ${s.name.trim()}` : '';
  return (
    <IconButton
      size={size}
      className={cx(watched && css.starOn, className)}
      label={watched ? `Remove SN${netuid}${name} from the watchlist` : `Add SN${netuid}${name} to the watchlist`}
      pressed={watched}
      icon={<IconStar fill={watched ? 'currentColor' : 'none'} />}
      onClick={(e) => {
        e.stopPropagation();
        if (watched) void removeWatchItem(netuid);
        else void addToWatchlist([netuid]);
      }}
    />
  );
}

const STATE_BADGE: Record<string, { text: string; variant: 'info' | 'warning' | 'critical'; title: string }> = {
  Registered: { text: 'Not started', variant: 'info', title: 'Registered, but the start call was not made yet: no emissions' },
  PendingDissolution: { text: 'Dissolving soon', variant: 'warning', title: 'Dissolution is scheduled' },
  Dissolving: { text: 'Dissolving', variant: 'critical', title: 'The subnet is being dissolved' },
};

/** Lifecycle badge for subnets that are not simply running; nothing for started subnets. */
export function StateBadge({ s }: { s: Pick<SubnetSummary, 'state' | 'emissionEnabled' | 'netuid' | 'startedAt'> }) {
  const b = s.state ? STATE_BADGE[s.state] : undefined;
  if (b) {
    return (
      <Badge variant={b.variant} title={b.title}>
        {b.text}
      </Badge>
    );
  }
  if (s.netuid !== ROOT_NETUID && s.startedAt !== null && !s.emissionEnabled) {
    return (
      <Badge variant="warning" title="Emission is disabled for this subnet">
        Emission off
      </Badge>
    );
  }
  return null;
}

/** Toggle chip for filters (aria-pressed). */
export function FilterChip({ pressed, onChange, children }: { pressed: boolean; onChange: (next: boolean) => void; children: ReactNode }) {
  return (
    <button type="button" className={css.chip} aria-pressed={pressed} onClick={() => onChange(!pressed)}>
      <span className={css.chipCheck} aria-hidden="true">
        {pressed && <IconCheck size={12} />}
      </span>
      {children}
    </button>
  );
}

/** "Removed SN64 · Chutes from the watchlist. Undo" after a removal, for a few seconds. */
export function UndoBar() {
  const removal = useLastRemoval();
  const s = useSubnet(removal?.item.netuid);
  return (
    <div className={css.undoSlot} role="status" aria-live="polite">
      {removal && (
        <div className={css.undo} key={removal.id}>
          <span className={css.undoText}>
            Removed <strong>SN{removal.item.netuid}</strong>
            {s?.name.trim() ? ` · ${s.name.trim()}` : ''} from the watchlist
            {removal.item.note || removal.item.largeTxTao !== null ? ' (with its note and threshold)' : ''}.
          </span>
          <Button size="sm" variant="secondary" onClick={() => void undoRemoval()}>
            Undo
          </Button>
          <IconButton size="sm" label="Dismiss" icon={<IconX size={14} />} onClick={dismissRemoval} />
        </div>
      )}
    </div>
  );
}
