/** Price level alerts: add, edit, toggle and remove rules, each shown against the live price. Saved immediately. */
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { PriceLevelRule } from '../../../shared/types';
import { ROOT_NETUID } from '../../../shared/types';
import { fmtPct, fmtPrice } from '../../lib/format';
import { useSubnet } from '../../lib/hooks';
import { updateConfig, useLivePrice, useStore } from '../../lib/store';
import { IconCheck, IconEdit, IconPlus, IconTarget, IconTrash } from '../icons';
import { SubnetChip } from '../SubnetChip';
import { Badge, Button, Card, EmptyState, Field, IconButton, Input, Segmented, Toggle } from '../ui';
import css from './Alerts.module.css';
import { FieldGroup } from './FieldGroup';
import { alreadyPast, decimalText, levelDistance, newRuleId, parseLevelPrice } from './rules';

const EMPTY: readonly PriceLevelRule[] = [];

type Direction = PriceLevelRule['direction'];

function saveLevels(f: (levels: readonly PriceLevelRule[]) => PriceLevelRule[]): Promise<boolean> {
  return updateConfig((c) => ({ ...c, alerts: { ...c.alerts, priceLevels: f(c.alerts.priceLevels) } }));
}

function directionText(d: Direction): string {
  return d === 'above' ? '▲ Above' : '▼ Below';
}

function LevelRow({ rule, editing, onEdit }: { rule: PriceLevelRule; editing: boolean; onEdit: () => void }) {
  const price = useLivePrice(rule.netuid);
  const distance = levelDistance(price, rule.price);
  const past = alreadyPast(rule, price);
  const patch = (p: Partial<PriceLevelRule>): void => {
    void saveLevels((levels) => levels.map((l) => (l.id === rule.id ? { ...l, ...p } : l)));
  };
  const name = `SN${rule.netuid} ${rule.direction} ${fmtPrice(rule.price)}`;
  return (
    <tr className={rule.enabled ? undefined : css.levelOff} aria-current={editing || undefined}>
      <td>
        <SubnetChip netuid={rule.netuid} size="sm" />
      </td>
      <td>
        {directionText(rule.direction)} {fmtPrice(rule.price, { unit: true })}
      </td>
      <td className="num">{fmtPrice(price, { unit: true })}</td>
      <td className="num">{distance === null ? '—' : fmtPct(distance, { sign: true })}</td>
      <td>
        {!rule.enabled ? (
          <Badge variant="neutral">Off</Badge>
        ) : past ? (
          <Badge variant="warning" title="The rule fires when the price crosses the level, so it waits for the price to come back and cross again">
            Already {rule.direction}
          </Badge>
        ) : (
          <Badge variant="info">Watching</Badge>
        )}
      </td>
      <td>
        <Toggle checked={rule.once} onChange={(once) => patch({ once })} label={`Fire once: ${name}`} hideLabel />
      </td>
      <td>
        <Toggle checked={rule.enabled} onChange={(enabled) => patch({ enabled })} label={`Enabled: ${name}`} hideLabel />
      </td>
      <td className={`num ${css.levelActions}`}>
        <IconButton size="sm" label={`Edit ${name}`} icon={<IconEdit size={14} />} pressed={editing} onClick={onEdit} />
        <IconButton
          size="sm"
          label={`Delete ${name}`}
          icon={<IconTrash size={14} />}
          onClick={() => void saveLevels((levels) => levels.filter((l) => l.id !== rule.id))}
        />
      </td>
    </tr>
  );
}

/** Adds a level, or edits `editing` (remount with a new key to switch). */
function LevelForm({ editing, onDone }: { editing: PriceLevelRule | null; onDone: () => void }) {
  const [netuidText, setNetuidText] = useState(editing ? String(editing.netuid) : '');
  const [direction, setDirection] = useState<Direction>(editing?.direction ?? 'above');
  const [priceText, setPriceText] = useState(editing ? decimalText(editing.price) : '');
  const [once, setOnce] = useState(editing?.once ?? false);
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState(false);
  const id = useId();
  const firstInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) firstInput.current?.focus();
  }, [editing]);

  const netuid = /^\s*(?:sn)?\s*\d{1,5}\s*$/i.test(netuidText) ? Number(netuidText.replace(/\D/g, '')) : null;
  const subnet = useSubnet(netuid);
  const live = useLivePrice(subnet ? netuid : null);
  // Same limits as the server, so a level is never added and then rolled back by a refused save.
  const parsed = parseLevelPrice(priceText);
  const price = 'value' in parsed ? parsed.value : null;

  let netError: string | null = null;
  if (netuidText.trim() !== '' || tried) {
    if (netuid === null) netError = 'Enter a subnet number.';
    else if (netuid === ROOT_NETUID) netError = 'Root has a fixed price of 1.';
    else if (!subnet) netError = `SN${netuid} does not exist.`;
  }
  const priceError = (priceText.trim() !== '' || tried) && 'error' in parsed ? parsed.error : null;
  const past = price !== null && alreadyPast({ direction, price }, live);

  const submit = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    setTried(true);
    if (netuid === null || netError !== null || price === null) return;
    setBusy(true);
    const ok = await saveLevels((levels) =>
      editing
        ? levels.map((l) => (l.id === editing.id ? { ...l, netuid, direction, price, once } : l))
        : [...levels, { id: newRuleId(), netuid, direction, price, once, enabled: true }],
    );
    setBusy(false);
    if (!ok) return;
    if (editing) {
      onDone();
      return;
    }
    setPriceText('');
    setTried(false);
  };

  const subnetName = subnet ? subnet.name || `SN${subnet.netuid}` : null;
  const subnetHint = subnetName !== null && live !== null ? `${subnetName} trades at ${fmtPrice(live, { unit: true })}` : subnetName;
  const pastHint = past ? `The price is already ${direction} this level, so it fires on the next crossing.` : null;
  return (
    <form className={css.levelForm} onSubmit={(e) => void submit(e)} noValidate>
      <div className={css.levelRow}>
        <Field label="Subnet">
          <Input
            ref={firstInput}
            inputSize="sm"
            leading="SN"
            className={css.levelNetuid}
            inputMode="numeric"
            placeholder="64"
            value={netuidText}
            invalid={netError !== null}
            aria-describedby={`${id}-net`}
            onChange={(e) => setNetuidText(e.target.value)}
          />
        </Field>
        <FieldGroup label="When the price goes">
          <Segmented
            ariaLabel="Direction"
            size="sm"
            value={direction}
            onChange={setDirection}
            options={[
              { value: 'above', label: '▲ Above' },
              { value: 'below', label: '▼ Below' },
            ]}
          />
        </FieldGroup>
        <Field label="Price (τ per α)">
          <Input
            inputSize="sm"
            className={css.levelPrice}
            inputMode="decimal"
            placeholder={live !== null ? fmtPrice(live) : '0.05'}
            value={priceText}
            invalid={priceError !== null}
            aria-describedby={`${id}-price`}
            onChange={(e) => setPriceText(e.target.value)}
          />
        </Field>
        <Toggle checked={once} onChange={setOnce} label="Fire once" />
        {editing ? (
          <>
            <Button type="submit" variant="primary" size="sm" icon={<IconCheck size={14} />} loading={busy}>
              Save level
            </Button>
            <Button size="sm" variant="ghost" onClick={onDone} disabled={busy}>
              Cancel
            </Button>
          </>
        ) : (
          <Button type="submit" variant="primary" size="sm" icon={<IconPlus size={14} />} loading={busy}>
            Add level
          </Button>
        )}
      </div>
      <div className={css.levelNotes}>
        <FormNote id={`${id}-net`} error={netError} hint={subnetHint} />
        <FormNote id={`${id}-price`} error={priceError} hint={pastHint} />
      </div>
    </form>
  );
}

/** Error or hint under the form row; an error is inserted fresh so it is announced. */
function FormNote({ id, error, hint }: { id: string; error: string | null; hint: string | null }) {
  if (error)
    return (
      <span id={id} className="field-error" role="alert">
        {error}
      </span>
    );
  if (hint)
    return (
      <span id={id} className="field-hint">
        {hint}
      </span>
    );
  return null;
}

export function PriceLevels() {
  const levels = useStore((s) => s.config?.alerts.priceLevels ?? EMPTY);
  const [editing, setEditing] = useState<PriceLevelRule | null>(null);
  // The level being edited was removed (here or elsewhere): back to adding.
  if (editing && !levels.some((l) => l.id === editing.id)) setEditing(null);
  return (
    <div className="stack">
      <Card
        title={editing ? 'Edit price level' : 'New price level'}
        subtitle="Fires when the spot price crosses the level and re-arms after the price moves 1% back. Levels always push to Telegram / Discord when set up."
      >
        <LevelForm key={editing?.id ?? 'new'} editing={editing} onDone={() => setEditing(null)} />
      </Card>
      <Card title="Price levels" flush>
        {levels.length === 0 ? (
          <EmptyState compact icon={<IconTarget size={20} />} title="No price levels yet" />
        ) : (
          <div className="tbl-wrap">
            <table className={`tbl ${css.levelTable}`} aria-label="Price levels">
              <thead>
                <tr>
                  <th scope="col">Subnet</th>
                  <th scope="col">Level</th>
                  <th scope="col" className="num">
                    Now
                  </th>
                  <th scope="col" className="num">
                    Distance
                  </th>
                  <th scope="col">Status</th>
                  <th scope="col">Fire once</th>
                  <th scope="col">Enabled</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {levels.map((rule) => (
                  <LevelRow key={rule.id} rule={rule} editing={editing?.id === rule.id} onEdit={() => setEditing(rule)} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
