/**
 * Emissions tab: share and TAO per day, the protocol's chain buys against the
 * alpha it emits, the alpha emission split (tall segmented bar), and the
 * emission gate: distance to the bar on a log meter, price-gate multiplier,
 * maturity discount and credited flow.
 */
import type { ReactNode } from 'react';
import type { NetworkInfo, SubnetDetail, SubnetSummary } from '../../../shared/types';
import { DASH, fmtNum, fmtPct, fmtPrice, fmtTao } from '../../lib/format';
import { useStore } from '../../lib/store';
import type { AppState } from '../../lib/store';
import { IconAlertOctagon, IconAlertTriangle, IconCheckCircle, IconInfo } from '../icons';
import { fmtDistance, GATE_LOG_SPAN, gatePosition, gateZone } from '../market/raceModel';
import type { GateZone } from '../market/raceModel';
import { Card, cx, KeyValue, StatTile } from '../ui';
import type { KeyValueItem } from '../ui';
import { DetailState } from './DetailState';
import { emissionParts, ratio } from './model';
import css from './Panels.module.css';
import { SegmentedBar } from './SegmentedBar';

const selectNetwork = (s: AppState): NetworkInfo | null => s.network;

const ZONE: Record<GateZone, { label: string; tone: 'good' | 'warning' | 'critical' | 'info'; icon: ReactNode }> = {
  in: { label: 'In the emission set', tone: 'good', icon: <IconCheckCircle size={14} /> },
  atRisk: { label: 'Just above the bar: could drop out', tone: 'warning', icon: <IconAlertTriangle size={14} /> },
  nearEntry: { label: 'Just below the bar: could enter', tone: 'warning', icon: <IconAlertTriangle size={14} /> },
  out: { label: 'Below the bar: emission suppressed', tone: 'critical', icon: <IconAlertOctagon size={14} /> },
  unknown: { label: 'No gate data', tone: 'info', icon: <IconInfo size={14} /> },
};

export function EmissionsPanel({
  summary: s,
  detail,
  detailError,
  retry,
}: {
  summary: SubnetSummary;
  detail: SubnetDetail | undefined;
  detailError: Error | null;
  retry: () => void;
}) {
  const network = useStore(selectNetwork);
  const coverage = ratio(s.chainBuyTaoPerDay, s.emittedAlphaValuePerDay);
  return (
    <div className={css.panel}>
      <div className={css.tiles}>
        <StatTile label="Emission share" value={fmtPct(s.emissionShare)} hint={s.emissionEnabled ? 'of network TAO emission' : 'emission disabled'} />
        <StatTile label="TAO emission" value={`${fmtTao(s.taoEmissionPerDay, { compact: true })}/day`} />
        <StatTile
          label="Chain buys"
          value={`${fmtTao(s.chainBuyTaoPerDay, { compact: true })}/day`}
          hint={coverage !== null ? `${fmtNum(coverage, { decimals: 2 })}× the emitted alpha value` : undefined}
          info="TAO the protocol injects into the pool every day: steady buy pressure."
        />
        <StatTile
          label="Alpha emitted"
          value={`${fmtTao(s.emittedAlphaValuePerDay, { compact: true })}/day`}
          hint="TAO value at spot"
          info="TAO value of the alpha emitted to owner, validators and miners per day: what they could sell."
        />
        <StatTile
          label="Root sell"
          value={network === null ? DASH : network.rootSellActive ? 'Active' : 'Off'}
          hint={network === null ? undefined : `Σ EMA ${fmtNum(network.sumEmaPrices, { decimals: 3 })}`}
          info="When the sum of all subnets' EMA prices is above 1, root's alpha dividends are sold every block on every subnet."
        />
      </div>
      <div className={css.twoCol}>
        <Card title="Alpha emission split" subtitle="Who receives the subnet's alpha emission each tempo">
          {detail === undefined ? (
            <DetailState error={detailError} retry={retry} what="the emission split" />
          ) : detail.emissionSplit === null ? (
            <p className="t-muted">The split is not available for this subnet.</p>
          ) : (
            <EmissionSplit split={detail.emissionSplit} alphaValuePerDay={s.emittedAlphaValuePerDay} />
          )}
        </Card>
        <Card title="Emission gate" subtitle="Subnets below the gate bar (about the top 48 by stage-1 share) get suppressed emission">
          <GatePanel summary={s} network={network} />
        </Card>
      </div>
    </div>
  );
}

function EmissionSplit({ split, alphaValuePerDay }: { split: NonNullable<SubnetDetail['emissionSplit']>; alphaValuePerDay: number }) {
  // The legend's share column already carries the percentage, so the value is the TAO worth per day.
  const parts = emissionParts(split).map((p) => ({
    ...p,
    valueText: `${fmtTao(p.share * alphaValuePerDay, { compact: true })}/day`,
  }));
  return (
    <SegmentedBar
      parts={parts}
      ariaLabel={`Alpha emission split: ${parts.map((p) => `${p.label} ${fmtPct(p.share, { decimals: 1 })}`).join(', ')}`}
    />
  );
}

function GatePanel({ summary: s, network }: { summary: SubnetSummary; network: NetworkInfo | null }) {
  const g = s.gate;
  const f = s.flow;
  const items: KeyValueItem[] = [
    {
      key: 'mult',
      label: 'Price-gate multiplier',
      value: g === null ? DASH : fmtPct(g.priceGateMult, { decimals: 1 }),
      hint: 'below about 50%: outside the top 48',
    },
    {
      key: 'maturity',
      label: 'Maturity discount',
      value: g === null || g.maturityDiscount === null ? DASH : g.maturityDiscount >= 0.9995 ? 'none' : `−${fmtPct(1 - g.maturityDiscount)}`,
      hint: 'recent buys count only once they mature',
    },
    { key: 'eff', label: 'Effective EMA price', value: g === null ? DASH : fmtPrice(g.effectivePrice, { unit: true }) },
    { key: 'unmatured', label: 'Unmatured buys', value: g === null ? DASH : fmtTao(g.unmaturedTao) },
    {
      key: 'rank',
      label: 'Flow rank',
      value: g === null ? DASH : g.flowRank > 0 ? `#${g.flowRank}` : 'unranked',
      hint: 'informational while the flow gate is off',
    },
    {
      key: 'credited',
      label: 'Credited flow (R = N − U)',
      value: f === null ? DASH : fmtTao(f.creditedFlowTao, { sign: true, compact: true }),
      hint: f === null ? undefined : `N ${fmtTao(f.decayingNetFlowTao, { sign: true, compact: true })} · U ${fmtTao(f.unmaturedTao, { compact: true })}`,
    },
  ];
  if (network !== null && network.barRank !== null) {
    items.push({
      key: 'bar',
      label: 'Gate bar',
      value: `rank ${network.barRank}`,
      hint: network.gateBarTheta !== null ? `θ ${fmtPct(network.gateBarTheta, { decimals: 3 })} stage-1 share` : undefined,
    });
  }
  return (
    <div className={css.gateStack}>
      <GateMeter distance={g?.gateDistance ?? null} />
      <KeyValue items={items} />
    </div>
  );
}

/** The meter's ends, in multiples of the bar (16 for a span of 4 doublings). */
const SCALE_END = 2 ** GATE_LOG_SPAN;

function GateMeter({ distance }: { distance: number | null }) {
  const zone = gateZone(distance);
  const z = ZONE[zone];
  const pos = distance === null ? null : gatePosition(distance);
  const text = `${fmtDistance(distance)} the bar: ${z.label}`;
  return (
    <div className={css.gate}>
      <div className={css.gateHead}>
        <span className={css.gateTitle}>Distance to the bar</span>
        <span className={cx(css.gateStatus, css[`tone_${z.tone}`])}>
          {z.icon}
          <span className={css.gateStatusText}>
            <strong>{fmtDistance(distance)}</strong> · {z.label}
          </span>
        </span>
      </div>
      <div
        className={css.gateTrack}
        role="meter"
        aria-label="Distance to the emission gate bar (log scale, the bar in the middle)"
        aria-valuemin={0}
        aria-valuemax={1}
        aria-valuenow={pos ?? undefined}
        aria-valuetext={text}
      >
        <span className={css.gateRef} />
        {pos !== null && <span className={cx(css.gateMarker, css[`marker_${z.tone}`])} style={{ left: `${pos * 100}%` }} />}
      </div>
      <div className={css.gateScale} aria-hidden="true">
        <span>1/{SCALE_END}×</span>
        <span className={css.gateScaleBar}>Bar 1.00×</span>
        <span>{SCALE_END}×</span>
      </div>
    </div>
  );
}
