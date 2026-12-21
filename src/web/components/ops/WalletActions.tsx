/** Alert toggle and "stop tracking" (with confirmation) for a tracked wallet. */
import { useState } from 'react';
import type { TrackedWallet } from '../../../shared/types';
import { shortAddr } from '../../lib/format';
import { toast } from '../../lib/notify';
import { updateConfig } from '../../lib/store';
import { IconBell, IconTrash } from '../icons';
import { Button, Dialog, IconButton } from '../ui';
import { patchWallet, untrackWallet } from './walletOps';

export function NotifyToggle({ wallet, size = 'sm' }: { wallet: TrackedWallet; size?: 'sm' | 'md' }) {
  return (
    <IconButton
      size={size}
      label={wallet.notify ? 'Alerts on for this wallet: turn off' : 'Alerts off for this wallet: turn on'}
      pressed={wallet.notify}
      icon={<IconBell size={14} fill={wallet.notify ? 'currentColor' : 'none'} />}
      onClick={() => void updateConfig((c) => patchWallet(c, wallet.address, { notify: !wallet.notify }))}
    />
  );
}

export function UntrackButton({ wallet, onDone, asButton = false }: { wallet: TrackedWallet; onDone?: () => void; asButton?: boolean }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const name = wallet.label || shortAddr(wallet.address);
  const confirm = async (): Promise<void> => {
    setBusy(true);
    const ok = await updateConfig((c) => untrackWallet(c, wallet.address));
    setBusy(false);
    if (!ok) return;
    setOpen(false);
    toast({ tone: 'info', title: 'Stopped tracking', body: name });
    onDone?.();
  };
  return (
    <>
      {asButton ? (
        <Button size="sm" variant="ghost" icon={<IconTrash size={14} />} onClick={() => setOpen(true)}>
          Untrack
        </Button>
      ) : (
        <IconButton size="sm" label="Stop tracking" icon={<IconTrash size={14} />} onClick={() => setOpen(true)} />
      )}
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        size="sm"
        title={`Stop tracking ${name}?`}
        description="Its alerts stop too. You can track it again at any time."
        footer={
          <>
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button variant="danger" loading={busy} onClick={() => void confirm()}>
              Stop tracking
            </Button>
          </>
        }
      >
        <p className="mono t-small t-muted">{wallet.address}</p>
      </Dialog>
    </>
  );
}
