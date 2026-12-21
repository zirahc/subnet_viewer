import { Link } from 'wouter';
import { AboutCard } from '../components/ops/AboutCard';
import { ConfigBackup } from '../components/ops/ConfigBackup';
import { DisplayPrefs } from '../components/ops/DisplayPrefs';
import { ServerStatusCard } from '../components/ops/ServerStatusCard';
import css from '../components/ops/Settings.module.css';
import { PageHeader } from '../components/ui';
import { useDocumentTitle } from '../lib/hooks';
import { routes } from '../lib/links';

export default function SettingsPage() {
  useDocumentTitle('Settings');
  return (
    <div className="page">
      <PageHeader
        title="Settings"
        subtitle={
          <>
            Display preferences, a backup of your setup, and the server&apos;s live status. Sound, desktop notifications and Telegram / Discord are under{' '}
            <Link href={`${routes.alerts}?tab=channels`}>Alerts → Channels</Link>.
          </>
        }
      />
      <div className={css.columns}>
        <div className="stack">
          <DisplayPrefs />
          <ConfigBackup />
        </div>
        <ServerStatusCard />
      </div>
      <AboutCard />
    </div>
  );
}
