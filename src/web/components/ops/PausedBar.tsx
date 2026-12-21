import { fmtNum } from '../../lib/format';
import { IconPlay } from '../icons';
import { Button } from '../ui';
import css from './Feed.module.css';
import type { Pause } from './usePause';

/** "Paused · 12 new · Resume" at the bottom of the screen while a live list is paused. */
export function PausedBar({ pause }: { pause: Pause }) {
  return (
    <div className={css.pausedSlot} role="status" aria-live="polite">
      {pause.paused && (
        <div className={css.paused}>
          <span>
            Paused
            {pause.held > 0 && (
              <>
                {' · '}
                <span className={css.newCount}>{fmtNum(pause.held)} new</span>
              </>
            )}
          </span>
          <Button size="sm" variant="primary" icon={<IconPlay size={14} />} title="Resume (P)" onClick={pause.resume}>
            Resume
          </Button>
        </div>
      )}
    </div>
  );
}
