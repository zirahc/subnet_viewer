/**
 * Transaction rows in two variants:
 * - compact (cards): age, direction badge, τ, α, price, account and flags on
 *   one line; price then α drop out as the container narrows;
 * - table (feed, subnet page): adds block, subnet, kind note, pool impact,
 *   the receiving account and an explorer link. On phones (viewport up to
 *   640px) a table renders compact rows instead, so side, amount and account
 *   stay visible without a sideways scroll.
 * Rows that move no TAO show their alpha ("1,234 α burned"); TAO dust reads
 * "<τ0.0001" and a tiny pool share "<0.01%", exact values in the tooltip.
 * Rows that appear after the list first showed data fade/slide in (new whale
 * rows get a longer wash). Pending rows (fast feed) carry a dashed-circle marker
 * and are replaced in place when their block is finalized.
 */
import { memo, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { TrackedWallet, TxRecord } from '../../shared/types';
import { fmtAlpha, fmtBlock, fmtPct, fmtPrice, fmtShareCell, fmtTao, TX_KIND_LABELS, txAmountCell, txLabel } from '../lib/format';
import { useMediaQuery, useTxContext } from '../lib/hooks';
import type { TxContext } from '../lib/hooks';
import { EXPLORER_NAME, explorer, txExplorerUrl } from '../lib/links';
import { isWhaleTrade, WHALE_POOL_PCT } from '../lib/whale';
import { Address } from './Address';
import { IconArrowRight, IconExternal, IconPending, IconShield, IconTarget } from './icons';
import { SubnetChip } from './SubnetChip';
import { Age, Badge, cx, EmptyState, Loading } from './ui';

/** Viewports up to this width render a table's rows compact (phones). */
export const PHONE_TABLE_QUERY = '(max-width: 640px)';

export interface TxFlags {
  /** Whale trade: a successful pool trade of at least config.alerts.whaleTao or 1% of the pool (as the whale tape and whale alerts). */
  whale: boolean;
  /** tao >= the subnet's large-trade threshold, or poolPct >= largeTx.minPoolPct */
  large: boolean;
  /** Subnet-owner activity (TxRecord.isOwner). */
  owner: boolean;
  /** Tracked wallet on either side. */
  tracked: TrackedWallet | undefined;
  shielded: boolean;
  limit: boolean;
  pending: boolean;
  failed: boolean;
}

export function txFlags(tx: TxRecord, ctx: TxContext): TxFlags {
  return {
    whale: isWhaleTrade(tx, ctx.whaleTao),
    large: tx.tao >= ctx.largeTao(tx.netuid) || (tx.poolPct !== null && tx.poolPct >= ctx.minPoolPct),
    owner: tx.isOwner,
    tracked: ctx.wallet(tx.coldkey) ?? ctx.wallet(tx.destColdkey),
    shielded: tx.shielded,
    limit: tx.via === 'limitOrder' || tx.kind === 'limit_order' || tx.orderType !== null,
    pending: !tx.final,
    failed: !tx.success,
  };
}

export interface TxListProps {
  /** Newest first (as the store keeps them). */
  txs: readonly TxRecord[];
  variant?: 'compact' | 'table';
  /** Rows rendered (default 8 compact, 200 table). */
  limit?: number;
  /** Compact rows: add a subnet column (multi-subnet lists such as a whale tape). */
  showSubnet?: boolean;
  /** Table: leave out the subnet column (lists of one subnet, where it repeats on every row). */
  hideSubnet?: boolean;
  /** Abbreviate amounts from τ1K (τ1.23K). Default: on for compact rows, off for the table. */
  compactAmounts?: boolean;
  /** Leave out the WHALE badge: a list of whale trades only, where every row would carry it (the row keeps its whale accent). */
  hideWhaleBadge?: boolean;
  /** Replaces the default empty state. */
  empty?: ReactNode;
  /** First load running: shows a loading line instead of the empty state. */
  loading?: boolean;
  ariaLabel?: string;
  className?: string;
}

export function TxList({
  txs,
  variant = 'compact',
  limit,
  showSubnet = false,
  hideSubnet = false,
  compactAmounts,
  hideWhaleBadge = false,
  empty,
  loading = false,
  ariaLabel = 'Transactions',
  className,
}: TxListProps) {
  const ctx = useTxContext();
  const phone = useMediaQuery(PHONE_TABLE_QUERY);
  const rows = txs.slice(0, limit ?? (variant === 'compact' ? 8 : 200));
  const hasRows = rows.length > 0;
  const asTable = variant === 'table' && !phone;
  const compactRows = compactAmounts ?? !asTable;
  const subnetColumn = variant === 'table' ? !hideSubnet : showSubnet;
  // Rows present at the first non-empty render appear without animation.
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (hasRows && !armed) setArmed(true);
  }, [hasRows, armed]);

  if (!hasRows) {
    if (loading) return <Loading label="Loading transactions…" className={className} />;
    return <div className={cx('tx-empty', className)}>{empty ?? <EmptyState compact title="No transactions yet" />}</div>;
  }

  if (asTable) {
    return (
      <div className={cx('tbl-wrap', className)}>
        <table className="tbl txt" aria-label={ariaLabel}>
          <thead>
            <tr>
              <th scope="col">Age</th>
              <th scope="col" className="num">
                Block
              </th>
              {subnetColumn && <th scope="col">Subnet</th>}
              <th scope="col">Side</th>
              <th scope="col" className="num">
                TAO
              </th>
              <th scope="col" className="num">
                Alpha
              </th>
              <th scope="col" className="num">
                Price
              </th>
              <th scope="col" className="num">
                Of pool
              </th>
              <th scope="col">Account</th>
              <th scope="col">Flags</th>
              <th scope="col">
                <span className="sr-only">Explorer</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((tx) => (
              <TxTableRow key={tx.id} tx={tx} ctx={ctx} animate={armed} showSubnet={subnetColumn} compact={compactRows} whaleBadge={!hideWhaleBadge} />
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <ol className={cx('txl', variant === 'table' && 'txl-from-table', className)} aria-label={ariaLabel}>
      {rows.map((tx) => (
        <TxCompactRow key={tx.id} tx={tx} ctx={ctx} showSubnet={subnetColumn} animate={armed} compact={compactRows} whaleBadge={!hideWhaleBadge} />
      ))}
    </ol>
  );
}

interface RowProps {
  tx: TxRecord;
  ctx: TxContext;
  animate: boolean;
  showSubnet: boolean;
  /** Abbreviated amounts (τ1.23K). */
  compact: boolean;
  whaleBadge: boolean;
}

/** The row's amount: TAO, or alpha for rows that move no TAO; dust floored, exact value in the title. */
function AmountCell({ tx, ctx, compact, verb }: { tx: TxRecord; ctx: TxContext; compact: boolean; verb: boolean }) {
  const a = txAmountCell(tx, ctx.symbol(tx.netuid), { compact, verb });
  return <span title={a.title ?? undefined}>{a.text}</span>;
}

function rowClass(base: string, f: TxFlags, enter: boolean): string {
  return cx(base, enter && 'is-new', f.whale && 'is-whale', f.large && 'is-large', f.pending && 'is-pending', f.failed && 'is-failed');
}

function AgeCell({ tx, pending }: { tx: TxRecord; pending: boolean }) {
  return (
    <>
      {pending && <IconPending size={12} className="tx-pending-icon" title="Pending: block not finalized yet" />}
      <Age ts={tx.ts} />
    </>
  );
}

function Flags({ f, ctx, showOwner = true, showWhale = true }: { f: TxFlags; ctx: TxContext; showOwner?: boolean; showWhale?: boolean }) {
  return (
    <span className="tx-flags">
      {showOwner && f.owner && (
        <Badge variant="owner" title="Subnet owner coldkey">
          Owner
        </Badge>
      )}
      {showWhale && f.whale && (
        <Badge variant="whale" title={`Pool trade of at least ${fmtTao(ctx.whaleTao)} or ${fmtPct(WHALE_POOL_PCT, { decimals: 0 })} of the pool`}>
          Whale
        </Badge>
      )}
      {f.shielded && <IconShield size={14} className="tx-flag" title="Submitted through the MEV shield" />}
      {f.limit && <IconTarget size={14} className="tx-flag" title="Executed by a limit order" />}
      {f.failed && <Badge variant="critical">Failed</Badge>}
    </span>
  );
}

function SideCell({ tx }: { tx: TxRecord }) {
  const l = txLabel(tx);
  return (
    <>
      <Badge variant={l.variant} title={l.note ?? TX_KIND_LABELS[tx.kind]}>
        {l.text}
      </Badge>
      {l.note && <span className="sr-only"> {l.note}</span>}
    </>
  );
}

const TxCompactRow = memo(function TxCompactRow({ tx, ctx, showSubnet, animate, compact, whaleBadge }: RowProps) {
  const [enter] = useState(animate);
  const f = txFlags(tx, ctx);
  return (
    <li className={rowClass(cx('txl-row', showSubnet && 'has-subnet'), f, enter)}>
      <span className="txl-age">
        <AgeCell tx={tx} pending={f.pending} />
      </span>
      {showSubnet && (
        <span className="txl-subnet">
          {tx.netuid !== null ? <SubnetChip netuid={tx.netuid} size="sm" showName={false} /> : <span className="t-muted">—</span>}
        </span>
      )}
      <span className="txl-side">
        <SideCell tx={tx} />
      </span>
      <span className="txl-tao">
        <AmountCell tx={tx} ctx={ctx} compact={compact} verb={false} />
      </span>
      <span className="txl-alpha">{tx.alpha !== null ? fmtAlpha(tx.alpha, ctx.symbol(tx.netuid), { compact }) : '—'}</span>
      <span className="txl-price">{fmtPrice(tx.price)}</span>
      <span className="txl-acct">
        <Address address={tx.coldkey} owner={false} copy={false} compact />
        <Flags f={f} ctx={ctx} showWhale={whaleBadge} />
      </span>
    </li>
  );
});

const TxTableRow = memo(function TxTableRow({ tx, ctx, animate, showSubnet, compact, whaleBadge }: RowProps) {
  const [enter] = useState(animate);
  const f = txFlags(tx, ctx);
  const l = txLabel(tx);
  const receiver = tx.destColdkey !== null && tx.destColdkey !== tx.coldkey ? tx.destColdkey : null;
  const share = fmtShareCell(tx.poolPct);
  return (
    <tr className={rowClass('txt-row', f, enter)}>
      <td className="txt-age">
        <AgeCell tx={tx} pending={f.pending} />
      </td>
      <td className="num">
        <a href={explorer.block(tx.block)} target="_blank" rel="noopener noreferrer" className="txt-block">
          {fmtBlock(tx.block)}
        </a>
      </td>
      {showSubnet && <td>{tx.netuid !== null ? <SubnetChip netuid={tx.netuid} size="sm" /> : <span className="t-muted">—</span>}</td>}
      <td className="txt-side">
        <Badge variant={l.variant} title={TX_KIND_LABELS[tx.kind]}>
          {l.text}
        </Badge>
        {l.note && <span className="txt-note">{l.note}</span>}
      </td>
      <td className="num txt-tao">
        <AmountCell tx={tx} ctx={ctx} compact={compact} verb />
      </td>
      <td className="num">{tx.alpha !== null ? fmtAlpha(tx.alpha, ctx.symbol(tx.netuid), { compact }) : '—'}</td>
      <td className="num">{fmtPrice(tx.price)}</td>
      <td className="num" title={share.title ?? undefined}>
        {share.text}
      </td>
      <td className="txt-acct">
        <Address address={tx.coldkey} owner={false} compact />
        {receiver && (
          <>
            <IconArrowRight size={12} className="t-muted" title="to" />
            <Address address={receiver} owner={false} compact />
          </>
        )}
      </td>
      <td>
        <Flags f={f} ctx={ctx} showWhale={whaleBadge} />
      </td>
      <td>
        <a
          className="icon-btn icon-btn-sm"
          href={txExplorerUrl(tx)}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Open in ${EXPLORER_NAME}`}
          title={`Open in ${EXPLORER_NAME}`}
        >
          <IconExternal size={14} />
        </a>
      </td>
    </tr>
  );
});
