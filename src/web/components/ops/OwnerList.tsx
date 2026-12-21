/**
 * Owner coldkeys of the watched subnets, with their latest owner trade and
 * one-click tracking (or all at once).
 */
import { useMemo, useState } from 'react';
import type { TrackedWallet, TxRecord } from '../../../shared/types';
import { fmtTao, txLabel } from '../../lib/format';
import { useGlobalTxs, useSubnets, useTrackedWallets, useWatchlist } from '../../lib/hooks';
import { toast } from '../../lib/notify';
import { updateConfig } from '../../lib/store';
import { Address } from '../Address';
import { IconCrown, IconEye, IconPlus } from '../icons';
import { useOwnerActivityLoader, useOwnerRows } from '../market/ownerActivity';
import { SubnetChip } from '../SubnetChip';
import { Age, Badge, Button, Card, EmptyState } from '../ui';
import { compareTx } from './pager';
import { ownerGroups, ownerLabel, trackWallets } from './walletOps';
import type { OwnerGroup } from './walletOps';

function LatestTrade({ tx }: { tx: TxRecord | null }) {
  if (!tx) return <span className="t-muted">None loaded</span>;
  const l = txLabel(tx);
  return (
    <span className="cluster">
      <Badge variant={l.variant} title={l.note ?? undefined}>
        {l.text}
      </Badge>
      <span>{fmtTao(tx.tao)}</span>
      {tx.netuid !== null && <SubnetChip netuid={tx.netuid} size="sm" showName={false} />}
      <Age ts={tx.ts} suffix className="t-muted" />
    </span>
  );
}

export function OwnerList() {
  useOwnerActivityLoader();
  const { rows: ownerRows } = useOwnerRows();
  const { txs: ring } = useGlobalTxs();
  const watch = useWatchlist();
  const list = useSubnets();
  const wallets = useTrackedWallets();
  const [busy, setBusy] = useState(false);

  const groups = useMemo(() => ownerGroups(watch.map((w) => w.netuid), new Map(list.map((s) => [s.netuid, s]))), [watch, list]);
  const tracked = useMemo(() => new Map(wallets.map((w) => [w.address, w])), [wallets]);
  const latest = useMemo(() => {
    const owners = new Set(groups.map((g) => g.address));
    const out = new Map<string, TxRecord>();
    for (const t of [...ring.filter((r) => r.isOwner), ...ownerRows].sort(compareTx)) {
      for (const who of [t.coldkey, t.destColdkey]) {
        if (who !== null && owners.has(who) && !out.has(who)) out.set(who, t);
      }
    }
    return out;
  }, [ring, ownerRows, groups]);

  const untracked = groups.filter((g) => !tracked.has(g.address));
  const track = async (targets: readonly OwnerGroup[]): Promise<void> => {
    const add: TrackedWallet[] = targets.map((g) => ({ address: g.address, label: ownerLabel(g.subnets), notify: true }));
    setBusy(true);
    const ok = await updateConfig((c) => trackWallets(c, add));
    setBusy(false);
    if (ok) toast({ tone: 'success', title: add.length === 1 ? 'Owner tracked' : `${add.length} owners tracked`, body: add.length === 1 ? add[0].label : undefined });
  };

  return (
    <Card
      title="Subnet owners"
      subtitle="Owner coldkeys of your watched subnets. Track them to get their trades on every subnet, not only their own."
      actions={
        untracked.length > 1 ? (
          <Button size="sm" icon={<IconPlus size={14} />} loading={busy} onClick={() => void track(untracked)}>
            Track all {untracked.length}
          </Button>
        ) : undefined
      }
      flush
    >
      {groups.length === 0 ? (
        <EmptyState compact icon={<IconCrown size={20} />} title="No watched subnets with a known owner" />
      ) : (
        <div className="tbl-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th scope="col">Owner coldkey</th>
                <th scope="col">Subnets</th>
                <th scope="col">Latest owner trade</th>
                <th scope="col">
                  <span className="sr-only">Tracking</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => {
                const w = tracked.get(g.address);
                return (
                  <tr key={g.address}>
                    <td>
                      <Address address={g.address} owner={false} explorer compact />
                    </td>
                    <td>
                      <span className="cluster">
                        {g.subnets.map((s) => (
                          <SubnetChip key={s.netuid} netuid={s.netuid} size="sm" />
                        ))}
                      </span>
                    </td>
                    <td>
                      <LatestTrade tx={latest.get(g.address) ?? null} />
                    </td>
                    <td className="num">
                      {w ? (
                        <Badge variant="tracked" icon={<IconEye size={12} />}>
                          Tracked
                        </Badge>
                      ) : (
                        <Button size="sm" icon={<IconPlus size={14} />} disabled={busy} onClick={() => void track([g])}>
                          Track
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
