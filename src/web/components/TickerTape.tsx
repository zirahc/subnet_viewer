/**
 * Watchlist ticker under the top bar: live price and 24h change per watched
 * subnet. When the items overflow it scrolls as a seamless marquee (a second,
 * aria-hidden copy of the items follows the first), pausing on hover, focus or
 * the pause button. Under reduced motion it is a static, scrollable strip.
 */
import { Link } from 'wouter';
import type { WatchItem } from '../../shared/types';
import { DASH, fmtPrice, isFiniteNum } from '../lib/format';
import { useElementSize, useLocalStorage, useReducedMotion, useSubnet, useWatchlist } from '../lib/hooks';
import { routes } from '../lib/links';
import { usePrefs } from '../lib/prefs';
import { useLivePrice, useStore } from '../lib/store';
import { IconPause, IconPlay } from './icons';
import { cx, Delta, Flash, IconButton } from './ui';

/** Marquee speed in px per second: calm enough to read while it moves. */
const SPEED_PX_S = 40;

const parsePaused = (raw: unknown): boolean | undefined => (typeof raw === 'boolean' ? raw : undefined);

export function TickerTape() {
  const { ticker } = usePrefs();
  const watchlist = useWatchlist();
  const configKnown = useStore((s) => s.config !== null);
  if (!ticker) return null;
  // Until the config (and so the watchlist) arrives, hold the row's height: the page does not jump down when it fills in.
  if (!configKnown) return <div className="ticker" aria-hidden="true" />;
  if (watchlist.length === 0) return null;
  return <TickerTrack items={watchlist} />;
}

function TickerTrack({ items }: { items: readonly WatchItem[] }) {
  const reduced = useReducedMotion();
  const [paused, setPaused] = useLocalStorage('sv.tickerPaused', false, parsePaused);
  const [viewportRef, viewport] = useElementSize<HTMLDivElement>();
  const [groupRef, group] = useElementSize<HTMLUListElement>();
  const marquee = !reduced && group.width > viewport.width && viewport.width > 0;
  const seconds = Math.max(20, Math.round(group.width / SPEED_PX_S));

  return (
    <section className="ticker" aria-label="Watchlist prices">
      <div ref={viewportRef} className={cx('ticker-viewport', marquee && 'is-marquee')}>
        <div
          className={cx('ticker-track', marquee && 'is-moving', paused && 'is-paused')}
          style={marquee ? { animationDuration: `${seconds}s` } : undefined}
        >
          <ul ref={groupRef} className="ticker-group">
            {items.map((w) => (
              <TickerItem key={w.netuid} netuid={w.netuid} />
            ))}
          </ul>
          {marquee && (
            <ul className="ticker-group" aria-hidden="true">
              {items.map((w) => (
                <TickerItem key={w.netuid} netuid={w.netuid} copy />
              ))}
            </ul>
          )}
        </div>
      </div>
      {marquee && (
        <IconButton
          size="sm"
          className="ticker-toggle"
          label={paused ? 'Resume ticker' : 'Pause ticker'}
          icon={paused ? <IconPlay size={14} /> : <IconPause size={14} />}
          pressed={paused}
          onClick={() => setPaused((p) => !p)}
        />
      )}
    </section>
  );
}

/** Live 24h change: the snapshot's 24h change re-based onto the live tick price. */
function liveChange24h(price: number | null, snapshotPrice: number | undefined, change: number | null | undefined): number | null {
  if (!isFiniteNum(price) || !isFiniteNum(snapshotPrice) || !isFiniteNum(change) || change <= -1) return null;
  const open = snapshotPrice / (1 + change);
  return open > 0 ? price / open - 1 : null;
}

function TickerItem({ netuid, copy = false }: { netuid: number; copy?: boolean }) {
  const subnet = useSubnet(netuid);
  const price = useLivePrice(netuid);
  const change = liveChange24h(price, subnet?.price, subnet?.windows['24h'].priceChange);
  const name = subnet?.name || (subnet?.symbol ?? '');
  return (
    <li className="ticker-item">
      <Link href={routes.subnet(netuid)} className="ticker-link" tabIndex={copy ? -1 : undefined}>
        <span className="ticker-id">SN{netuid}</span>
        {name && <span className="ticker-name">{name}</span>}
        <Flash value={price}>
          <span className="ticker-price">{isFiniteNum(price) ? fmtPrice(price) : DASH}</span>
        </Flash>
        <Delta value={change} className="ticker-delta" title="24h change" />
      </Link>
    </li>
  );
}
