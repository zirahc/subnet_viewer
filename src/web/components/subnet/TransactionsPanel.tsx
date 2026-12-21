/**
 * Transactions tab: side, kind group, minimum size (with large / p99 / whale
 * presets), owner-only and pending filters over the live, paged feed.
 */
import { useMemo, useState } from 'react';
import type { SubnetSummary } from '../../../shared/types';
import { ROOT_NETUID } from '../../../shared/types';
import { fmtNum } from '../../lib/format';
import { useDebouncedValue, useLocalStorage, useTxContext } from '../../lib/hooks';
import { FilterChip } from '../market/bits';
import { Input, Segmented, Select, Toggle } from '../ui';
import type { SelectOption } from '../ui';
import { hasOwner } from './model';
import css from './Panels.module.css';
import { isNarrowed, KIND_GROUPS } from './txFeed';
import type { FeedFilter, KindGroup, SideFilter } from './txFeed';
import { TxFeedTable } from './TxFeedTable';

const GROUP_OPTIONS: readonly SelectOption<KindGroup>[] = [
  { value: 'all', label: 'All kinds' },
  ...(Object.entries(KIND_GROUPS) as Array<[Exclude<KindGroup, 'all'>, { label: string }]>).map(([value, g]) => ({ value, label: g.label })),
];

/** Large-trade levels from the index: about the 90th and 99th percentile of pool trades. */
const LARGE_TAO = 15;
const P99_TAO = 40;

const parseBool = (raw: unknown): boolean | undefined => (typeof raw === 'boolean' ? raw : undefined);

function parseMinTao(text: string): number | null {
  const v = Number(text);
  return text.trim() !== '' && Number.isFinite(v) && v > 0 ? v : null;
}

export function TransactionsPanel({ summary }: { summary: SubnetSummary }) {
  const root = summary.netuid === ROOT_NETUID;
  const owned = hasOwner(summary);
  const ctx = useTxContext();
  const [side, setSide] = useState<SideFilter>('all');
  const [group, setGroup] = useState<KindGroup>('all');
  const [minText, setMinText] = useState('');
  const [ownerOnly, setOwnerOnly] = useState(false);
  const [showPending, setShowPending] = useLocalStorage<boolean>('sv.subnet.pending', true, parseBool);
  const minTao = parseMinTao(useDebouncedValue(minText, 400));
  const typedMin = parseMinTao(minText);

  const filter = useMemo<FeedFilter>(
    () => ({ side, group, minTao, ownerOnly: owned && ownerOnly, address: null }),
    [side, group, minTao, owned, ownerOnly],
  );

  const presets = [
    { tao: LARGE_TAO, label: `τ${fmtNum(LARGE_TAO)}+`, title: 'Large: about the top 10% of pool trades' },
    { tao: P99_TAO, label: `τ${fmtNum(P99_TAO)}+`, title: 'About the top 1% of pool trades' },
    { tao: ctx.whaleTao, label: `τ${fmtNum(ctx.whaleTao)}+ whale`, title: 'Your whale threshold (Settings > Alerts)' },
  ].filter((p, i, all) => all.findIndex((q) => q.tao === p.tao) === i);

  return (
    <div className={css.panel}>
      <div className={css.filters} role="group" aria-label="Transaction filters">
        <Segmented
          size="sm"
          ariaLabel="Direction"
          value={side}
          onChange={setSide}
          options={[
            { value: 'all', label: 'All' },
            { value: 'buy', label: root ? 'Stakes' : 'Buys' },
            { value: 'sell', label: root ? 'Unstakes' : 'Sells' },
          ]}
        />
        <Select selectSize="sm" aria-label="Kind" value={group} onChange={setGroup} options={GROUP_OPTIONS} />
        <Input
          inputSize="sm"
          className={css.minInput}
          type="number"
          min={0}
          step="any"
          inputMode="decimal"
          placeholder="any size"
          aria-label="Minimum TAO per transaction"
          leading="≥ τ"
          value={minText}
          onChange={(e) => setMinText(e.target.value)}
        />
        {presets.map((p) => (
          <span key={p.tao} title={p.title}>
            <FilterChip pressed={typedMin === p.tao} onChange={(on) => setMinText(on ? String(p.tao) : '')}>
              {p.label}
            </FilterChip>
          </span>
        ))}
        <span className="spacer" />
        {owned && <Toggle checked={ownerOnly} onChange={setOwnerOnly} label="Owner only" />}
        <Toggle checked={showPending} onChange={setShowPending} label="Show pending" />
      </div>
      <TxFeedTable
        netuid={summary.netuid}
        filter={filter}
        showPending={showPending}
        title={root ? 'Stakes and unstakes' : 'Transactions'}
        ariaLabel={`Transactions on SN${summary.netuid}`}
        emptyTitle={isNarrowed(filter) ? 'No transactions match these filters' : 'No transactions indexed yet'}
        emptyBody={isNarrowed(filter) ? 'Widen the filters, or wait for new activity: rows appear here live.' : 'New activity appears here live.'}
      />
    </div>
  );
}
