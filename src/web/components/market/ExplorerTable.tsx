/**
 * All subnets as a sortable table: every numeric column sorts (missing values
 * last), the header and the subnet column stay in view while scrolling, and a
 * row click opens the subnet. Values are live; the order is set by the caller.
 */
import { memo } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { useLocation } from 'wouter';
import { ROOT_NETUID } from '../../../shared/types';
import { DASH, fmtNum, fmtPct, fmtPrice, fmtTao } from '../../lib/format';
import { useMoney } from '../../lib/hooks';
import { routes } from '../../lib/links';
import { IconChevronDown, IconChevronUp, IconChevronsUpDown } from '../icons';
import { SubnetChip } from '../SubnetChip';
import { cx, Delta } from '../ui';
import { SignedValue, StarToggle, StateBadge } from './bits';
import css from './Explorer.module.css';
import type { ExplorerRow, SortKey, SortState } from './explorerModel';

interface Column {
  key: SortKey;
  label: string;
  /** Full name for the sort button and the header tooltip. */
  title: string;
  numeric: boolean;
}

const COLUMNS: readonly Column[] = [
  { key: 'ageDays', label: 'Age', title: 'Days since registration', numeric: true },
  { key: 'price', label: 'Price', title: 'Price in TAO per alpha', numeric: true },
  { key: 'change1h', label: '1h', title: 'Price change, 1 hour', numeric: true },
  { key: 'change24h', label: '24h', title: 'Price change, 24 hours', numeric: true },
  { key: 'change7d', label: '7d', title: 'Price change, 7 days', numeric: true },
  { key: 'marketCap', label: 'Market cap', title: 'Market cap (price × alpha outstanding)', numeric: true },
  { key: 'circMarketCap', label: 'Circ. cap', title: 'Circulating market cap', numeric: true },
  { key: 'liquidity', label: 'Liquidity', title: 'TAO in the pool', numeric: true },
  { key: 'volume24h', label: 'Vol 24h', title: 'Traded volume, 24 hours', numeric: true },
  { key: 'netFlow24h', label: 'Net flow 24h', title: 'Net TAO staked in minus unstaked out, 24 hours', numeric: true },
  { key: 'emissionShare', label: 'Emission', title: 'Share of network emission', numeric: true },
  { key: 'taoPerDay', label: 'τ/day', title: 'TAO emitted to the subnet per day', numeric: true },
  {
    key: 'burnRate',
    label: 'Burn',
    title: 'Burn rate: share of the alpha emission burned or recycled instead of paid out (burn and recycle slots plus miner emission withheld by the owner)',
    numeric: true,
  },
  { key: 'stakerApr', label: 'APR', title: 'Staker APR', numeric: true },
  { key: 'momentum', label: 'Momentum', title: 'Price versus its EMA (above 0: price above the moving average)', numeric: true },
];

const ARIA_SORT = { asc: 'ascending', desc: 'descending' } as const;

export function ExplorerTable({
  rows,
  sort,
  onSort,
  caption,
}: {
  rows: readonly ExplorerRow[];
  sort: SortState;
  onSort: (key: SortKey) => void;
  caption: string;
}) {
  const [, navigate] = useLocation();
  const open = (e: MouseEvent<HTMLTableRowElement>, netuid: number): void => {
    // Links, buttons and text selection inside the row keep their own behavior.
    if ((e.target as Element).closest('a, button, input') || window.getSelection()?.toString()) return;
    navigate(routes.subnet(netuid));
  };
  return (
    <div className={css.tableWrap}>
      <table className={cx('tbl', css.table)}>
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            <th scope="col" className={css.stickyCol} aria-sort={sort.key === 'netuid' || sort.key === 'name' ? ARIA_SORT[sort.dir] : undefined}>
              <SortButton label="Subnet" title="Sort by subnet number" active={sort.key === 'netuid'} dir={sort.dir} onClick={() => onSort('netuid')} />
              <span className={css.headSep} aria-hidden="true">
                ·
              </span>
              <SortButton label="Name" title="Sort by name" active={sort.key === 'name'} dir={sort.dir} onClick={() => onSort('name')} />
            </th>
            {COLUMNS.map((c) => (
              <th key={c.key} scope="col" className="num" aria-sort={sort.key === c.key ? ARIA_SORT[sort.dir] : undefined}>
                <SortButton label={c.label} title={`Sort by ${c.title.toLowerCase()}`} active={sort.key === c.key} dir={sort.dir} numeric onClick={() => onSort(c.key)} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <TableRow key={r.netuid} row={r} onOpen={open} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A sortable column header's button: label and the sort direction icon. */
export function SortButton({
  label,
  title,
  active,
  dir,
  numeric = false,
  onClick,
}: {
  label: string;
  title: string;
  active: boolean;
  dir: 'asc' | 'desc';
  numeric?: boolean;
  onClick: () => void;
}) {
  const Icon = !active ? IconChevronsUpDown : dir === 'asc' ? IconChevronUp : IconChevronDown;
  return (
    <button type="button" className={cx(css.sortBtn, numeric && css.sortNum, active && css.sortActive)} title={title} onClick={onClick}>
      {label}
      <Icon size={12} className={css.sortIcon} />
    </button>
  );
}

const TableRow = memo(function TableRow({
  row: r,
  onOpen,
}: {
  row: ExplorerRow;
  onOpen: (e: MouseEvent<HTMLTableRowElement>, netuid: number) => void;
}) {
  const money = useMoney();
  const root = r.netuid === ROOT_NETUID;
  const market = (v: ReactNode): ReactNode => (root ? DASH : v);
  return (
    <tr className={css.row} onClick={(e) => onOpen(e, r.netuid)}>
      <td className={css.stickyCol}>
        <span className={css.subnetCell}>
          <StarToggle netuid={r.netuid} />
          <SubnetChip netuid={r.netuid} className={css.subnetChip} />
          <StateBadge s={r.summary} />
        </span>
      </td>
      <td className="num">{fmtNum(r.ageDays, { decimals: 0 })}d</td>
      <td className="num">{market(fmtPrice(r.price, { unit: true }))}</td>
      <td className="num">{market(<Delta value={r.change1h} decimals={1} />)}</td>
      <td className="num">{market(<Delta value={r.change24h} decimals={1} />)}</td>
      <td className="num">{market(<Delta value={r.change7d} decimals={1} />)}</td>
      <td className="num">{market(money(r.marketCap, { compact: true }))}</td>
      <td className="num">{market(money(r.circMarketCap, { compact: true }))}</td>
      <td className="num">{money(r.liquidity, { compact: true })}</td>
      <td className="num">{money(r.volume24h, { compact: true })}</td>
      <td className="num">
        <SignedValue tao={r.netFlow24h} />
      </td>
      <td className="num">{market(fmtPct(r.emissionShare, { decimals: 2 }))}</td>
      <td className="num">{market(fmtTao(r.taoPerDay, { compact: true }))}</td>
      <td className="num">{market(fmtPct(r.burnRate, { decimals: 1 }))}</td>
      <td className="num">{market(fmtPct(r.stakerApr, { decimals: 1 }))}</td>
      <td className="num">{market(<Delta value={r.momentum} decimals={1} arrow={false} />)}</td>
    </tr>
  );
});
