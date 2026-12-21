/**
 * Price impact by trade size, from the weighted-pool model on the latest
 * reserves: buy and sell impact for trades from τ1 up to τ10K (or the pool's
 * depth) on a log size axis and one signed percent axis. Both lines are named
 * at their ends and in the legend; a dashed reference marks the calculator's
 * size. Hover, or focus and ←/→/Home/End, shows both impacts at a size; the
 * table view lists standard sizes next to the server's snapshot figures.
 */
import { useEffect, useMemo, useState } from 'react';
import type { FocusEvent, KeyboardEvent, PointerEvent } from 'react';
import type { ImpactTable } from '../../../shared/types';
import { DASH, fmtCompact, fmtPct, fmtTao } from '../../lib/format';
import { useElementSize } from '../../lib/hooks';
import { ChartFrame } from '../ChartFrame';
import { cx, FloatingTip } from '../ui';
import css from './Panels.module.css';
import { CURVE_MIN_TAO, curveMaxTao, impactCurve, quoteForTao } from './slippage';
import type { ImpactPoint, Pool } from './slippage';

const H = 240;
const M = { top: 22, right: 96, bottom: 26, left: 52 };
const SIZE_TICKS = [1, 10, 100, 1000, 10_000];
const TABLE_SIZES = [1, 10, 100, 1000, 10_000];
const END_LABEL_GAP = 14;

/** Signed percent from a percent number (the quote's unit): 1.41 → "+1.41%". */
const pctText = (pct: number | null | undefined, decimals?: number): string =>
  typeof pct === 'number' && Number.isFinite(pct) ? fmtPct(pct / 100, { sign: true, decimals }) : DASH;

/** Trade size label: "τ1", "τ250", "τ1K", "τ10K". */
const sizeText = (tao: number): string => `τ${fmtCompact(tao)}`;

function niceStep(span: number, maxTicks = 5): number {
  const raw = span / maxTicks;
  const pow = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 2.5, 5]) if (m * pow >= raw) return m * pow;
  return 10 * pow;
}

function nearest(points: readonly ImpactPoint[], tao: number): number {
  let best = 0;
  for (let i = 1; i < points.length; i++) {
    if (Math.abs(Math.log(points[i].tao / tao)) < Math.abs(Math.log(points[best].tao / tao))) best = i;
  }
  return best;
}

export function ImpactCurveChart({ pool, sizeTao, impact }: { pool: Pool; sizeTao: number | null; impact: ImpactTable | null }) {
  const maxTao = curveMaxTao(pool.taoIn);
  const points = useMemo(() => impactCurve(pool, maxTao), [pool, maxTao]);
  const [sizeRef, size] = useElementSize<HTMLDivElement>();
  const [hover, setHover] = useState<{ i: number; left: number; top: number } | null>(null);
  const w = Math.floor(size.width);
  const n = points.length;

  const geo = useMemo(() => {
    if (n < 2 || w < M.left + M.right + 80) return null;
    const lx0 = Math.log10(CURVE_MIN_TAO);
    const lx1 = Math.log10(maxTao);
    const innerW = w - M.left - M.right;
    const innerH = H - M.top - M.bottom;
    const hi = Math.max(0, ...points.map((p) => p.buyPct));
    const lo = Math.min(0, ...points.map((p) => p.sellPct));
    const step = niceStep(hi - lo || 1);
    const yMax = Math.ceil(hi / step) * step;
    const yMin = Math.floor(lo / step) * step;
    const x = (tao: number): number => M.left + ((Math.log10(tao) - lx0) / (lx1 - lx0)) * innerW;
    const y = (pct: number): number => M.top + ((yMax - pct) / (yMax - yMin || 1)) * innerH;
    const path = (key: 'buyPct' | 'sellPct'): string =>
      points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p.tao).toFixed(1)} ${y(p[key]).toFixed(1)}`).join('');
    const yTicks: number[] = [];
    for (let v = yMin; v <= yMax + step / 2; v += step) yTicks.push(Math.round(v / step) * step);
    const decimals = step < 0.1 ? 2 : step < 1 ? 1 : 0;
    // End labels sit at the lines' ends, nudged apart when they would overlap.
    const last = points[n - 1];
    let yb = y(last.buyPct);
    let ys = y(last.sellPct);
    if (ys - yb < END_LABEL_GAP) {
      const mid = (yb + ys) / 2;
      yb = mid - END_LABEL_GAP / 2;
      ys = mid + END_LABEL_GAP / 2;
    }
    return { x, y, buy: path('buyPct'), sell: path('sellPct'), yTicks, decimals, yb, ys, last, right: M.left + innerW };
  }, [points, n, w, maxTao]);

  useEffect(() => {
    if (hover === null) return undefined;
    const clear = (): void => setHover(null);
    window.addEventListener('scroll', clear, true);
    return () => window.removeEventListener('scroll', clear, true);
  }, [hover]);

  const describeAt = (tao: number): string =>
    `${sizeText(tao)}: buy ${pctText(quoteForTao(pool, 'buy', tao)?.impactPct)}, sell ${pctText(quoteForTao(pool, 'sell', tao)?.impactPct)}`;
  const ariaLabel =
    n < 2
      ? 'Price impact: no pool data'
      : `Model price impact by trade size. ${[...new Set([100, Math.min(1000, maxTao), maxTao])].map(describeAt).join('. ')}.`;

  const onPointerMove = (e: PointerEvent<SVGSVGElement>): void => {
    if (geo === null) return;
    const r = e.currentTarget.getBoundingClientRect();
    const frac = (e.clientX - r.left - M.left) / Math.max(1, geo.right - M.left);
    const tao = 10 ** (Math.log10(CURVE_MIN_TAO) + Math.min(1, Math.max(0, frac)) * (Math.log10(maxTao) - Math.log10(CURVE_MIN_TAO)));
    setHover({ i: nearest(points, tao), left: r.left, top: r.top });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (geo === null) return;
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
    if (geo === null || !e.currentTarget.matches(':focus-visible')) return;
    const r = e.currentTarget.getBoundingClientRect();
    setHover((h) => h ?? { i: n - 1, left: r.left, top: r.top });
  };

  const hp = hover !== null ? points[Math.min(hover.i, n - 1)] : undefined;
  const showRef = sizeTao !== null && sizeTao >= CURVE_MIN_TAO && sizeTao <= maxTao;

  return (
    <ChartFrame
      title="Price impact by trade size"
      subtitle="Weighted-pool model on the latest reserves, fee included. Sells are sized by their TAO value at spot."
      legend={
        <>
          <span className="legend-item">
            <span className={cx('legend-line', css.keyBuy)} />
            BUY (price up)
          </span>
          <span className="legend-item">
            <span className={cx('legend-line', css.keySell)} />
            SELL (price down)
          </span>
          {showRef && (
            <span className="legend-item">
              <span className="legend-ref" />
              Your size
            </span>
          )}
        </>
      }
      table={() => <ImpactTableView pool={pool} impact={impact} maxTao={maxTao} />}
    >
      <div
        ref={sizeRef}
        className={css.curve}
        role="img"
        aria-label={ariaLabel}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onFocus={onFocus}
        onBlur={() => setHover(null)}
      >
        {geo !== null && (
          <svg width={w} height={H} className={css.curveSvg} aria-hidden="true" onPointerMove={onPointerMove} onPointerLeave={() => setHover(null)}>
            {geo.yTicks.map((t) => (
              <g key={t}>
                <line className={t === 0 ? css.zero : css.gridLine} x1={M.left} x2={geo.right} y1={geo.y(t)} y2={geo.y(t)} />
                <text className={css.axisText} x={M.left - 8} y={geo.y(t)} textAnchor="end" dominantBaseline="middle">
                  {pctText(t, geo.decimals)}
                </text>
              </g>
            ))}
            {SIZE_TICKS.filter((t) => t >= CURVE_MIN_TAO && t <= maxTao).map((t) => (
              <text key={t} className={css.axisText} x={geo.x(t)} y={H - 8} textAnchor="middle">
                {sizeText(t)}
              </text>
            ))}
            {showRef && sizeTao !== null && (
              <g>
                <line className={css.refLine} x1={geo.x(sizeTao)} x2={geo.x(sizeTao)} y1={M.top} y2={H - M.bottom} />
                <text
                  className={css.refText}
                  x={geo.x(sizeTao) + (geo.x(sizeTao) > geo.right - 90 ? -6 : 6)}
                  y={M.top - 8}
                  textAnchor={geo.x(sizeTao) > geo.right - 90 ? 'end' : 'start'}
                >
                  Your size {sizeText(sizeTao)}
                </text>
              </g>
            )}
            <path className={css.lineBuy} d={geo.buy} />
            <path className={css.lineSell} d={geo.sell} />
            <text className={css.endBuy} x={geo.right + 8} y={geo.yb} dominantBaseline="middle">
              BUY {pctText(geo.last.buyPct)}
            </text>
            <text className={css.endSell} x={geo.right + 8} y={geo.ys} dominantBaseline="middle">
              SELL {pctText(geo.last.sellPct)}
            </text>
            {hp !== undefined && (
              <g>
                <line className={css.cross} x1={geo.x(hp.tao)} x2={geo.x(hp.tao)} y1={M.top} y2={H - M.bottom} />
                <circle className={css.dotBuy} cx={geo.x(hp.tao)} cy={geo.y(hp.buyPct)} r={4} />
                <circle className={css.dotSell} cx={geo.x(hp.tao)} cy={geo.y(hp.sellPct)} r={4} />
              </g>
            )}
          </svg>
        )}
        {hover !== null && hp !== undefined && geo !== null && (
          <FloatingTip anchor={{ left: hover.left + geo.x(hp.tao), top: hover.top + M.top, width: 0, height: 0 }}>
            <span className="tip-label">Trade {fmtTao(hp.tao, { compact: true })}</span>
            <span className="tip-value">BUY {pctText(hp.buyPct)}</span>
            <span className="tip-value">SELL {pctText(hp.sellPct)}</span>
          </FloatingTip>
        )}
      </div>
    </ChartFrame>
  );
}

function ImpactTableView({ pool, impact, maxTao }: { pool: Pool; impact: ImpactTable | null; maxTao: number }) {
  const snapshot: Record<number, [number, number] | undefined> = impact
    ? { 10: [impact.buy10, impact.sell10], 100: [impact.buy100, impact.sell100], 1000: [impact.buy1000, impact.sell1000] }
    : {};
  const sizes = TABLE_SIZES.filter((t) => t <= Math.max(maxTao, 1000));
  return (
    <table className="tbl">
      <caption className="sr-only">Price impact by trade size: model and server snapshot</caption>
      <thead>
        <tr>
          <th scope="col" className="num">
            Trade
          </th>
          <th scope="col" className="num">
            Buy (model)
          </th>
          <th scope="col" className="num">
            Sell (model)
          </th>
          <th scope="col" className="num">
            Buy (snapshot)
          </th>
          <th scope="col" className="num">
            Sell (snapshot)
          </th>
        </tr>
      </thead>
      <tbody>
        {sizes.map((tao) => {
          const snap = snapshot[tao];
          return (
            <tr key={tao}>
              <td className="num">{sizeText(tao)}</td>
              <td className="num">{pctText(quoteForTao(pool, 'buy', tao)?.impactPct)}</td>
              <td className="num">{pctText(quoteForTao(pool, 'sell', tao)?.impactPct)}</td>
              <td className="num">{pctText(snap?.[0])}</td>
              <td className="num">{pctText(snap?.[1])}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
