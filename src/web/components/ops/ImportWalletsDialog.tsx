/** Bulk import of tracked wallets from pasted lines (or a text / JSON file), with a preview of every line. */
import { useMemo, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { fmtNum, shortAddr } from '../../lib/format';
import { useTrackedWallets } from '../../lib/hooks';
import { toast } from '../../lib/notify';
import { updateConfig } from '../../lib/store';
import { IconUpload } from '../icons';
import { Badge, Button, Dialog, Toggle } from '../ui';
import type { BadgeVariant } from '../ui';
import { applyImport, parseAddressList } from './addressList';
import type { ImportStatus } from './addressList';
import css from './Wallets.module.css';

const MAX_FILE_BYTES = 512 * 1024;

const STATUS: Record<ImportStatus, { text: string; variant: BadgeVariant }> = {
  new: { text: 'New', variant: 'tracked' },
  relabel: { text: 'Relabel', variant: 'info' },
  exists: { text: 'Tracked', variant: 'neutral' },
  repeat: { text: 'Repeat', variant: 'neutral' },
  invalid: { text: 'Invalid', variant: 'critical' },
};

const PLACEHOLDER = `Fund A:5F3sa2TJAWMqDhXG6jhV4N8ko9SxwGy8TpaNS1repo5EYjQX
5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY Whale 2
# lines starting with # are skipped`;

export function ImportWalletsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const wallets = useTrackedWallets();
  const [text, setText] = useState('');
  const [notify, setNotify] = useState(true);
  const [busy, setBusy] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const plan = useMemo(() => parseAddressList(text, wallets, { notify }), [text, wallets, notify]);
  const changes = plan.add.length + plan.relabel.length;

  const close = (): void => {
    onClose();
    setFileError(null);
  };

  const apply = async (): Promise<void> => {
    setBusy(true);
    const ok = await updateConfig((c) => ({ ...c, wallets: applyImport(c.wallets, plan) }));
    setBusy(false);
    if (!ok) return;
    const parts = [plan.add.length > 0 && `${fmtNum(plan.add.length)} added`, plan.relabel.length > 0 && `${fmtNum(plan.relabel.length)} relabeled`].filter(Boolean);
    toast({ tone: 'success', title: 'Wallets imported', body: parts.join(', ') });
    setText('');
    close();
  };

  const onFile = (e: ChangeEvent<HTMLInputElement>): void => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      setFileError('That file is too large for a wallet list (512 KB at most).');
      return;
    }
    file.text().then(
      (content) => {
        setFileError(null);
        setText(content);
      },
      () => setFileError('Could not read that file.'),
    );
  };

  const label = plan.add.length > 0 ? `Import ${fmtNum(plan.add.length)} wallet${plan.add.length === 1 ? '' : 's'}` : 'Apply changes';

  return (
    <Dialog
      open={open}
      onClose={close}
      size="lg"
      title="Import wallets"
      description="One wallet per line: label:address, address label, or just the address. A JSON list or an exported config works too."
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={changes === 0} onClick={() => void apply()}>
            {label}
          </Button>
        </>
      }
    >
      <div className="stack">
        <textarea
          className={css.textarea}
          aria-label="Wallets to import"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={PLACEHOLDER}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          rows={7}
        />
        <div className={css.importTools}>
          <Toggle checked={notify} onChange={setNotify} label="Alerts for new wallets" />
          <span>
            <input ref={fileRef} type="file" accept=".txt,.csv,.json,text/plain,application/json" className={css.fileInput} tabIndex={-1} onChange={onFile} />
            <Button size="sm" icon={<IconUpload size={14} />} onClick={() => fileRef.current?.click()}>
              Load a file
            </Button>
          </span>
        </div>
        {fileError && (
          <p className="field-error" role="alert">
            {fileError}
          </p>
        )}
        {plan.lines.length > 0 && (
          <>
            <div className={css.counts} aria-live="polite">
              <span>{fmtNum(plan.counts.new)} new</span>
              <span>{fmtNum(plan.counts.relabel)} relabeled</span>
              <span>{fmtNum(plan.counts.exists)} already tracked</span>
              {plan.counts.repeat > 0 && <span>{fmtNum(plan.counts.repeat)} repeated</span>}
              {plan.counts.invalid > 0 && <span>{fmtNum(plan.counts.invalid)} invalid</span>}
            </div>
            <div className={css.preview}>
              <table className="tbl">
                <thead>
                  <tr>
                    <th scope="col" className="num">
                      Line
                    </th>
                    <th scope="col">Status</th>
                    <th scope="col">Label</th>
                    <th scope="col">Address</th>
                    <th scope="col">Note</th>
                  </tr>
                </thead>
                <tbody>
                  {plan.lines.map((l) => (
                    <tr key={`${l.line}-${l.raw}`}>
                      <td className="num">{l.line}</td>
                      <td>
                        <Badge variant={STATUS[l.status].variant}>{STATUS[l.status].text}</Badge>
                      </td>
                      <td className="truncate">{l.label || <span className="t-muted">—</span>}</td>
                      <td className="mono" title={l.address ?? l.raw}>
                        {l.address ? shortAddr(l.address, 6, 6) : <span className="t-muted">{l.raw.length > 32 ? `${l.raw.slice(0, 32)}…` : l.raw}</span>}
                      </td>
                      <td className={css.note}>{l.note ?? ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}
