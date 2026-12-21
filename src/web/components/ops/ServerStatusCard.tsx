/** Live server status: stream, accounts and site password, chain node, transaction index, market data and notifications. */
import { useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'wouter';
import type { ServerStatus } from '../../../shared/types';
import { api, errorMessage } from '../../lib/api';
import { fmtBlock, fmtDateTime, fmtDuration, fmtNum } from '../../lib/format';
import { useChainNow, useConnection } from '../../lib/hooks';
import { authHref, explorer, routes } from '../../lib/links';
import { applyStatus, selectUser, useStore } from '../../lib/store';
import { IconRefresh } from '../icons';
import { Age, Button, Card, KeyValue, Loading, Meter, SeverityIcon } from '../ui';
import type { KeyValueItem } from '../ui';
import css from './Settings.module.css';
import { accountsText, archiveText, gapText, overallText, sitePasswordText, statusChecks } from './serverStatus';
import type { Check, Health } from './serverStatus';

const TONE: Record<Health, 'success' | 'warning' | 'critical'> = { good: 'success', warning: 'warning', critical: 'critical' };
const MAX_GAPS_SHOWN = 5;

function CheckText({ check }: { check: Check }) {
  return (
    <span className={css.check}>
      <SeverityIcon severity={TONE[check.health]} size={14} />
      {check.text}
    </span>
  );
}

function Group({ title, items }: { title: string; items: readonly KeyValueItem[] }) {
  return (
    <div>
      <h3 className={css.groupTitle}>{title}</h3>
      <KeyValue items={items} />
    </div>
  );
}

function BlockLink({ block }: { block: number | null }) {
  if (block === null) return <>—</>;
  return (
    <a href={explorer.block(block)} target="_blank" rel="noopener noreferrer">
      {fmtBlock(block)}
    </a>
  );
}

function StatusBody({ status }: { status: ServerStatus }) {
  const { conn } = useConnection();
  const now = useChainNow(5000);
  const signupOpen = useStore((s) => s.account?.signupOpen ?? null);
  const signedIn = useStore((s) => selectUser(s) !== null);
  const checks = statusChecks(status, conn, now);
  const overall = overallText(checks);
  const { chain, indexer, market, notify } = status;
  // Blocks the index could not read yet (newest first); figures that span them are partial.
  const gaps = indexer.gaps ?? [];
  const channelsHref = `${routes.alerts}?tab=channels`;
  const channels: ReactNode = signedIn ? (
    <Link href={channelsHref}>Alerts → Channels</Link>
  ) : (
    <Link href={authHref('signin', channelsHref)}>Sign in to set them up</Link>
  );

  return (
    <div className={css.statusGroups}>
      <div className={css.overall} role="status">
        <CheckText check={overall} />
      </div>
      <Group
        title="This app"
        items={[
          { key: 'stream', label: 'Live stream', value: <CheckText check={checks.stream} /> },
          { key: 'accounts', label: 'Accounts', value: signupOpen === null ? '—' : accountsText(signupOpen) },
          { key: 'password', label: 'Site password', value: sitePasswordText(status.auth) },
          { key: 'version', label: 'Server version', value: status.version },
          { key: 'started', label: 'Running since', value: fmtDateTime(status.startedAt), hint: `up ${fmtDuration(now - status.startedAt)}` },
        ]}
      />
      <Group
        title="Chain"
        items={[
          {
            key: 'node',
            label: 'Node',
            value: <CheckText check={checks.chain} />,
            hint: chain.endpoint && (
              <span className={`mono ${css.endpoint}`} title={chain.endpoint}>
                {chain.endpoint}
              </span>
            ),
          },
          { key: 'archive', label: 'Archive node', value: archiveText(chain, now), hint: 'Used to load older history.' },
          { key: 'spec', label: 'Runtime version', value: chain.specVersion === null ? '—' : fmtNum(chain.specVersion) },
          { key: 'best', label: 'Best block', value: <BlockLink block={chain.bestBlock} /> },
          { key: 'final', label: 'Finalized block', value: <BlockLink block={chain.finalizedBlock} /> },
        ]}
      />
      <Group
        title="Transaction index"
        items={[
          { key: 'state', label: 'State', value: <CheckText check={checks.indexer} /> },
          { key: 'last', label: 'Last indexed block', value: <BlockLink block={indexer.lastBlock} /> },
          { key: 'count', label: 'Transactions stored', value: fmtNum(indexer.txCount) },
          {
            key: 'oldest',
            label: 'History since',
            value: indexer.oldestTs === null ? '—' : fmtDateTime(indexer.oldestTs),
            hint: indexer.oldestBlock === null ? undefined : `block ${fmtBlock(indexer.oldestBlock)}`,
          },
          ...(gaps.length > 0
            ? [
                {
                  key: 'gaps',
                  label: 'Missing blocks',
                  value: fmtNum(indexer.skippedBlocks ?? gaps.reduce((n, g) => n + g.to - g.from + 1, 0)),
                  hint: (
                    <ul className={css.gapList}>
                      {gaps.slice(0, MAX_GAPS_SHOWN).map((g) => (
                        <li key={g.from}>{gapText(g, now)}</li>
                      ))}
                      {gaps.length > MAX_GAPS_SHOWN && <li>and {fmtNum(gaps.length - MAX_GAPS_SHOWN)} more ranges</li>}
                    </ul>
                  ),
                },
              ]
            : []),
        ]}
      />
      <Group
        title="Market data"
        items={[
          {
            key: 'snapshot',
            label: 'Latest snapshot',
            value: <CheckText check={checks.snapshot} />,
            hint:
              market.lastSnapshotAt === null ? undefined : (
                <>
                  {market.lastSnapshotBlock !== null && <>block {fmtBlock(market.lastSnapshotBlock)} · </>}
                  <Age ts={market.lastSnapshotAt} suffix />
                </>
              ),
          },
          { key: 'subnets', label: 'Subnets', value: fmtNum(market.subnetCount) },
          {
            key: 'history',
            label: 'Price history',
            value: <CheckText check={checks.history} />,
            hint: market.historyReady ? undefined : (
              <Meter className={css.meter} value={market.historyProgress} label="Price history loaded" showValue={false} />
            ),
          },
        ]}
      />
      <Group
        title="Notifications"
        items={[
          {
            key: 'telegram',
            label: 'Telegram',
            value: notify.telegram ? 'Bot ready' : <span className="t-muted">Not set up</span>,
            hint: notify.telegram ? 'Each account connects its own chat.' : 'The owner sets TELEGRAM_BOT_TOKEN.',
          },
          {
            key: 'discord',
            label: 'Discord',
            value: notify.discord ? 'Available' : <span className="t-muted">Not available</span>,
            hint: notify.discord ? 'Each account adds its own webhook.' : undefined,
          },
          { key: 'setup', label: 'Your channels', value: channels },
        ]}
      />
    </div>
  );
}

export function ServerStatusCard() {
  const status = useStore((s) => s.status);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = async (): Promise<void> => {
    setRefreshing(true);
    setError(null);
    try {
      applyStatus(await api.status());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <Card
      title="Server status"
      subtitle="Updates every 10 seconds while the live stream is connected."
      refreshing={refreshing}
      actions={
        <Button size="sm" variant="ghost" icon={<IconRefresh size={14} />} loading={refreshing} onClick={() => void refresh()}>
          Refresh
        </Button>
      }
    >
      <div className="stack">
        {error && (
          <p className="field-error" role="alert">
            Could not refresh: {error}
          </p>
        )}
        {status ? <StatusBody status={status} /> : <Loading label="Waiting for the server" />}
      </div>
    </Card>
  );
}
