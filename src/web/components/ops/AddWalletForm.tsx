/** Tracks a new wallet: SS58 check as you type (any network prefix is converted), label and alerts. */
import { useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { shortAddr } from '../../lib/format';
import { useTrackedWallets } from '../../lib/hooks';
import { toast } from '../../lib/notify';
import { updateConfig } from '../../lib/store';
import { IconPlus } from '../icons';
import { Button, Field, Input, Toggle } from '../ui';
import { MAX_LABEL_LENGTH } from './addressList';
import { addressProblemText, checkAddress } from './ss58';
import { trackWallets } from './walletOps';
import css from './Wallets.module.css';

/** Long enough to be a whole address: show problems while typing from here on. */
const COMPLETE_LENGTH = 47;

export function AddWalletForm() {
  const wallets = useTrackedWallets();
  const [address, setAddress] = useState('');
  const [label, setLabel] = useState('');
  const [notify, setNotify] = useState(true);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);

  const check = useMemo(() => checkAddress(address), [address]);
  const existing = check.ok ? wallets.find((w) => w.address === check.address) : undefined;
  const showProblem = !check.ok && (touched || address.trim().length >= COMPLETE_LENGTH) && check.problem !== 'empty';
  let error: string | null = null;
  if (showProblem && !check.ok) error = addressProblemText(check.problem);
  else if (existing) error = existing.label ? `Already tracked as “${existing.label}”.` : 'Already tracked.';
  const hint =
    check.ok && check.converted
      ? `Converted from network prefix ${check.prefix} to ${shortAddr(check.address, 6, 6)}.`
      : 'A coldkey: trades are matched on the acting and receiving coldkey.';

  const submit = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    setTouched(true);
    if (!check.ok || existing || busy) return;
    setBusy(true);
    const ok = await updateConfig((c) => trackWallets(c, [{ address: check.address, label, notify }]));
    setBusy(false);
    if (!ok) return;
    toast({ tone: 'success', title: 'Wallet tracked', body: label.trim() || shortAddr(check.address) });
    setAddress('');
    setLabel('');
    setTouched(false);
  };

  return (
    <form className={css.addForm} onSubmit={(e) => void submit(e)} noValidate>
      <Field label="Address" error={error} hint={error ? undefined : hint}>
        <Input
          className={css.addressInput}
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          onBlur={() => setTouched(address.trim() !== '')}
          placeholder="5F…"
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          invalid={error !== null}
        />
      </Field>
      <Field label="Label" hint="Optional, shown instead of the address">
        <Input value={label} maxLength={MAX_LABEL_LENGTH} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Fund A" autoComplete="off" />
      </Field>
      <Toggle className={css.addToggle} checked={notify} onChange={setNotify} label="Alerts" description="Notify on its trades" />
      <Button type="submit" variant="primary" className={css.addSubmit} icon={<IconPlus size={14} />} loading={busy} disabled={!check.ok || existing !== undefined}>
        Track wallet
      </Button>
    </form>
  );
}
