/** Stake positions of an account, sortable by any column. */
import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { fmtAlpha, fmtPct, fmtTao, shortAddr } from '../../lib/format';
import { useTxContext } from '../../lib/hooks';
import { explorer } from '../../lib/links';
import { CopyButton } from '../Address';
import { IconChevronDown, IconChevronUp } from '../icons';
import { SubnetChip } from '../SubnetChip';
import { sortPositions } from './portfolio';
import type { PositionRow, PositionSortKey } from './portfolio';
import css from './Wallets.module.css';

interface Sort {
  key: PositionSortKey;
  dir: 'asc' | 'desc';
}

const COLUMNS: ReadonlyArray<{ key: PositionSortKey; label: string; num: boolean; title?: string }> = [
  { key: 'netuid', label: 'Subnet', num: false },
  { key: 'hotkey', label: 'Hotkey', num: false },
  { key: 'alpha', label: 'Alpha', num: true },
  { key: 'valueTao', label: 'Value', num: true, title: 'Alpha at the spot price' },
  { key: 'exit', label: 'Exit', num: true, title: 'TAO received for selling the position now, after slippage and fees (locked alpha is not sold)' },
  { key: 'haircut', label: 'Haircut', num: true, title: 'Share of the sold value lost to slippage and fees' },
  { key: 'share', label: 'Portfolio', num: true, title: 'Share of the total value, free balance included' },
];

export function PositionsTable({ rows }: { rows: readonly PositionRow[] }) {
  const ctx = useTxContext();
  const [sort, setSort] = useState<Sort>({ key: 'valueTao', dir: 'desc' });
  const sorted = useMemo(() => sortPositions(rows, sort.key, sort.dir), [rows, sort]);

  const header = (c: (typeof COLUMNS)[number]): ReactNode => {
    const on = sort.key === c.key;
    const next: Sort = on ? { key: c.key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key: c.key, dir: c.num ? 'desc' : 'asc' };
    return (
      <th key={c.key} scope="col" className={c.num ? 'num' : undefined} aria-sort={on ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined} title={c.title}>
        <button type="button" className={css.sortButton} onClick={() => setSort(next)}>
          {c.label}
          {on && (sort.dir === 'asc' ? <IconChevronUp size={12} /> : <IconChevronDown size={12} />)}
        </button>
      </th>
    );
  };

  return (
    <div className="tbl-wrap">
      <table className="tbl" aria-label="Stake positions">
        <thead>
          <tr>{COLUMNS.map(header)}</tr>
        </thead>
        <tbody>
          {sorted.map((r) => (
            <tr key={`${r.netuid}-${r.hotkey}`}>
              <td>
                <SubnetChip netuid={r.netuid} size="sm" />
              </td>
              <td>
                <span className={css.hotkeyName}>
                  {r.hotkeyName && <span className="truncate">{r.hotkeyName}</span>}
                  <span className="row">
                    <a className="mono t-small" href={explorer.validator(r.hotkey)} target="_blank" rel="noopener noreferrer" title={r.hotkey}>
                      {shortAddr(r.hotkey)}
                    </a>
                    <CopyButton value={r.hotkey} label="Copy hotkey" />
                  </span>
                </span>
              </td>
              <td className="num">
                {fmtAlpha(r.alpha, ctx.symbol(r.netuid))}
                {r.lockedAlpha !== null && r.lockedAlpha > 0 && <div className="t-small t-muted">{fmtAlpha(r.lockedAlpha, ctx.symbol(r.netuid), { compact: true })} locked</div>}
              </td>
              <td className="num">{fmtTao(r.valueTao)}</td>
              <td className="num">{fmtTao(r.exit)}</td>
              {/* One precision per column, so 100.0% and 0.0% line up. */}
              <td className="num">{r.haircut === null ? '—' : fmtPct(r.haircut, { decimals: 1 })}</td>
              <td className="num">{fmtPct(r.share, { decimals: 1 })}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
