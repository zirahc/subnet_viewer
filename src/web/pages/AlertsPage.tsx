import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { useSearchParams } from 'wouter';
import { AlertHistory } from '../components/ops/AlertHistory';
import { Channels } from '../components/ops/Channels';
import { PriceLevels } from '../components/ops/PriceLevels';
import { RulesEditor } from '../components/ops/RulesEditor';
import { PageHeader, TabPanel, Tabs } from '../components/ui';
import type { TabItem } from '../components/ui';
import { fmtNum } from '../lib/format';
import { useDocumentTitle } from '../lib/hooks';
import { useStore } from '../lib/store';

type TabId = 'history' | 'rules' | 'levels' | 'channels';

const TAB_IDS: readonly TabId[] = ['history', 'rules', 'levels', 'channels'];

function isTabId(v: string | null): v is TabId {
  return v !== null && (TAB_IDS as readonly string[]).includes(v);
}

const PANELS: Record<TabId, () => ReactNode> = {
  history: () => <AlertHistory />,
  rules: () => <RulesEditor />,
  levels: () => <PriceLevels />,
  channels: () => <Channels />,
};

export default function AlertsPage() {
  useDocumentTitle('Alerts');
  const idBase = useId();
  const [params, setParams] = useSearchParams();
  const unread = useStore((s) => s.unreadAlerts);
  const levels = useStore((s) => s.config?.alerts.priceLevels.filter((l) => l.enabled).length ?? 0);
  const raw = params.get('tab');
  const tab: TabId = isTabId(raw) ? raw : 'history';
  // Visited panels stay mounted (hidden), so unsaved rule edits survive a tab switch.
  const [visited, setVisited] = useState<ReadonlySet<TabId>>(() => new Set([tab]));
  if (!visited.has(tab)) setVisited(new Set([...visited, tab]));

  const items: TabItem<TabId>[] = [
    { id: 'history', label: 'History', badge: unread > 0 ? fmtNum(unread) : undefined },
    { id: 'rules', label: 'Rules' },
    { id: 'levels', label: 'Price levels', badge: levels > 0 ? fmtNum(levels) : undefined },
    { id: 'channels', label: 'Channels' },
  ];

  const setTab = (id: TabId): void => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (id === 'history') next.delete('tab');
        else next.set('tab', id);
        return next;
      },
      { replace: true },
    );
  };

  return (
    <div className="page">
      <PageHeader title="Alerts" subtitle="What fired, the rules behind it, and where alerts are delivered." />
      <div className="stack">
        <Tabs items={items} value={tab} onChange={setTab} ariaLabel="Alerts" idBase={idBase} />
        {TAB_IDS.filter((id) => visited.has(id)).map((id) => (
          <div key={id} hidden={id !== tab}>
            <TabPanel idBase={idBase} id={id}>
              {PANELS[id]()}
            </TabPanel>
          </div>
        ))}
      </div>
    </div>
  );
}
