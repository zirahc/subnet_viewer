/**
 * One lightweight-charts instance for the price chart: a main pane (price as
 * a line with a 10% wash, or candles: up lightly filled, down solid; on root
 * the TAO staked on root) with the EMA reference line, and a second pane with
 * net flow or volume bars. Applies candles (incrementally for live ticks) and
 * theme colors, and reports the candle under the crosshair.
 */
import { AreaSeries, CandlestickSeries, ColorType, createChart, CrosshairMode, LastPriceAnimationMode, LineStyle, TickMarkType } from 'lightweight-charts';
import type {
  AreaData,
  CandlestickData,
  DeepPartial,
  IChartApi,
  ISeriesApi,
  MouseEventParams,
  SeriesPartialOptions,
  Time,
  TimeChartOptions,
  WhitespaceData,
} from 'lightweight-charts';
import type { Candle, Timeframe } from '../../../shared/types';
import { fmtPrice, fmtTao, isFiniteNum } from '../../lib/format';
import { cssColor } from '../../lib/theme';
import { flowValue, fmtAxisTick, fmtBucket, tickUpdateFrom, toChartTime } from './candles';
import type { AxisTick } from './candles';
import { FlowBarsView, RefLine } from './chartPlugins';
import type { FlowBarData, FlowBarsOptions } from './chartPlugins';

export type PriceMode = 'line' | 'candles';
export type LowerPane = 'flow' | 'volume';

export interface ChartHover {
  /** Index into the candles last passed to setData. */
  index: number;
  /** Crosshair x in CSS pixels from the chart's left edge. */
  x: number;
}

export interface PriceChartSetup {
  mode: PriceMode;
  /** Root plots the TAO staked on root instead of its constant price. */
  root: boolean;
  fontFamily: string;
  onHover: (hover: ChartHover | null) => void;
}

type FlowSeries = ISeriesApi<'Custom', Time, FlowBarData | WhitespaceData<Time>, FlowBarsOptions, SeriesPartialOptions<FlowBarsOptions>>;

const TICK_KIND: Record<TickMarkType, AxisTick> = {
  [TickMarkType.Year]: 'year',
  [TickMarkType.Month]: 'month',
  [TickMarkType.DayOfMonth]: 'day',
  [TickMarkType.Time]: 'time',
  [TickMarkType.TimeWithSeconds]: 'time',
};

const MAIN_STRETCH = 3;
const LOWER_STRETCH = 1;

const priceFormatter = (p: number): string => fmtPrice(p);
const stakeFormatter = (v: number): string => fmtTao(v, { compact: true });
const flowFormatter = (v: number): string => fmtTao(v, { compact: true, sign: true });

export class PriceChartController {
  private readonly chart: IChartApi;
  private readonly area: ISeriesApi<'Area'> | null = null;
  private readonly bars: ISeriesApi<'Candlestick'> | null = null;
  private readonly lower: FlowSeries;
  private readonly ema: RefLine | null = null;
  private readonly setup: PriceChartSetup;
  private candles: readonly Candle[] = [];
  /** Chart time (seconds) → candle index. */
  private index = new Map<number, number>();
  private tf: Timeframe | null = null;
  private lowerMode: LowerPane = 'flow';

  constructor(host: HTMLElement, setup: PriceChartSetup) {
    this.setup = setup;
    this.chart = createChart(host, {
      autoSize: true,
      layout: { attributionLogo: true, panes: { enableResize: false } },
      rightPriceScale: { borderVisible: false },
      timeScale: {
        rightOffset: 2,
        fixLeftEdge: true,
        lockVisibleTimeRangeOnResize: true,
        secondsVisible: false,
        tickMarkFormatter: (time: Time, type: TickMarkType) => (typeof time === 'number' ? fmtAxisTick(time * 1000, TICK_KIND[type]) : null),
      },
      crosshair: {
        mode: CrosshairMode.Magnet,
        vertLine: { width: 1, style: LineStyle.Solid },
        horzLine: { width: 1, style: LineStyle.Solid },
      },
      handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: { mouseWheel: false, pinch: true, axisPressedMouseMove: true, axisDoubleClickReset: true },
      localization: {
        locale: 'en-US',
        timeFormatter: (time: Time) => (typeof time === 'number' && this.tf !== null ? fmtBucket(time * 1000, this.tf) : ''),
      },
    });

    const common = {
      priceLineVisible: false,
      lastValueVisible: true,
      priceFormat: { type: 'custom' as const, formatter: setup.root ? stakeFormatter : priceFormatter, minMove: setup.root ? 0.01 : 1e-9 },
    };
    if (setup.mode === 'candles' && !setup.root) {
      this.bars = this.chart.addSeries(CandlestickSeries, { ...common, wickVisible: true, borderVisible: true }, 0);
    } else {
      this.area = this.chart.addSeries(
        AreaSeries,
        { ...common, lineWidth: 2, crosshairMarkerRadius: 4, crosshairMarkerBorderWidth: 2, lastPriceAnimation: LastPriceAnimationMode.Disabled },
        0,
      );
    }
    this.main().priceScale().applyOptions({ scaleMargins: { top: 0.12, bottom: 0.08 } });

    this.lower = this.chart.addCustomSeries(
      new FlowBarsView(),
      { priceLineVisible: false, lastValueVisible: false, priceFormat: { type: 'custom', formatter: flowFormatter, minMove: 0.01 } },
      1,
    );
    this.lower.priceScale().applyOptions({ scaleMargins: { top: 0.12, bottom: 0.04 } });
    const panes = this.chart.panes();
    panes[0]?.setStretchFactor(MAIN_STRETCH);
    panes[1]?.setStretchFactor(LOWER_STRETCH);

    if (!setup.root) {
      this.ema = new RefLine({
        price: null,
        name: 'EMA',
        format: (p) => fmtPrice(p, { unit: true }),
        lineColor: '',
        textColor: '',
        labelBackground: '',
        fontFamily: setup.fontFamily,
      });
      this.main().attachPrimitive(this.ema);
    }

    this.applyTheme();
    this.chart.subscribeCrosshairMove(this.handleCrosshair);
  }

  destroy(): void {
    this.chart.unsubscribeCrosshairMove(this.handleCrosshair);
    this.chart.remove();
  }

  /** Re-reads every color token (call after a theme change). */
  applyTheme(): void {
    const grid = cssColor('--grid');
    const axis = cssColor('--axis');
    const ink = cssColor('--text-2');
    const surface = cssColor('--surface-1');
    const options: DeepPartial<TimeChartOptions> = {
      layout: {
        background: { type: ColorType.Solid, color: surface },
        textColor: ink,
        fontFamily: this.setup.fontFamily,
        fontSize: 11,
        panes: { separatorColor: grid, separatorHoverColor: cssColor('--surface-3') },
      },
      grid: { vertLines: { visible: false }, horzLines: { color: grid, style: LineStyle.Solid } },
      timeScale: { borderColor: grid },
      crosshair: { vertLine: { color: axis, labelBackgroundColor: ink }, horzLine: { color: axis, labelBackgroundColor: ink } },
    };
    this.chart.applyOptions(options);

    const line = cssColor('--series-1');
    this.area?.applyOptions({
      lineColor: line,
      topColor: cssColor('--series-1', 0.1),
      bottomColor: cssColor('--series-1', 0.1),
      crosshairMarkerBackgroundColor: line,
      crosshairMarkerBorderColor: surface,
    });
    const up = cssColor('--up-mark');
    const down = cssColor('--down-mark');
    this.bars?.applyOptions({
      upColor: cssColor('--up-mark', 0.12),
      downColor: down,
      borderUpColor: up,
      borderDownColor: down,
      wickUpColor: up,
      wickDownColor: down,
    });
    this.lower.applyOptions({ upColor: up, downColor: down, neutralColor: cssColor('--series-other'), baselineColor: axis, color: ink });
    this.ema?.setOptions({ lineColor: ink, textColor: ink, labelBackground: surface });
  }

  setEma(price: number | null): void {
    this.ema?.setOptions({ price: isFiniteNum(price) && price > 0 ? price : null });
  }

  /** Shows candles (oldest first); live-tick changes update only the last bars. */
  setData(candles: readonly Candle[], tf: Timeframe, lower: LowerPane): void {
    const sameShape = tf === this.tf && lower === this.lowerMode;
    const from = sameShape ? tickUpdateFrom(this.candles, candles) : null;
    const refit = tf !== this.tf || this.candles.length === 0;
    this.candles = candles;
    if (!sameShape) {
      this.tf = tf;
      this.lowerMode = lower;
      this.chart.applyOptions({ timeScale: { timeVisible: tf !== '1d' } });
      this.lower.applyOptions({
        signed: lower === 'flow',
        priceFormat: { type: 'custom', formatter: lower === 'flow' ? flowFormatter : stakeFormatter, minMove: 0.01 },
      });
    }

    if (from !== null) {
      for (let i = from; i < candles.length; i++) {
        const c = candles[i];
        this.index.set(toChartTime(c.t), i);
        this.updateMain(c);
        const v = this.lowerValue(c);
        if (v !== null) this.lower.update({ time: toChartTime(c.t), value: v });
      }
      return;
    }

    this.index = new Map(candles.map((c, i) => [toChartTime(c.t), i]));
    if (this.bars !== null) {
      this.bars.setData(candles.map((c): CandlestickData => ({ time: toChartTime(c.t), open: c.o, high: c.h, low: c.l, close: c.c })));
    } else if (this.area !== null) {
      this.area.setData(candles.flatMap((c): AreaData[] => {
        const v = this.mainValue(c);
        return v === null ? [] : [{ time: toChartTime(c.t), value: v }];
      }));
    }
    this.lower.setData(candles.flatMap((c): FlowBarData[] => {
      const v = this.lowerValue(c);
      return v === null ? [] : [{ time: toChartTime(c.t), value: v }];
    }));
    if (refit && candles.length > 0) this.chart.timeScale().fitContent();
  }

  /** Moves the crosshair to candle `i` (keyboard), scrolling it into view. */
  showIndex(i: number): ChartHover | null {
    const c = this.candles[i];
    const value = c === undefined ? null : this.mainValue(c);
    if (c === undefined || value === null) return null;
    const ts = this.chart.timeScale();
    const range = ts.getVisibleLogicalRange();
    if (range !== null && (i < range.from || i > range.to)) {
      const half = (range.to - range.from) / 2;
      ts.setVisibleLogicalRange({ from: i - half, to: i + half });
    }
    const time = toChartTime(c.t);
    this.chart.setCrosshairPosition(value, time, this.main());
    const x = ts.timeToCoordinate(time);
    return x === null ? null : { index: i, x };
  }

  clearCrosshair(): void {
    this.chart.clearCrosshairPosition();
  }

  fit(): void {
    this.chart.timeScale().fitContent();
  }

  private main(): ISeriesApi<'Area'> | ISeriesApi<'Candlestick'> {
    const s = this.bars ?? this.area;
    if (s === null) throw new Error('Price chart has no main series');
    return s;
  }

  private mainValue(c: Candle): number | null {
    if (this.setup.root) return isFiniteNum(c.taoIn) ? c.taoIn : null;
    return c.c;
  }

  private lowerValue(c: Candle): number | null {
    return this.lowerMode === 'flow' ? flowValue(c) : isFiniteNum(c.volTao) ? c.volTao : null;
  }

  private updateMain(c: Candle): void {
    const time = toChartTime(c.t);
    if (this.bars !== null) {
      this.bars.update({ time, open: c.o, high: c.h, low: c.l, close: c.c });
      return;
    }
    const v = this.mainValue(c);
    if (v !== null) this.area?.update({ time, value: v });
  }

  private readonly handleCrosshair = (p: MouseEventParams<Time>): void => {
    const i = p.point !== undefined && typeof p.time === 'number' ? this.index.get(p.time) : undefined;
    this.setup.onHover(i === undefined || p.point === undefined ? null : { index: i, x: p.point.x });
  };
}
