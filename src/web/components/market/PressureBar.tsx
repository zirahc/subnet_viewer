/**
 * Buy vs sell pressure as a thin segmented bar (8px, rounded ends, 2px surface
 * gap, no text inside) with its figures printed beside it. BUY / SELL words
 * (STAKE / UNSTAKE on root) carry the direction; hovering or focusing the bar
 * shows both parts with their shares.
 */
import { fmtClock, fmtCompact, fmtPct, fmtTimestamp } from '../../lib/format';
import { useMoney } from '../../lib/hooks';
import { cx, Tooltip } from '../ui';
import type { Pressure } from './metrics';
import css from './SubnetCard.module.css';

export interface PressureBarProps {
  pressure: Pressure;
  /** Root reads STAKE / UNSTAKE. */
  root?: boolean;
  /** Window name for the accessible summary, e.g. "24h". */
  windowLabel: string;
}

function trades(n: number | null): string {
  return n === null ? '' : ` · ${fmtCompact(n)} ${n === 1 ? 'trade' : 'trades'}`;
}

/** "19 buys", "1 sell": the count printed beside each amount. */
export function countLabel(n: number, word: string): string {
  return `${fmtCompact(n)} ${word}${n === 1 ? '' : 's'}`;
}

export function PressureBar({ pressure: p, root = false, windowLabel }: PressureBarProps) {
  const money = useMoney();
  const buyWord = root ? 'Stake' : 'Buy';
  const sellWord = root ? 'Unstake' : 'Sell';
  const share = p.buyShare;
  const summary =
    share === null
      ? `No indexed trades in the last ${windowLabel}`
      : `${windowLabel}: ${buyWord.toLowerCase()}s ${money(p.buyTao)} (${fmtPct(share, { decimals: 0 })})${trades(p.buys)}, ` +
        `${sellWord.toLowerCase()}s ${money(p.sellTao)} (${fmtPct(1 - share, { decimals: 0 })})${trades(p.sells)}`;

  const tip =
    share === null ? null : (
      <>
        <span className="tip-value">
          {buyWord.toUpperCase()} {money(p.buyTao)} · {fmtPct(share, { decimals: 0 })}
        </span>
        <span className="tip-value">
          {sellWord.toUpperCase()} {money(p.sellTao)} · {fmtPct(1 - share, { decimals: 0 })}
        </span>
        <span className="tip-label">
          Net {p.net >= 0 ? '+' : '−'}
          {money(Math.abs(p.net))} over {windowLabel}
        </span>
      </>
    );

  return (
    <div className={css.pressure}>
      <div className={css.pressureFigures}>
        <span className={css.pressureBuy}>
          <span className={css.pressureWord}>{buyWord.toUpperCase()}</span> {money(p.buyTao, { compact: true })}
          {p.buys !== null && <span className={css.pressureCount}> · {countLabel(p.buys, buyWord.toLowerCase())}</span>}
        </span>
        <span className={css.pressureSell}>
          {p.sells !== null && <span className={css.pressureCount}>{countLabel(p.sells, sellWord.toLowerCase())} · </span>}
          {money(p.sellTao, { compact: true })} <span className={css.pressureWord}>{sellWord.toUpperCase()}</span>
        </span>
      </div>
      <Tooltip content={tip} describe={false}>
        <div className={cx(css.pressureBar, share === null && css.pressureEmpty)} role="img" aria-label={summary} tabIndex={share === null ? undefined : 0}>
          {share !== null && p.buyTao > 0 && <span className={css.pressureBuyPart} style={{ flexGrow: p.buyTao }} />}
          {share !== null && p.sellTao > 0 && <span className={css.pressureSellPart} style={{ flexGrow: p.sellTao }} />}
        </div>
      </Tooltip>
      {p.partialSince !== null && (
        <p className={css.pressureNote} title={`The transaction index covers this window from ${fmtTimestamp(p.partialSince)}`}>
          Partial: indexed since {fmtClock(p.partialSince)}
        </p>
      )}
    </div>
  );
}
