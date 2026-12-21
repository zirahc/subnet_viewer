/** Where alerts go: Telegram and Discord pushes from the server, and pop-ups, desktop notifications and sound in this browser. */
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { AlertSeverity } from '../../../shared/types';
import { api, errorMessage } from '../../lib/api';
import type { NotifyChannel } from '../../lib/api';
import { beep, desktopPermission, requestDesktopPermission, unlockAudio } from '../../lib/notify';
import type { DesktopPermission } from '../../lib/notify';
import { setPrefs, usePrefs } from '../../lib/prefs';
import { useStore } from '../../lib/store';
import { CopyButton } from '../Address';
import { IconBell, IconSend, IconVolume } from '../icons';
import { Badge, Button, Card, Field, Loading, Select, SeverityIcon, Toggle } from '../ui';
import type { SelectOption } from '../ui';
import css from './Alerts.module.css';

interface ChannelInfo {
  id: NotifyChannel;
  name: string;
  env: readonly string[];
  steps: readonly ReactNode[];
}

const CHANNELS: readonly ChannelInfo[] = [
  {
    id: 'telegram',
    name: 'Telegram',
    env: ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID'],
    steps: [
      <>
        In Telegram, message <strong>@BotFather</strong>, send <code>/newbot</code> and copy the bot token.
      </>,
      <>Send any message to the new bot, or add it to a group and post there.</>,
      <>
        Open <code>https://api.telegram.org/bot&lt;token&gt;/getUpdates</code> and copy <code>chat.id</code> (group ids start with a minus).
      </>,
    ],
  },
  {
    id: 'discord',
    name: 'Discord',
    env: ['DISCORD_WEBHOOK_URL'],
    steps: [
      <>
        In Discord, open <strong>Server Settings → Integrations → Webhooks → New Webhook</strong> and pick the channel.
      </>,
      <>
        Click <strong>Copy Webhook URL</strong>.
      </>,
    ],
  },
];

const SEVERITY_OPTIONS: readonly SelectOption<AlertSeverity>[] = [
  { value: 'info', label: 'All alerts' },
  { value: 'warning', label: 'Warning and critical' },
  { value: 'critical', label: 'Critical only' },
];

type TestState = { phase: 'idle' } | { phase: 'sending' } | { phase: 'done'; ok: boolean; message: string };

function SetupSteps({ info }: { info: ChannelInfo }) {
  return (
    <ol className={css.steps}>
      {info.steps.map((step, i) => (
        <li key={i}>{step}</li>
      ))}
      <li>
        In the Render dashboard, open the service, then <strong>Environment</strong>, and add:
        <span className={css.envList}>
          {info.env.map((name) => (
            <span key={name} className={css.envName}>
              <code>{name}</code>
              <CopyButton value={name} label={`Copy ${name}`} />
            </span>
          ))}
        </span>
        Save; Render restarts the service and this card shows Configured. Running locally, put them in <code>.env</code>.
      </li>
    </ol>
  );
}

function ChannelCard({ info, configured }: { info: ChannelInfo; configured: boolean | null }) {
  const [test, setTest] = useState<TestState>({ phase: 'idle' });

  const send = async (): Promise<void> => {
    setTest({ phase: 'sending' });
    try {
      const r = await api.testNotify(info.id);
      setTest(r.ok ? { phase: 'done', ok: true, message: `Sent. Check ${info.name}.` } : { phase: 'done', ok: false, message: r.error ?? 'The server could not send it.' });
    } catch (e) {
      setTest({ phase: 'done', ok: false, message: errorMessage(e) });
    }
  };

  const state =
    configured === null ? null : configured ? (
      <span className={css.result}>
        <SeverityIcon severity="success" size={14} />
        Configured
      </span>
    ) : (
      <Badge variant="neutral">Not set up</Badge>
    );

  return (
    <Card title={info.name} headingLevel={3} actions={state}>
      {configured === null ? (
        <Loading label="Checking the server" />
      ) : configured ? (
        <div className="stack">
          <p className="t-small t-muted">Alerts whose rule has Push on are sent here, even while this page is closed.</p>
          <div className={css.channelHead}>
            <Button size="sm" variant="secondary" icon={<IconSend size={14} />} loading={test.phase === 'sending'} onClick={() => void send()}>
              Send test
            </Button>
            <span role="status" className={css.result}>
              {test.phase === 'done' && (
                <>
                  <SeverityIcon severity={test.ok ? 'success' : 'error'} size={14} />
                  {test.message}
                </>
              )}
            </span>
          </div>
          <details className={css.details}>
            <summary>Setup steps</summary>
            <SetupSteps info={info} />
          </details>
        </div>
      ) : (
        <div className="stack">
          <p className="t-small t-muted">The server has no {info.name} settings yet. To get alerts in {info.name}:</p>
          <SetupSteps info={info} />
        </div>
      )}
    </Card>
  );
}

/** Desktop permission, kept in sync when it is changed in the browser's site settings. */
function useDesktopPermission(): [DesktopPermission, (p: DesktopPermission) => void] {
  const [permission, setPermission] = useState<DesktopPermission>(desktopPermission);
  useEffect(() => {
    const sync = (): void => setPermission(desktopPermission());
    let status: PermissionStatus | null = null;
    let disposed = false;
    window.addEventListener('focus', sync);
    if (desktopPermission() !== 'unsupported' && typeof navigator.permissions?.query === 'function') {
      navigator.permissions.query({ name: 'notifications' }).then(
        (s) => {
          if (disposed) return;
          status = s;
          s.addEventListener('change', sync);
        },
        // Browsers without a queryable notifications permission still sync on focus.
        () => undefined,
      );
    }
    return () => {
      disposed = true;
      window.removeEventListener('focus', sync);
      status?.removeEventListener('change', sync);
    };
  }, []);
  return [permission, setPermission];
}

function PermissionLine({ permission, asking, onAsk }: { permission: DesktopPermission; asking: boolean; onAsk: () => void }) {
  if (permission === 'granted')
    return (
      <span className={css.result}>
        <SeverityIcon severity="success" size={14} />
        Allowed in this browser
      </span>
    );
  if (permission === 'default')
    return (
      <Button size="sm" variant="secondary" icon={<IconBell size={14} />} loading={asking} onClick={onAsk}>
        Allow notifications
      </Button>
    );
  if (permission === 'denied')
    return (
      <span className={css.result}>
        <SeverityIcon severity="warning" size={14} />
        Blocked. Allow notifications for this site in the browser&apos;s site settings.
      </span>
    );
  return <span className="t-small t-muted">This browser does not support desktop notifications.</span>;
}

function BrowserCard() {
  const prefs = usePrefs();
  const [permission, setPermission] = useDesktopPermission();
  const [asking, setAsking] = useState(false);
  const granted = permission === 'granted';

  const ask = async (): Promise<void> => {
    setAsking(true);
    const p = await requestDesktopPermission();
    setAsking(false);
    setPermission(p);
    if (p === 'granted') setPrefs({ desktop: true });
  };

  return (
    <Card title="This browser" subtitle="Saved in this browser only." headingLevel={3}>
      <div className="stack">
        <Field label="Pop-ups in the app">
          <Select selectSize="sm" value={prefs.toastMinSeverity} onChange={(toastMinSeverity) => setPrefs({ toastMinSeverity })} options={SEVERITY_OPTIONS} />
        </Field>
        <div className="stack">
          <Toggle
            checked={prefs.desktop && granted}
            disabled={!granted}
            onChange={(desktop) => setPrefs({ desktop })}
            label="Desktop notifications"
            description="For every alert that arrives while this tab is in the background."
          />
          <div className={css.permission}>
            <PermissionLine permission={permission} asking={asking} onAsk={() => void ask()} />
          </div>
        </div>
        <Toggle checked={prefs.sound} onChange={(sound) => setPrefs({ sound })} label="Sound" description="A short beep; critical alerts play two tones." />
        <div className={css.channelHead}>
          <Field label="Beep for">
            <Select
              selectSize="sm"
              value={prefs.soundMinSeverity}
              disabled={!prefs.sound}
              onChange={(soundMinSeverity) => setPrefs({ soundMinSeverity })}
              options={SEVERITY_OPTIONS}
            />
          </Field>
          <Button
            size="sm"
            variant="secondary"
            className={css.alignEnd}
            icon={<IconVolume size={14} />}
            onClick={() => {
              unlockAudio();
              beep(prefs.soundMinSeverity);
            }}
          >
            Test sound
          </Button>
        </div>
      </div>
    </Card>
  );
}

export function Channels() {
  const notify = useStore((s) => s.status?.notify ?? null);
  return (
    <div className="stack">
      <div className={css.channels}>
        {CHANNELS.map((info) => (
          <ChannelCard key={info.id} info={info} configured={notify ? notify[info.id] : null} />
        ))}
        <BrowserCard />
      </div>
      <div className={css.notice}>
        <p className={css.noticeText}>
          Telegram and Discord messages come from the server, so they keep arriving while the app is closed. Each rule has its own Push switch on the
          Rules tab, and price levels always push. Pushes are rate-limited, and trades found while catching up after downtime are recorded without a
          push. On Render&apos;s free plan the service sleeps after 15 minutes without visitors, and nothing is pushed while it sleeps.
        </p>
      </div>
    </div>
  );
}
