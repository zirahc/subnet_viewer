/**
 * Chart container: title, optional subtitle, an actions slot and the
 * table-view toggle every chart must have (the table is the accessible twin of
 * the chart). While `refreshing`, the previous render stays visible, dimmed.
 */
import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { IconTable } from './icons';
import { cx, IconButton } from './ui';

export type ChartView = 'chart' | 'table';

export interface ChartFrameProps {
  title: ReactNode;
  subtitle?: ReactNode;
  /** Header controls (range pickers, series toggles). */
  actions?: ReactNode;
  /** Renders the table view of the same data (called only while it is shown). */
  table: () => ReactNode;
  /** Controlled view; leave undefined for an uncontrolled toggle. */
  view?: ChartView;
  defaultView?: ChartView;
  onViewChange?: (view: ChartView) => void;
  /** Legend under the plot (chart view only). */
  legend?: ReactNode;
  footer?: ReactNode;
  /** Keep the previous render dimmed while new data loads. */
  refreshing?: boolean;
  /** Shown instead of chart and table, e.g. an EmptyState while there is no history. */
  empty?: ReactNode;
  className?: string;
  /** The chart itself (size it to include its axis labels). */
  children: ReactNode;
}

export function ChartFrame({
  title,
  subtitle,
  actions,
  table,
  view,
  defaultView = 'chart',
  onViewChange,
  legend,
  footer,
  refreshing = false,
  empty,
  className,
  children,
}: ChartFrameProps) {
  const titleId = useId();
  const [own, setOwn] = useState<ChartView>(defaultView);
  const current = view ?? own;
  const showTable = current === 'table';
  const setView = (next: ChartView): void => {
    if (view === undefined) setOwn(next);
    onViewChange?.(next);
  };

  return (
    <figure className={cx('cf', className)} aria-labelledby={titleId}>
      <div className="cf-head">
        <div className="cf-titles">
          <div id={titleId} className="cf-title">
            {title}
          </div>
          {subtitle && <div className="cf-sub">{subtitle}</div>}
        </div>
        <div className="cf-actions">
          {actions}
          {!empty && (
            <IconButton
              label="Table view"
              icon={<IconTable />}
              pressed={showTable}
              size="sm"
              variant="secondary"
              onClick={() => setView(showTable ? 'chart' : 'table')}
            />
          )}
        </div>
      </div>
      <div className="cf-body" data-refreshing={refreshing || undefined} aria-busy={refreshing || undefined}>
        {empty ?? (showTable ? <div className="cf-table">{table()}</div> : children)}
      </div>
      {legend && !showTable && !empty && <div className="cf-legend">{legend}</div>}
      {footer && <div className="cf-foot">{footer}</div>}
    </figure>
  );
}
