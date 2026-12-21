/**
 * Subnet price chart: timeframe, line or candles, net flow or volume in the
 * lower pane, the slow EMA as a labelled reference line, live last candle.
 * Hover, or focus and ←/→/Home/End, shows a crosshair with a value tooltip
 * (announced for screen readers); the table view lists the candles.
 *
 * Intraday candles are labelled in local time, daily candles as UTC days.
 * Buckets built from a single price sample (older bootstrapped history) say
 * so in the tooltip and the table instead of listing an open, high and low.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { FocusEvent, KeyboardEvent, ReactNode } from 'react';
import type { Candle, SubnetSummary, Timeframe } from '../../../shared/types';
import { ROOT_NETUID } from '../../../shared/types';
import { errorMessage } from '../../lib/api';
import { DASH, fmtPct, fmtPrice, fmtTao, isFiniteNum } from '../../lib/format';
import { useLocalStorage } from '../../lib/hooks';
import { useStore } from '../../lib/store';
import { useThemeVersion } from '../../lib/theme';
import { ChartFrame } from '../ChartFrame';
import { IconChart, IconExternal } from '../icons';
import { oneOf } from '../market/persist';
import { Button, cx, Delta, EmptyState, Loading, Segmented } from '../ui';
import { changeOf, flowValue, fmtBucket, isSampled, isTimeframe, seriesStats, TF_SPAN, TIMEFRAMES, timeBasis } from './candles';
import { PriceChartController } from './chartController';
import type { ChartHover, LowerPane, PriceMode } from './chartController';
import css from './PriceChart.module.css';
import { useLiveCandles } from './useLiveCandles';

const parseTf = (raw: unknown): Timeframe | undefined => (isTimeframe(raw) ? raw : undefined);
const parseMode = oneOf<PriceMode>(['line', 'candles']);
const parseLower = oneOf<LowerPane>(['flow', 'volume']);
const TABLE_ROWS = 300;
/** lightweight-charts' attribution (its in-chart logo is off; see chartController.ts). */
const TRADINGVIEW_URL = 'https://www.tradingview.com/';

const TF_OPTIONS = TIMEFRAMES.map((t) => ({ value: t, label: t, title: `${t} candles, last ${TF_SPAN[t]}` }));
const MODE_OPTIONS = [
  { value: 'line' as const, label: 'Line' },
  { value: 'candles' as const, label: 'Candles' },
];
const LOWER_OPTIONS = [
  { value: 'flow' as const, label: 'Net flow', title: 'Net TAO flow per candle: inflow up, outflow down' },
  { value: 'volume' as const, label: 'Volume', title: 'Pool volume per candle, both directions' },
];

export function PriceChart({ summary }: { summary: SubnetSummary }) {
  const root = summary.netuid === ROOT_NETUID;
  const [tf, setTf] = useLocalStorage<Timeframe>('sv.subnet.tf', '1h', parseTf);
  const [modePref, setMode] = useLocalStorage<PriceMode>('sv.subnet.mode', 'line', parseMode);
  const [lower, setLower] = useLocalStorage<LowerPane>('sv.subnet.lower', 'flow', parseLower);
  const mode: PriceMode = root ? 'line' : modePref;
  const feed = useLiveCandles(summary.netuid, tf, !root);
  const history = useStore((s) => s.status?.market ?? null);

  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const ctrl = useRef<PriceChartController | null>(null);
  const [hover, setHover] = useState<ChartHover | null>(null);
  const [spoken, setSpoken] = useState('');
  const theme = useThemeVersion();

  useEffect(() => {
    if (host === null) return undefined;
    const c = new PriceChartController(host, { mode, root, fontFamily: getComputedStyle(host).fontFamily, onHover: setHover });
    ctrl.current = c;
    return () => {
      c.destroy();
      ctrl.current = null;
      setHover(null);
    };
  }, [host, mode, root]);

  useEffect(() => {
    ctrl.current?.setData(feed.candles, feed.tf, lower);
  }, [feed.candles, feed.tf, lower, host, mode, root]);

  useEffect(() => {
    ctrl.current?.setEma(summary.emaPrice);
  }, [summary.emaPrice, host, mode, root]);

  useEffect(() => {
    ctrl.current?.applyTheme();
  }, [theme]);

  const candles = feed.candles;
  const n = candles.length;
  const anySampled = useMemo(() => candles.some((_, i) => isSampled(candles, i)), [candles]);
  const symbol = summary.symbol || 'α';
  const valueOf = (c: Candle): number | null => (root ? c.taoIn : c.c);
  const fmtValue = (v: number | null): string => (root ? fmtTao(v) : fmtPrice(v, { unit: true }));
  const stats = seriesStats(candles.map(valueOf));
  const what = root ? 'Root stake' : `SN${summary.netuid} price`;
  const ariaLabel = stats
    ? `${what}, ${feed.tf} candles over ${TF_SPAN[feed.tf]}: ${fmtValue(stats.first)} to ${fmtValue(stats.last)} (${fmtPct(stats.change, { sign: true })}), ` +
      `high ${fmtValue(stats.high)}, low ${fmtValue(stats.low)}. Arrow keys step through the candles.`
    : `${what}: no data`;

  const describe = (i: number): string => {
    const c = candles[i];
    const flow = lower === 'flow' ? flowValue(c) : c.volTao;
    const lowerText = lower === 'flow' ? `net flow ${fmtTao(flow, { sign: true })}` : `volume ${fmtTao(flow)}`;
    return `${fmtBucket(c.t, feed.tf)}: ${root ? 'root stake' : 'close'} ${fmtValue(valueOf(c))}, ${lowerText}`;
  };

  const step = (i: number): void => {
    const h = ctrl.current?.showIndex(i) ?? null;
    setHover(h);
    if (h !== null) setSpoken(describe(h.index));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (n === 0) return;
    const cur = hover?.index ?? n - 1;
    let next: number | null = null;
    if (e.key === 'ArrowLeft') next = Math.max(0, cur - 1);
    else if (e.key === 'ArrowRight') next = Math.min(n - 1, cur + 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = n - 1;
    else if (e.key === 'Escape') {
      ctrl.current?.clearCrosshair();
      setHover(null);
      return;
    }
    if (next === null) return;
    e.preventDefault();
    step(next);
  };

  const onFocus = (e: FocusEvent<HTMLDivElement>): void => {
    if (n > 0 && hover === null && e.currentTarget.matches(':focus-visible')) step(n - 1);
  };

  const onBlur = (): void => {
    ctrl.current?.clearCrosshair();
    setHover(null);
  };

  let empty: ReactNode = undefined;
  if (feed.loading) {
    empty = (
      <div className={css.placeholder}>
        <Loading label="Loading price history…" />
      </div>
    );
  } else if (n === 0 && feed.error !== null) {
    empty = (
      <div className={css.placeholder}>
        <EmptyState
          compact
          icon={<IconChart size={24} />}
          title="Price history unavailable"
          action={
            <Button size="sm" onClick={feed.reload}>
              Retry
            </Button>
          }
        >
          {errorMessage(feed.error)}
        </EmptyState>
      </div>
    );
  } else if (n === 0) {
    const building = history !== null && !history.historyReady;
    empty = (
      <div className={css.placeholder}>
        <EmptyState compact icon={<IconChart size={24} />} title="No price history yet">
          {building
            ? `The server is still building price history (${fmtPct(history.historyProgress, { decimals: 0 })} done). Candles appear as it fills in.`
            : 'Candles appear once the server has recorded prices for this subnet.'}
        </EmptyState>
      </div>
    );
  }

  const hovered = hover !== null ? candles[hover.index] : undefined;
  const flip = hover !== null && host !== null && hover.x > host.clientWidth / 2;

  return (
    <ChartFrame
      className={css.frame}
      title={root ? 'Root stake' : 'Price'}
      subtitle={`${feed.tf} candles · last ${TF_SPAN[feed.tf]} · ${timeBasis(feed.tf)}${root ? '' : ' · live'}`}
      refreshing={feed.switching}
      empty={empty}
      actions={
        <>
          <Segmented size="sm" ariaLabel="Timeframe" value={tf} onChange={setTf} options={TF_OPTIONS} />
          {!root && <Segmented size="sm" ariaLabel="Price style" value={mode} onChange={setMode} options={MODE_OPTIONS} />}
          <Segmented size="sm" ariaLabel="Lower pane" value={lower} onChange={setLower} options={LOWER_OPTIONS} />
          <Button size="sm" variant="ghost" onClick={() => ctrl.current?.fit()} title="Show all candles">
            Fit
          </Button>
        </>
      }
      legend={<Legend root={root} mode={mode} lower={lower} ema={root ? null : summary.emaPrice} sampled={anySampled} />}
      table={() => <CandleTable candles={candles} tf={feed.tf} root={root} lower={lower} symbol={symbol} />}
    >
      <div
        className={css.chart}
        role="img"
        aria-label={ariaLabel}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onFocus={onFocus}
        onBlur={onBlur}
      >
        <div ref={setHost} className={css.canvas} />
        {hovered !== undefined && hover !== null && (
          <div className={cx(css.tip, flip && css.tipFlip)} style={{ left: hover.x }} aria-hidden="true">
            <CandleTip
              candle={hovered}
              prev={candles[hover.index - 1]}
              sampled={isSampled(candles, hover.index)}
              tf={feed.tf}
              root={root}
              mode={mode}
              lower={lower}
            />
          </div>
        )}
      </div>
      <div className="sr-only" aria-live="polite">
        {spoken}
      </div>
    </ChartFrame>
  );
}

function TipRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={css.tipRow}>
      <span className={css.tipLabel}>{label}</span>
      <span className={css.tipValue}>{children}</span>
    </div>
  );
}

function SignedFlow({ tao }: { tao: number | null }) {
  if (!isFiniteNum(tao) || tao === 0) return <>{fmtTao(tao)}</>;
  return (
    <span className={tao > 0 ? 't-up' : 't-down'}>
      {tao > 0 ? '▲ ' : '▼ '}
      {fmtTao(Math.abs(tao))} {tao > 0 ? 'in' : 'out'}
    </span>
  );
}

function CandleTip({
  candle: c,
  prev,
  sampled,
  tf,
  root,
  mode,
  lower,
}: {
  candle: Candle;
  prev: Candle | undefined;
  /** A single-sample bucket (isSampled): no open, high or low to list. */
  sampled: boolean;
  tf: Timeframe;
  root: boolean;
  mode: PriceMode;
  lower: LowerPane;
}) {
  const change = root ? changeOf(prev?.taoIn, c.taoIn) : changeOf(prev?.c ?? c.o, c.c);
  return (
    <>
      <div className={css.tipTime}>
        {fmtBucket(c.t, tf)}
        {tf === '1d' && ' · UTC day'}
      </div>
      {root ? (
        <TipRow label="Root stake">{fmtTao(c.taoIn)}</TipRow>
      ) : mode === 'candles' && sampled ? (
        <>
          <TipRow label="Price">{fmtPrice(c.c, { unit: true })}</TipRow>
          <div className={css.tipNote}>Sampled once in this bucket: no range inside it. The body starts at the previous close.</div>
        </>
      ) : mode === 'candles' ? (
        <>
          <TipRow label="Open">{fmtPrice(c.o)}</TipRow>
          <TipRow label="High">{fmtPrice(c.h)}</TipRow>
          <TipRow label="Low">{fmtPrice(c.l)}</TipRow>
          <TipRow label="Close">{fmtPrice(c.c)}</TipRow>
        </>
      ) : (
        <TipRow label="Price">{fmtPrice(c.c, { unit: true })}</TipRow>
      )}
      <TipRow label="Change">
        <Delta value={change} />
      </TipRow>
      {lower === 'flow' ? (
        <TipRow label="Net flow">
          <SignedFlow tao={flowValue(c)} />
        </TipRow>
      ) : (
        <TipRow label="Volume">{fmtTao(c.volTao)}</TipRow>
      )}
      {(c.buyTao > 0 || c.sellTao > 0) && (
        <TipRow label={root ? 'Stakes / unstakes' : 'Buys / sells'}>
          {fmtTao(c.buyTao, { compact: true })} / {fmtTao(c.sellTao, { compact: true })}
        </TipRow>
      )}
    </>
  );
}

function Legend({
  root,
  mode,
  lower,
  ema,
  sampled,
}: {
  root: boolean;
  mode: PriceMode;
  lower: LowerPane;
  ema: number | null;
  /** Some candles are single-sample buckets (older, bootstrapped history). */
  sampled: boolean;
}) {
  return (
    <>
      {root ? (
        <span className="legend-item">
          <span className="legend-line bg-series-1" />
          Root stake (TAO)
        </span>
      ) : mode === 'line' ? (
        <span className="legend-item">
          <span className="legend-line bg-series-1" />
          Price (TAO per alpha)
        </span>
      ) : (
        <>
          <span className="legend-item">
            <span className={cx(css.candleKey, css.candleUp)} />
            Up candle (light)
          </span>
          <span className="legend-item">
            <span className={cx(css.candleKey, css.candleDown)} />
            Down candle (solid)
          </span>
          {sampled && <span className="legend-item">No wicks: older history, sampled once per candle</span>}
        </>
      )}
      {ema !== null && (
        <span className="legend-item">
          <span className="legend-ref" />
          Slow EMA {fmtPrice(ema, { unit: true })}
        </span>
      )}
      {lower === 'flow' ? (
        <>
          <span className="legend-item">
            <span className={cx('legend-swatch', css.swUp)} />
            {root ? 'Net stake in (▲)' : 'Net inflow (▲)'}
          </span>
          <span className="legend-item">
            <span className={cx('legend-swatch', css.swDown)} />
            {root ? 'Net stake out (▼)' : 'Net outflow (▼)'}
          </span>
        </>
      ) : (
        <span className="legend-item">
          <span className="legend-swatch bg-series-other" />
          Volume (TAO)
        </span>
      )}
      <a className={css.attribution} href={TRADINGVIEW_URL} target="_blank" rel="noopener noreferrer">
        Charts by TradingView
        <IconExternal size={12} />
      </a>
    </>
  );
}

function CandleTable({
  candles,
  tf,
  root,
  lower,
  symbol,
}: {
  candles: readonly Candle[];
  tf: Timeframe;
  root: boolean;
  lower: LowerPane;
  symbol: string;
}) {
  const start = Math.max(0, candles.length - TABLE_ROWS);
  const rows: Array<{ c: Candle; prev: Candle | undefined; sampled: boolean }> = [];
  for (let i = candles.length - 1; i >= start; i--) rows.push({ c: candles[i], prev: candles[i - 1], sampled: !root && isSampled(candles, i) });
  const daily = tf === '1d';
  return (
    <>
      <table className="tbl">
        <caption className="sr-only">
          {root ? 'Root stake' : `Price in TAO per ${symbol}`} by {tf} candle, newest first, {daily ? 'by UTC day' : 'times in your local time zone'}.
          {!root && ' Candles sampled once in their bucket have no open, high or low.'}
        </caption>
        <thead>
          <tr>
            <th scope="col">{daily ? 'Day (UTC)' : 'Time'}</th>
            {root ? (
              <th scope="col" className="num">
                Root stake
              </th>
            ) : (
              <>
                <th scope="col" className="num">
                  Open
                </th>
                <th scope="col" className="num">
                  High
                </th>
                <th scope="col" className="num">
                  Low
                </th>
                <th scope="col" className="num">
                  Close
                </th>
              </>
            )}
            <th scope="col" className="num">
              Change
            </th>
            <th scope="col" className="num">
              {lower === 'flow' ? 'Net flow' : 'Volume'}
            </th>
            <th scope="col" className="num">
              {root ? 'Stakes' : 'Buys'}
            </th>
            <th scope="col" className="num">
              {root ? 'Unstakes' : 'Sells'}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ c, prev, sampled }) => (
            <tr key={c.t}>
              <td className="t-muted">
                {fmtBucket(c.t, tf)}
                {sampled && <span className={css.sampledMark}> · sampled</span>}
              </td>
              {root ? (
                <td className="num">{fmtTao(c.taoIn)}</td>
              ) : sampled ? (
                <>
                  <td className="num t-muted">{DASH}</td>
                  <td className="num t-muted">{DASH}</td>
                  <td className="num t-muted">{DASH}</td>
                  <td className="num">{fmtPrice(c.c)}</td>
                </>
              ) : (
                <>
                  <td className="num">{fmtPrice(c.o)}</td>
                  <td className="num">{fmtPrice(c.h)}</td>
                  <td className="num">{fmtPrice(c.l)}</td>
                  <td className="num">{fmtPrice(c.c)}</td>
                </>
              )}
              <td className="num">
                <Delta value={root ? changeOf(prev?.taoIn, c.taoIn) : changeOf(prev?.c ?? c.o, c.c)} arrow={false} />
              </td>
              <td className="num">{lower === 'flow' ? fmtTao(flowValue(c), { sign: true }) : fmtTao(c.volTao)}</td>
              <td className="num">{fmtTao(c.buyTao)}</td>
              <td className="num">{fmtTao(c.sellTao)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {start > 0 && (
        <p className={css.tableNote}>
          Newest {TABLE_ROWS} of {candles.length} candles.
        </p>
      )}
    </>
  );
}
