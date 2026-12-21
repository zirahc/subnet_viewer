/**
 * Theme: mode (system / light / dark) on html[data-theme], colorblind-safe
 * direction colors on html[data-cvd="on"], and token resolution for canvas.
 *
 * Tokens use light-dark(), so switching the mode only changes color-scheme.
 * Canvas charts cannot read CSS variables: resolve them with cssColor('--token')
 * and re-apply when useThemeVersion() changes (mode switch, CVD toggle or an
 * OS scheme change while in system mode).
 */
import { useSyncExternalStore } from 'react';

export type ThemeMode = 'system' | 'light' | 'dark';
export type Scheme = 'light' | 'dark';

const MODE_KEY = 'sv.theme';
const CVD_KEY = 'sv.cvd';
const MODES: readonly ThemeMode[] = ['system', 'light', 'dark'];

let mode: ThemeMode = 'system';
let cvd = false;
let version = 0;
let initialized = false;
let darkQuery: MediaQueryList | null = null;
const listeners = new Set<() => void>();
const colorCache = new Map<string, string>();

function readMode(): ThemeMode {
  try {
    const v = localStorage.getItem(MODE_KEY);
    return v && (MODES as readonly string[]).includes(v) ? (v as ThemeMode) : 'system';
  } catch {
    return 'system';
  }
}

function readCvd(): boolean {
  try {
    return localStorage.getItem(CVD_KEY) === 'on';
  } catch {
    return false;
  }
}

function store(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage disabled: the choice lasts for this session only.
  }
}

function apply(): void {
  const root = document.documentElement;
  if (mode === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', mode);
  if (cvd) root.setAttribute('data-cvd', 'on');
  else root.removeAttribute('data-cvd');
}

function bump(): void {
  version++;
  colorCache.clear();
  for (const l of listeners) l();
}

/** Applies the saved theme. Call once before the first render. */
export function initTheme(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;
  mode = readMode();
  cvd = readCvd();
  apply();
  if (typeof window.matchMedia === 'function') {
    darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
    darkQuery.addEventListener('change', () => {
      if (mode === 'system') bump();
    });
  }
  window.addEventListener('storage', (e) => {
    if (e.key !== MODE_KEY && e.key !== CVD_KEY) return;
    mode = readMode();
    cvd = readCvd();
    apply();
    bump();
  });
}

export function getThemeMode(): ThemeMode {
  return mode;
}

export function setThemeMode(next: ThemeMode): void {
  if (next === mode) return;
  mode = next;
  store(MODE_KEY, next === 'system' ? null : next);
  apply();
  bump();
}

/** system → light → dark → system. Returns the new mode. */
export function cycleThemeMode(): ThemeMode {
  const next = MODES[(MODES.indexOf(mode) + 1) % MODES.length];
  setThemeMode(next);
  return next;
}

export function getCvd(): boolean {
  return cvd;
}

export function setCvd(on: boolean): void {
  if (on === cvd) return;
  cvd = on;
  store(CVD_KEY, on ? 'on' : null);
  apply();
  bump();
}

/** The scheme actually shown (resolves "system" through the OS preference). */
export function effectiveScheme(): Scheme {
  if (mode !== 'system') return mode;
  return darkQuery?.matches ? 'dark' : 'light';
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const getVersion = (): number => version;

/** Changes whenever resolved colors may have changed; use it as an effect dependency for canvas charts. */
export function useThemeVersion(): number {
  return useSyncExternalStore(subscribeTheme, getVersion, getVersion);
}

export function useThemeMode(): ThemeMode {
  return useSyncExternalStore(subscribeTheme, getThemeMode, getThemeMode);
}

export function useCvd(): boolean {
  return useSyncExternalStore(subscribeTheme, getCvd, getCvd);
}

export function useEffectiveScheme(): Scheme {
  return useSyncExternalStore(subscribeTheme, effectiveScheme, effectiveScheme);
}

// ---------------------------------------------------------------------------
// Token resolution for canvas
// ---------------------------------------------------------------------------

type Rgba = [number, number, number, number];

let probe: HTMLSpanElement | null = null;

function getProbe(): HTMLSpanElement {
  if (probe?.isConnected) return probe;
  const el = document.createElement('span');
  el.setAttribute('aria-hidden', 'true');
  el.style.position = 'absolute';
  el.style.width = '0';
  el.style.height = '0';
  el.style.overflow = 'hidden';
  el.style.visibility = 'hidden';
  el.style.pointerEvents = 'none';
  document.body.appendChild(el);
  probe = el;
  return el;
}

const clamp255 = (v: number): number => Math.max(0, Math.min(255, Math.round(v)));
const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));

function parseAlpha(s: string | undefined): number {
  if (s === undefined) return 1;
  return s.endsWith('%') ? clamp01(Number.parseFloat(s) / 100) : clamp01(Number.parseFloat(s));
}

/** Parses computed colors: rgb()/rgba() (legacy or space syntax) and color(srgb …) from color-mix(). */
function parseComputed(c: string): Rgba | null {
  const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)\s*(?:[,/]\s*([\d.]+%?)\s*)?\)$/i.exec(c);
  if (rgb) return [clamp255(+rgb[1]), clamp255(+rgb[2]), clamp255(+rgb[3]), parseAlpha(rgb[4])];
  const srgb = /^color\(\s*srgb\s+([-\d.e]+)\s+([-\d.e]+)\s+([-\d.e]+)\s*(?:\/\s*([\d.]+%?)\s*)?\)$/i.exec(c);
  if (srgb) return [clamp255(+srgb[1] * 255), clamp255(+srgb[2] * 255), clamp255(+srgb[3] * 255), parseAlpha(srgb[4])];
  return null;
}

/** Last resort for other color spaces: let a 1×1 canvas convert it to sRGB bytes. */
function parseViaCanvas(c: string): Rgba | null {
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.clearRect(0, 0, 1, 1);
  ctx.fillStyle = c;
  ctx.fillRect(0, 0, 1, 1);
  const d = ctx.getImageData(0, 0, 1, 1).data;
  return [d[0], d[1], d[2], d[3] / 255];
}

/**
 * Resolves a token (e.g. '--up-mark') or any CSS color to "rgb(r, g, b)" /
 * "rgba(r, g, b, a)" in the current theme, the format lightweight-charts parses.
 * `alpha` multiplies the color's own alpha (0.1 for an area wash).
 */
export function cssColor(token: string, alpha?: number): string {
  const key = alpha === undefined ? token : `${token}@${alpha}`;
  const hit = colorCache.get(key);
  if (hit !== undefined) return hit;
  if (typeof document === 'undefined') return 'rgb(0, 0, 0)';

  const el = getProbe();
  el.style.color = '';
  el.style.color = token.startsWith('--') ? `var(${token})` : token;
  const computed = getComputedStyle(el).color;
  const [r, g, b, a0] = parseComputed(computed) ?? parseViaCanvas(computed) ?? [0, 0, 0, 1];
  const a = clamp01(alpha === undefined ? a0 : a0 * alpha);
  const out = a >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${Math.round(a * 1000) / 1000})`;
  colorCache.set(key, out);
  return out;
}
