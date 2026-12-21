/**
 * Diverging color scale for % change: --down-mark ↔ --div-neutral ↔ --up-mark,
 * interpolated in OKLab (CSS color-mix). The fill stays a CSS expression of
 * the tokens, so theme and colorblind-mode switches restyle it for free. The
 * OKLab math here mirrors color-mix only to pick the label ink (white or
 * near-black) with the better contrast on each fill.
 */

export type Rgb = readonly [number, number, number];

/** Symmetric domain steps (fractions) the scale snaps to. */
const NICE_STEPS = [0.01, 0.02, 0.03, 0.05, 0.1, 0.15, 0.2, 0.3, 0.5, 1, 2, 5];

/**
 * Domain (fraction) for a symmetric scale: the 90th percentile of |change|,
 * snapped up to a nice step, so a few outliers saturate instead of washing
 * everything else out.
 */
export function divergingDomain(values: ReadonlyArray<number | null | undefined>): number {
  const abs = values
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    .map(Math.abs)
    .sort((a, b) => a - b);
  if (abs.length === 0) return NICE_STEPS[4];
  const p90 = abs[Math.min(abs.length - 1, Math.floor(abs.length * 0.9))];
  return NICE_STEPS.find((s) => s >= p90) ?? NICE_STEPS[NICE_STEPS.length - 1];
}

/** Position on the scale, −1 (full down) … 0 (neutral) … +1 (full up); null for no data. */
export function divergingPosition(change: number | null | undefined, domain: number): number | null {
  if (typeof change !== 'number' || !Number.isFinite(change) || !(domain > 0)) return null;
  return Math.max(-1, Math.min(1, change / domain));
}

/** Weight (0–100, whole percent) of the pole color in the mix. */
export function poleWeight(pos: number): number {
  return Math.round(Math.abs(pos) * 100);
}

/** CSS fill for a scale position: color-mix of the pole token with the neutral token in OKLab. */
export function divergingFill(pos: number | null): string {
  if (pos === null) return 'var(--surface-2)';
  const pole = pos >= 0 ? 'var(--up-mark)' : 'var(--down-mark)';
  return `color-mix(in oklab, ${pole} ${poleWeight(pos)}%, var(--div-neutral))`;
}

// ---------------------------------------------------------------------------
// Color math (sRGB ↔ OKLab, WCAG contrast)
// ---------------------------------------------------------------------------

/** Parses "rgb(r, g, b)" / "rgba(r, g, b, a)" (what cssColor returns); alpha is ignored. */
export function parseRgb(css: string): Rgb | null {
  const m = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i.exec(css.trim());
  if (!m) return null;
  const c = (s: string): number => Math.max(0, Math.min(255, Number(s)));
  return [c(m[1]), c(m[2]), c(m[3])];
}

const toLinear = (c: number): number => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};

const fromLinear = (v: number): number => {
  const c = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, c * 255));
};

function rgbToOklab([r, g, b]: Rgb): [number, number, number] {
  const lr = toLinear(r);
  const lg = toLinear(g);
  const lb = toLinear(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function oklabToRgb([L, a, b]: readonly [number, number, number]): Rgb {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    fromLinear(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    fromLinear(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    fromLinear(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

/** Like color-mix(in oklab, a weightA%, b) for opaque colors; weightA is 0..1. */
export function mixOklab(a: Rgb, b: Rgb, weightA: number): Rgb {
  const t = Math.max(0, Math.min(1, weightA));
  const A = rgbToOklab(a);
  const B = rgbToOklab(b);
  return oklabToRgb([A[0] * t + B[0] * (1 - t), A[1] * t + B[1] * (1 - t), A[2] * t + B[2] * (1 - t)]);
}

export function relativeLuminance([r, g, b]: Rgb): number {
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/** WCAG 2 contrast ratio, 1..21. */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Index of the ink with the highest contrast on `fill`. */
export function bestInk(fill: Rgb, inks: readonly Rgb[]): number {
  let best = 0;
  let bestRatio = -1;
  inks.forEach((ink, i) => {
    const r = contrastRatio(fill, ink);
    if (r > bestRatio) {
      bestRatio = r;
      best = i;
    }
  });
  return best;
}

export interface ScaleColors {
  up: Rgb;
  down: Rgb;
  neutral: Rgb;
}

/** The fill divergingFill(pos) renders, computed in JS (for picking the label ink). */
export function fillRgb(pos: number, colors: ScaleColors): Rgb {
  return mixOklab(pos >= 0 ? colors.up : colors.down, colors.neutral, poleWeight(pos) / 100);
}

/** Legend ticks for a symmetric domain: −d, −d/2, 0, +d/2, +d. */
export function legendTicks(domain: number): number[] {
  return [-domain, -domain / 2, 0, domain / 2, domain];
}
