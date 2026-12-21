/**
 * Market heatmap: a squarified treemap of the subnets, area by market cap (or
 * pool liquidity), filled on a diverging scale by price change. Labels appear
 * only where they fit, in white or near-black, whichever reads better on the
 * fill. Arrow keys move between cells, Enter opens the subnet; the table view
 * lists the same values. Built from the summaries (refreshed about once a
 * minute), so cells do not shift on every block.
 */
import { useMemo, useState } from 'react';
import type { FocusEvent, KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { Link } from 'wouter';
import type { SubnetSummary, WindowKey } from '../../../shared/types';
import { ROOT_NETUID } from '../../../shared/types';
import { fmtPct, fmtPrice, MINUS } from '../../lib/format';
import { useElementSize, useLocalStorage, useMoney } from '../../lib/hooks';
import { routes } from '../../lib/links';
import { useStore } from '../../lib/store';
import { cssColor, useThemeVersion } from '../../lib/theme';
import { ChartFrame } from '../ChartFrame';
import { cx, Delta, EmptyState, FloatingTip, Segmented } from '../ui';
import type { AnchorRect, SegmentOption } from '../ui';
import { bestInk, divergingDomain, divergingFill, divergingPosition, fillRgb, legendTicks, parseRgb } from './diverging';
import type { Rgb, ScaleColors } from './diverging';
import css from './Explorer.module.css';
import { oneOf } from './persist';
import { neighborIndex, squarify } from './treemap';
import type { Direction, TreemapCell } from './treemap';

type SizeBy = 'marketCap' | 'liquidity';
type ChangeWindow = WindowKey;

const SIZE_OPTIONS: readonly SegmentOption<SizeBy>[] = [
  { value: 'marketCap', label: 'Market cap' },
  { value: 'liquidity', label: 'Liquidity' },
];
const WINDOW_OPTIONS: readonly SegmentOption<ChangeWindow>[] = [
  { value: '1h', label: '1h' },
  { value: '24h', label: '24h' },
  { value: '7d', label: '7d' },
];
const parseSizeBy = oneOf<SizeBy>(['marketCap', 'liquidity']);
const parseWindow = oneOf<ChangeWindow>(['1h', '24h', '7d']);

const SIZE_LABEL: Record<SizeBy, string> = { marketCap: 'market cap', liquidity: 'liquidity' };
const ARROWS: Record<string, Direction> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
/** Near-black ink: text-1 in light; pure black in dark, which keeps 4.5:1 on the mid-green fills. */
const DARK_INK = 'light-dark(var(--text-1), #000)';
const FALLBACK_RGB: Rgb = [128, 128, 128];

interface HeatDatum {
  netuid: number;
  name: string;
  size: number;
  change: number | null;
  /** Diverging scale position, −1…1; null without data. */
  pos: number | null;
  price: number;
  marketCap: number | null;
  liquidity: number;
}

/** Signed percent for labels: "+3.2%", "−1.1%". Direction is in the sign, not only the color. */
function signedPct(v: number | null): string {
  if (v === null) return 'n/a';
  const text = fmtPct(Math.abs(v), { decimals: Math.abs(v) >= 0.1 ? 0 : 1 });
  if (!/[1-9]/.test(text)) return text;
  return `${v > 0 ? '+' : MINUS}${text}`;
}

function heightFor(width: number): number {
  return Math.round(Math.min(640, Math.max(320, width * (width < 640 ? 1.3 : 0.56))));
}

/** Which labels fit in a cell (the cell is inset by 1px on each side). */
function labelLevel(w: number, h: number): 0 | 1 | 2 | 3 {
  if (w >= 150 && h >= 84) return 3;
  if (w >= 92 && h >= 50) return 2;
  if (w >= 46 && h >= 32) return 1;
  return 0;
}

export function Heatmap({ subnets }: { subnets: readonly SubnetSummary[] }) {
  const [sizeBy, setSizeBy] = useLocalStorage<SizeBy>('sv.explorer.heatSize', 'marketCap', parseSizeBy);
  const [win, setWin] = useLocalStorage<ChangeWindow>('sv.explorer.heatWindow', '24h', parseWindow);
  const refreshing = useStore((s) => s.subnetsRefreshing);
  const [boxRef, { width }] = useElementSize<HTMLDivElement>();
  const height = heightFor(width);
  const money = useMoney();

  const { data, excluded, domain } = useMemo(() => {
    const out: HeatDatum[] = [];
    let skipped = 0;
    for (const s of subnets) {
      if (s.netuid === ROOT_NETUID) continue;
      const size = sizeBy === 'marketCap' ? s.marketCap : s.taoIn;
      if (size === null || !(size > 0)) {
        skipped++;
        continue;
      }
      const change = s.windows[win].priceChange;
      out.push({
        netuid: s.netuid,
        name: s.name.trim(),
        size,
        change: typeof change === 'number' && Number.isFinite(change) ? change : null,
        pos: null,
        price: s.price,
        marketCap: s.marketCap,
        liquidity: s.taoIn,
      });
    }
    const d = divergingDomain(out.map((x) => x.change));
    for (const x of out) x.pos = divergingPosition(x.change, d);
    return { data: out, excluded: skipped, domain: d };
  }, [subnets, sizeBy, win]);

  const cells = useMemo(
    () => (width > 0 ? squarify(data.map((d) => ({ value: d.size, data: d })), { x: 0, y: 0, w: width, h: height }) : []),
    [data, width, height],
  );

  const sizeLabel = SIZE_LABEL[sizeBy];
  const table = (): ReactNode => (
    <table className="tbl">
      <caption className="sr-only">
        Subnets by {sizeLabel} with their {win} price change
      </caption>
      <thead>
        <tr>
          <th scope="col">Subnet</th>
          <th scope="col" className="num">
            {sizeBy === 'marketCap' ? 'Market cap' : 'Liquidity'}
          </th>
          <th scope="col" className="num">
            {win} change
          </th>
          <th scope="col" className="num">
            Price
          </th>
        </tr>
      </thead>
      <tbody>
        {[...data]
          .sort((a, b) => b.size - a.size)
          .map((d) => (
            <tr key={d.netuid}>
              <td>
                <Link href={routes.subnet(d.netuid)}>
                  SN{d.netuid}
                  {d.name ? ` · ${d.name}` : ''}
                </Link>
              </td>
              <td className="num">{money(d.size, { compact: true })}</td>
              <td className="num">
                <Delta value={d.change} decimals={1} />
              </td>
              <td className="num">{fmtPrice(d.price, { unit: true })}</td>
            </tr>
          ))}
      </tbody>
    </table>
  );

  return (
    <ChartFrame
      title="Market heatmap"
      subtitle={`Area: ${sizeLabel} · Color: ${win} price change`}
      actions={
        <>
          <Segmented size="sm" ariaLabel="Cell size" value={sizeBy} onChange={setSizeBy} options={SIZE_OPTIONS} />
          <Segmented size="sm" ariaLabel="Change window" value={win} onChange={setWin} options={WINDOW_OPTIONS} />
        </>
      }
      table={table}
      refreshing={refreshing}
      empty={data.length === 0 ? <EmptyState compact title="No subnets to map">Nothing matches the filters, or no market data has loaded yet.</EmptyState> : undefined}
      legend={<HeatLegend domain={domain} win={win} />}
      footer={excluded > 0 ? `${excluded} ${excluded === 1 ? 'subnet has' : 'subnets have'} no ${sizeLabel} and ${excluded === 1 ? 'is' : 'are'} not shown. Root (SN0) has no market.` : 'Root (SN0) has no market and is not shown.'}
    >
      <div ref={boxRef} className={css.heatBox} style={{ height }}>
        {cells.length > 0 && <HeatCells cells={cells} win={win} sizeLabel={sizeLabel} />}
      </div>
    </ChartFrame>
  );
}

function HeatCells({ cells, win, sizeLabel }: { cells: readonly TreemapCell<HeatDatum>[]; win: ChangeWindow; sizeLabel: string }) {
  const money = useMoney();
  const theme = useThemeVersion();
  const [active, setActive] = useState<number | null>(null);
  const [tip, setTip] = useState<{ netuid: number; anchor: AnchorRect } | null>(null);

  // Token colors of the current theme (and colorblind mode) for the label ink;
  // `theme` changes whenever they may have changed.
  const ink = useMemo(() => {
    const rgb = (token: string): Rgb => parseRgb(cssColor(token)) ?? FALLBACK_RGB;
    const colors: ScaleColors = { up: rgb('--up-mark'), down: rgb('--down-mark'), neutral: rgb('--div-neutral') };
    const inks: readonly Rgb[] = [rgb('--text-on-fill'), rgb(DARK_INK)];
    return { colors, inks, neutralInk: bestInk(rgb('--surface-2'), inks) };
  }, [theme]);

  const activeIndex = Math.max(
    0,
    cells.findIndex((c) => c.data.netuid === active),
  );
  const tipCell = tip ? cells.find((c) => c.data.netuid === tip.netuid) : undefined;

  const show = (e: MouseEvent<HTMLElement> | FocusEvent<HTMLElement>, netuid: number): void => {
    const r = e.currentTarget.getBoundingClientRect();
    setTip({ netuid, anchor: { left: r.left, top: r.top, width: r.width, height: r.height } });
  };
  const hide = (): void => setTip(null);

  const onKeyDown = (e: KeyboardEvent<HTMLAnchorElement>, i: number): void => {
    const dir = ARROWS[e.key];
    let next: number;
    if (dir) next = neighborIndex(cells, i, dir);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = cells.length - 1;
    else return;
    e.preventDefault();
    const netuid = cells[next].data.netuid;
    setActive(netuid);
    e.currentTarget.parentElement?.querySelector<HTMLElement>(`[data-netuid="${netuid}"]`)?.focus();
  };

  return (
    <div
      className={css.heatCells}
      role="group"
      aria-label={`Heatmap of ${cells.length} subnets. Arrow keys move between cells, Enter opens one.`}
      onMouseLeave={hide}
    >
      {cells.map((c, i) => {
        const d = c.data;
        const w = Math.max(0, c.w - 2);
        const h = Math.max(0, c.h - 2);
        const level = labelLevel(w, h);
        const inkIndex = d.pos === null ? ink.neutralInk : bestInk(fillRgb(d.pos, ink.colors), ink.inks);
        const change = signedPct(d.change);
        return (
          <Link
            key={d.netuid}
            href={routes.subnet(d.netuid)}
            data-netuid={d.netuid}
            className={cx(css.heatCell, inkIndex === 0 ? css.inkLight : css.inkDark, level === 3 && css.heatLarge, level === 0 && css.heatTiny)}
            style={{ left: c.x + 1, top: c.y + 1, width: w, height: h, background: divergingFill(d.pos) }}
            tabIndex={i === activeIndex ? 0 : -1}
            aria-label={`SN${d.netuid}${d.name ? ` ${d.name}` : ''} ${d.change === null ? 'no data' : change} over ${win}, ${sizeLabel} ${money(d.size, { compact: true })}`}
            onMouseEnter={(e) => show(e, d.netuid)}
            onFocus={(e) => {
              setActive(d.netuid);
              show(e, d.netuid);
            }}
            onBlur={hide}
            onKeyDown={(e) => onKeyDown(e, i)}
          >
            {level >= 1 && (
              <span className={css.heatLabel} aria-hidden="true">
                <span className={css.heatId}>SN{d.netuid}</span>
                {level >= 2 && d.name && <span className={css.heatName}>{d.name}</span>}
                <span className={css.heatChange}>{change}</span>
              </span>
            )}
          </Link>
        );
      })}
      {tip && tipCell && (
        <FloatingTip anchor={tip.anchor}>
          <span className="tip-value">
            SN{tipCell.data.netuid}
            {tipCell.data.name ? ` · ${tipCell.data.name}` : ''}
          </span>
          <span className="tip-label">
            {win} <Delta value={tipCell.data.change} decimals={2} /> · price {fmtPrice(tipCell.data.price, { unit: true })}
          </span>
          <span className="tip-label">
            Market cap {money(tipCell.data.marketCap, { compact: true })} · liquidity {money(tipCell.data.liquidity, { compact: true })}
          </span>
        </FloatingTip>
      )}
    </div>
  );
}

/** Legend tick: whole percents when the half-domain is whole ("−10%", "+5%"), else one decimal. */
function fmtTick(t: number, domain: number): string {
  if (t === 0) return '0%';
  const decimals = Number.isInteger(Math.round(domain * 1e6) / 2e4) ? 0 : 1;
  return `${t > 0 ? '+' : MINUS}${fmtPct(Math.abs(t), { decimals })}`;
}

function HeatLegend({ domain, win }: { domain: number; win: ChangeWindow }) {
  const ticks = legendTicks(domain);
  return (
    <div className={css.heatLegend}>
      <div className={css.scale}>
        <span className={css.scaleBar} aria-hidden="true" />
        <span className={css.scaleTicks}>
          {ticks.map((t, i) => (
            <span key={i} className={css.scaleTick}>
              {fmtTick(t, domain)}
            </span>
          ))}
        </span>
        <span className="sr-only">
          Color scale for the {win} price change, from {fmtTick(-domain, domain)} or lower (strongest down color) through 0% (neutral gray) to{' '}
          {fmtTick(domain, domain)} or higher (strongest up color).
        </span>
      </div>
      <span className="legend-item">
        <span className={cx('legend-swatch', css.noData)} aria-hidden="true" />
        No {win} history
      </span>
    </div>
  );
}
