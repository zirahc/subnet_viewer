/**
 * Subnet header: identity (logo or symbol, SN number, name, lifecycle state,
 * owner-supplied links and description), watch star and explorer link, owner
 * and timing facts, and the page's one hero number: the live price in TAO per
 * alpha with its USD value, 1h / 24h / 7d changes, momentum against the slow
 * EMA and the 24h range. Root shows the TAO staked on root instead.
 */
import { useState } from 'react';
import type { ReactNode } from 'react';
import type { SubnetSummary } from '../../../shared/types';
import { ROOT_NETUID } from '../../../shared/types';
import { DASH, fmtBlock, fmtDuration, fmtPct, fmtPrice, fmtTao, fmtUsd, isFiniteNum } from '../../lib/format';
import { EXPLORER_NAME, explorer } from '../../lib/links';
import { usePrefs } from '../../lib/prefs';
import { useStore, useTaoUsd } from '../../lib/store';
import { Address } from '../Address';
import { IconExternal, IconGlobe, IconLink, IconSend, IconUsers } from '../icons';
import { StarToggle, StateBadge } from '../market/bits';
import type { LiveView } from '../market/metrics';
import { shownPrice } from '../market/metrics';
import { Age, Badge, cx, Delta, Flash } from '../ui';
import { epochEta, fmtAge, hasOwner, identityLinks, logoUrl, rangePosition } from './model';
import type { IdentityLink, LinkKind } from './model';
import css from './Subnet.module.css';

const LINK_ICON: Record<LinkKind, ReactNode> = {
  website: <IconGlobe size={14} />,
  github: <IconLink size={14} />,
  discord: <IconUsers size={14} />,
  contact: <IconSend size={14} />,
};

export function SubnetHeader({ summary, view }: { summary: SubnetSummary; view: LiveView }) {
  const s = summary;
  const root = s.netuid === ROOT_NETUID;
  const name = s.name.trim() || (root ? 'Root' : `Subnet ${s.netuid}`);
  const description = s.identity?.description.trim() ?? '';
  const links = identityLinks(s.identity);

  return (
    <header className={css.header}>
      <div className={css.identity}>
        <SubnetLogo summary={s} />
        <div className={css.titles}>
          <div className={css.eyebrow}>
            <span className={css.netuid}>SN{s.netuid}</span>
            <span aria-hidden="true">·</span>
            <span>{root ? 'Root network (stake ledger)' : `Registered ${fmtAge(s.ageDays)} ago`}</span>
          </div>
          <div className={css.nameRow}>
            <h1 className={css.name}>{name}</h1>
            {s.symbol.trim() && <span className={css.symbol}>{s.symbol.trim()}</span>}
            <StateBadge s={s} />
          </div>
          {links.length > 0 && <IdentityLinks links={links} />}
          {description && (
            <p className={css.description} title={description}>
              {description}
            </p>
          )}
        </div>
        <div className={css.headActions}>
          <StarToggle netuid={s.netuid} size="md" />
          <a className="btn btn-secondary btn-sm" href={explorer.subnet(s.netuid)} target="_blank" rel="noopener noreferrer">
            <IconExternal size={14} />
            <span className="btn-label">{EXPLORER_NAME}</span>
          </a>
        </div>
      </div>
      <div className={css.heroRow}>
        {root ? <RootHero summary={s} /> : <PriceHero summary={s} view={view} />}
        <Facts summary={s} />
      </div>
    </header>
  );
}

function SubnetLogo({ summary }: { summary: SubnetSummary }) {
  // The logo's host is chosen by the subnet owner: load it only when the viewer allows it.
  const { subnetLogos } = usePrefs();
  const src = subnetLogos ? logoUrl(summary.identity) : null;
  const [failed, setFailed] = useState<string | null>(null);
  const symbol = summary.symbol.trim() || (summary.netuid === ROOT_NETUID ? 'τ' : 'α');
  if (src !== null && failed !== src) {
    return (
      <img
        className={css.logo}
        src={src}
        alt=""
        width={48}
        height={48}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setFailed(src)}
      />
    );
  }
  return (
    <span className={cx(css.logo, css.logoSymbol)} aria-hidden="true">
      {symbol}
    </span>
  );
}

function IdentityLinks({ links }: { links: readonly IdentityLink[] }) {
  return (
    <ul className={css.links} aria-label="Links from the subnet identity">
      {links.map((l) => (
        <li key={l.kind}>
          {l.href !== null ? (
            <a className={css.link} href={l.href} target="_blank" rel="noopener noreferrer nofollow" title={`${l.label}: ${l.href}`}>
              {LINK_ICON[l.kind]}
              <span className="truncate">{l.text}</span>
            </a>
          ) : (
            <span className={cx(css.link, css.linkPlain)} title={l.label}>
              {LINK_ICON[l.kind]}
              <span className="truncate">{l.text}</span>
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

function PriceHero({ summary: s, view }: { summary: SubnetSummary; view: LiveView }) {
  const taoUsd = useTaoUsd();
  const usd = isFiniteNum(taoUsd) ? view.price * taoUsd : null;
  const symbol = s.symbol.trim() || 'α';
  const w = s.windows['24h'];
  const pos = rangePosition(view.price, w.low, w.high);
  return (
    <div className={css.hero} role="group" aria-label="Price">
      <div className={css.heroLabel}>Price · TAO per {symbol}</div>
      <div className={css.heroLine}>
        <Flash value={shownPrice(view.price)} className={css.heroFlash}>
          <span className="hero-value">{fmtPrice(view.price, { unit: true })}</span>
        </Flash>
        {usd !== null && <span className={css.heroUsd}>{fmtUsd(usd)}</span>}
      </div>
      <div className={css.deltas}>
        <DeltaItem label="1h" value={view.change1h} />
        <DeltaItem label="24h" value={view.change24h} />
        <DeltaItem label="7d" value={view.change7d} />
        <DeltaItem
          label="vs EMA"
          value={view.momentum}
          title={`Spot against the slow EMA price ${fmtPrice(s.emaPrice, { unit: true })}, which sets the emission share`}
        />
      </div>
      {pos !== null && w.low !== null && w.high !== null && (
        <div className={css.range}>
          <span className={css.rangeLabel}>24h</span>
          <span className={css.rangeValue}>{fmtPrice(w.low)}</span>
          <span
            className={css.rangeTrack}
            role="img"
            aria-label={`24h range ${fmtPrice(w.low, { unit: true })} to ${fmtPrice(w.high, { unit: true })}; the price is at ${fmtPct(pos, { decimals: 0 })} of it`}
          >
            <span className={css.rangeMarker} style={{ left: `${pos * 100}%` }} />
          </span>
          <span className={css.rangeValue}>{fmtPrice(w.high)}</span>
        </div>
      )}
    </div>
  );
}

function DeltaItem({ label, value, title }: { label: string; value: number | null; title?: string }) {
  return (
    <span className={css.deltaItem} title={title}>
      <span className={css.deltaLabel}>{label}</span>
      <Delta value={value} />
    </span>
  );
}

function RootHero({ summary: s }: { summary: SubnetSummary }) {
  const taoUsd = useTaoUsd();
  const stake = s.rootStakeTao ?? s.taoIn;
  return (
    <div className={css.hero} role="group" aria-label="Root stake">
      <div className={css.heroLabel}>TAO staked on root</div>
      <div className={css.heroLine}>
        <Flash value={Math.round(stake)} className={css.heroFlash}>
          <span className="hero-value">{fmtTao(stake, { compact: true })}</span>
        </Flash>
        {isFiniteNum(taoUsd) && <span className={css.heroUsd}>{fmtUsd(stake * taoUsd, { compact: true })}</span>}
      </div>
      <div className={css.deltas}>
        <Badge variant="info" title="Root is a 1:1 TAO stake ledger, not a trading pool">
          Price fixed at τ1
        </Badge>
      </div>
    </div>
  );
}

function Facts({ summary: s }: { summary: SubnetSummary }) {
  const best = useStore((st) => st.bestBlock);
  const eta = epochEta(s.nextEpochBlock, best ?? s.updatedBlock);
  return (
    <dl className={css.facts}>
      {hasOwner(s) && (
        <div className={css.fact}>
          <dt>Owner</dt>
          <dd>
            <Address address={s.ownerColdkey} netuid={s.netuid} owner explorer />
          </dd>
        </div>
      )}
      <div className={css.fact}>
        <dt>Next epoch</dt>
        <dd>
          {eta === null ? DASH : eta.blocks === 0 ? 'now' : `in ${fmtDuration(eta.ms)}`}
          {eta !== null && s.nextEpochBlock !== null && <span className={css.factHint}> {fmtBlock(s.nextEpochBlock)} · tempo {s.tempo}</span>}
        </dd>
      </div>
      {/* Root has no pool trades (its stakes are listed under Stakes), so no "last trade" either. */}
      {s.netuid !== ROOT_NETUID && (
        <>
          <div className={css.fact}>
            <dt>Last trade</dt>
            <dd>
              <Age ts={s.lastTradeAt} suffix />
            </dd>
          </div>
          <div className={css.fact}>
            <dt>Swap fee</dt>
            <dd>{fmtPct(s.feePct / 100, { decimals: 3 })}</dd>
          </div>
        </>
      )}
    </dl>
  );
}
