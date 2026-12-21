/** Staked value per subnet as ranked horizontal bars (one hue; the folded tail in gray). */
import { useId, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { fmtPct, fmtTao, subnetLabel } from '../../lib/format';
import { useElementSize, useTxContext } from '../../lib/hooks';
import { ChartFrame } from '../ChartFrame';
import { EmptyState, FloatingTip } from '../ui';
import type { AnchorRect } from '../ui';
import type { ExposureBar } from './portfolio';
import css from './Wallets.module.css';

const ROW = 28;
const BAR = 16;
const LABEL_W = 132;
const VALUE_W = 96;
const RADIUS = 4;

/** Bar from the baseline with a rounded data end (right side). */
function barPath(x: number, y: number, w: number, h: number): string {
  const r = Math.min(RADIUS, w, h / 2);
  return `M${x},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x}Z`;
}

export function ExposureBars({ bars, refreshing }: { bars: readonly ExposureBar[]; refreshing: boolean }) {
  const ctx = useTxContext();
  const [sizeRef, size] = useElementSize<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const [anchor, setAnchor] = useState<AnchorRect | null>(null);
  const hits = useRef<Array<SVGRectElement | null>>([]);
  const tipId = useId();

  const label = (b: ExposureBar): string => (b.netuid === null ? `Other (${b.count} subnets)` : subnetLabel(b.netuid, ctx.name(b.netuid)));
  const width = size.width;
  const plotW = Math.max(0, width - LABEL_W - VALUE_W);
  const max = bars.reduce((m, b) => Math.max(m, b.valueTao), 0);
  const height = bars.length * ROW;

  const show = (i: number): void => {
    setActive(i);
    const el = hits.current[i];
    if (!el) return;
    const r = el.getBoundingClientRect();
    setAnchor({ left: r.left + LABEL_W, top: r.top, width: Math.max(1, r.width - LABEL_W - VALUE_W), height: r.height });
  };
  const hide = (): void => {
    setActive(null);
    setAnchor(null);
  };
  const onKey = (e: ReactKeyboardEvent<SVGSVGElement>): void => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') {
      if (e.key === 'Escape') hide();
      return;
    }
    e.preventDefault();
    const cur = active ?? -1;
    show(Math.min(bars.length - 1, Math.max(0, cur + (e.key === 'ArrowDown' ? 1 : -1))));
  };
  const tip = active !== null && anchor !== null ? bars[active] : null;

  return (
    <ChartFrame
      title="Exposure by subnet"
      subtitle="Staked value at spot price, largest first"
      refreshing={refreshing}
      empty={bars.length === 0 ? <EmptyState compact title="No stake positions" /> : undefined}
      table={() => (
        <table className="tbl">
          <thead>
            <tr>
              <th scope="col">Subnet</th>
              <th scope="col" className="num">
                Value
              </th>
              <th scope="col" className="num">
                Share
              </th>
            </tr>
          </thead>
          <tbody>
            {bars.map((b) => (
              <tr key={b.netuid ?? 'other'}>
                <td>{label(b)}</td>
                <td className="num">{fmtTao(b.valueTao)}</td>
                <td className="num">{fmtPct(b.share)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    >
      <div ref={sizeRef} className={css.bars} style={{ minHeight: height }}>
        {width > 0 && (
          <svg
            className={css.barsSvg}
            width={width}
            height={height}
            role="group"
            tabIndex={0}
            aria-label="Exposure by subnet. Use the arrow keys to read each bar."
            aria-describedby={tip ? tipId : undefined}
            onKeyDown={onKey}
            onBlur={hide}
            onPointerLeave={hide}
          >
            {bars.map((b, i) => {
              const y = i * ROW;
              const w = max > 0 ? Math.max(2, (b.valueTao / max) * plotW) : 0;
              return (
                <g key={b.netuid ?? 'other'}>
                  {active === i && <rect className={css.barTrackActive} x={0} y={y} width={width} height={ROW} rx={RADIUS} />}
                  <text className={css.barLabel} x={8} y={y + ROW / 2} dy="0.32em">
                    {label(b).length > 20 ? `${label(b).slice(0, 19)}…` : label(b)}
                  </text>
                  <path className={b.netuid === null ? css.barOther : css.barFill} d={barPath(LABEL_W, y + (ROW - BAR) / 2, w, BAR)} />
                  <text className={css.barValue} x={LABEL_W + w + 6} y={y + ROW / 2} dy="0.32em">
                    {fmtTao(b.valueTao, { compact: true })} · {fmtPct(b.share, { decimals: b.share < 0.1 ? 1 : 0 })}
                  </text>
                  <rect
                    ref={(el) => {
                      hits.current[i] = el;
                    }}
                    className={css.barHit}
                    x={0}
                    y={y}
                    width={width}
                    height={ROW}
                    onPointerEnter={() => show(i)}
                  />
                </g>
              );
            })}
          </svg>
        )}
        {tip && anchor && (
          <FloatingTip anchor={anchor} id={tipId}>
            <span className="tip-label">{label(tip)}</span>
            <span className="tip-value">{fmtTao(tip.valueTao)}</span>
            <span className="tip-label">{fmtPct(tip.share)} of staked value</span>
          </FloatingTip>
        )}
      </div>
    </ChartFrame>
  );
}
