import { Link } from 'wouter';
import { AccountCard } from '../components/account/AccountCard';
import { AboutCard } from '../components/ops/AboutCard';
import { ConfigBackup } from '../components/ops/ConfigBackup';
import { DisplayPrefs } from '../components/ops/DisplayPrefs';
import { HistoryCard } from '../components/ops/HistoryCard';
import { ServerStatusCard } from '../components/ops/ServerStatusCard';
import css from '../components/ops/Settings.module.css';
import { PageHeader } from '../components/ui';
import { useDocumentTitle } from '../lib/hooks';
import { routes } from '../lib/links';
import { selectIsGuest, useStore } from '../lib/store';

export default function SettingsPage() {
  useDocumentTitle('Settings');
  const guest = useStore(selectIsGuest);
  return (
    <div className="page">
      <PageHeader
        title="Settings"
        subtitle={
          guest ? (
            <>Your account, display preferences, a backup of this browser&apos;s setup, how far back activity reaches, and the server&apos;s live status.</>
          ) : (
            <>
              Your account, display preferences, a backup of your setup, how far back activity reaches, and the server&apos;s live status. Sound, desktop notifications and Telegram /
              Discord are under <Link href={`${routes.alerts}?tab=channels`}>Alerts → Channels</Link>.
            </>
          )
        }
      />
      <div className={css.columns}>
        <div className="stack">
          <AccountCard />
          <DisplayPrefs />
          <ConfigBackup />
        </div>
        <div className="stack">
          <HistoryCard />
          <ServerStatusCard />
        </div>
      </div>
      <AboutCard />
    </div>
  );
}
