/**
 * Alert history: paged from GET /api/alerts and joined with live arrivals,
 * filterable, with read marks and clearing. Bodies show their explorer link as
 * a link (never the raw URL), and a trade alert's finality is read from the
 * finalized head now, not from the note stored when it fired.
 */
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'wouter';
import type { AlertKind, AlertRecord } from '../../../shared/types';
import { alertBodyParts, alertFinality, alertTitleText } from '../../lib/alertText';
import { api, errorMessage } from '../../lib/api';
import { fmtBlock, fmtNum, shortAddr } from '../../lib/format';
import { explorer, routes } from '../../lib/links';
import { alertHref } from '../../lib/notify';
import { clearAlerts, loadRecentAlerts, markAlertsRead, noteAuthError, useStore } from '../../lib/store';
import { IconBell, IconCheck, IconExternal, IconRefresh, IconTrash } from '../icons';
import { FilterChip } from '../market/bits';
import { SubnetChip } from '../SubnetChip';
import { Age, Badge, Button, Card, cx, Dialog, EmptyState, IconButton, Loading, Segmented, Select, SeverityIcon } from '../ui';
import type { SelectOption } from '../ui';
import css from './Alerts.module.css';
import { ALERT_KIND_LABELS, DEFAULT_ALERT_FILTER, markRead, matchesAlert, mergeHistory, txBlock } from './alertsModel';
import type { AlertFilter, SeverityFilter } from './alertsModel';

const PAGE = 100;
const EMPTY: readonly AlertRecord[] = [];

const KIND_OPTIONS: readonly SelectOption<AlertKind | 'all'>[] = [
  { value: 'all', label: 'All kinds' },
  ...(Object.entries(ALERT_KIND_LABELS) as Array<[AlertKind, string]>).map(([value, label]) => ({ value, label })),
];

/** The stored body with its links as links (not raw URLs). */
function AlertBody({ body }: { body: string }) {
  const parts = useMemo(() => alertBodyParts(body), [body]);
  if (parts.length === 0) return null;
  return (
    <span className={css.itemBody}>
      {parts.map((p, i) =>
        p.kind === 'text' ? (
          <Fragment key={i}>{p.text}</Fragment>
        ) : (
          <a key={i} className={css.itemLink} href={p.href} target="_blank" rel="noopener noreferrer">
            {p.label}
            <IconExternal size={12} />
          </a>
        ),
      )}
    </span>
  );
}

function AlertItem({ alert, fresh, onRead }: { alert: AlertRecord; fresh: boolean; onRead: (id: number) => void }) {
  const block = txBlock(alert.txId) ?? alert.block;
  const href = alertHref(alert);
  // Re-renders only when the finality flips, not on every finalized block.
  const finality = useStore((s) => alertFinality(alert, block, s.finalizedBlock));
  return (
    <li className={cx(css.item, !alert.read && css.unread, fresh && css.fresh)}>
      <span className={css.itemIcon}>
        <SeverityIcon severity={alert.severity} size={16} />
      </span>
      <div className={css.itemText}>
        <Link
          href={href}
          className={css.itemTitle}
          onClick={() => {
            if (!alert.read) onRead(alert.id);
          }}
        >
          {alertTitleText(alert.title)}
        </Link>
        {alert.body && <AlertBody body={alert.body} />}
        <span className={css.itemMeta}>
          <span>{ALERT_KIND_LABELS[alert.kind]}</span>
          {alert.netuid !== null && <SubnetChip netuid={alert.netuid} size="sm" />}
          {alert.address && (
            <Link href={routes.wallet(alert.address)} className="mono">
              {shortAddr(alert.address)}
            </Link>
          )}
          {block !== null && (
            <a href={explorer.block(block)} target="_blank" rel="noopener noreferrer">
              Block {fmtBlock(block)}
            </a>
          )}
          {finality === 'unconfirmed' && (
            <Badge variant="pending" title="The block is not finalized yet, so this could still drop out">
              Unconfirmed
            </Badge>
          )}
          <Age ts={alert.ts} suffix />
        </span>
      </div>
      <span className={css.itemActions}>
        {!alert.read && (
          <>
            <span className={css.unreadDot} aria-hidden="true" />
            <span className="sr-only">Unread.</span>
            <IconButton size="sm" label="Mark as read" icon={<IconCheck size={14} />} onClick={() => onRead(alert.id)} />
          </>
        )}
      </span>
    </li>
  );
}

export function AlertHistory() {
  const live = useStore((s) => s.alerts);
  const unread = useStore((s) => s.unreadAlerts);
  const [fetched, setFetched] = useState<readonly AlertRecord[]>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [filter, setFilter] = useState<AlertFilter>(DEFAULT_ALERT_FILTER);
  const [confirmClear, setConfirmClear] = useState(false);
  const [busy, setBusy] = useState(false);
  // Alerts newer than this arrived while the page was open and slide in.
  const [seenUpTo] = useState(() => live.reduce((m, a) => Math.max(m, a.id), 0));

  const loadPage = useCallback(async (before: number | undefined, signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const page = await api.alerts({ limit: PAGE, before }, { signal });
      setFetched((cur) => mergeHistory(cur, page));
      setDone(page.length < PAGE);
    } catch (e) {
      if (signal?.aborted) return;
      // The session ended elsewhere: the app switches to the guest view.
      noteAuthError(e);
      setError(errorMessage(e));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRecentAlerts();
    const ctrl = new AbortController();
    void loadPage(undefined, ctrl.signal);
    return () => ctrl.abort();
  }, [loadPage]);

  const list = useMemo(() => mergeHistory(fetched, live), [fetched, live]);
  const shown = useMemo(() => list.filter((a) => matchesAlert(a, filter)), [list, filter]);
  const oldest = list.length > 0 ? list[list.length - 1].id : undefined;
  const arrived = live.length > 0 && live[0].id > seenUpTo ? live[0] : null;

  const read = async (ids: readonly number[] | 'all'): Promise<void> => {
    if (await markAlertsRead(ids)) setFetched((cur) => markRead(cur, ids));
  };
  const clear = async (): Promise<void> => {
    setBusy(true);
    const ok = await clearAlerts();
    setBusy(false);
    if (!ok) return;
    setFetched(EMPTY);
    setDone(true);
    setConfirmClear(false);
  };

  return (
    <Card
      flush
      title="History"
      subtitle={unread > 0 ? `${fmtNum(unread)} unread` : 'All read'}
      actions={
        <>
          <Button size="sm" icon={<IconCheck size={14} />} disabled={unread === 0} onClick={() => void read('all')}>
            Mark all read
          </Button>
          <Button size="sm" variant="ghost" icon={<IconTrash size={14} />} disabled={list.length === 0} onClick={() => setConfirmClear(true)}>
            Clear
          </Button>
        </>
      }
    >
      <div className={cx(css.toolbar, css.historyToolbar)}>
        <Select selectSize="sm" aria-label="Alert kind" value={filter.kind} onChange={(kind) => setFilter({ ...filter, kind })} options={KIND_OPTIONS} />
        <Segmented<SeverityFilter>
          ariaLabel="Minimum severity"
          size="sm"
          value={filter.severity}
          onChange={(severity) => setFilter({ ...filter, severity })}
          options={[
            { value: 'all', label: 'All' },
            { value: 'warning', label: 'Warning+' },
            { value: 'critical', label: 'Critical' },
          ]}
        />
        <FilterChip pressed={filter.unreadOnly} onChange={(unreadOnly) => setFilter({ ...filter, unreadOnly })}>
          Unread only
        </FilterChip>
      </div>
      {shown.length > 0 ? (
        <ol className={css.list} aria-label="Alerts">
          {shown.map((a) => (
            <AlertItem key={a.id} alert={a} fresh={a.id > seenUpTo} onRead={(id) => void read([id])} />
          ))}
        </ol>
      ) : loading ? (
        <Loading label="Loading alerts…" />
      ) : (
        <EmptyState compact icon={<IconBell size={20} />} title={list.length === 0 ? 'No alerts yet' : 'No alerts match these filters'}>
          {list.length === 0 ? 'Alerts appear here when a rule fires. Set the rules in the Rules tab.' : null}
        </EmptyState>
      )}
      <div className="sr-only" aria-live="polite">
        {arrived ? `New alert: ${alertTitleText(arrived.title)}` : ''}
      </div>
      <div className={css.listFoot}>
        <span>
          {error ? (
            <span role="alert">Could not load alerts: {error}</span>
          ) : (
            `${fmtNum(shown.length)} of ${fmtNum(list.length)} loaded${done ? '' : ', more on the server'}`
          )}
        </span>
        {(error || !done) && (
          <Button size="sm" icon={error ? <IconRefresh size={14} /> : undefined} loading={loading} onClick={() => void loadPage(oldest)}>
            {error ? 'Retry' : 'Load older'}
          </Button>
        )}
      </div>
      <Dialog
        open={confirmClear}
        onClose={() => setConfirmClear(false)}
        size="sm"
        title="Clear the alert history?"
        description="Every stored alert is deleted on the server. Rules keep running and new alerts still arrive."
        footer={
          <>
            <Button onClick={() => setConfirmClear(false)}>Cancel</Button>
            <Button variant="danger" loading={busy} onClick={() => void clear()}>
              Clear history
            </Button>
          </>
        }
      >
        <p className="t-muted">{fmtNum(list.length)} alerts loaded here.</p>
      </Dialog>
    </Card>
  );
}
