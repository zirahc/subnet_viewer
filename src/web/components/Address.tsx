/**
 * An SS58 address: tracked-wallet label (else the short address in mono),
 * link to /wallet/:address, copy button, optional explorer link, and OWNER /
 * tracked badges.
 */
import { useEffect, useState } from 'react';
import { Link } from 'wouter';
import { shortAddr } from '../lib/format';
import { useOwnerIndex, useTrackedWallet } from '../lib/hooks';
import { EXPLORER_NAME, explorer, routes } from '../lib/links';
import { toast } from '../lib/notify';
import { IconCheck, IconCopy, IconExternal, IconEye } from './icons';
import { Badge, cx, IconButton } from './ui';

export interface AddressProps {
  address: string | null | undefined;
  /** Explicit label; otherwise the tracked-wallet label, otherwise the short address. */
  label?: string | null;
  /** Subnet context: the OWNER badge shows when the address owns this subnet. */
  netuid?: number | null;
  /** Force the OWNER badge on or off (e.g. TxRecord.isOwner). */
  owner?: boolean;
  /** Link to the wallet page (default true). */
  link?: boolean;
  /** Copy button (default true). */
  copy?: boolean;
  /** Explorer link (default false). */
  explorer?: boolean;
  /** OWNER / tracked badges (default true). */
  badges?: boolean;
  /** Tighter layout for dense rows. */
  compact?: boolean;
  className?: string;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    toast({ tone: 'error', title: 'Copy failed', body: 'The browser blocked clipboard access.' });
    return false;
  }
}

export function CopyButton({ value, label = 'Copy' }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <IconButton
      size="sm"
      className="copy-btn"
      label={copied ? 'Copied' : label}
      icon={copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        void copyText(value).then((ok) => ok && setCopied(true));
      }}
    />
  );
}

export function Address({
  address,
  label,
  netuid,
  owner,
  link = true,
  copy = true,
  explorer: showExplorer = false,
  badges = true,
  compact = false,
  className,
}: AddressProps) {
  const tracked = useTrackedWallet(address);
  const owners = useOwnerIndex();
  if (!address) return <span className={cx('addr', className)}>—</span>;

  const owned = owners.get(address) ?? [];
  const isOwner = owner ?? (netuid !== null && netuid !== undefined ? owned.includes(netuid) : owned.length > 0);
  const name = label?.trim() || tracked?.label.trim() || null;
  const ownerTitle =
    netuid !== null && netuid !== undefined
      ? `Owner coldkey of SN${netuid}`
      : owned.length > 0
        ? `Owner coldkey of ${owned.map((n) => `SN${n}`).join(', ')}`
        : 'Subnet owner coldkey';
  const text = (
    <span className={cx('addr-text', !name && 'mono')}>
      {name ?? shortAddr(address)}
    </span>
  );
  const title = name ? `${name} · ${address}` : address;

  return (
    <span className={cx('addr', tracked && 'is-tracked', compact && 'addr-compact', className)}>
      {link ? (
        <Link href={routes.wallet(address)} className="addr-link" title={title}>
          {tracked && <IconEye size={12} className="addr-tracked-icon" />}
          {text}
        </Link>
      ) : (
        <span className="addr-plain" title={title}>
          {tracked && <IconEye size={12} className="addr-tracked-icon" />}
          {text}
        </span>
      )}
      {badges && isOwner && (
        <Badge variant="owner" title={ownerTitle}>
          Owner
        </Badge>
      )}
      {badges && tracked && !name && <Badge variant="tracked">Tracked</Badge>}
      {copy && <CopyButton value={address} label="Copy address" />}
      {showExplorer && (
        <a
          className="icon-btn icon-btn-sm"
          href={explorer.account(address)}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Open in ${EXPLORER_NAME}`}
          title={`Open in ${EXPLORER_NAME}`}
        >
          <IconExternal size={14} />
        </a>
      )}
    </span>
  );
}
