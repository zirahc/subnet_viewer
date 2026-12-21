/**
 * Holders tab: who holds the subnet's alpha (TAO stake on root), per coldkey over
 * every hotkey it stakes to, from the server's holder scan (every 30 minutes):
 * key figures, then the largest holders with their stake, value at the live price
 * and share of all stake. Rows grow 100 at a time up to the 1,000 the server keeps.
 */
import { useState } from 'react';
import type { HoldersPayload, SubnetSummary } from '../../../shared/types';
import { ROOT_NETUID } from '../../../shared/types';
import { api } from '../../lib/api';
import { fmtAlpha, fmtNum, fmtPct, fmtTao } from '../../lib/format';
import { useFetch, useMoney } from '../../lib/hooks';
import { useLivePrice } from '../../lib/store';
import { Address } from '../Address';
import { IconSearch, IconUsers } from '../icons';
import { Age, Badge, Button, Card, EmptyState, Input, StatTile } from '../ui';
import { DetailState } from './DetailState';
import { filterHolders, HOLDERS_PAGE, holderFigures, nextHolderLimit, rankHolders } from './holders';
import css from './Panels.module.css';

/** Refetch while the first scan has not finished, then as often as it changes. */
const WAIT_MS = 20_000;
const REFRESH_MS = 5 * 60_000;

export function HoldersPanel({ summary }: { summary: SubnetSummary }) {
  const netuid = summary.netuid;
  const [limit, setLimit] = useState(HOLDERS_PAGE);
  const [query, setQuery] = useState('');
  const [waiting, setWaiting] = useState(false);
  const res = useFetch(`holders:${netuid}:${limit}`, (signal) => api.holders(netuid, { limit }, { signal }), {
    refreshMs: waiting ? WAIT_MS : REFRESH_MS,
  });
  const p = res.data;
  const pending = p !== undefined && p.scannedAt === null;
  if (pending !== waiting) setWaiting(pending);

  if (p === undefined) return <DetailState error={res.error} retry={res.reload} what="holders" />;
  if (p.scannedAt === null) {
    return (
      <EmptyState icon={<IconUsers size={24} />} title="Counting holders…">
        The server reads every stake on the network a minute after it starts, then every {p.scanEveryMinutes} minutes. This
        list appears when the first count is done (about a minute).
      </EmptyState>
    );
  }
  return <HoldersView summary={summary} p={p} limit={limit} setLimit={setLimit} query={query} setQuery={setQuery} loading={res.refreshing} />;
}

function HoldersView({
  summary,
  p,
  limit,
  setLimit,
  query,
  setQuery,
  loading,
}: {
  summary: SubnetSummary;
  p: HoldersPayload;
  limit: number;
  setLimit: (n: number) => void;
  query: string;
  setQuery: (q: string) => void;
  loading: boolean;
}) {
  const root = summary.netuid === ROOT_NETUID;
  const symbol = summary.symbol.trim() || 'α';
  const live = useLivePrice(summary.netuid);
  const price = root ? 1 : (live ?? summary.price);
  const money = useMoney();
  const figures = holderFigures(p, summary.ownerColdkey);
  const rows = filterHolders(rankHolders(p.holders), query);
  const more = nextHolderLimit(p, limit);
  const amount = (v: number): string => (root ? fmtTao(v, { compact: true }) : fmtAlpha(v, symbol, { compact: true }));
  const noun = root ? 'stakers' : 'holders';

  return (
    <div className={css.panel}>
      <div className={css.tiles}>
        <StatTile label={root ? 'Stakers' : 'Holders'} value={fmtNum(p.holderCount)} hint={`${amount(p.totalAlpha)} staked`} />
        <StatTile label="Top 10 hold" value={fmtPct(figures.top10, { decimals: 1 })} hint="of all stake" />
        {!root && (
          <StatTile
            label="Owner holds"
            value={figures.owner === null ? '—' : fmtPct(figures.owner, { decimals: 1 })}
            hint={figures.owner === null ? `not among the largest ${fmtNum(p.holders.length)}` : 'owner coldkey'}
          />
        )}
        <StatTile label="Largest holder" value={fmtPct(figures.largest, { decimals: 1 })} hint="excluding protocol accounts" />
      </div>
      <Card
        flush
        refreshing={loading}
        title={root ? 'Largest root stakers' : 'Largest holders'}
        subtitle={
          <>
            Stake per coldkey, summed over every hotkey it stakes to. Counted every {p.scanEveryMinutes} minutes; last count{' '}
            <Age ts={p.scannedAt} suffix />.
          </>
        }
        actions={
          <Input
            inputSize="sm"
            type="search"
            className={css.holderSearch}
            leading={<IconSearch size={14} />}
            placeholder="Address or name"
            aria-label={`Search the listed ${noun}`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        }
      >
        {rows.length === 0 ? (
          <EmptyState compact icon={<IconUsers size={24} />} title={query.trim() ? `No listed ${noun} match “${query.trim()}”` : `No ${noun}`} />
        ) : (
          <div className="tbl-wrap">
            <table className="tbl" aria-label={`${root ? 'Root stakers' : 'Holders'} of SN${summary.netuid}`}>
              <thead>
                <tr>
                  <th scope="col" className="num">
                    #
                  </th>
                  <th scope="col">Holder (coldkey)</th>
                  <th scope="col" className="num">
                    Stake
                  </th>
                  <th scope="col" className="num">
                    Value
                  </th>
                  <th scope="col">Share</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((h) => (
                  <tr key={h.coldkey}>
                    <td className="num t-muted">{h.rank}</td>
                    <td>
                      <span className={css.holder}>
                        <Address address={h.coldkey} label={h.name} netuid={summary.netuid} compact />
                        {h.protocol && (
                          <Badge variant="neutral" title="A protocol account, not a person's wallet">
                            {h.protocol}
                          </Badge>
                        )}
                      </span>
                    </td>
                    <td className="num">{amount(h.alpha)}</td>
                    <td className="num">{money(h.alpha * price, { compact: true })}</td>
                    <td>
                      <span className={css.shareCell}>
                        <span className={css.shareTrack} aria-hidden="true">
                          <span className={css.shareFill} style={{ width: `${Math.max(1, h.share * 100)}%` }} />
                        </span>
                        <span className={css.shareText}>{fmtPct(h.share, { decimals: h.share < 0.001 ? 3 : 2 })}</span>
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className={css.holderFoot}>
          <span className="t-muted t-small">
            {fmtNum(p.holders.length)} of {fmtNum(p.holderCount)} {noun} listed
            {p.holderCount > p.maxListed && ` (the server keeps the largest ${fmtNum(p.maxListed)})`}
            {query.trim() && ` · ${fmtNum(rows.length)} match`}
          </span>
          {more !== null && (
            <Button size="sm" loading={loading} onClick={() => setLimit(more)}>
              Show {fmtNum(Math.min(HOLDERS_PAGE, Math.min(p.holderCount, p.maxListed) - p.holders.length))} more
            </Button>
          )}
        </div>
      </Card>
    </div>
  );
}
