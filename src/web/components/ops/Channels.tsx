/**
 * Where alerts go. The server pushes each account's alerts to its own Telegram
 * chat and Discord webhook (GET/PUT /api/account/channels); this browser adds
 * pop-ups, desktop notifications and sound.
 *
 * Telegram connects with a deep link: "Connect Telegram" asks the server for a
 * t.me link, opens it, and then asks every 3 s whether the chat is linked
 * (until the link expires, 10 minutes at most). The chat ID can also be entered
 * by hand, which is the only way when the server cannot link (linkSupported).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { AlertSeverity, ChannelSettings } from '../../../shared/types';
import { api, ApiError, isAbortError } from '../../lib/api';
import type { NotifyChannel } from '../../lib/api';
import { beep, desktopPermission, requestDesktopPermission, toast, unlockAudio } from '../../lib/notify';
import type { DesktopPermission } from '../../lib/notify';
import { setPrefs, usePrefs } from '../../lib/prefs';
import { getState, isSessionLost, noteAuthError } from '../../lib/store';
import { TextField } from '../account/TextField';
import { IconBell, IconExternal, IconRefresh, IconSend, IconTrash, IconVolume } from '../icons';
import { Badge, Button, Card, Field, Loading, Select, SeverityIcon, Spinner, Toggle } from '../ui';
import type { SelectOption } from '../ui';
import css from './Alerts.module.css';
import { channelErrorText, chatIdProblem, linkDeadline, TELEGRAM_LINK_POLL_MS, webhookProblem } from './channelModel';

type TelegramSettings = ChannelSettings['telegram'];
type DiscordSettings = ChannelSettings['discord'];
type OnSettings = (settings: ChannelSettings) => void;

const SEVERITY_OPTIONS: readonly SelectOption<AlertSeverity>[] = [
  { value: 'info', label: 'All alerts' },
  { value: 'warning', label: 'Warning and critical' },
  { value: 'critical', label: 'Critical only' },
];

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

type TestState = { phase: 'idle' } | { phase: 'sending' } | { phase: 'done'; ok: boolean; message: string };

/** "Send test" for one channel. Afterwards the settings are reloaded: a failed send becomes the channel's last error. */
function useTestSend(channel: NotifyChannel, name: string, onSettings: OnSettings): { test: TestState; send: () => Promise<void> } {
  const [test, setTest] = useState<TestState>({ phase: 'idle' });
  const send = async (): Promise<void> => {
    setTest({ phase: 'sending' });
    try {
      const r = await api.testNotify(channel);
      setTest(r.ok ? { phase: 'done', ok: true, message: `Sent. Check ${name}.` } : { phase: 'done', ok: false, message: channelErrorText(r.error ?? 'the server could not send it') });
    } catch (e) {
      noteAuthError(e);
      setTest({ phase: 'done', ok: false, message: channelErrorText(e) });
      if (isSessionLost(e)) return;
    }
    api.channels().then(onSettings, () => undefined);
  };
  return { test, send };
}

function TestResult({ test }: { test: TestState }) {
  return (
    <span role="status" className={css.result}>
      {test.phase === 'done' && (
        <>
          <SeverityIcon severity={test.ok ? 'success' : 'error'} size={14} />
          {test.message}
        </>
      )}
    </span>
  );
}

function LastError({ text }: { text: string }) {
  return (
    <p className={css.result}>
      <SeverityIcon severity="warning" size={14} />
      <span>The last delivery failed: {text}</span>
    </p>
  );
}

function ExternalLink({ href, children }: { href: string; children: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

// ---------------------------------------------------------------------------
// Telegram
// ---------------------------------------------------------------------------

type LinkFlow =
  | { phase: 'idle' }
  | { phase: 'starting' }
  | { phase: 'waiting'; url: string; until: number }
  | { phase: 'ended'; tone: 'warning' | 'error'; message: string };

function BotName({ bot }: { bot: string | null }) {
  return bot ? <ExternalLink href={`https://t.me/${bot}`}>{`@${bot}`}</ExternalLink> : <>this server&apos;s bot</>;
}

function TelegramCard({ tg, onSettings }: { tg: TelegramSettings; onSettings: OnSettings }) {
  if (!tg.available) {
    return (
      <Card title="Telegram" headingLevel={3} actions={<Badge variant="neutral">Not available</Badge>}>
        <p className="t-small t-muted">Telegram isn&apos;t set up on this server (the owner sets TELEGRAM_BOT_TOKEN).</p>
      </Card>
    );
  }
  return tg.chatId !== null ? <TelegramConnected tg={tg} chatId={tg.chatId} onSettings={onSettings} /> : <TelegramConnect tg={tg} onSettings={onSettings} />;
}

function TelegramConnected({ tg, chatId, onSettings }: { tg: TelegramSettings; chatId: string; onSettings: OnSettings }) {
  const { test, send } = useTestSend('telegram', 'Telegram', onSettings);
  const [removing, setRemoving] = useState(false);

  const disconnect = async (): Promise<void> => {
    setRemoving(true);
    try {
      onSettings(await api.putChannels({ telegramChatId: null }));
      toast({ tone: 'info', title: 'Telegram disconnected', body: 'Alerts are no longer sent to that chat.' });
    } catch (e) {
      noteAuthError(e);
      setRemoving(false);
      toast({ tone: 'error', title: 'Telegram not disconnected', body: channelErrorText(e) });
    }
  };

  return (
    <Card
      title="Telegram"
      headingLevel={3}
      actions={
        <span className={css.result}>
          <SeverityIcon severity="success" size={14} />
          Connected
        </span>
      }
    >
      <div className="stack">
        <p className="t-small t-muted">
          Alerts whose rule has Push on go to chat <span className="mono">{chatId}</span> from <BotName bot={tg.botUsername} />, even while this page is
          closed.
        </p>
        {tg.lastError && <LastError text={tg.lastError} />}
        <div className={css.channelHead}>
          <Button size="sm" icon={<IconSend size={14} />} loading={test.phase === 'sending'} onClick={() => void send()}>
            Send test
          </Button>
          <Button size="sm" variant="ghost" icon={<IconTrash size={14} />} loading={removing} onClick={() => void disconnect()}>
            Disconnect
          </Button>
          <TestResult test={test} />
        </div>
      </div>
    </Card>
  );
}

function TelegramConnect({ tg, onSettings }: { tg: TelegramSettings; onSettings: OnSettings }) {
  const [flow, setFlow] = useState<LinkFlow>({ phase: 'idle' });
  const [manualOpen, setManualOpen] = useState(!tg.linkSupported);
  const [checking, setChecking] = useState(false);

  // While waiting: ask every few seconds, and at once when the page comes back from the Telegram app.
  useEffect(() => {
    if (flow.phase !== 'waiting') return;
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inflight = false;
    const tick = async (): Promise<void> => {
      if (inflight || ac.signal.aborted) return;
      clearTimeout(timer);
      if (Date.now() >= flow.until) {
        setFlow({ phase: 'ended', tone: 'warning', message: 'The link expired before Start was pressed in Telegram. Try again, or enter the chat ID manually.' });
        return;
      }
      inflight = true;
      try {
        const settings = await api.channels({ signal: ac.signal });
        onSettings(settings);
        if (settings.telegram.chatId !== null) {
          toast({ tone: 'success', title: 'Telegram connected', body: 'Alerts whose rule has Push on are sent to this chat now.' });
          return;
        }
      } catch (e) {
        if (isAbortError(e)) return;
        noteAuthError(e);
        if (isSessionLost(e)) return;
        // Anything else (a network blip, a server restart): keep asking until the deadline.
      } finally {
        inflight = false;
      }
      if (!ac.signal.aborted) timer = setTimeout(() => void tick(), TELEGRAM_LINK_POLL_MS);
    };
    const onBack = (): void => {
      if (document.visibilityState === 'visible') void tick();
    };
    timer = setTimeout(() => void tick(), TELEGRAM_LINK_POLL_MS);
    document.addEventListener('visibilitychange', onBack);
    window.addEventListener('focus', onBack);
    return () => {
      ac.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onBack);
      window.removeEventListener('focus', onBack);
    };
  }, [flow, onSettings]);

  const connect = async (): Promise<void> => {
    setFlow({ phase: 'starting' });
    try {
      const link = await api.telegramLink();
      // noopener: Telegram's page gets no handle on this tab (and window.open returns null either way).
      window.open(link.url, '_blank', 'noopener');
      setFlow({ phase: 'waiting', url: link.url, until: linkDeadline(link.expiresAt, getState().serverOffsetMs, Date.now()) });
    } catch (e) {
      noteAuthError(e);
      if (e instanceof ApiError && e.status === 409) {
        setManualOpen(true);
        setFlow({ phase: 'ended', tone: 'warning', message: 'Telegram linking is unavailable right now. Enter the chat ID manually.' });
      } else {
        setFlow({ phase: 'ended', tone: 'error', message: channelErrorText(e) });
      }
    }
  };

  const checkAgain = async (): Promise<void> => {
    setChecking(true);
    try {
      onSettings(await api.channels());
    } catch (e) {
      noteAuthError(e);
      setFlow({ phase: 'ended', tone: 'error', message: channelErrorText(e) });
    } finally {
      setChecking(false);
    }
  };

  const waiting = flow.phase === 'waiting';
  return (
    <Card title="Telegram" headingLevel={3} actions={<Badge variant="neutral">Not connected</Badge>}>
      <div className="stack">
        <p className="t-small t-muted">
          Get alerts as Telegram messages from <BotName bot={tg.botUsername} />, even while this page is closed.
        </p>
        {tg.lastError && <LastError text={tg.lastError} />}
        {tg.linkSupported && (
          <div className={css.channelHead}>
            {waiting ? (
              <>
                <a href={flow.url} target="_blank" rel="noopener noreferrer" className="btn btn-secondary btn-sm">
                  <IconExternal size={14} />
                  Open Telegram again
                </a>
                <Button size="sm" variant="ghost" onClick={() => setFlow({ phase: 'idle' })}>
                  Cancel
                </Button>
              </>
            ) : (
              <Button size="sm" variant="primary" icon={<IconSend size={14} />} loading={flow.phase === 'starting'} onClick={() => void connect()}>
                Connect Telegram
              </Button>
            )}
            {/* One live region for the whole flow, so each step is announced. */}
            <span role="status" className={css.result}>
              {waiting ? (
                <>
                  <Spinner size={14} />
                  Waiting for you to press Start in Telegram…
                </>
              ) : flow.phase === 'ended' ? (
                <>
                  <SeverityIcon severity={flow.tone} size={14} />
                  {flow.message}
                </>
              ) : null}
            </span>
          </div>
        )}
        {tg.linkPending && !waiting && flow.phase !== 'starting' && (
          <div className={css.channelHead}>
            <span className="t-small t-muted">A Connect link is still open. Pressed Start in Telegram already?</span>
            <Button size="sm" variant="ghost" icon={<IconRefresh size={14} />} loading={checking} onClick={() => void checkAgain()}>
              Check again
            </Button>
          </div>
        )}
        <details className={css.details} open={manualOpen} onToggle={(e) => setManualOpen(e.currentTarget.open)}>
          <summary>Enter chat ID manually</summary>
          <ManualChatId bot={tg.botUsername} onSettings={onSettings} />
        </details>
      </div>
    </Card>
  );
}

function ManualChatId({ bot, onSettings }: { bot: string | null; onSettings: OnSettings }) {
  const [value, setValue] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const onSubmit = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    if (pending) return;
    const found = chatIdProblem(value);
    if (found) {
      setProblem(found);
      input.current?.focus();
      return;
    }
    setPending(true);
    try {
      onSettings(await api.putChannels({ telegramChatId: value.trim() }));
      toast({ tone: 'success', title: 'Telegram chat saved', body: 'Send a test to check that the bot can write to it.' });
    } catch (err) {
      noteAuthError(err);
      setPending(false);
      setProblem(channelErrorText(err));
      input.current?.focus();
    }
  };

  return (
    <div className="stack">
      <ol className={css.steps}>
        <li>
          In Telegram, open <BotName bot={bot} /> and send it any message: a bot can only write to chats that wrote to it first.
        </li>
        <li>
          Get your chat ID from <ExternalLink href="https://t.me/userinfobot">@userinfobot</ExternalLink>: it replies with your numeric ID.
        </li>
        <li>For a group, add the bot to the group and use the group&apos;s ID (it starts with -100).</li>
      </ol>
      <form className={css.channelForm} noValidate onSubmit={(e) => void onSubmit(e)}>
        <TextField
          ref={input}
          label="Chat ID"
          inputSize="md"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          placeholder="123456789"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            if (problem) setProblem(null);
          }}
          error={problem}
        />
        <div className="cluster">
          <Button type="submit" variant="secondary" loading={pending}>
            Save
          </Button>
        </div>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Discord
// ---------------------------------------------------------------------------

function DiscordCard({ dc, onSettings }: { dc: DiscordSettings; onSettings: OnSettings }) {
  const [replacing, setReplacing] = useState(false);
  const { test, send } = useTestSend('discord', 'Discord', onSettings);
  const [removing, setRemoving] = useState(false);

  const remove = async (): Promise<void> => {
    setRemoving(true);
    try {
      onSettings(await api.putChannels({ discordWebhookUrl: null }));
      toast({ tone: 'info', title: 'Discord webhook removed', body: 'Alerts are no longer posted to that channel.' });
    } catch (e) {
      noteAuthError(e);
      toast({ tone: 'error', title: 'Discord webhook not removed', body: channelErrorText(e) });
    } finally {
      setRemoving(false);
    }
  };

  const saved = (settings: ChannelSettings): void => {
    setReplacing(false);
    onSettings(settings);
  };

  if (!dc.webhookSet || replacing) {
    return (
      <Card title="Discord" headingLevel={3} actions={dc.webhookSet ? undefined : <Badge variant="neutral">Not set up</Badge>}>
        <div className="stack">
          <p className="t-small t-muted">Post alerts to a Discord channel with a webhook, even while this page is closed:</p>
          <ol className={css.steps}>
            <li>
              In Discord, open <strong>Server Settings → Integrations → Webhooks → New Webhook</strong> and pick the channel.
            </li>
            <li>
              Click <strong>Copy Webhook URL</strong> and paste it here. Treat it like a password: anyone with it can post to that channel.
            </li>
          </ol>
          <WebhookForm onSaved={saved} onCancel={replacing ? () => setReplacing(false) : undefined} />
        </div>
      </Card>
    );
  }

  return (
    <Card
      title="Discord"
      headingLevel={3}
      actions={
        <span className={css.result}>
          <SeverityIcon severity="success" size={14} />
          Connected
        </span>
      }
    >
      <div className="stack">
        <p className="t-small t-muted">
          Alerts whose rule has Push on are posted with the webhook{' '}
          <span className={`mono ${css.wrapAnywhere}`}>{dc.webhookHint ?? 'discord.com/api/webhooks/…'}</span>, even while this page is closed.
        </p>
        {dc.lastError && <LastError text={dc.lastError} />}
        <div className={css.channelHead}>
          <Button size="sm" icon={<IconSend size={14} />} loading={test.phase === 'sending'} onClick={() => void send()}>
            Send test
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setReplacing(true)}>
            Replace URL
          </Button>
          <Button size="sm" variant="ghost" icon={<IconTrash size={14} />} loading={removing} onClick={() => void remove()}>
            Remove
          </Button>
          <TestResult test={test} />
        </div>
      </div>
    </Card>
  );
}

function WebhookForm({ onSaved, onCancel }: { onSaved: OnSettings; onCancel?: () => void }) {
  const [value, setValue] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const onSubmit = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    if (pending) return;
    const found = webhookProblem(value);
    if (found) {
      setProblem(found);
      input.current?.focus();
      return;
    }
    setPending(true);
    try {
      const settings = await api.putChannels({ discordWebhookUrl: value.trim() });
      // The URL holds a secret: it is not kept in the page once saved.
      setValue('');
      setPending(false);
      onSaved(settings);
      toast({ tone: 'success', title: 'Discord webhook saved', body: 'Send a test to check that it posts to the right channel.' });
    } catch (err) {
      noteAuthError(err);
      setPending(false);
      setProblem(channelErrorText(err));
      input.current?.focus();
    }
  };

  return (
    <form className={css.channelForm} noValidate onSubmit={(e) => void onSubmit(e)}>
      <TextField
        ref={input}
        label="Webhook URL"
        type="url"
        inputSize="md"
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        placeholder="https://discord.com/api/webhooks/…"
        value={value}
        onChange={(e) => {
          setValue(e.target.value);
          if (problem) setProblem(null);
        }}
        error={problem}
      />
      <div className="cluster">
        <Button type="submit" variant="secondary" loading={pending}>
          Save
        </Button>
        {onCancel && (
          <Button variant="ghost" disabled={pending} onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// This browser
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// The tab
// ---------------------------------------------------------------------------

type Loaded = { phase: 'loading' } | { phase: 'error'; message: string } | { phase: 'ready'; settings: ChannelSettings };

/** Alerts → Channels for a signed-in user. */
export function Channels() {
  const [loaded, setLoaded] = useState<Loaded>({ phase: 'loading' });

  const load = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const settings = await api.channels({ signal });
      setLoaded({ phase: 'ready', settings });
    } catch (e) {
      if (isAbortError(e)) return;
      noteAuthError(e);
      setLoaded({ phase: 'error', message: channelErrorText(e) });
    }
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    return () => ac.abort();
  }, [load]);

  const apply = useCallback((settings: ChannelSettings) => setLoaded({ phase: 'ready', settings }), []);

  return (
    <div className="stack">
      <div className={css.channels}>
        {loaded.phase === 'ready' ? (
          <>
            <TelegramCard tg={loaded.settings.telegram} onSettings={apply} />
            <DiscordCard dc={loaded.settings.discord} onSettings={apply} />
          </>
        ) : (
          <Card title="Telegram and Discord" headingLevel={3}>
            {loaded.phase === 'loading' ? (
              <Loading label="Loading your channels…" />
            ) : (
              <div className="stack">
                <p className={css.result} role="alert">
                  <SeverityIcon severity="error" size={14} />
                  <span>Could not load your channels. {loaded.message}</span>
                </p>
                <div>
                  <Button
                    size="sm"
                    icon={<IconRefresh size={14} />}
                    onClick={() => {
                      setLoaded({ phase: 'loading' });
                      void load();
                    }}
                  >
                    Try again
                  </Button>
                </div>
              </div>
            )}
          </Card>
        )}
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
