/**
 * Shared UI primitives. Styling lives in styles/base.css (class names match
 * the component names); colors come only from tokens.css.
 */
import { cloneElement, isValidElement, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentProps, KeyboardEvent as ReactKeyboardEvent, ReactElement, ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { fmtClock, fmtPct, fmtTimestamp, isFiniteNum, timeAgo } from '../lib/format';
import { useChainNow, useChangeFlash, useDismiss, useOverflowEdges, useRevealActive } from '../lib/hooks';
import type { ToastTone } from '../lib/notify';
import { usePrefs } from '../lib/prefs';
import { IconAlertOctagon, IconAlertTriangle, IconCheckCircle, IconChevronDown, IconInfo, IconPending, IconX } from './icons';

/** Joins truthy class names. */
export function cx(...parts: Array<string | false | null | undefined | 0>): string {
  return parts.filter(Boolean).join(' ');
}

// ---------------------------------------------------------------------------
// Buttons
// ---------------------------------------------------------------------------

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

export interface ButtonProps extends ComponentProps<'button'> {
  variant?: ButtonVariant;
  size?: 'sm' | 'md';
  icon?: ReactNode;
  iconRight?: ReactNode;
  /** Shows a spinner and disables the button. */
  loading?: boolean;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  icon,
  iconRight,
  loading = false,
  className,
  children,
  type = 'button',
  disabled,
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cx('btn', `btn-${variant}`, size === 'sm' && 'btn-sm', className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <Spinner size={14} /> : icon}
      {children !== undefined && children !== null && children !== false && <span className="btn-label">{children}</span>}
      {iconRight}
    </button>
  );
}

export interface IconButtonProps extends Omit<ComponentProps<'button'>, 'children'> {
  /** Accessible name, also shown as the tooltip. */
  label: string;
  icon: ReactNode;
  size?: 'sm' | 'md';
  variant?: 'ghost' | 'secondary';
  /** Toggle buttons: sets aria-pressed. */
  pressed?: boolean;
  /** Small overlay such as an unread count (render text, it is announced with the label). */
  badge?: ReactNode;
  tooltip?: boolean;
}

export function IconButton({
  label,
  icon,
  size = 'md',
  variant = 'ghost',
  pressed,
  badge,
  tooltip = true,
  className,
  type = 'button',
  ...rest
}: IconButtonProps) {
  const button = (
    <button
      type={type}
      className={cx('icon-btn', variant === 'secondary' && 'icon-btn-secondary', size === 'sm' && 'icon-btn-sm', className)}
      aria-label={label}
      aria-pressed={pressed}
      {...rest}
    >
      {icon}
      {badge}
    </button>
  );
  return tooltip ? (
    <Tooltip content={label} describe={false}>
      {button}
    </Tooltip>
  ) : (
    button
  );
}

// ---------------------------------------------------------------------------
// Form controls
// ---------------------------------------------------------------------------

export interface InputProps extends ComponentProps<'input'> {
  leading?: ReactNode;
  trailing?: ReactNode;
  invalid?: boolean;
  inputSize?: 'sm' | 'md';
}

export function Input({ leading, trailing, invalid, inputSize = 'md', className, ...rest }: InputProps) {
  const wrapped = leading !== undefined || trailing !== undefined;
  const input = (
    <input
      className={cx('input', inputSize === 'sm' && 'input-sm', invalid && 'is-invalid', !wrapped && className)}
      aria-invalid={invalid || undefined}
      {...rest}
    />
  );
  if (!wrapped) return input;
  return (
    <span className={cx('input-wrap', leading !== undefined && 'has-leading', trailing !== undefined && 'has-trailing', className)}>
      {leading !== undefined && <span className="input-leading">{leading}</span>}
      {input}
      {trailing !== undefined && <span className="input-trailing">{trailing}</span>}
    </span>
  );
}

/** Labels a control by wrapping it (implicit <label> association). */
export function Field({
  label,
  hint,
  error,
  children,
  className,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: string | null;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={cx('field', className)}>
      <span className="field-label">{label}</span>
      {children}
      {error ? (
        <span className="field-error" role="alert">
          {error}
        </span>
      ) : hint ? (
        <span className="field-hint">{hint}</span>
      ) : null}
    </label>
  );
}

export interface SelectOption<T extends string> {
  value: T;
  label: string;
  disabled?: boolean;
}

export interface SelectProps<T extends string> extends Omit<ComponentProps<'select'>, 'value' | 'onChange' | 'children'> {
  value: T;
  onChange: (value: T) => void;
  options: readonly SelectOption<T>[];
  selectSize?: 'sm' | 'md';
}

export function Select<T extends string>({ value, onChange, options, selectSize = 'md', className, ...rest }: SelectProps<T>) {
  return (
    <span className={cx('select', selectSize === 'sm' && 'select-sm', className)}>
      <select value={value} onChange={(e) => onChange(e.target.value as T)} {...rest}>
        {options.map((o) => (
          <option key={o.value} value={o.value} disabled={o.disabled}>
            {o.label}
          </option>
        ))}
      </select>
      <IconChevronDown className="select-chevron" size={14} />
    </span>
  );
}

export interface ToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  /** Keep the label for screen readers only. */
  hideLabel?: boolean;
  className?: string;
}

/** On/off switch (button role="switch") with its label and optional description. */
export function Toggle({ checked, onChange, label, description, disabled, hideLabel, className }: ToggleProps) {
  const id = useId();
  const descId = description ? `${id}-desc` : undefined;
  return (
    <div className={cx('toggle-row', className)}>
      <button
        type="button"
        role="switch"
        id={id}
        aria-checked={checked}
        aria-describedby={descId}
        disabled={disabled}
        className="toggle"
        onClick={() => onChange(!checked)}
      >
        <span className="toggle-thumb" />
      </button>
      <span className={cx('toggle-text', hideLabel && 'sr-only')}>
        <label htmlFor={id} className="toggle-label">
          {label}
        </label>
        {description && (
          <span id={descId} className="toggle-desc">
            {description}
          </span>
        )}
      </span>
    </div>
  );
}

function rovingMove(e: ReactKeyboardEvent, index: number, count: number, isDisabled: (i: number) => boolean): number | null {
  let delta = 0;
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') delta = 1;
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') delta = -1;
  else if (e.key === 'Home') return firstEnabled(0, 1, count, isDisabled);
  else if (e.key === 'End') return firstEnabled(count - 1, -1, count, isDisabled);
  else return null;
  return firstEnabled(index + delta, delta, count, isDisabled);
}

function firstEnabled(start: number, step: number, count: number, isDisabled: (i: number) => boolean): number | null {
  for (let k = 0; k < count; k++) {
    const i = (((start + step * k) % count) + count) % count;
    if (!isDisabled(i)) return i;
  }
  return null;
}

export interface SegmentOption<T extends string> {
  value: T;
  label: ReactNode;
  title?: string;
  disabled?: boolean;
}

/** Single-choice segmented control (radiogroup with arrow-key navigation). */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
  size = 'md',
  className,
}: {
  value: T;
  onChange: (value: T) => void;
  options: readonly SegmentOption<T>[];
  ariaLabel: string;
  size?: 'sm' | 'md';
  className?: string;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeIndex = options.findIndex((o) => o.value === value);
  const focusIndex = activeIndex >= 0 ? activeIndex : options.findIndex((o) => !o.disabled);
  return (
    <div role="radiogroup" aria-label={ariaLabel} className={cx('seg', size === 'sm' && 'seg-sm', className)}>
      {options.map((o, i) => (
        <button
          key={o.value}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={i === activeIndex}
          tabIndex={i === focusIndex ? 0 : -1}
          disabled={o.disabled}
          title={o.title}
          className={cx('seg-item', i === activeIndex && 'is-active')}
          onClick={() => onChange(o.value)}
          onKeyDown={(e) => {
            const next = rovingMove(e, i, options.length, (k) => Boolean(options[k].disabled));
            if (next === null) return;
            e.preventDefault();
            onChange(options[next].value);
            refs.current[next]?.focus();
          }}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export interface TabItem<T extends string> {
  id: T;
  label: ReactNode;
  /** Small trailing count or badge. */
  badge?: ReactNode;
  disabled?: boolean;
}

/**
 * Tab list with automatic activation. Pair with <TabPanel idBase={…} id={value}>
 * using the same idBase (e.g. from useId()).
 */
export function Tabs<T extends string>({
  items,
  value,
  onChange,
  ariaLabel,
  idBase,
  className,
}: {
  items: readonly TabItem<T>[];
  value: T;
  onChange: (id: T) => void;
  ariaLabel: string;
  idBase: string;
  className?: string;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const list = useRef<HTMLDivElement>(null);
  // A row wider than the screen fades at the clipped side and keeps the current tab in view.
  const ids = items.map((t) => t.id).join(' ');
  useOverflowEdges(list, ids);
  useRevealActive(list, '[aria-selected="true"]', `${value} ${ids}`);
  return (
    <div ref={list} role="tablist" aria-label={ariaLabel} className={cx('tabs', className)}>
      {items.map((t, i) => {
        const selected = t.id === value;
        return (
          <button
            key={t.id}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="tab"
            id={`${idBase}-tab-${t.id}`}
            aria-controls={`${idBase}-panel-${t.id}`}
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            disabled={t.disabled}
            className={cx('tab', selected && 'is-active')}
            onClick={() => onChange(t.id)}
            onKeyDown={(e) => {
              const next = rovingMove(e, i, items.length, (k) => Boolean(items[k].disabled));
              if (next === null) return;
              e.preventDefault();
              onChange(items[next].id);
              refs.current[next]?.focus();
            }}
          >
            {t.label}
            {t.badge !== undefined && <span className="tab-badge">{t.badge}</span>}
          </button>
        );
      })}
    </div>
  );
}

export function TabPanel({ idBase, id, children, className }: { idBase: string; id: string; children: ReactNode; className?: string }) {
  return (
    <div role="tabpanel" id={`${idBase}-panel-${id}`} aria-labelledby={`${idBase}-tab-${id}`} tabIndex={0} className={cx('tab-panel', className)}>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Display
// ---------------------------------------------------------------------------

export type BadgeVariant = 'buy' | 'sell' | 'neutral' | 'owner' | 'whale' | 'tracked' | 'pending' | 'info' | 'warning' | 'critical';

/** Small labelled tag. Status variants (warning/critical/pending) add their icon automatically. */
export function Badge({
  variant = 'neutral',
  children,
  icon,
  title,
  className,
}: {
  variant?: BadgeVariant;
  children: ReactNode;
  icon?: ReactNode;
  title?: string;
  className?: string;
}) {
  const auto =
    variant === 'warning' ? (
      <IconAlertTriangle size={12} className="badge-status-icon" />
    ) : variant === 'critical' ? (
      <IconAlertOctagon size={12} className="badge-status-icon" />
    ) : variant === 'pending' ? (
      <IconPending size={12} />
    ) : null;
  return (
    <span className={cx('badge', `badge-${variant}`, className)} title={title}>
      {icon ?? auto}
      {children}
    </span>
  );
}

export interface CardProps extends Omit<ComponentProps<'section'>, 'title'> {
  title?: ReactNode;
  subtitle?: ReactNode;
  /** Right side of the header (buttons, segmented controls). */
  actions?: ReactNode;
  footer?: ReactNode;
  /** No body padding (tables and lists that run edge to edge). */
  flush?: boolean;
  /** Dims the body while new data loads (previous render stays visible). */
  refreshing?: boolean;
  headingLevel?: 2 | 3;
}

export function Card({ title, subtitle, actions, footer, flush, refreshing, headingLevel = 2, className, children, ...rest }: CardProps) {
  const Heading = headingLevel === 3 ? 'h3' : 'h2';
  const hasHead = title !== undefined || actions !== undefined;
  return (
    <section className={cx('card', flush && 'card-flush', className)} {...rest}>
      {hasHead && (
        <header className="card-head">
          <div className="card-titles">
            {title !== undefined && <Heading className="card-title">{title}</Heading>}
            {subtitle && <p className="card-sub">{subtitle}</p>}
          </div>
          {actions && <div className="card-actions">{actions}</div>}
        </header>
      )}
      <div className="card-body" data-refreshing={refreshing || undefined}>
        {children}
      </div>
      {footer && <footer className="card-foot">{footer}</footer>}
    </section>
  );
}

export function PageHeader({
  title,
  subtitle,
  eyebrow,
  actions,
  className,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  eyebrow?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <header className={cx('page-head', className)}>
      <div className="page-titles">
        {eyebrow && <div className="page-eyebrow">{eyebrow}</div>}
        <h1 className="page-title">{title}</h1>
        {subtitle && <p className="page-sub">{subtitle}</p>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  );
}

export function EmptyState({
  icon,
  title,
  children,
  action,
  compact,
  className,
}: {
  icon?: ReactNode;
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
  className?: string;
}) {
  return (
    <div className={cx('empty', compact && 'empty-compact', className)}>
      {icon && (
        <div className="empty-icon" aria-hidden="true">
          {icon}
        </div>
      )}
      <p className="empty-title">{title}</p>
      {children && <div className="empty-body">{children}</div>}
      {action && <div className="empty-action">{action}</div>}
    </div>
  );
}

export interface KeyValueItem {
  label: ReactNode;
  value: ReactNode;
  hint?: ReactNode;
  key?: string;
}

/** Label/value rows (a <dl>); values align right with tabular figures. */
export function KeyValue({ items, columns = 1, className }: { items: readonly KeyValueItem[]; columns?: 1 | 2; className?: string }) {
  return (
    <dl className={cx('kv', columns === 2 && 'kv-2', className)}>
      {items.map((it, i) => (
        <div className="kv-row" key={it.key ?? i}>
          <dt>{it.label}</dt>
          <dd>
            {it.value}
            {it.hint && <span className="kv-hint">{it.hint}</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * Signed fractional change with an arrow: ▲ 5.23% (--up-ink) / ▼ 1.20%
 * (--down-ink). `arrow={false}` uses +/− instead. Never color alone.
 */
export function Delta({
  value,
  decimals,
  arrow = true,
  suffix,
  title,
  className,
}: {
  value: number | null | undefined;
  decimals?: number;
  arrow?: boolean;
  suffix?: ReactNode;
  title?: string;
  className?: string;
}) {
  if (!isFiniteNum(value)) {
    return (
      <span className={cx('delta', 'delta-flat', className)} title={title}>
        —{suffix}
      </span>
    );
  }
  const text = fmtPct(Math.abs(value), { decimals });
  const dir = !/[1-9]/.test(text) ? 'flat' : value > 0 ? 'up' : 'down';
  const mark = dir === 'flat' ? null : arrow ? (dir === 'up' ? '▲' : '▼') : dir === 'up' ? '+' : '−';
  return (
    <span className={cx('delta', `delta-${dir}`, className)} title={title}>
      {mark && (
        <span className="delta-mark" aria-hidden="true">
          {mark}
        </span>
      )}
      {dir !== 'flat' && <span className="sr-only">{dir === 'up' ? 'up ' : 'down '}</span>}
      {text}
      {suffix}
    </span>
  );
}

export interface StatTileProps {
  label: ReactNode;
  /** Formatted value (proportional figures). */
  value: ReactNode;
  /** Fractional change shown as <Delta>. */
  delta?: number | null;
  /** Period the delta refers to, e.g. "24h". */
  deltaLabel?: string;
  /** Optional trend slot, typically <Sparkline tone="muted" … />. */
  trend?: ReactNode;
  /** Secondary line, e.g. "circulating τ136K". */
  hint?: ReactNode;
  /** Numeric value to watch for the change flash. */
  flashValue?: number | null;
  /** Explanation shown in an info tooltip next to the label. */
  info?: string;
  className?: string;
}

export function StatTile({ label, value, delta, deltaLabel, trend, hint, flashValue, info, className }: StatTileProps) {
  return (
    <div className={cx('stat', className)}>
      <div className="stat-label">
        <span>{label}</span>
        {info && <InfoTip content={info} name={typeof label === 'string' ? `About ${label}` : undefined} />}
      </div>
      <div className="stat-value">{flashValue !== undefined ? <Flash value={flashValue}>{value}</Flash> : value}</div>
      {(delta !== undefined || hint) && (
        <div className="stat-meta">
          {delta !== undefined && <Delta value={delta} suffix={deltaLabel ? <span className="stat-delta-label"> {deltaLabel}</span> : undefined} />}
          {hint && <span className="stat-hint">{hint}</span>}
        </div>
      )}
      {trend && <div className="stat-trend">{trend}</div>}
    </div>
  );
}

/**
 * An (i) button with an explanation: hover or keyboard focus shows it, a tap
 * opens and closes it on touch screens (an outside tap or Escape closes it).
 * Screen readers get the text as the button's description at all times.
 */
export function InfoTip({ content, name = 'More information', size = 12 }: { content: string; name?: string; size?: number }) {
  const descId = useId();
  return (
    <Tooltip content={content} tap describe={false}>
      <button type="button" className="stat-info" aria-label={name} aria-describedby={descId}>
        <IconInfo size={size} />
        <span id={descId} hidden>
          {content}
        </span>
      </button>
    </Tooltip>
  );
}

export type MeterTone = 'accent' | 'good' | 'warning' | 'critical';

/** A single ratio against its range. Status tones add an icon next to the value. */
export function Meter({
  value,
  min = 0,
  max = 1,
  label,
  valueText,
  tone = 'accent',
  showValue = true,
  className,
}: {
  value: number | null | undefined;
  min?: number;
  max?: number;
  label: string;
  valueText?: string;
  tone?: MeterTone;
  showValue?: boolean;
  className?: string;
}) {
  const known = isFiniteNum(value);
  const v = known ? Math.min(max, Math.max(min, value)) : min;
  const ratio = max > min ? (v - min) / (max - min) : 0;
  const text = valueText ?? (known ? fmtPct(ratio, { decimals: 0 }) : '—');
  return (
    <div className={cx('meter', `meter-${tone}`, className)}>
      <div className="meter-head">
        <span className="meter-label">{label}</span>
        {showValue && (
          <span className="meter-value">
            {tone === 'warning' && <IconAlertTriangle size={12} className="meter-status-icon" />}
            {tone === 'critical' && <IconAlertOctagon size={12} className="meter-status-icon" />}
            {text}
          </span>
        )}
      </div>
      <div
        className="meter-track"
        role="meter"
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={known ? v : undefined}
        aria-valuetext={text}
      >
        <div className="meter-fill" style={{ width: `${ratio * 100}%` }} />
      </div>
    </div>
  );
}

/** Wraps a number's rendering and washes it up/down (~700 ms) when `value` changes. */
export function Flash({ value, children, className }: { value: number | null | undefined; children: ReactNode; className?: string }) {
  const f = useChangeFlash(value);
  return <span className={cx('flash', f && `flash-${f.dir}-${f.n % 2}`, className)}>{children}</span>;
}

/**
 * Age of a chain timestamp: relative ("12s"), refreshing at a pace that fits its
 * magnitude, or a local clock time when the time format preference is absolute.
 */
export function Age({ ts, suffix, className }: { ts: number | null | undefined; suffix?: boolean; className?: string }) {
  const absolute = usePrefs().timeFormat === 'absolute';
  const [interval, setIntervalMs] = useState(1000);
  const now = useChainNow(interval);
  const age = isFiniteNum(ts) ? now - ts : 0;
  const want = absolute || age >= 3_600_000 ? 60_000 : age < 60_000 ? 1000 : 15_000;
  if (want !== interval) setIntervalMs(want);
  if (!isFiniteNum(ts)) return <span className={className}>—</span>;
  return (
    <time
      className={cx('age', className)}
      dateTime={new Date(ts).toISOString()}
      title={absolute ? `${fmtTimestamp(ts)} (${timeAgo(ts, now, { suffix: true })})` : fmtTimestamp(ts)}
    >
      {absolute ? fmtClock(ts, now) : timeAgo(ts, now, { suffix })}
    </time>
  );
}

const SEVERITY_NAMES: Record<ToastTone, string> = {
  info: 'Info',
  success: 'Success',
  warning: 'Warning',
  critical: 'Critical',
  error: 'Error',
};

/** Status icon in its status color, with the severity as its accessible name. */
export function SeverityIcon({ severity, size = 16 }: { severity: ToastTone; size?: number }) {
  const props = { size, title: SEVERITY_NAMES[severity], className: `sev-icon sev-${severity}` };
  if (severity === 'critical' || severity === 'error') return <IconAlertOctagon {...props} />;
  if (severity === 'warning') return <IconAlertTriangle {...props} />;
  if (severity === 'success') return <IconCheckCircle {...props} />;
  return <IconInfo {...props} />;
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="kbd">{children}</kbd>;
}

/** Decorative spinner; pair it with text (or use <Loading>). */
export function Spinner({ size = 16, className }: { size?: number; className?: string }) {
  return <span className={cx('spinner', className)} aria-hidden="true" style={{ width: size, height: size }} />;
}

export function Loading({ label = 'Loading…', className }: { label?: string; className?: string }) {
  return (
    <div className={cx('loading', className)} role="status">
      <Spinner />
      <span>{label}</span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Overlays
// ---------------------------------------------------------------------------

export interface AnchorRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Fixed-position bubble rendered into <body>, centred on `anchor` (viewport
 * coordinates) above it (or below when there is no room), clamped to the
 * viewport. Shared by Tooltip and chart hover layers.
 */
export function FloatingTip({
  anchor,
  placement = 'top',
  children,
  id,
  className,
  container,
}: {
  anchor: AnchorRect;
  placement?: 'top' | 'bottom';
  children: ReactNode;
  id?: string;
  className?: string;
  /** Portal target; a modal <dialog> sits in the top layer, so tips inside one must render inside it. */
  container?: Element | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const { left, top, width, height } = anchor;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const gap = 8;
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    const above = top - h - gap;
    const below = top + height + gap;
    let y = placement === 'top' ? above : below;
    if (placement === 'top' && y < 4) y = below;
    if (placement === 'bottom' && y + h > vh - 4) y = above;
    const x = Math.min(Math.max(4, left + width / 2 - w / 2), Math.max(4, vw - w - 4));
    setPos({ left: x, top: Math.max(4, y) });
  }, [left, top, width, height, placement, children]);
  return createPortal(
    <div
      ref={ref}
      id={id}
      role="tooltip"
      className={cx('tip', className)}
      style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? 'visible' : 'hidden' }}
    >
      {children}
    </div>,
    container ?? document.body,
  );
}

export interface TooltipProps {
  content: ReactNode;
  /** One focusable or hoverable element. */
  children: ReactElement;
  placement?: 'top' | 'bottom';
  delayMs?: number;
  /** Link the bubble with aria-describedby (off when it repeats the accessible name). */
  describe?: boolean;
  disabled?: boolean;
  /**
   * Touch screens: a tap on the trigger opens and closes the bubble, and a tap
   * elsewhere or Escape closes it (for explanations, e.g. info icons). Off for
   * tooltips on buttons, where a tap is the button's own action.
   */
  tap?: boolean;
}

/** Hover (mouse/pen) and keyboard-focus tooltip, plus tap on touch screens with `tap`; Escape or scrolling hides it. */
export function Tooltip({ content, children, placement = 'top', delayMs = 350, describe = true, disabled = false, tap = false }: TooltipProps) {
  const [anchor, setAnchor] = useState<AnchorRect | null>(null);
  const [host, setHost] = useState<Element | null>(null);
  const [tapped, setTapped] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const id = useId();

  const hide = (): void => {
    clearTimeout(timer.current);
    setAnchor(null);
    setTapped(false);
  };
  useDismiss(wrap, hide, tapped);
  const show = (delay: number): void => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const el = wrap.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      setHost(el.closest('dialog'));
      setAnchor({ left: r.left, top: r.top, width: r.width, height: r.height });
    }, delay);
  };

  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!anchor) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setAnchor(null);
    };
    const onScroll = (): void => setAnchor(null);
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [anchor]);

  const empty = content === null || content === undefined || content === '' || content === false;
  if (disabled || empty) return children;
  const child =
    describe && anchor && isValidElement<{ 'aria-describedby'?: string }>(children)
      ? cloneElement(children, { 'aria-describedby': id })
      : children;
  return (
    <span
      ref={wrap}
      className="tt-anchor"
      onPointerEnter={(e) => {
        if (e.pointerType !== 'touch') show(delayMs);
      }}
      onPointerLeave={(e) => {
        // A finger "leaves" as it lifts: a tapped bubble stays until the next tap.
        if (e.pointerType !== 'touch') hide();
      }}
      onPointerUp={(e) => {
        if (!tap || e.pointerType !== 'touch') return;
        if (anchor) {
          hide();
        } else {
          show(0);
          setTapped(true);
        }
      }}
      onFocus={(e) => {
        if (e.target instanceof Element && e.target.matches(':focus-visible')) show(0);
      }}
      onBlur={hide}
    >
      {child}
      {anchor && (
        <FloatingTip anchor={anchor} placement={placement} id={id} container={host}>
          {content}
        </FloatingTip>
      )}
    </span>
  );
}

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  size?: 'sm' | 'md' | 'lg';
  /** 'top' docks the dialog near the top (command palette). */
  placement?: 'center' | 'top';
  /** Accessible name when there is no visible title. */
  ariaLabel?: string;
  /** Element to focus after opening (defaults to the first focusable element). */
  initialFocus?: RefObject<HTMLElement | null>;
  className?: string;
}

/** Modal dialog on the native <dialog> (focus trap, Escape, focus restore). Backdrop click closes. */
export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  size = 'md',
  placement = 'center',
  ariaLabel,
  initialFocus,
  className,
}: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const pressedBackdrop = useRef(false);
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      initialFocus?.current?.focus();
    } else if (!open && d.open) {
      d.close();
    }
  }, [open, initialFocus]);

  return (
    <dialog
      ref={ref}
      className={cx('dialog', `dialog-${size}`, placement === 'top' && 'dialog-top', className)}
      aria-labelledby={title ? titleId : undefined}
      aria-label={title ? undefined : ariaLabel}
      aria-describedby={description ? descId : undefined}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClose={() => {
        if (open) onClose();
      }}
      onPointerDown={(e) => {
        pressedBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (pressedBackdrop.current && e.target === e.currentTarget) onClose();
        pressedBackdrop.current = false;
      }}
    >
      {open && (
        <div className="dialog-inner">
          {title && (
            <header className="dialog-head">
              <div>
                <h2 id={titleId} className="dialog-title">
                  {title}
                </h2>
                {description && (
                  <p id={descId} className="dialog-desc">
                    {description}
                  </p>
                )}
              </div>
              <IconButton label="Close" icon={<IconX />} onClick={onClose} size="sm" />
            </header>
          )}
          <div className="dialog-body">{children}</div>
          {footer && <footer className="dialog-foot">{footer}</footer>}
        </div>
      )}
    </dialog>
  );
}
