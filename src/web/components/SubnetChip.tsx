/** "SN64 · Chutes" with the subnet's token symbol, linking to /subnet/:netuid. */
import { Link } from 'wouter';
import { ROOT_NETUID } from '../../shared/types';
import { subnetLabel } from '../lib/format';
import { useSubnet } from '../lib/hooks';
import { routes } from '../lib/links';
import { cx } from './ui';

export interface SubnetChipProps {
  netuid: number;
  /** Link to the subnet page (default true). */
  link?: boolean;
  /** Show the name after the number (default true). */
  showName?: boolean;
  /** Show the symbol tile (default true). */
  showSymbol?: boolean;
  size?: 'sm' | 'md';
  className?: string;
}

export function SubnetChip({ netuid, link = true, showName = true, showSymbol = true, size = 'md', className }: SubnetChipProps) {
  const s = useSubnet(netuid);
  const name = s?.name.trim() || (netuid === ROOT_NETUID ? 'root' : '');
  const symbol = s?.symbol.trim() || (netuid === ROOT_NETUID ? 'τ' : 'α');
  const classes = cx('chip', size === 'sm' && 'chip-sm', className);
  const content = (
    <>
      {showSymbol && (
        <span className="chip-sym" aria-hidden="true">
          {symbol}
        </span>
      )}
      <span className="chip-id">SN{netuid}</span>
      {showName && name && (
        <>
          <span className="chip-sep" aria-hidden="true">
            ·
          </span>
          <span className="chip-name">{name}</span>
        </>
      )}
    </>
  );
  const title = subnetLabel(netuid, name);
  return link ? (
    <Link href={routes.subnet(netuid)} className={classes} title={title}>
      {content}
    </Link>
  ) : (
    <span className={classes} title={title}>
      {content}
    </span>
  );
}
