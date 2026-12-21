/**
 * How far back the transaction index reaches, and the control that sets it. The period
 * is one setting for the whole server: signed-in users can change it, guests see it.
 * Older blocks then load from the archive node in the background (see Indexer history).
 */
import { useState } from 'react';
import { Link } from 'wouter';
import type { HistoryStatus } from '../../../shared/types';
import { api, errorMessage } from '../../lib/api';
import { useChainNow } from '../../lib/hooks';
import { authHref, routes } from '../../lib/links';
import { toast } from '../../lib/notify';
import { applyStatus, getState, selectUser, useStore } from '../../lib/store';
import { Card, KeyValue, Meter, Segmented, SeverityIcon } from '../ui';
import type { SegmentOption } from '../ui';
import { coverage, hoursLabel, progressText, reachText } from './historyModel';
import type { HistoryTone } from './historyModel';
import css from './Settings.module.css';

const ICON: Record<HistoryTone, 'success' | 'info' | 'warning'> = { good: 'success', busy: 'info', problem: 'warning' };
const METER: Record<HistoryTone, 'good' | 'accent' | 'warning'> = { good: 'good', busy: 'accent', problem: 'warning' };

/** Puts the answer of PUT /api/history into the last status report, so the card moves at once. */
function applyHistory(history: HistoryStatus): void {
  const status = getState().status;
  if (status) applyStatus({ ...status, indexer: { ...status.indexer, history } });
}

function HistoryBody({ history, signedIn }: { history: HistoryStatus; signedIn: boolean }) {
  const now = useChainNow(5000);
  const [saving, setSaving] = useState<number | null>(null);
  const progress = progressText(history);
  const covered = coverage(history, now);

  const choose = async (hours: number): Promise<void> => {
    if (hours === history.hours || saving !== null) return;
    setSaving(hours);
    try {
      applyHistory(await api.setHistory(hours));
      toast({ tone: 'success', title: `Activity history set to ${hoursLabel(hours)}`, body: 'Older blocks load in the background.' });
    } catch (e) {
      toast({ tone: 'error', title: 'Could not change the history period', body: errorMessage(e) });
    } finally {
      setSaving(null);
    }
  };

  const options: readonly SegmentOption<string>[] = history.options.map((h) => ({
    value: String(h),
    label: hoursLabel(h),
    disabled: !signedIn || saving !== null,
  }));

  return (
    <div className="stack">
      <div className={css.pref}>
        <div className={css.prefText}>
          <span className={css.prefLabel}>Keep activity for the last</span>
          <span className={css.prefHelp}>
            {signedIn ? (
              'Applies to everyone using this server.'
            ) : (
              <>
                <Link href={authHref('signin', routes.settings)}>Sign in</Link> to change it. It applies to everyone using this server.
              </>
            )}
          </span>
        </div>
        <div className={css.prefControl}>
          <Segmented
            ariaLabel="Activity history period"
            size="sm"
            value={String(saving ?? history.hours)}
            onChange={(v) => void choose(Number(v))}
            options={options}
          />
        </div>
      </div>
      <KeyValue
        items={[
          { key: 'reach', label: 'Indexed', value: reachText(history, now) },
          {
            key: 'fill',
            label: 'Older activity',
            value: (
              <span className={css.check}>
                <SeverityIcon severity={ICON[progress.tone]} size={14} />
                {progress.text}
              </span>
            ),
            hint:
              history.remainingBlocks > 0 && covered !== null ? (
                <Meter className={css.meter} value={covered} label={`Share of the ${hoursLabel(history.hours)} indexed`} tone={METER[progress.tone]} />
              ) : undefined,
          },
        ]}
      />
      <p className={css.prefHelp}>
        Activity seen before the server started is read back from the chain&apos;s archive node, newest first, at roughly 8 minutes per day. Live blocks
        always come first. A shorter period deletes nothing; transactions are kept until the server&apos;s retention limit.
      </p>
    </div>
  );
}

export function HistoryCard() {
  const history = useStore((s) => s.status?.indexer.history ?? null);
  const signedIn = useStore((s) => selectUser(s) !== null);
  // servers without the history fill send no history block: nothing to show
  if (!history) return null;
  return (
    <Card title="Activity history" subtitle="How far back transactions, flows and activity counts reach.">
      <HistoryBody history={history} signedIn={signedIn} />
    </Card>
  );
}
