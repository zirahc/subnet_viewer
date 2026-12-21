/**
 * Backup of the setup (watchlist, tracked wallets, alert rules) as a JSON file,
 * and restore from one: the account's setup when signed in, this browser's
 * when browsing as a guest.
 */
import { useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import type { AppConfig } from '../../../shared/types';
import { errorMessage } from '../../lib/api';
import { fmtDateTime, fmtNum } from '../../lib/format';
import { toast } from '../../lib/notify';
import { replaceConfig, selectIsGuest, useStore } from '../../lib/store';
import { IconDownload, IconUpload } from '../icons';
import { Button, Card, Dialog } from '../ui';
import { configJson, MAX_CONFIG_FILE_BYTES, parseConfigFile } from './configFile';
import type { ConfigSummary } from './configFile';
import { exportFileName } from './csv';
import { downloadText } from './download';
import css from './Settings.module.css';

interface Pending {
  fileName: string;
  config: AppConfig;
  summary: ConfigSummary;
}

function ComparisonTable({ current, next }: { current: AppConfig; next: ConfigSummary }) {
  const rows: Array<[string, number, number]> = [
    ['Watchlist subnets', current.watchlist.length, next.watchlist],
    ['Tracked wallets', current.wallets.length, next.wallets],
    ['Price levels', current.alerts.priceLevels.length, next.priceLevels],
  ];
  return (
    <div className="tbl-wrap">
      <table className={`tbl ${css.importTable}`}>
        <thead>
          <tr>
            <th scope="col">Setting</th>
            <th scope="col" className="num">
              Now
            </th>
            <th scope="col" className="num">
              From the file
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, now, file]) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              <td className="num">{fmtNum(now)}</td>
              <td className="num">{fmtNum(file)}</td>
            </tr>
          ))}
          <tr>
            <th scope="row">Alert rules</th>
            <td className="num">Current</td>
            <td className="num">Replaced</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

export function ConfigBackup() {
  const config = useStore((s) => s.config);
  const saving = useStore((s) => s.configSaving);
  const guest = useStore(selectIsGuest);
  const fileRef = useRef<HTMLInputElement>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);

  const download = (): void => {
    if (config) downloadText(exportFileName('config', 'json'), configJson(config), 'application/json');
  };

  const onFile = (e: ChangeEvent<HTMLInputElement>): void => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > MAX_CONFIG_FILE_BYTES) {
      setFileError(`That file is too large for a backup (${fmtNum(MAX_CONFIG_FILE_BYTES / 1024)} KB at most).`);
      return;
    }
    file.text().then(
      (text) => {
        const r = parseConfigFile(text);
        if (!r.ok) {
          setFileError(r.error);
          return;
        }
        setFileError(null);
        setApplyError(null);
        setPending({ fileName: file.name, config: r.config, summary: r.summary });
      },
      () => setFileError('Could not read that file.'),
    );
  };

  const apply = async (): Promise<void> => {
    if (!pending) return;
    setApplying(true);
    setApplyError(null);
    try {
      const saved = await replaceConfig(pending.config);
      setPending(null);
      toast({
        tone: 'success',
        title: 'Setup restored',
        body: `${fmtNum(saved.watchlist.length)} subnets, ${fmtNum(saved.wallets.length)} wallets and ${fmtNum(saved.alerts.priceLevels.length)} price levels.`,
      });
    } catch (e) {
      setApplyError(errorMessage(e));
    } finally {
      setApplying(false);
    }
  };

  const close = (): void => {
    if (!applying) setPending(null);
  };

  return (
    <Card title="Backup" subtitle="Your watchlist, tracked wallets and alert rules, as one file.">
      <div className="stack">
        <p className="t-small t-muted">
          {guest
            ? 'They are saved in this browser only. Keep a copy, or move them to another browser. Display preferences are not included.'
            : 'They are saved to your account and follow you to every device you sign in on. Keep a copy before a redeploy that may lose the database, or move them to another server. Display preferences of this browser are not included.'}
        </p>
        <div className={css.backupActions}>
          <Button size="sm" icon={<IconDownload size={14} />} disabled={!config} onClick={download}>
            Download backup
          </Button>
          <input ref={fileRef} type="file" accept=".json,application/json" className={css.fileInput} tabIndex={-1} onChange={onFile} />
          <Button size="sm" icon={<IconUpload size={14} />} disabled={!config || saving} onClick={() => fileRef.current?.click()}>
            Restore from a file
          </Button>
        </div>
        {fileError && (
          <p className="field-error" role="alert">
            {fileError}
          </p>
        )}
      </div>
      <Dialog
        open={pending !== null}
        onClose={close}
        title="Restore this backup?"
        description={
          pending && (
            <>
              <span className="mono">{pending.fileName}</span>
              {pending.summary.updatedAt !== null && <> · saved {fmtDateTime(pending.summary.updatedAt)}</>}
            </>
          )
        }
        footer={
          <>
            <Button onClick={close} disabled={applying}>
              Cancel
            </Button>
            <Button variant="danger" loading={applying} disabled={saving} onClick={() => void apply()}>
              Replace my setup
            </Button>
          </>
        }
      >
        {pending && config && (
          <div className="stack">
            <p className="t-small">
              {guest
                ? 'This replaces the watchlist, the tracked wallets and every alert rule saved in this browser.'
                : 'This replaces the watchlist, the tracked wallets and every alert rule of your account, on all your devices. The server checks the file and keeps numbers within their allowed ranges.'}
            </p>
            <ComparisonTable current={config} next={pending.summary} />
            {applyError && (
              <p className="field-error" role="alert">
                Not restored: {applyError}
              </p>
            )}
          </div>
        )}
      </Dialog>
    </Card>
  );
}
