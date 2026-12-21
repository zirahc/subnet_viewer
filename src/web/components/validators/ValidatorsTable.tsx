/**
 * Every validator as a sortable table. The validator column stays in view while
 * scrolling; a row opens its permits per subnet (own stake, stake weight,
 * parents, dividends) and explorer links.
 */
import { memo, useCallback, useState } from 'react';
import type { MouseEvent } from 'react';
import { ROOT_NETUID } from '../../../shared/types';
import type { ValidatorEntry, ValidatorsPayload, ValidatorSubnet } from '../../../shared/types';
import { DASH, fmtAlpha, fmtNum, fmtPct, fmtTao, fmtTimestamp, shortAddr } from '../../lib/format';
import { useMoney, useSubnet } from '../../lib/hooks';
import { EXPLORER_NAME, explorer, SECOND_EXPLORER_NAME, secondExplorer } from '../../lib/links';
import { Address, CopyButton } from '../Address';
import { IconChevronDown, IconChevronRight, IconExternal } from '../icons';
import ex from '../market/Explorer.module.css';
import { SortButton } from '../market/ExplorerTable';
import { SubnetChip } from '../SubnetChip';
import { Age, Badge, cx } from '../ui';
import css from './Validators.module.css';
import { isChildKey, isNew } from './validatorsModel';
import type { ValidatorSort, ValidatorSortKey } from './validatorsModel';

interface Column {
  key: ValidatorSortKey | null;
  label: string;
  title: string;
}

/** The columns after the validator column; key null: not sortable. */
const COLUMNS: readonly Column[] = [
  { key: null, label: 'Coldkey', title: 'Owner coldkey of the hotkey' },
  { key: 'subnets', label: 'Subnets', title: 'Subnets where it holds a validator permit (root included)' },
  {
    key: 'stake',
    label: 'Stake',
    title: 'Its own stake: TAO on root plus alpha on the subnets where it validates, at spot (stake inherited from parent hotkeys not counted)',
  },
  { key: 'root', label: 'Root', title: 'TAO staked to it on root' },
  { key: 'take', label: 'Take', title: 'Delegate take' },
  { key: 'firstSeen', label: 'First seen', title: 'When the scans first saw it with a permit' },
];

const ARIA_SORT = { asc: 'ascending', desc: 'descending' } as const;

export function ValidatorsTable({
  rows,
  payload,
  sort,
  onSort,
}: {
  rows: readonly ValidatorEntry[];
  payload: ValidatorsPayload;
  sort: ValidatorSort;
  onSort: (key: ValidatorSortKey) => void;
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = useCallback((hotkey: string) => {
    setOpen((cur) => {
      const next = new Set(cur);
      if (!next.delete(hotkey)) next.add(hotkey);
      return next;
    });
  }, []);
  const sortProps = (key: ValidatorSortKey) => ({ active: sort.key === key, dir: sort.dir, onClick: () => onSort(key) });
  return (
    <div className={ex.tableWrap}>
      <table className={cx('tbl', ex.table)}>
        <caption className="sr-only">{`${rows.length} validators, sortable by most columns; open a row for its subnets`}</caption>
        <thead>
          <tr>
            <th scope="col" className={ex.stickyCol} aria-sort={sort.key === 'name' ? ARIA_SORT[sort.dir] : undefined}>
              <SortButton label="Validator" title="Sort by name" {...sortProps('name')} />
            </th>
            {COLUMNS.map((c) =>
              c.key === null ? (
                <th key={c.label} scope="col" title={c.title}>
                  {c.label}
                </th>
              ) : (
                <th key={c.key} scope="col" className="num" aria-sort={sort.key === c.key ? ARIA_SORT[sort.dir] : undefined}>
                  <SortButton label={c.label} title={`Sort by ${c.title.charAt(0).toLowerCase()}${c.title.slice(1)}`} numeric {...sortProps(c.key)} />
                </th>
              ),
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((v, i) => (
            <ValidatorRow key={v.hotkey} v={v} rank={i + 1} fresh={isNew(v, payload)} open={open.has(v.hotkey)} onToggle={toggle} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

const ValidatorRow = memo(function ValidatorRow({
  v,
  rank,
  fresh,
  open,
  onToggle,
}: {
  v: ValidatorEntry;
  rank: number;
  fresh: boolean;
  open: boolean;
  onToggle: (hotkey: string) => void;
}) {
  const money = useMoney();
  const label = v.name?.trim() || shortAddr(v.hotkey, 6, 6);
  const onRow = (e: MouseEvent<HTMLTableRowElement>): void => {
    // Links, buttons and text selection inside the row keep their own behavior.
    if ((e.target as Element).closest('a, button, input') || window.getSelection()?.toString()) return;
    onToggle(v.hotkey);
  };
  const Chevron = open ? IconChevronDown : IconChevronRight;
  return (
    <>
      <tr className={cx(ex.row, !v.active && css.inactive)} onClick={onRow}>
        <td className={ex.stickyCol}>
          <span className={css.nameCell}>
            <button
              type="button"
              className={css.expand}
              aria-expanded={open}
              aria-label={`${open ? 'Hide' : 'Show'} the subnets of ${label}`}
              onClick={() => onToggle(v.hotkey)}
            >
              <Chevron size={14} />
            </button>
            <span className={css.rank}>{rank}</span>
            <span className={cx('truncate', !v.name?.trim() && 'mono')} title={v.name?.trim() ? `${v.name.trim()} · ${v.hotkey}` : v.hotkey}>
              {label}
            </span>
            {fresh && v.firstSeenAt !== null && (
              <Badge variant="info" title={`New: first seen with a permit ${fmtTimestamp(v.firstSeenAt)}`}>
                New
              </Badge>
            )}
            {!v.active && (
              <Badge variant="warning" title={`No permit in the latest scan; last seen with one ${fmtTimestamp(v.lastSeenAt)}`}>
                No permit
              </Badge>
            )}
            {isChildKey(v) && (
              <Badge variant="neutral" title="Child hotkey: validates with stake weight inherited from parent hotkeys">
                Child
              </Badge>
            )}
            <CopyButton value={v.hotkey} label="Copy hotkey" />
          </span>
        </td>
        <td>
          <Address address={v.coldkey} compact />
        </td>
        <td className="num">{fmtNum(v.subnets.length)}</td>
        <td className="num">{money(v.stakeTao, { compact: true })}</td>
        <td className="num">{fmtTao(v.rootStakeTao, { compact: true })}</td>
        <td className="num">{fmtPct(v.take, { decimals: 1 })}</td>
        <td className="num">
          {v.firstSeenAt !== null ? (
            <Age ts={v.firstSeenAt} suffix />
          ) : (
            <span className="t-muted" title="Already a validator when tracking began">
              {DASH}
            </span>
          )}
        </td>
      </tr>
      {open && (
        <tr className={css.detailRow}>
          <td colSpan={COLUMNS.length + 1}>
            <ValidatorDetail v={v} />
          </td>
        </tr>
      )}
    </>
  );
});

function ValidatorDetail({ v }: { v: ValidatorEntry }) {
  return (
    <div className={css.detail}>
      <div className={css.detailHead}>
        <span className={css.hotkey}>
          <span className="t-muted">Hotkey</span>
          <span className="mono">{v.hotkey}</span>
          <CopyButton value={v.hotkey} label="Copy hotkey" />
        </span>
        <a href={explorer.validator(v.hotkey)} target="_blank" rel="noopener noreferrer">
          {EXPLORER_NAME} <IconExternal size={12} />
        </a>
        <a href={secondExplorer.validator(v.hotkey)} target="_blank" rel="noopener noreferrer">
          {SECOND_EXPLORER_NAME} <IconExternal size={12} />
        </a>
        {!v.active && (
          <span className="t-muted">
            No permit now; values as of <Age ts={v.lastSeenAt} suffix />.
          </span>
        )}
      </div>
      <div className={cx('tbl-wrap', css.subnetsWrap)}>
        <table className={cx('tbl', css.subnets)} aria-label={`Permits of ${v.name?.trim() || v.hotkey}`}>
          <thead>
            <tr>
              <th scope="col">Subnet</th>
              <th scope="col" className="num">
                UID
              </th>
              <th scope="col" className="num" title="Stake delegated to this hotkey itself">
                Own stake
              </th>
              <th scope="col" className="num" title="Own and inherited alpha plus TAO-weighted root stake, as the metagraph reports it">
                Stake weight
              </th>
              <th scope="col" className="num" title="Parent hotkeys it inherits stake weight from">
                Parents
              </th>
              <th scope="col" className="num" title="Share of the subnet's validator dividends">
                Dividends
              </th>
            </tr>
          </thead>
          <tbody>
            {v.subnets.map((s) => (
              <PermitRow key={s.netuid} s={s} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function PermitRow({ s }: { s: ValidatorSubnet }) {
  const summary = useSubnet(s.netuid);
  const root = s.netuid === ROOT_NETUID;
  const symbol = summary?.symbol.trim() || 'α';
  const amount = (n: number): string => (root ? fmtTao(n, { compact: true }) : fmtAlpha(n, symbol, { compact: true }));
  return (
    <tr>
      <td>
        <SubnetChip netuid={s.netuid} size="sm" />
      </td>
      <td className="num">{s.uid}</td>
      <td className="num">{amount(s.stake)}</td>
      <td className="num">{amount(s.stakeWeight)}</td>
      <td className="num">{s.parents > 0 ? fmtNum(s.parents) : DASH}</td>
      <td className="num">{fmtPct(s.dividends, { decimals: 2 })}</td>
    </tr>
  );
}
