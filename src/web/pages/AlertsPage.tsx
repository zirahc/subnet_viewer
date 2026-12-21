/**
 * Alerts: history, rules, price levels and channels. Alerts run on the server
 * for an account, so a guest sees an invitation to sign in and only the rule
 * and price-level editors (saved in this browser until an account takes them).
 */
import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { useSearchParams } from 'wouter';
import { GuestCta, GuestNotice } from '../components/account/GuestNotice';
import { AlertHistory } from '../components/ops/AlertHistory';
import { Channels } from '../components/ops/Channels';
import { PriceLevels } from '../components/ops/PriceLevels';
import { RulesEditor } from '../components/ops/RulesEditor';
import { Loading, PageHeader, TabPanel, Tabs } from '../components/ui';
import type { TabItem } from '../components/ui';
import { fmtNum } from '../lib/format';
import { useDocumentTitle } from '../lib/hooks';
import { useStore } from '../lib/store';

type TabId = 'history' | 'rules' | 'levels' | 'channels';

const TAB_IDS: readonly TabId[] = ['history', 'rules', 'levels', 'channels'];
/** Guests have no history or channels: those belong to an account. */
const GUEST_TAB_IDS: readonly TabId[] = ['rules', 'levels'];

function isTabId(v: string | null, ids: readonly TabId[]): v is TabId {
  return v !== null && (ids as readonly string[]).includes(v);
}

const PANELS: Record<TabId, () => ReactNode> = {
  history: () => <AlertHistory />,
  rules: () => <RulesEditor />,
  levels: () => <PriceLevels />,
  channels: () => <Channels />,
};

/**
 * Section headings for the panels whose cards are h3 (one per rule or
 * channel): screen readers get h1 Alerts, h2 section, h3 card, never a jump
 * from h1 to h3. Visually the selected tab already names the section.
 */
const PANEL_HEADINGS: Partial<Record<TabId, string>> = {
  rules: 'Alert rules',
  channels: 'Alert channels',
};

export default function AlertsPage() {
  useDocumentTitle('Alerts');
  const account = useStore((s) => s.account);
  if (account === null) {
    return (
      <div className="page">
        <PageHeader title="Alerts" />
        <Loading />
      </div>
    );
  }
  // Keyed by user: another user (or a guest) gets fresh panels, so nothing of the previous history or channels stays on screen.
  return <AlertsBody key={account.user?.id ?? 'guest'} guest={account.user === null} />;
}

function AlertsBody({ guest }: { guest: boolean }) {
  const idBase = useId();
  const [params, setParams] = useSearchParams();
  const unread = useStore((s) => s.unreadAlerts);
  const levels = useStore((s) => s.config?.alerts.priceLevels.filter((l) => l.enabled).length ?? 0);
  const ids = guest ? GUEST_TAB_IDS : TAB_IDS;
  const firstTab = ids[0];
  const raw = params.get('tab');
  const tab: TabId = isTabId(raw, ids) ? raw : firstTab;
  // Visited panels stay mounted (hidden), so unsaved rule edits survive a tab switch.
  const [visited, setVisited] = useState<ReadonlySet<TabId>>(() => new Set([tab]));
  if (!visited.has(tab)) setVisited(new Set([...visited, tab]));

  const allItems: TabItem<TabId>[] = [
    { id: 'history', label: 'History', badge: unread > 0 ? fmtNum(unread) : undefined },
    { id: 'rules', label: 'Rules' },
    { id: 'levels', label: 'Price levels', badge: levels > 0 ? fmtNum(levels) : undefined },
    { id: 'channels', label: 'Channels' },
  ];
  const items = allItems.filter((item) => ids.includes(item.id));

  const setTab = (id: TabId): void => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (id === firstTab) next.delete('tab');
        else next.set('tab', id);
        return next;
      },
      { replace: true },
    );
  };

  return (
    <div className="page">
      <PageHeader
        title="Alerts"
        subtitle={guest ? 'The rules and price levels that decide what alerts you.' : 'What fired, the rules behind it, and where alerts are delivered.'}
      />
      {guest && (
        <GuestCta title="Get alerts with an account">
          Alerts run on the server for your account. Create an account or sign in to get in-app, Telegram and Discord alerts.
        </GuestCta>
      )}
      <div className="stack">
        <Tabs items={items} value={tab} onChange={setTab} ariaLabel="Alerts" idBase={idBase} />
        {guest && <GuestNotice text="Saved in this browser; they start running when you create an account." link={false} />}
        {ids.filter((id) => visited.has(id)).map((id) => (
          <div key={id} hidden={id !== tab}>
            <TabPanel idBase={idBase} id={id}>
              {PANEL_HEADINGS[id] !== undefined && <h2 className="sr-only">{PANEL_HEADINGS[id]}</h2>}
              {PANELS[id]()}
            </TabPanel>
          </div>
        ))}
      </div>
    </div>
  );
}
