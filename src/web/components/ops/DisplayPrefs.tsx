/** Display preferences of this browser: theme, direction colors, density, images from other sites, currency, time format and card size. */
import type { ReactNode } from 'react';
import { toast } from '../../lib/notify';
import { CARD_TX_COUNT_RANGE, resetPrefs, setPrefs, usePrefs } from '../../lib/prefs';
import type { Currency, Density, TimeFormat } from '../../lib/prefs';
import { setCvd, setThemeMode, useCvd, useThemeMode } from '../../lib/theme';
import type { ThemeMode } from '../../lib/theme';
import { IconMonitor, IconMoon, IconSun } from '../icons';
import { Button, Card, Segmented, Select, Toggle } from '../ui';
import type { SegmentOption, SelectOption } from '../ui';
import css from './Settings.module.css';

const THEME_OPTIONS: readonly SegmentOption<ThemeMode>[] = [
  { value: 'system', label: <Labeled icon={<IconMonitor size={14} />}>System</Labeled> },
  { value: 'light', label: <Labeled icon={<IconSun size={14} />}>Light</Labeled> },
  { value: 'dark', label: <Labeled icon={<IconMoon size={14} />}>Dark</Labeled> },
];

type Palette = 'standard' | 'cvd';

const PALETTE_OPTIONS: readonly SegmentOption<Palette>[] = [
  { value: 'standard', label: 'Standard' },
  { value: 'cvd', label: 'Colorblind-safe' },
];

const DENSITY_OPTIONS: readonly SegmentOption<Density>[] = [
  { value: 'comfortable', label: 'Comfortable' },
  { value: 'compact', label: 'Compact' },
];

const CURRENCY_OPTIONS: readonly SegmentOption<Currency>[] = [
  { value: 'tao', label: 'τ TAO' },
  { value: 'usd', label: '$ USD' },
];

const TIME_OPTIONS: readonly SegmentOption<TimeFormat>[] = [
  { value: 'relative', label: '5m ago', title: 'Relative ages' },
  { value: 'absolute', label: '19:35', title: 'Local clock times' },
];

const COUNT_OPTIONS: readonly SelectOption<string>[] = Array.from({ length: CARD_TX_COUNT_RANGE.max - CARD_TX_COUNT_RANGE.min + 1 }, (_, i) => {
  const n = String(CARD_TX_COUNT_RANGE.min + i);
  return { value: n, label: `${n} rows` };
});

function Labeled({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <span className={css.check}>
      {icon}
      {children}
    </span>
  );
}

function Pref({ label, help, children }: { label: string; help: ReactNode; children: ReactNode }) {
  return (
    <div className={css.pref}>
      <div className={css.prefText}>
        <span className={css.prefLabel}>{label}</span>
        <span className={css.prefHelp}>{help}</span>
      </div>
      <div className={css.prefControl}>{children}</div>
    </div>
  );
}

export function DisplayPrefs() {
  const prefs = usePrefs();
  const theme = useThemeMode();
  const cvd = useCvd();

  const reset = (): void => {
    resetPrefs();
    setThemeMode('system');
    setCvd(false);
    toast({ tone: 'success', title: 'Display preferences reset' });
  };

  return (
    <>
      <Card title="Appearance" subtitle="Saved in this browser.">
        <div className={css.prefs}>
          <Pref label="Theme" help="System follows your device's light or dark setting.">
            <Segmented ariaLabel="Theme" size="sm" value={theme} onChange={setThemeMode} options={THEME_OPTIONS} />
          </Pref>
          <Pref
            label="Up and down colors"
            help={
              <>
                Colorblind-safe uses blue and orange. Direction is always shown with ▲ ▼ too:{' '}
                <span className={css.preview}>
                  <span className="t-up">▲ +2.40%</span>
                  <span className="t-down">▼ −1.80%</span>
                </span>
              </>
            }
          >
            <Segmented ariaLabel="Up and down colors" size="sm" value={cvd ? 'cvd' : 'standard'} onChange={(p) => setCvd(p === 'cvd')} options={PALETTE_OPTIONS} />
          </Pref>
          <Pref label="Density" help="Compact fits more rows on screen.">
            <Segmented ariaLabel="Density" size="sm" value={prefs.density} onChange={(density) => setPrefs({ density })} options={DENSITY_OPTIONS} />
          </Pref>
          <Pref label="Ticker" help="Watchlist prices scrolling under the top bar.">
            <Toggle checked={prefs.ticker} onChange={(ticker) => setPrefs({ ticker })} label="Show ticker" hideLabel />
          </Pref>
        </div>
      </Card>
      <Card
        title="Load images from other sites"
        subtitle="Subnet and wallet owners choose where their images are hosted. Loading one shows that site your IP address and when you looked."
      >
        <div className={css.prefs}>
          <Pref label="Subnet logos" help="On a subnet's page. Off: the subnet's symbol instead.">
            <Toggle checked={prefs.subnetLogos} onChange={(subnetLogos) => setPrefs({ subnetLogos })} label="Load subnet logos" hideLabel />
          </Pref>
          <Pref label="Wallet identity images" help="On a wallet's page. Off: initials instead, so the wallet's owner cannot see who looked it up.">
            <Toggle checked={prefs.walletImages} onChange={(walletImages) => setPrefs({ walletImages })} label="Load wallet identity images" hideLabel />
          </Pref>
        </div>
      </Card>
      <Card
        title="Numbers and time"
        subtitle="Saved in this browser."
        footer={
          <Button size="sm" variant="ghost" onClick={reset}>
            Reset all display preferences
          </Button>
        }
      >
        <div className={css.prefs}>
          <Pref label="Currency" help="USD uses the on-chain TAO/USD price. Amounts where precision matters stay in TAO.">
            <Segmented ariaLabel="Currency" size="sm" value={prefs.currency} onChange={(currency) => setPrefs({ currency })} options={CURRENCY_OPTIONS} />
          </Pref>
          <Pref label="Times" help="Relative ages or local clock times. Hover any time for the full date.">
            <Segmented ariaLabel="Time format" size="sm" value={prefs.timeFormat} onChange={(timeFormat) => setPrefs({ timeFormat })} options={TIME_OPTIONS} />
          </Pref>
          <Pref label="Transactions per card" help="Live rows on each subnet card of the dashboard.">
            <Select
              selectSize="sm"
              aria-label="Transactions per card"
              value={String(prefs.cardTxCount)}
              onChange={(v) => setPrefs({ cardTxCount: Number(v) })}
              options={COUNT_OPTIONS}
            />
          </Pref>
        </div>
      </Card>
    </>
  );
}
