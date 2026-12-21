/** A tracked wallet's label with in-place renaming (Enter or leaving the field saves, Escape cancels). */
import { useRef, useState } from 'react';
import { updateConfig } from '../../lib/store';
import { IconEdit } from '../icons';
import { cx, IconButton, Input } from '../ui';
import { MAX_LABEL_LENGTH } from './addressList';
import { normalizeLabel, patchWallet } from './walletOps';
import css from './Wallets.module.css';

export function WalletLabel({ address, label, placeholder = 'Unlabeled wallet' }: { address: string; label: string; placeholder?: string }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(label);
  const cancelled = useRef(false);

  const commit = (): void => {
    if (cancelled.current) {
      cancelled.current = false;
      return;
    }
    setEditing(false);
    const next = normalizeLabel(text);
    if (next !== label) void updateConfig((c) => patchWallet(c, address, { label: next }));
  };

  if (editing) {
    return (
      <Input
        inputSize="sm"
        className={css.labelInput}
        aria-label="Wallet label"
        autoFocus
        value={text}
        maxLength={MAX_LABEL_LENGTH}
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            cancelled.current = true;
            setEditing(false);
          }
        }}
      />
    );
  }
  return (
    <span className={css.cardTitle}>
      <span className={cx(css.labelText, !label && css.unlabeled)} title={label || undefined}>
        {label || placeholder}
      </span>
      <IconButton
        size="sm"
        label={label ? 'Rename' : 'Add a label'}
        icon={<IconEdit size={14} />}
        onClick={() => {
          cancelled.current = false;
          setText(label);
          setEditing(true);
        }}
      />
    </span>
  );
}
