/**
 * A tall segmented bar: one 100% bar split into parts (2px surface gaps,
 * rounded outer ends, no text inside) with a legend that carries every name,
 * value and share as text, so the bar keeps its legend instead of direct
 * labels. Hovering a segment shows its figures.
 */
import { useEffect, useState } from 'react';
import { fmtPct } from '../../lib/format';
import { cx, FloatingTip } from '../ui';
import type { AnchorRect } from '../ui';
import type { Part } from './model';
import css from './Panels.module.css';

export interface BarPart extends Part {
  /** Formatted value for the legend and tooltip, e.g. "1.2M α". */
  valueText: string;
}

const slotClass = (slot: Part['slot']): string => (slot === 'other' ? 'bg-series-other' : `bg-series-${slot}`);

export function SegmentedBar({ parts, ariaLabel, className }: { parts: readonly BarPart[]; ariaLabel: string; className?: string }) {
  const [tip, setTip] = useState<{ key: string; anchor: AnchorRect } | null>(null);
  const shown = parts.filter((p) => p.value > 0);
  const hovered = tip === null ? undefined : parts.find((p) => p.key === tip.key);

  useEffect(() => {
    if (tip === null) return undefined;
    const clear = (): void => setTip(null);
    window.addEventListener('scroll', clear, true);
    return () => window.removeEventListener('scroll', clear, true);
  }, [tip]);

  return (
    <div className={cx(css.segWrap, className)}>
      <div className={css.segBar} role="img" aria-label={ariaLabel}>
        {shown.map((p) => (
          <span
            key={p.key}
            className={cx(css.seg, slotClass(p.slot))}
            style={{ flexGrow: p.value }}
            onPointerEnter={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setTip({ key: p.key, anchor: { left: r.left, top: r.top, width: r.width, height: r.height } });
            }}
            onPointerLeave={() => setTip(null)}
          />
        ))}
      </div>
      <ul className={css.segLegend}>
        {parts.map((p) => (
          <li key={p.key} className={css.segItem}>
            <span className={cx('legend-swatch', slotClass(p.slot))} aria-hidden="true" />
            <span className={css.segLabel}>{p.label}</span>
            <span className={css.segValue}>{p.valueText}</span>
            <span className={css.segShare}>{fmtPct(p.share, { decimals: 1 })}</span>
          </li>
        ))}
      </ul>
      {tip !== null && hovered !== undefined && (
        <FloatingTip anchor={tip.anchor}>
          <span className="tip-value">
            {hovered.label} · {fmtPct(hovered.share, { decimals: 1 })}
          </span>
          <span className="tip-label">{hovered.valueText}</span>
        </FloatingTip>
      )}
    </div>
  );
}
