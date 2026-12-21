/**
 * The one filter row above a feed: scope, subnets, kind, side, minimum size
 * (with p90 / p99 / whale presets) and pending rows.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { fmtTao, parseNetuidList } from '../../lib/format';
import { FilterChip } from '../market/bits';
import { Button, Input, Segmented, Select } from '../ui';
import type { SegmentOption, SelectOption } from '../ui';
import css from './Feed.module.css';
import { DEFAULT_FEED_FILTER, formatNetuids, invalidNetuidTokens, isNarrowed, KIND_GROUP_LABELS } from './feedFilter';
import type { FeedFilter, FeedScope, FeedSide, KindGroup } from './feedFilter';

/** Large-trade presets: roughly the 90th and 99th percentile of trade size. */
const SIZE_PRESETS = [15, 40] as const;
const MIN_DEBOUNCE_MS = 500;

const SCOPE_OPTIONS: readonly SegmentOption<FeedScope>[] = [
  { value: 'all', label: 'All', title: 'Every subnet and account' },
  { value: 'watchlist', label: 'Watchlist', title: 'Subnets on your watchlist' },
  { value: 'owners', label: 'Owners', title: 'Subnet owner coldkeys acting on their own subnet' },
  { value: 'tracked', label: 'Tracked', title: 'Your tracked wallets, either side' },
];

const KIND_OPTIONS: readonly SelectOption<KindGroup>[] = (Object.entries(KIND_GROUP_LABELS) as Array<[KindGroup, string]>).map(
  ([value, label]) => ({ value, label }),
);

function sideOptions(rootOnly: boolean): readonly SegmentOption<FeedSide>[] {
  return [
    { value: 'all', label: 'Both' },
    { value: 'buy', label: rootOnly ? '▲ Stake' : '▲ Buys' },
    { value: 'sell', label: rootOnly ? '▼ Unstake' : '▼ Sells' },
  ];
}

function parseMin(text: string): number | null | 'invalid' {
  const t = text.trim().replace(/,/g, '');
  if (t === '') return null;
  const v = Number(t);
  if (!Number.isFinite(v) || v < 0) return 'invalid';
  return v === 0 ? null : v;
}

const sameList = (a: readonly number[], b: readonly number[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
const sortedNetuids = (text: string): number[] => parseNetuidList(text).sort((a, b) => a - b);

export function FeedFilters({
  value,
  onChange,
  scopes = true,
  defaults = DEFAULT_FEED_FILTER,
  whaleTao,
  children,
}: {
  value: FeedFilter;
  onChange: (next: FeedFilter) => void;
  /** Offer the scope control (the wallet page has a fixed account instead). */
  scopes?: boolean;
  /** The page's default filter, which Reset returns to. */
  defaults?: Readonly<FeedFilter>;
  whaleTao: number;
  /** Extra controls at the end of the row. */
  children?: ReactNode;
}) {
  const set = (patch: Partial<FeedFilter>): void => onChange({ ...value, ...patch });

  // Text fields keep what is typed and follow outside changes (presets, reset, URL).
  const [netText, setNetText] = useState(() => formatNetuids(value.netuids));
  const [netSeen, setNetSeen] = useState(value.netuids);
  if (netSeen !== value.netuids) {
    setNetSeen(value.netuids);
    if (!sameList(sortedNetuids(netText), value.netuids)) setNetText(formatNetuids(value.netuids));
  }
  const badTokens = invalidNetuidTokens(netText);
  const commitNetuids = (): void => {
    const next = sortedNetuids(netText);
    if (!sameList(next, value.netuids)) set({ netuids: next });
  };

  const [minText, setMinText] = useState(() => (value.minTao === null ? '' : String(value.minTao)));
  const [minSeen, setMinSeen] = useState(value.minTao);
  if (minSeen !== value.minTao) {
    setMinSeen(value.minTao);
    if (parseMin(minText) !== value.minTao) setMinText(value.minTao === null ? '' : String(value.minTao));
  }
  const parsedMin = parseMin(minText);
  const latest = useRef({ value, onChange });
  useLayoutEffect(() => {
    latest.current = { value, onChange };
  });
  useEffect(() => {
    if (parsedMin === 'invalid' || parsedMin === value.minTao) return;
    const t = setTimeout(() => latest.current.onChange({ ...latest.current.value, minTao: parsedMin }), MIN_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [parsedMin, value.minTao]);

  const onEnter =
    (commit: () => void) =>
    (e: ReactKeyboardEvent<HTMLInputElement>): void => {
      if (e.key === 'Enter') commit();
    };
  const presets = [...SIZE_PRESETS.map((tao) => ({ tao, label: `${fmtTao(tao, { decimals: 0 })}+` })), { tao: whaleTao, label: 'Whale' }];
  const rootOnly = value.netuids.length === 1 && value.netuids[0] === 0;

  return (
    <div className={css.filters} role="group" aria-label="Filters">
      {scopes && (
        <Segmented ariaLabel="Scope" size="sm" value={value.scope} onChange={(scope) => set({ scope })} options={SCOPE_OPTIONS} />
      )}
      <div className={css.group}>
        <Input
          inputSize="sm"
          className={css.netuids}
          aria-label="Subnets, for example 4, 8-12"
          placeholder="All subnets"
          title="Subnets, for example 4, 8-12 (Enter to apply)"
          leading="SN"
          value={netText}
          invalid={badTokens.length > 0}
          onChange={(e) => setNetText(e.target.value)}
          onBlur={commitNetuids}
          onKeyDown={onEnter(commitNetuids)}
        />
        {badTokens.length > 0 && (
          <span className={css.filterError} role="alert">
            Not a subnet: {badTokens.slice(0, 3).join(', ')}
          </span>
        )}
      </div>
      <Select selectSize="sm" aria-label="Kind" value={value.group} onChange={(group) => set({ group })} options={KIND_OPTIONS} />
      <Segmented ariaLabel="Side" size="sm" value={value.side} onChange={(side) => set({ side })} options={sideOptions(rootOnly)} />
      <div className={css.group}>
        <Input
          inputSize="sm"
          className={css.minTao}
          aria-label="Minimum TAO per transaction"
          placeholder="any"
          inputMode="decimal"
          leading="≥ τ"
          value={minText}
          invalid={parsedMin === 'invalid'}
          onChange={(e) => setMinText(e.target.value)}
          onKeyDown={onEnter(() => {
            if (parsedMin !== 'invalid' && parsedMin !== value.minTao) set({ minTao: parsedMin });
          })}
        />
        {presets.map((p) => (
          <FilterChip key={p.label} pressed={value.minTao === p.tao} onChange={(on) => set({ minTao: on ? p.tao : null })}>
            {p.label}
          </FilterChip>
        ))}
      </div>
      <FilterChip pressed={value.pending} onChange={(pending) => set({ pending })}>
        Pending
      </FilterChip>
      {(isNarrowed(value, defaults) || !value.pending) && (
        <Button variant="ghost" size="sm" onClick={() => onChange({ ...defaults })}>
          Reset
        </Button>
      )}
      {children}
    </div>
  );
}
