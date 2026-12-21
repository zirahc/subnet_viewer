/**
 * Inline SVG sparkline: 2px line + 10% wash, colored by direction
 * (--up-mark / --down-mark) unless a fixed tone is asked for. Hover or
 * keyboard (focus, then ←/→/Home/End) shows a crosshair, a ringed dot and a
 * value tooltip; the accessible name summarizes the move.
 */
import { useEffect, useMemo, useState } from 'react';
import type { FocusEvent, KeyboardEvent, PointerEvent } from 'react';
import { fmtPct, fmtPrice, isFiniteNum } from '../lib/format';
import { useElementSize } from '../lib/hooks';
import { cx, FloatingTip } from './ui';

export interface SparklineProps {
  values: readonly number[];
  /** Plot height in px (default 32). */
  height?: number;
  /** Fixed width in px; by default the sparkline fills its container. */
  width?: number;
  /** direction: up/down color by last vs first (or vs `base`); muted: de-emphasis gray; accent: UI accent. */
  tone?: 'direction' | 'muted' | 'accent';
  /** Reference for the direction instead of the first value (e.g. the price 24h ago). */
  base?: number | null;
  /** Tooltip / label formatter (default fmtPrice). */
  format?: (v: number) => string;
  /** Tooltip caption for point i, e.g. "3h ago". */
  pointLabel?: (index: number) => string;
  /** Accessible name; defaults to "Trend: <first> to <last> (<change>)". */
  ariaLabel?: string;
  className?: string;
}

const PAD = 5;

export function Sparkline({
  values,
  height = 32,
  width,
  tone = 'direction',
  base,
  format = fmtPrice,
  pointLabel,
  ariaLabel,
  className,
}: SparklineProps) {
  const [sizeRef, size] = useElementSize<HTMLDivElement>();
  /** Hovered point and the plot's viewport origin, captured at event time. */
  const [hover, setHover] = useState<{ i: number; left: number; top: number } | null>(null);

  const data = useMemo(() => values.filter(isFiniteNum), [values]);
  const n = data.length;
  const w = Math.max(0, Math.floor(width ?? size.width));

  const geo = useMemo(() => {
    if (n < 2 || w <= PAD * 2) return null;
    let min = Infinity;
    let max = -Infinity;
    for (const v of data) {
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const flat = max === min;
    const x = (i: number): number => PAD + (i / (n - 1)) * (w - PAD * 2);
    const y = (v: number): number => (flat ? height / 2 : PAD + (1 - (v - min) / (max - min)) * (height - PAD * 2));
    const pts = data.map((v, i) => [x(i), y(v)] as const);
    const line = pts.map(([px, py], i) => `${i === 0 ? 'M' : 'L'}${px.toFixed(1)} ${py.toFixed(1)}`).join('');
    const area = `${line}L${pts[n - 1][0].toFixed(1)} ${height}L${pts[0][0].toFixed(1)} ${height}Z`;
    return { pts, line, area };
  }, [data, n, w, height]);

  // Hide the hover layer on scroll: the fixed tooltip would drift from its point.
  useEffect(() => {
    if (hover === null) return;
    const clear = (): void => setHover(null);
    window.addEventListener('scroll', clear, true);
    return () => window.removeEventListener('scroll', clear, true);
  }, [hover]);

  const first = data[0];
  const last = data[n - 1];
  const ref = isFiniteNum(base) ? base : first;
  const dir = n < 2 ? 'flat' : last > ref ? 'up' : last < ref ? 'down' : 'flat';
  const change = n >= 2 && ref !== 0 ? last / ref - 1 : null;
  const label =
    ariaLabel ?? (n >= 2 ? `Trend: ${format(first)} to ${format(last)} (${fmtPct(change, { sign: true })})` : 'No history yet');

  const onPointerMove = (e: PointerEvent<SVGSVGElement>): void => {
    if (!geo) return;
    const r = e.currentTarget.getBoundingClientRect();
    const i = Math.round(((e.clientX - r.left - PAD) / Math.max(1, w - PAD * 2)) * (n - 1));
    setHover({ i: Math.min(n - 1, Math.max(0, i)), left: r.left, top: r.top });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (!geo) return;
    const cur = hover?.i ?? n - 1;
    let next: number | null = null;
    if (e.key === 'ArrowLeft') next = Math.max(0, cur - 1);
    else if (e.key === 'ArrowRight') next = Math.min(n - 1, cur + 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = n - 1;
    else if (e.key === 'Escape') {
      setHover(null);
      return;
    }
    if (next === null) return;
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect();
    setHover({ i: next, left: r.left, top: r.top });
  };

  const onFocus = (e: FocusEvent<HTMLDivElement>): void => {
    if (!geo || !e.currentTarget.matches(':focus-visible')) return;
    const r = e.currentTarget.getBoundingClientRect();
    setHover((h) => h ?? { i: n - 1, left: r.left, top: r.top });
  };

  const toneClass = tone === 'direction' ? `spark-${dir}` : `spark-${tone}`;

  if (n < 2) {
    return (
      <div ref={sizeRef} className={cx('spark', 'spark-empty', className)} style={{ height, width }} role="img" aria-label={label}>
        <span className="spark-empty-line" />
      </div>
    );
  }

  const point = hover !== null && geo ? geo.pts[Math.min(hover.i, n - 1)] : null;

  return (
    <div
      ref={sizeRef}
      className={cx('spark', toneClass, className)}
      style={{ height, width }}
      role="img"
      aria-label={label}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      onBlur={() => setHover(null)}
    >
      {geo && (
        <svg width={w} height={height} className="spark-svg" aria-hidden="true" onPointerMove={onPointerMove} onPointerLeave={() => setHover(null)}>
          <path className="spark-area" d={geo.area} />
          <path className="spark-line" d={geo.line} />
          {point ? (
            <>
              <line className="spark-cross" x1={point[0]} x2={point[0]} y1={0} y2={height} />
              <circle className="spark-dot" cx={point[0]} cy={point[1]} r={4} />
            </>
          ) : (
            height >= 28 && <circle className="spark-end" cx={geo.pts[n - 1][0]} cy={geo.pts[n - 1][1]} r={4} />
          )}
        </svg>
      )}
      {point && hover !== null && (
        <FloatingTip anchor={{ left: hover.left + point[0], top: hover.top + point[1] - 4, width: 0, height: 8 }}>
          <span className="tip-value">{format(data[Math.min(hover.i, n - 1)])}</span>
          {pointLabel && <span className="tip-label">{pointLabel(Math.min(hover.i, n - 1))}</span>}
        </FloatingTip>
      )}
    </div>
  );
}
