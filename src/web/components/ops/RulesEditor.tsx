/**
 * Editor for every alert rule (price levels have their own tab). Changes stay
 * local until saved; saving writes the whole config through the store, which
 * rolls back and reports the server's reason when it is rejected.
 */
import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { AlertScope } from '../../../shared/types';
import { fmtTao } from '../../lib/format';
import { toast, useToasts } from '../../lib/notify';
import { getState, updateConfig, useStore } from '../../lib/store';
import { IconAlertTriangle } from '../icons';
import { Button, Card, Field, Input, Loading, Segmented, Toggle } from '../ui';
import css from './Alerts.module.css';
import { FieldGroup } from './FieldGroup';
import { adjustedFields, applyTexts, draftOf, NUM_FIELDS, sameJson, textsOf } from './rules';
import type { NumField, NumTexts, RulesDraft } from './rules';

const SCOPE_OPTIONS = [
  { value: 'watchlist' as const, label: 'Watchlist' },
  { value: 'all' as const, label: 'All subnets' },
];

/**
 * The rule's master switch. Its accessible name is the rule ("Large trades
 * alerts"), which does not change when it is flipped; the visible On / Off
 * next to it repeats the state for sighted users (the switch announces it).
 */
function RuleSwitch({ title, enabled, onEnabled }: { title: string; enabled: boolean; onEnabled: (on: boolean) => void }) {
  return (
    <span className={css.ruleSwitch}>
      <Toggle checked={enabled} onChange={onEnabled} label={`${title} alerts`} hideLabel />
      {/* A second click target, like the label it replaces; keyboard and screen readers use the switch. */}
      <span className={css.ruleState} aria-hidden="true" onClick={() => onEnabled(!enabled)}>
        {enabled ? 'On' : 'Off'}
      </span>
    </span>
  );
}

function RuleCard({
  title,
  help,
  enabled,
  onEnabled,
  children,
}: {
  title: string;
  help: ReactNode;
  enabled: boolean | null;
  onEnabled?: (on: boolean) => void;
  children: ReactNode;
}) {
  return (
    <Card
      title={title}
      subtitle={help}
      headingLevel={3}
      actions={enabled !== null && onEnabled ? <RuleSwitch title={title} enabled={enabled} onEnabled={onEnabled} /> : undefined}
    >
      <div className={css.ruleBody} data-off={enabled === false || undefined}>
        {children}
      </div>
    </Card>
  );
}

/** The server's reason for the last failed save, taken from the error toast the store shows. */
function useSaveError(): [string | null, (since: number) => void, () => void] {
  const toasts = useToasts();
  const [since, setSince] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (since === null) return;
    const t = [...toasts].reverse().find((x) => x.tone === 'error' && x.createdAt >= since);
    if (t) {
      setError(t.body ?? t.title);
      setSince(null);
    }
  }, [toasts, since]);
  return [error, setSince, () => setError(null)];
}

function RulesForm({ current }: { current: RulesDraft }) {
  const [base, setBase] = useState(current);
  const [draft, setDraft] = useState(current);
  const [texts, setTexts] = useState<NumTexts>(() => textsOf(current));
  const [showErrors, setShowErrors] = useState(false);
  const [saving, setSaving] = useState(false);
  const [adjusted, setAdjusted] = useState<string[] | null>(null);
  const [saveError, armSaveError, clearSaveError] = useSaveError();

  const applied = useMemo(() => applyTexts(draft, texts), [draft, texts]);
  const hasErrors = Object.keys(applied.errors).length > 0;
  const edited = hasErrors || !sameJson(applied.draft, base);
  // While saving, the store already shows the draft optimistically: that is not an outside change.
  const changedElsewhere = !saving && !sameJson(base, current);

  const reset = (to: RulesDraft): void => {
    setBase(to);
    setDraft(to);
    setTexts(textsOf(to));
    setShowErrors(false);
    clearSaveError();
  };
  // Follow changes made elsewhere while nothing is edited here.
  if (changedElsewhere && !edited) reset(current);

  const update = (next: RulesDraft): void => {
    setDraft(next);
    setAdjusted(null);
  };
  const setText = (f: NumField, text: string): void => {
    setTexts((t) => ({ ...t, [f]: text }));
    setAdjusted(null);
  };

  const save = async (): Promise<void> => {
    if (hasErrors) {
      setShowErrors(true);
      return;
    }
    const next = applied.draft;
    clearSaveError();
    setSaving(true);
    const started = Date.now();
    const ok = await updateConfig((c) => ({ ...c, alerts: { ...next, priceLevels: c.alerts.priceLevels } }));
    setSaving(false);
    if (!ok) {
      armSaveError(started);
      return;
    }
    const saved = getState().config;
    const savedDraft = saved ? draftOf(saved.alerts) : next;
    reset(savedDraft);
    const changes = adjustedFields(next, savedDraft);
    setAdjusted(changes);
    toast({ tone: 'success', title: 'Alert rules saved', body: changes.length > 0 ? 'The server adjusted some values.' : undefined });
  };

  const num = (f: NumField, hint?: ReactNode): ReactNode => {
    const spec = NUM_FIELDS[f];
    const error = applied.errors[f];
    const visible = error !== undefined && (showErrors || texts[f].trim() !== '');
    return (
      <Field label={spec.label} hint={hint} error={visible ? error : null}>
        <Input
          inputSize="sm"
          inputMode="decimal"
          value={texts[f]}
          trailing={spec.unit}
          invalid={visible}
          onChange={(e) => setText(f, e.target.value)}
          onBlur={() => setShowErrors(true)}
        />
      </Field>
    );
  };
  const scope = (value: AlertScope, onChange: (v: AlertScope) => void): ReactNode => (
    <FieldGroup label="Subnets">
      <Segmented ariaLabel="Subnets this rule watches" size="sm" value={value} onChange={onChange} options={SCOPE_OPTIONS} />
    </FieldGroup>
  );
  // The visible label stays short; the name says which rule it belongs to (and starts with the visible text).
  const push = (rule: string, value: boolean, onChange: (v: boolean) => void): ReactNode => (
    <Toggle
      checked={value}
      onChange={onChange}
      label={
        <>
          Push to Telegram / Discord<span className="sr-only"> for {rule} alerts</span>
        </>
      }
      description="In-app alerts always show"
    />
  );
  const d = draft;

  return (
    <div className="stack">
      {changedElsewhere && edited && (
        <div className={css.notice} role="status">
          <IconAlertTriangle size={16} className="sev-icon sev-warning" title="Warning" />
          <span className={css.noticeText}>The saved rules changed in another tab or device since you started editing. Saving replaces them with yours.</span>
          <Button size="sm" onClick={() => reset(current)}>
            Load the saved rules
          </Button>
        </div>
      )}
      <div className={css.rules}>
        <RuleCard
          title="Large trades"
          help="A pool trade fires when it reaches the size OR the share of the pool's TAO. Per-subnet sizes set on the watchlist override the size."
          enabled={d.largeTx.enabled}
          onEnabled={(enabled) => update({ ...d, largeTx: { ...d.largeTx, enabled } })}
        >
          <div className={css.ruleFields}>
            {num('largeTx.minTao', 'Typical: ~15 τ is the 90th percentile, ~40 τ the 99th')}
            {num('largeTx.minPoolPct', 'Share of the pool TAO moved by one trade')}
            {scope(d.largeTx.scope, (s) => update({ ...d, largeTx: { ...d.largeTx, scope: s } }))}
          </div>
          {push('Large trades', d.largeTx.push, (p) => update({ ...d, largeTx: { ...d.largeTx, push: p } }))}
        </RuleCard>

        <RuleCard
          title="Whales"
          help={`Pool trades of at least this size, or of 1% of the pool, get the WHALE mark everywhere and alert as warnings. Now ${fmtTao(base.whaleTao)}.`}
          enabled={null}
        >
          <div className={css.ruleFields}>{num('whaleTao')}</div>
        </RuleCard>

        <RuleCard
          title="Subnet owners"
          help="The owner coldkey trading on its own subnet. Owner sells are critical."
          enabled={d.owner.enabled}
          onEnabled={(enabled) => update({ ...d, owner: { ...d.owner, enabled } })}
        >
          <div className={css.ruleFields}>
            {num('owner.minTao')}
            {scope(d.owner.scope, (s) => update({ ...d, owner: { ...d.owner, scope: s } }))}
          </div>
          <Toggle
            checked={d.owner.sellsOnly}
            onChange={(sellsOnly) => update({ ...d, owner: { ...d.owner, sellsOnly } })}
            label={
              <>
                Sells only<span className="sr-only"> for Subnet owners alerts</span>
              </>
            }
            description="Ignore owner buys and stake moves"
          />
          {push('Subnet owners', d.owner.push, (p) => update({ ...d, owner: { ...d.owner, push: p } }))}
        </RuleCard>

        <RuleCard
          title="Tracked wallets"
          help="Trades of wallets with alerts on (Wallets page), on any subnet."
          enabled={d.wallets.enabled}
          onEnabled={(enabled) => update({ ...d, wallets: { ...d.wallets, enabled } })}
        >
          <div className={css.ruleFields}>{num('wallets.minTao', '0 = every trade')}</div>
          {push('Tracked wallets', d.wallets.push, (p) => update({ ...d, wallets: { ...d.wallets, push: p } }))}
        </RuleCard>

        <RuleCard
          title="Price moves"
          help="The price moves at least this much, up or down, within the window. One alert per subnet per window."
          enabled={d.priceMove.enabled}
          onEnabled={(enabled) => update({ ...d, priceMove: { ...d.priceMove, enabled } })}
        >
          <div className={css.ruleFields}>
            {num('priceMove.pct')}
            <FieldGroup label="Window">
              <Segmented
                ariaLabel="Price move window"
                size="sm"
                value={d.priceMove.window}
                onChange={(window) => update({ ...d, priceMove: { ...d.priceMove, window } })}
                options={[
                  { value: '1h', label: '1 hour' },
                  { value: '24h', label: '24 hours' },
                ]}
              />
            </FieldGroup>
            {scope(d.priceMove.scope, (s) => update({ ...d, priceMove: { ...d.priceMove, scope: s } }))}
          </div>
          {push('Price moves', d.priceMove.push, (p) => update({ ...d, priceMove: { ...d.priceMove, push: p } }))}
        </RuleCard>

        <RuleCard
          title="Liquidity drops"
          help="The pool's TAO falls at least this much within an hour (a sign of large exits). Critical."
          enabled={d.liquidity.enabled}
          onEnabled={(enabled) => update({ ...d, liquidity: { ...d.liquidity, enabled } })}
        >
          <div className={css.ruleFields}>
            {num('liquidity.pct')}
            {scope(d.liquidity.scope, (s) => update({ ...d, liquidity: { ...d.liquidity, scope: s } }))}
          </div>
          {push('Liquidity drops', d.liquidity.push, (p) => update({ ...d, liquidity: { ...d.liquidity, push: p } }))}
        </RuleCard>

        <RuleCard
          title="Emission gate"
          help="A subnet falls below the emission gate bar (emission suppressed, outside the top ~48 by price) or climbs back above it."
          enabled={d.emissionGate.enabled}
          onEnabled={(enabled) => update({ ...d, emissionGate: { ...d.emissionGate, enabled } })}
        >
          <div className={css.ruleFields}>{scope(d.emissionGate.scope, (s) => update({ ...d, emissionGate: { ...d.emissionGate, scope: s } }))}</div>
          {push('Emission gate', d.emissionGate.push, (p) => update({ ...d, emissionGate: { ...d.emissionGate, push: p } }))}
        </RuleCard>

        <RuleCard
          title="Network events"
          help="New subnet registrations, owner changes, scheduled dissolutions."
          enabled={d.network.enabled}
          onEnabled={(enabled) => update({ ...d, network: { ...d.network, enabled } })}
        >
          {push('Network events', d.network.push, (p) => update({ ...d, network: { ...d.network, push: p } }))}
        </RuleCard>
      </div>

      {(edited || saveError || (adjusted && adjusted.length > 0)) && (
        <div className={css.saveBar} role="region" aria-label="Save alert rules">
          <span className={css.saveText} role={saveError || (showErrors && hasErrors) ? 'alert' : undefined}>
            {saveError
              ? `Not saved: ${saveError}`
              : showErrors && hasErrors
                ? 'Fix the highlighted fields to save.'
                : adjusted && adjusted.length > 0 && !edited
                  ? `Saved. The server adjusted: ${adjusted.join('; ')}.`
                  : 'Unsaved changes.'}
          </span>
          {edited && (
            <>
              <Button size="sm" variant="ghost" disabled={saving} onClick={() => reset(current)}>
                Discard
              </Button>
              <Button size="sm" variant="primary" loading={saving} onClick={() => void save()}>
                Save rules
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function RulesEditor() {
  const alerts = useStore((s) => s.config?.alerts ?? null);
  const current = useMemo(() => (alerts ? draftOf(alerts) : null), [alerts]);
  if (current === null) return <Loading label="Loading settings…" />;
  return <RulesForm current={current} />;
}
