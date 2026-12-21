/**
 * Emission race: emission-eligible subnets ranked by the maturity-discounted
 * EMA price that decides emission (or by the resulting share), each with its
 * distance to the gate bar on a log meter centred on the bar. The bar is the
 * share of the bar-rank subnet (~48th): above it a subnet keeps its share,
 * below it the Hill gate cuts emission sharply. Subnets within ±25% of the bar
 * are highlighted: they are the ones that can enter or drop out next.
 */
import { useMemo, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { Link } from 'wouter';
import type { SubnetSummary } from '../../../shared/types';
import { DASH, fmtNum, fmtPct, fmtPrice, fmtTao } from '../../lib/format';
import { useLocalStorage } from '../../lib/hooks';
import { routes } from '../../lib/links';
import { useStore } from '../../lib/store';
import { ChartFrame } from '../ChartFrame';
import { SubnetChip } from '../SubnetChip';
import { Badge, cx, Delta, EmptyState, Segmented, Tooltip } from '../ui';
import type { SegmentOption } from '../ui';
import { FilterChip } from './bits';
import { barIndex, fmtDistance, GATE_LOG_SPAN, gatePosition, isNearBar, raceRows } from './raceModel';
import type { GateZone, RaceMetric, RaceRow } from './raceModel';
import css from './Explorer.module.css';
import { oneOf } from './persist';

const METRIC_OPTIONS: readonly SegmentOption<RaceMetric>[] = [
  { value: 'effectivePrice', label: 'Effective price', title: 'Maturity-discounted EMA price: the ranking the gate uses' },
  { value: 'share', label: 'Emission share' },
];
const parseMetric = oneOf<RaceMetric>(['effectivePrice', 'share']);

const ZONE_TEXT: Record<GateZone, string> = {
  in: 'above the bar',
  atRisk: 'just above the bar: could drop below',
  nearEntry: 'just below the bar: could enter',
  out: 'below the bar: emission suppressed',
  unknown: 'no gate distance reported',
};

const DEFAULT_BAR_RANK = 48;

/** Multiplier as "×0.93". */
const fmtMult = (v: number | null): string => (v === null ? DASH : `×${fmtNum(v, { decimals: 2 })}`);
const SPAN_LABEL = `1/${2 ** GATE_LOG_SPAN}×`;
const SPAN_LABEL_HIGH = `${2 ** GATE_LOG_SPAN}×`;

export function EmissionRace({ subnets }: { subnets: readonly SubnetSummary[] }) {
  const [metric, setMetric] = useLocalStorage<RaceMetric>('sv.explorer.raceMetric', 'effectivePrice', parseMetric);
  const [nearOnly, setNearOnly] = useState(false);
  const barRank = useStore((s) => s.network?.barRank ?? null);
  const refreshing = useStore((s) => s.subnetsRefreshing);

  const rows = useMemo(() => raceRows(subnets, metric), [subnets, metric]);
  const shown = useMemo(() => (nearOnly ? rows.filter((r) => isNearBar(r.zone)) : rows), [rows, nearOnly]);
  // The divider goes where the shown ranking crosses the bar, if it does so cleanly.
  const split = useMemo(() => {
    const i = barIndex(shown);
    return i >= 0 && shown.slice(i).every((r) => r.gateDistance === null || r.gateDistance < 1) ? i : -1;
  }, [shown]);
  const nearCount = useMemo(() => rows.filter((r) => isNearBar(r.zone)).length, [rows]);

  const table = (): ReactNode => <RaceTable rows={shown} />;
  return (
    <ChartFrame
      title="Emission race"
      subtitle={`Ranked by ${metric === 'share' ? 'emission share' : 'effective price'}. The gate bar is rank ~${barRank ?? DEFAULT_BAR_RANK}; distance 1.00× sits on it.`}
      actions={
        <>
          <Segmented size="sm" ariaLabel="Rank by" value={metric} onChange={setMetric} options={METRIC_OPTIONS} />
          <FilterChip pressed={nearOnly} onChange={setNearOnly}>
            Near the bar ({nearCount})
          </FilterChip>
        </>
      }
      table={table}
      refreshing={refreshing}
      empty={
        shown.length === 0 ? (
          <EmptyState compact title={nearOnly ? 'No subnet is within 25% of the bar' : 'No emission data'}>
            {nearOnly ? 'Turn off the filter to see the whole race.' : 'Nothing matches the filters, or gate data has not loaded yet.'}
          </EmptyState>
        ) : undefined
      }
      legend={<RaceLegend />}
    >
      <RaceList rows={shown} split={split} barRank={barRank ?? DEFAULT_BAR_RANK} />
    </ChartFrame>
  );
}

function RaceList({ rows, split, barRank }: { rows: readonly RaceRow[]; split: number; barRank: number }) {
  return (
    <div className={css.race}>
      <div className={css.raceHead} aria-hidden="true">
        <span className={css.raceRank}>#</span>
        <span>Subnet</span>
        <span className={css.raceScale}>
          <span className={css.raceScaleEnd}>{SPAN_LABEL}</span>
          <span className={css.raceScaleBar}>Gate bar 1.00×</span>
          <span className={css.raceScaleEnd}>{SPAN_LABEL_HIGH}</span>
        </span>
        <span className={css.raceNum}>Distance</span>
        <span className={cx(css.raceNum, css.raceShare)}>Share</span>
        <span className={cx(css.raceNum, css.raceWide)}>τ/day</span>
        <span className={cx(css.raceNum, css.raceWide)}>Momentum</span>
      </div>
      <ol className={css.raceList} aria-label="Subnets by gate ranking">
        {rows.map((r, i) => (
          <RaceItem key={r.netuid} r={r} divider={i === split ? barRank : null} />
        ))}
      </ol>
    </div>
  );
}

function RaceItem({ r, divider }: { r: RaceRow; divider: number | null }) {
  const near = isNearBar(r.zone);
  return (
    <li className={cx(css.raceRow, near && css.raceNear, divider !== null && css.raceAfterBar)}>
      {divider !== null && (
        <span className={css.raceDivider}>
          <span className={css.raceDividerText}>Gate bar · rank {divider}</span>
        </span>
      )}
      <span className={css.raceRank}>{r.rank}</span>
      <span className={css.raceName}>
        <SubnetChip netuid={r.netuid} size="sm" />
        {r.zone === 'atRisk' && (
          <Badge variant="warning" title="Within 25% above the bar">
            At risk
          </Badge>
        )}
        {r.zone === 'nearEntry' && (
          <Badge variant="info" title="Within 25% below the bar">
            Near entry
          </Badge>
        )}
      </span>
      <Tooltip content={<RaceTip r={r} />}>
        <span className={css.raceMeter} role="img" aria-label={`Gate distance ${fmtDistance(r.gateDistance)}: ${ZONE_TEXT[r.zone]}`}>
          <GateBar distance={r.gateDistance} />
        </span>
      </Tooltip>
      <span className={css.raceNum}>{fmtDistance(r.gateDistance)}</span>
      <span className={cx(css.raceNum, css.raceShare)}>{fmtPct(r.share, { decimals: 2 })}</span>
      <span className={cx(css.raceNum, css.raceWide)}>{fmtTao(r.taoPerDay, { compact: true })}</span>
      <span className={cx(css.raceNum, css.raceWide)}>
        <Delta value={r.momentum} decimals={1} arrow={false} />
      </span>
    </li>
  );
}

/** Bar from the centre line (the gate bar) to the distance on a log scale: right = above, left = below. */
function GateBar({ distance }: { distance: number | null }) {
  if (distance === null || !(distance > 0)) return null;
  const p = gatePosition(distance);
  const above = distance >= 1;
  const style: CSSProperties = above ? { left: '50%', width: `${(p - 0.5) * 100}%` } : { left: `${p * 100}%`, width: `${(0.5 - p) * 100}%` };
  return <span className={cx(css.gateBar, above ? css.gateAbove : css.gateBelow)} style={style} />;
}

function RaceTip({ r }: { r: RaceRow }) {
  return (
    <>
      <span className="tip-value">
        #{r.rank} SN{r.netuid}
        {r.name ? ` · ${r.name}` : ''}
      </span>
      <span className="tip-label">
        Gate distance {fmtDistance(r.gateDistance)}: {ZONE_TEXT[r.zone]}
      </span>
      <span className="tip-label">
        Effective price {fmtPrice(r.effectivePrice, { unit: true })} · price gate {fmtMult(r.priceGateMult)}
      </span>
      <span className="tip-label">
        Maturity discount {fmtMult(r.maturityDiscount)} · unmatured {fmtTao(r.unmaturedTao, { compact: true })}
      </span>
      <span className="tip-label">
        Emission {fmtPct(r.share, { decimals: 2 })} · {fmtTao(r.taoPerDay, { compact: true })}/day{r.emissionEnabled ? '' : ' (emission off)'}
      </span>
    </>
  );
}

function RaceLegend() {
  return (
    <>
      <span className="legend-item">
        <span className={cx('legend-swatch', css.swatchAbove)} aria-hidden="true" />
        Above the bar
      </span>
      <span className="legend-item">
        <span className={cx('legend-swatch', css.swatchBelow)} aria-hidden="true" />
        Below the bar
      </span>
      <span className="legend-item">
        <span className="legend-ref" aria-hidden="true" />
        Gate bar (1.00×)
      </span>
      <span>
        Log scale, {SPAN_LABEL} to {SPAN_LABEL_HIGH}
      </span>
    </>
  );
}

function RaceTable({ rows }: { rows: readonly RaceRow[] }) {
  return (
    <table className="tbl">
      <caption className="sr-only">Emission race: subnets with their distance to the gate bar</caption>
      <thead>
        <tr>
          <th scope="col" className="num">
            #
          </th>
          <th scope="col">Subnet</th>
          <th scope="col" className="num">
            Distance
          </th>
          <th scope="col">Zone</th>
          <th scope="col" className="num">
            Share
          </th>
          <th scope="col" className="num">
            τ/day
          </th>
          <th scope="col" className="num">
            Effective price
          </th>
          <th scope="col" className="num">
            Price gate
          </th>
          <th scope="col" className="num">
            Maturity
          </th>
          <th scope="col" className="num">
            Momentum
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.netuid}>
            <td className="num">{r.rank}</td>
            <td>
              <Link href={routes.subnet(r.netuid)}>
                SN{r.netuid}
                {r.name ? ` · ${r.name}` : ''}
              </Link>
            </td>
            <td className="num">{fmtDistance(r.gateDistance)}</td>
            <td>{ZONE_TEXT[r.zone]}</td>
            <td className="num">{fmtPct(r.share, { decimals: 2 })}</td>
            <td className="num">{fmtTao(r.taoPerDay, { compact: true })}</td>
            <td className="num">{fmtPrice(r.effectivePrice, { unit: true })}</td>
            <td className="num">{fmtMult(r.priceGateMult)}</td>
            <td className="num">{fmtMult(r.maturityDiscount)}</td>
            <td className="num">
              <Delta value={r.momentum} decimals={1} arrow={false} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
