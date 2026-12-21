/**
 * Transaction rows in two variants:
 * - compact (cards): age, direction badge, τ, α, price, account and flags on
 *   one line; price then α drop out as the container narrows;
 * - table (feed, subnet page): adds block, subnet, kind note, pool impact,
 *   the receiving account and an explorer link.
 * Rows that appear after the list first showed data fade/slide in (new whale
 * rows get a longer wash). Pending rows (fast feed) carry a dashed-circle marker
 * and are replaced in place when their block is finalized.
 */
import { memo, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { TrackedWallet, TxRecord } from '../../shared/types';
import { fmtAlpha, fmtBlock, fmtPct, fmtPrice, fmtTao, TX_KIND_LABELS, txLabel } from '../lib/format';
import { useTxContext } from '../lib/hooks';
import type { TxContext } from '../lib/hooks';
import { EXPLORER_NAME, explorer, txExplorerUrl } from '../lib/links';
import { Address } from './Address';
import { IconArrowRight, IconExternal, IconPending, IconShield, IconTarget } from './icons';
import { SubnetChip } from './SubnetChip';
import { Age, Badge, cx, EmptyState, Loading } from './ui';

export interface TxFlags {
  /** tao >= config.alerts.whaleTao */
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
    whale: tx.tao >= ctx.whaleTao,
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
  empty,
  loading = false,
  ariaLabel = 'Transactions',
  className,
}: TxListProps) {
  const ctx = useTxContext();
  const rows = txs.slice(0, limit ?? (variant === 'compact' ? 8 : 200));
  const hasRows = rows.length > 0;
  // Rows present at the first non-empty render appear without animation.
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (hasRows && !armed) setArmed(true);
  }, [hasRows, armed]);

  if (!hasRows) {
    if (loading) return <Loading label="Loading transactions…" className={className} />;
    return <div className={cx('tx-empty', className)}>{empty ?? <EmptyState compact title="No transactions yet" />}</div>;
  }

  if (variant === 'table') {
    return (
      <div className={cx('tbl-wrap', className)}>
        <table className="tbl txt" aria-label={ariaLabel}>
          <thead>
            <tr>
              <th scope="col">Age</th>
              <th scope="col" className="num">
                Block
              </th>
              <th scope="col">Subnet</th>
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
              <TxTableRow key={tx.id} tx={tx} ctx={ctx} animate={armed} />
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <ol className={cx('txl', className)} aria-label={ariaLabel}>
      {rows.map((tx) => (
        <TxCompactRow key={tx.id} tx={tx} ctx={ctx} showSubnet={showSubnet} animate={armed} />
      ))}
    </ol>
  );
}

interface RowProps {
  tx: TxRecord;
  ctx: TxContext;
  animate: boolean;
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

function Flags({ f, ctx, showOwner = true }: { f: TxFlags; ctx: TxContext; showOwner?: boolean }) {
  return (
    <span className="tx-flags">
      {showOwner && f.owner && (
        <Badge variant="owner" title="Subnet owner coldkey">
          Owner
        </Badge>
      )}
      {f.whale && (
        <Badge variant="whale" title={`Trade of at least ${fmtTao(ctx.whaleTao)}`}>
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

const TxCompactRow = memo(function TxCompactRow({ tx, ctx, showSubnet, animate }: RowProps & { showSubnet: boolean }) {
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
      <span className="txl-tao">{fmtTao(tx.tao, { compact: true })}</span>
      <span className="txl-alpha">{tx.alpha !== null ? fmtAlpha(tx.alpha, ctx.symbol(tx.netuid), { compact: true }) : '—'}</span>
      <span className="txl-price">{fmtPrice(tx.price)}</span>
      <span className="txl-acct">
        <Address address={tx.coldkey} owner={false} copy={false} compact />
        <Flags f={f} ctx={ctx} />
      </span>
    </li>
  );
});

const TxTableRow = memo(function TxTableRow({ tx, ctx, animate }: RowProps) {
  const [enter] = useState(animate);
  const f = txFlags(tx, ctx);
  const l = txLabel(tx);
  const receiver = tx.destColdkey !== null && tx.destColdkey !== tx.coldkey ? tx.destColdkey : null;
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
      <td>{tx.netuid !== null ? <SubnetChip netuid={tx.netuid} size="sm" /> : <span className="t-muted">—</span>}</td>
      <td className="txt-side">
        <Badge variant={l.variant} title={TX_KIND_LABELS[tx.kind]}>
          {l.text}
        </Badge>
        {l.note && <span className="txt-note">{l.note}</span>}
      </td>
      <td className="num txt-tao">{fmtTao(tx.tao)}</td>
      <td className="num">{tx.alpha !== null ? fmtAlpha(tx.alpha, ctx.symbol(tx.netuid)) : '—'}</td>
      <td className="num">{fmtPrice(tx.price)}</td>
      <td className="num">{fmtPct(tx.poolPct)}</td>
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
        <Flags f={f} ctx={ctx} />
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
