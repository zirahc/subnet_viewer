/**
 * Pool flow of the feed, per minute over the last 15 minutes: buys above the
 * zero line, sells below (a diverging bar chart on one axis). Minutes the feed
 * has not fully loaded are hatched instead of reading as zero.
 */
import { useId, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { fmtTao, MINUS } from '../../lib/format';
import { useElementSize } from '../../lib/hooks';
import { ChartFrame } from '../ChartFrame';
import { cx, EmptyState, FloatingTip } from '../ui';
import type { AnchorRect } from '../ui';
import css from './Feed.module.css';
import { FLOW_MINUTES, flowDomain } from './flow';
import type { FlowBucket, FlowSummary } from './flow';

const HEIGHT = 132;
const PAD_TOP = 8;
const AXIS_H = 20;
const GUTTER = 52;
const MAX_BAR = 24;
const RADIUS = 4;

const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function minuteLabel(b: FlowBucket, last: boolean): string {
  return last ? 'now' : clock.format(b.start);
}

const tickNum = new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 });

/** Axis label without padding decimals: "+τ2,000", "−τ12.5", "+τ12.5K". */
function tickLabel(v: number): string {
  if (v === 0) return '0';
  const abs = Math.abs(v);
  return `${v > 0 ? '+' : MINUS}${abs >= 1e4 ? fmtTao(abs, { compact: true }) : `τ${tickNum.format(abs)}`}`;
}

function signedTao(v: number): string {
  if (v === 0) return fmtTao(0);
  return `${v > 0 ? '+' : MINUS}${fmtTao(Math.abs(v))}`;
}

/** Bar from the zero line to `end`, rounded only at the data end. */
function barPath(x: number, w: number, zero: number, end: number): string {
  const up = end < zero;
  const len = Math.abs(zero - end);
  const r = Math.min(RADIUS, w / 2, len);
  const tip = up ? end + r : end - r;
  return `M${x},${zero}V${tip}Q${x},${end} ${x + r},${end}H${x + w - r}Q${x + w},${end} ${x + w},${tip}V${zero}Z`;
}

function Net({ value }: { value: number }) {
  const dir = value > 0 ? 'up' : value < 0 ? 'down' : 'flat';
  return (
    <span className={cx('delta', `delta-${dir}`)}>
      {dir !== 'flat' && (
        <span className="delta-mark" aria-hidden="true">
          {dir === 'up' ? '▲' : '▼'}
        </span>
      )}
      {dir !== 'flat' && <span className="sr-only">{dir === 'up' ? 'net buying ' : 'net selling '}</span>}
      {fmtTao(Math.abs(value))}
    </span>
  );
}

function coverageNote(b: FlowBucket): string | null {
  if (b.coverage === 'none') return 'Not loaded';
  if (b.coverage === 'partial') return 'Partly loaded';
  return null;
}

function FlowTable({ summary }: { summary: FlowSummary }) {
  return (
    <table className="tbl">
      <thead>
        <tr>
          <th scope="col">Minute</th>
          <th scope="col" className="num">
            Buys
          </th>
          <th scope="col" className="num">
            #
          </th>
          <th scope="col" className="num">
            Sells
          </th>
          <th scope="col" className="num">
            #
          </th>
          <th scope="col" className="num">
            Net
          </th>
          <th scope="col">Data</th>
        </tr>
      </thead>
      <tbody>
        {[...summary.buckets].reverse().map((b, i) => (
          <tr key={b.start}>
            <td>{minuteLabel(b, i === 0)}</td>
            <td className="num">{b.coverage === 'none' ? '—' : fmtTao(b.buyTao)}</td>
            <td className="num">{b.coverage === 'none' ? '—' : b.buys}</td>
            <td className="num">{b.coverage === 'none' ? '—' : fmtTao(b.sellTao)}</td>
            <td className="num">{b.coverage === 'none' ? '—' : b.sells}</td>
            <td className="num">{b.coverage === 'none' ? '—' : signedTao(b.buyTao - b.sellTao)}</td>
            <td>{coverageNote(b) ?? 'Complete'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function FlowStrip({ summary, refreshing }: { summary: FlowSummary; refreshing: boolean }) {
  const [sizeRef, size] = useElementSize<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const [anchor, setAnchor] = useState<AnchorRect | null>(null);
  const hits = useRef<Array<SVGRectElement | null>>([]);
  const hatchId = useId().replace(/:/g, '');
  const tipId = useId();

  const { buckets } = summary;
  const n = buckets.length;
  const domain = flowDomain(buckets);
  const width = Math.max(0, size.width);
  const plotW = Math.max(0, width - GUTTER);
  const colW = n > 0 ? plotW / n : 0;
  const barW = Math.max(2, Math.min(MAX_BAR, colW - 6));
  const plotH = HEIGHT - PAD_TOP - AXIS_H;
  const zero = PAD_TOP + plotH / 2;
  const half = plotH / 2;
  const y = (v: number): number => zero - (v / domain) * half;
  const ticks = [domain, domain / 2, 0, -domain / 2, -domain];
  const anyGap = buckets.some((b) => b.coverage !== 'full');
  const narrow = width < 420;

  const show = (i: number): void => {
    const el = hits.current[i];
    setActive(i);
    if (!el) return;
    const r = el.getBoundingClientRect();
    setAnchor({ left: r.left, top: r.top, width: r.width, height: r.height });
  };
  const hide = (): void => {
    setActive(null);
    setAnchor(null);
  };
  const onKey = (e: ReactKeyboardEvent<SVGSVGElement>): void => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      const cur = active ?? n - 1;
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : Math.min(n - 1, Math.max(0, cur + (e.key === 'ArrowLeft' ? -1 : 1)));
      show(next);
    } else if (e.key === 'Escape') {
      hide();
    }
  };

  const tip = active !== null && anchor !== null ? buckets[active] : null;
  const empty = summary.complete && summary.buys + summary.sells === 0;

  return (
    <ChartFrame
      title="Pool flow"
      subtitle={
        <span className={css.flowSummary}>
          <span>Last {FLOW_MINUTES} min, rows matching the filters, root excluded</span>
          <span>
            ▲ Buys {fmtTao(summary.buyTao)} ({summary.buys})
          </span>
          <span>
            ▼ Sells {fmtTao(summary.sellTao)} ({summary.sells})
          </span>
          <span>
            Net <Net value={summary.buyTao - summary.sellTao} />
          </span>
        </span>
      }
      refreshing={refreshing}
      table={() => <FlowTable summary={summary} />}
      empty={empty ? <EmptyState compact title="No pool trades in the last 15 minutes for these filters." /> : undefined}
      legend={
        <>
          <span className="legend-item">
            <span className={cx('legend-swatch', css.swatchUp)} />▲ Buys
          </span>
          <span className="legend-item">
            <span className={cx('legend-swatch', css.swatchDown)} />▼ Sells
          </span>
          {anyGap && (
            <span className="legend-item">
              <span className={cx('legend-swatch', css.swatchHatch)} />
              Not fully loaded
            </span>
          )}
        </>
      }
    >
      {/* The plot's height is held before its width is measured, so nothing below jumps. */}
      <div ref={sizeRef} className={css.flowPlot} style={{ minHeight: HEIGHT }}>
        {width > 0 && (
          <svg
            className={css.flowSvg}
            width={width}
            height={HEIGHT}
            role="group"
            tabIndex={0}
            aria-label={`Pool flow per minute. Use the arrow keys to read each minute. Buys ${fmtTao(summary.buyTao)}, sells ${fmtTao(summary.sellTao)}.`}
            aria-describedby={tip ? tipId : undefined}
            onKeyDown={onKey}
            onBlur={hide}
            onPointerLeave={hide}
          >
            <defs>
              <pattern id={hatchId} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                <line x1="0" y1="0" x2="0" y2="6" className={css.hatch} />
              </pattern>
            </defs>
            <rect className={css.plotFrame} x={GUTTER - 4} y={1} width={plotW + 4} height={HEIGHT - 2} rx={RADIUS} />
            {active !== null && <rect className={css.colActive} x={GUTTER + active * colW} y={PAD_TOP} width={colW} height={plotH} />}
            {buckets.map((b, i) =>
              b.coverage === 'full' ? null : (
                <rect key={`gap-${b.start}`} x={GUTTER + i * colW + 1} y={PAD_TOP} width={Math.max(0, colW - 2)} height={plotH} fill={`url(#${hatchId})`} />
              ),
            )}
            {ticks.map((t) => (
              <g key={t}>
                <line className={t === 0 ? css.zeroLine : css.gridline} x1={GUTTER} x2={width} y1={Math.round(y(t)) + 0.5} y2={Math.round(y(t)) + 0.5} />
                <text className={css.tick} x={GUTTER - 8} y={y(t)} dy="0.32em" textAnchor="end">
                  {tickLabel(t)}
                </text>
              </g>
            ))}
            {buckets.map((b, i) => {
              const x = GUTTER + i * colW + (colW - barW) / 2;
              const up = b.buyTao > 0 ? Math.min(y(b.buyTao), zero - 1) : null;
              const down = b.sellTao > 0 ? Math.max(y(-b.sellTao), zero + 1) : null;
              return (
                <g key={b.start}>
                  {up !== null && <path className={css.barUp} d={barPath(x, barW, zero, up)} />}
                  {down !== null && <path className={css.barDown} d={barPath(x, barW, zero, down)} />}
                </g>
              );
            })}
            {buckets.map((b, i) => {
              const last = i === n - 1;
              const labelled = last || (narrow ? i === 0 || i === Math.floor(n / 2) : new Date(b.start).getMinutes() % 5 === 0);
              return labelled ? (
                <text key={`x-${b.start}`} className={css.tick} x={GUTTER + i * colW + colW / 2} y={HEIGHT - 4} textAnchor="middle">
                  {minuteLabel(b, last)}
                </text>
              ) : null;
            })}
            {buckets.map((b, i) => (
              <rect
                key={`hit-${b.start}`}
                ref={(el) => {
                  hits.current[i] = el;
                }}
                className={css.hit}
                x={GUTTER + i * colW}
                y={PAD_TOP}
                width={colW}
                height={plotH}
                onPointerEnter={() => show(i)}
              />
            ))}
          </svg>
        )}
        {tip && anchor && (
          <FloatingTip anchor={anchor} id={tipId}>
            <span className="tip-label">
              {clock.format(tip.start)}
              {active === n - 1 ? ' (in progress)' : ''}
            </span>
            {tip.coverage === 'none' ? (
              <span className="tip-value">Not loaded</span>
            ) : (
              <>
                <span className="tip-value">
                  ▲ Buys {fmtTao(tip.buyTao)} · {tip.buys}
                </span>
                <span className="tip-value">
                  ▼ Sells {fmtTao(tip.sellTao)} · {tip.sells}
                </span>
                <span className="tip-label">Net {signedTao(tip.buyTao - tip.sellTao)}</span>
                {tip.coverage === 'partial' && <span className="tip-label">Partly loaded: load older rows for the rest.</span>}
              </>
            )}
          </FloatingTip>
        )}
      </div>
    </ChartFrame>
  );
}
