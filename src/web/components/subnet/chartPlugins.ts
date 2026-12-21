/**
 * lightweight-charts plugins for the price chart:
 * - FlowBars, a histogram drawn to the chart's bar spec: at most 24px wide
 *   with 2px gaps, 4px rounded data ends, square ends on the zero baseline,
 *   and a 1px baseline (the built-in histogram has square ends only);
 * - RefLine, a 1.5px dashed reference line with a "name value" label (built-in
 *   price lines only come in whole pixel widths). When the price is outside the
 *   visible range only the label shows, pinned to that edge with an arrow.
 */
import { customSeriesDefaultOptions } from 'lightweight-charts';
import type {
  CustomData,
  CustomSeriesOptions,
  CustomSeriesWhitespaceData,
  ICustomSeriesPaneRenderer,
  ICustomSeriesPaneView,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  PaneRendererCustomData,
  PriceToCoordinateConverter,
  SeriesAttachedParameter,
  SeriesType,
  Time,
} from 'lightweight-charts';

type DrawTarget = Parameters<ICustomSeriesPaneRenderer['draw']>[0];

const MAX_BAR_PX = 24;
const BAR_GAP_PX = 2;
const BAR_RADIUS_PX = 4;

function barPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, radii: number[]): void {
  if (typeof ctx.roundRect === 'function') ctx.roundRect(x, y, w, h, radii);
  else ctx.rect(x, y, w, h);
}

// ---------------------------------------------------------------------------
// FlowBars
// ---------------------------------------------------------------------------

export interface FlowBarData extends CustomData<Time> {
  value: number;
}

export interface FlowBarsOptions extends CustomSeriesOptions {
  upColor: string;
  downColor: string;
  /** Bar color when `signed` is off (volume). */
  neutralColor: string;
  baselineColor: string;
  /** Color bars by sign (net flow) instead of using neutralColor. */
  signed: boolean;
}

export class FlowBarsView implements ICustomSeriesPaneView<Time, FlowBarData, FlowBarsOptions> {
  private data: PaneRendererCustomData<Time, FlowBarData> | null = null;
  private options: FlowBarsOptions | null = null;
  private readonly paneRenderer: ICustomSeriesPaneRenderer = {
    draw: (target, toY) => this.draw(target, toY),
  };

  renderer(): ICustomSeriesPaneRenderer {
    return this.paneRenderer;
  }

  update(data: PaneRendererCustomData<Time, FlowBarData>, options: FlowBarsOptions): void {
    this.data = data;
    this.options = options;
  }

  /** Autoscale always includes the zero baseline; the value is the "current" one. */
  priceValueBuilder(row: FlowBarData): number[] {
    return [0, row.value];
  }

  isWhitespace(row: FlowBarData | CustomSeriesWhitespaceData<Time>): row is CustomSeriesWhitespaceData<Time> {
    return !Number.isFinite((row as Partial<FlowBarData>).value);
  }

  defaultOptions(): FlowBarsOptions {
    const c = customSeriesDefaultOptions.color;
    return { ...customSeriesDefaultOptions, upColor: c, downColor: c, neutralColor: c, baselineColor: c, signed: true };
  }

  private draw(target: DrawTarget, toY: PriceToCoordinateConverter): void {
    const data = this.data;
    const o = this.options;
    const range = data?.visibleRange ?? null;
    const zero = toY(0);
    if (data === null || o === null || range === null || zero === null) return;
    const spacing = data.barSpacing * Math.max(1, data.conflationFactor);

    target.useBitmapCoordinateSpace(({ context: ctx, horizontalPixelRatio: hpr, verticalPixelRatio: vpr, bitmapSize }) => {
      const baseY = Math.round(zero * vpr);
      const width = Math.max(1, Math.round(Math.max(1, Math.min(MAX_BAR_PX, spacing - BAR_GAP_PX)) * hpr));
      for (let i = range.from; i < range.to; i++) {
        const bar = data.bars[i];
        const v = bar.originalData.value;
        if (!Number.isFinite(v) || v === 0) continue;
        const y = toY(v);
        if (y === null) continue;
        const top = Math.round(y * vpr);
        const height = baseY - top;
        if (height === 0) continue;
        const left = Math.round(bar.x * hpr - width / 2);
        const r = Math.min(BAR_RADIUS_PX * hpr, width / 2, Math.abs(height));
        ctx.fillStyle = o.signed ? (v > 0 ? o.upColor : o.downColor) : o.neutralColor;
        ctx.beginPath();
        if (height > 0) barPath(ctx, left, top, width, height, [r, r, 0, 0]);
        else barPath(ctx, left, baseY, width, -height, [0, 0, r, r]);
        ctx.fill();
      }
      ctx.fillStyle = o.baselineColor;
      ctx.fillRect(0, baseY, bitmapSize.width, Math.max(1, Math.round(vpr)));
    });
  }
}

// ---------------------------------------------------------------------------
// RefLine
// ---------------------------------------------------------------------------

export interface RefLineOptions {
  price: number | null;
  /** Name before the value, e.g. "EMA". */
  name: string;
  format: (price: number) => string;
  lineColor: string;
  textColor: string;
  labelBackground: string;
  fontFamily: string;
}

const LABEL_H = 18;
const LABEL_PAD_X = 6;
const LABEL_LEFT = 8;
const EDGE_GAP = 4;

export class RefLine implements ISeriesPrimitive<Time> {
  private series: ISeriesApi<SeriesType, Time> | null = null;
  private requestUpdate: (() => void) | null = null;
  private opts: RefLineOptions;
  private readonly views: readonly IPrimitivePaneView[];

  constructor(opts: RefLineOptions) {
    this.opts = opts;
    const renderer: IPrimitivePaneRenderer = { draw: (target) => this.draw(target) };
    this.views = [{ zOrder: () => 'top', renderer: () => renderer }];
  }

  attached(param: SeriesAttachedParameter<Time>): void {
    this.series = param.series;
    this.requestUpdate = param.requestUpdate;
  }

  detached(): void {
    this.series = null;
    this.requestUpdate = null;
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return this.views;
  }

  setOptions(patch: Partial<RefLineOptions>): void {
    this.opts = { ...this.opts, ...patch };
    this.requestUpdate?.();
  }

  private draw(target: DrawTarget): void {
    const { price, name, format, lineColor, textColor, labelBackground, fontFamily } = this.opts;
    if (this.series === null || price === null || !Number.isFinite(price)) return;
    const y = this.series.priceToCoordinate(price);
    if (y === null) return;

    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const above = y < 0;
      const below = y > mediaSize.height;
      if (!above && !below) {
        ctx.save();
        ctx.strokeStyle = lineColor;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(mediaSize.width, y);
        ctx.stroke();
        ctx.restore();
      }

      const text = `${above ? '▲ ' : below ? '▼ ' : ''}${name} ${format(price)}`;
      ctx.font = `500 11px ${fontFamily}`;
      const w = Math.ceil(ctx.measureText(text).width) + LABEL_PAD_X * 2;
      const top = Math.min(Math.max(y - LABEL_H / 2, EDGE_GAP), mediaSize.height - LABEL_H - EDGE_GAP);
      ctx.fillStyle = labelBackground;
      ctx.beginPath();
      barPath(ctx, LABEL_LEFT, top, w, LABEL_H, [4, 4, 4, 4]);
      ctx.fill();
      ctx.fillStyle = textColor;
      ctx.textBaseline = 'middle';
      ctx.fillText(text, LABEL_LEFT + LABEL_PAD_X, top + LABEL_H / 2 + 0.5);
    });
  }
}
