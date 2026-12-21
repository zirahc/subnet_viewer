import { useId, useState } from 'react';
import { GuestNotice } from '../components/account/GuestNotice';
import { copyText } from '../components/Address';
import { IconCopy, IconUpload, IconWallet } from '../components/icons';
import { AddWalletForm } from '../components/ops/AddWalletForm';
import { formatAddressList } from '../components/ops/addressList';
import { ImportWalletsDialog } from '../components/ops/ImportWalletsDialog';
import { OwnerList } from '../components/ops/OwnerList';
import { WalletCard } from '../components/ops/WalletCard';
import css from '../components/ops/Wallets.module.css';
import { Button, Card, EmptyState, PageHeader } from '../components/ui';
import { useDocumentTitle, useTrackedWallets } from '../lib/hooks';
import { toast } from '../lib/notify';

export default function WalletsPage() {
  useDocumentTitle('Wallets');
  const wallets = useTrackedWallets();
  const [importing, setImporting] = useState(false);
  const headingId = useId();

  const copyList = async (): Promise<void> => {
    if (await copyText(formatAddressList(wallets))) {
      toast({ tone: 'success', title: 'Wallet list copied', body: 'One label:address per line, ready to import elsewhere.' });
    }
  };

  return (
    <div className="page">
      <PageHeader
        title="Wallets"
        subtitle="Coldkeys you follow: portfolio, recent trades and alerts. Subnet owners of your watchlist are one click away."
        actions={
          <>
            <Button size="sm" icon={<IconUpload size={14} />} onClick={() => setImporting(true)}>
              Import
            </Button>
            <Button size="sm" icon={<IconCopy size={14} />} disabled={wallets.length === 0} onClick={() => void copyList()}>
              Copy list
            </Button>
          </>
        }
      />
      <GuestNotice />
      <Card title="Track a wallet">
        <AddWalletForm />
      </Card>
      <section className="stack" aria-labelledby={headingId}>
        <div className={css.sectionHead}>
          <h2 id={headingId} className={css.sectionTitle}>
            Tracked wallets<span className={css.count}>{wallets.length}</span>
          </h2>
        </div>
        {wallets.length === 0 ? (
          <Card>
            <EmptyState
              icon={<IconWallet size={24} />}
              title="No tracked wallets yet"
              action={
                <Button icon={<IconUpload size={14} />} onClick={() => setImporting(true)}>
                  Import a list
                </Button>
              }
            >
              Add a coldkey above, track a subnet owner below, or import a list.
            </EmptyState>
          </Card>
        ) : (
          <div className="grid-cards">
            {wallets.map((w) => (
              <WalletCard key={w.address} wallet={w} />
            ))}
          </div>
        )}
      </section>
      <OwnerList />
      <ImportWalletsDialog open={importing} onClose={() => setImporting(false)} />
    </div>
  );
}
