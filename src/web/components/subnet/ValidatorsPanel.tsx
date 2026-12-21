/**
 * Validators tab: neuron counts and the top validators by stake weight with
 * their share of the listed stake, take and dividends.
 */
import type { SubnetDetail, SubnetSummary } from '../../../shared/types';
import { fmtAlpha, fmtNum, fmtPct, shortAddr } from '../../lib/format';
import { Address, CopyButton } from '../Address';
import { IconUsers } from '../icons';
import { Card, EmptyState, StatTile } from '../ui';
import { rankValidators } from './model';
import css from './Panels.module.css';
import { DetailState } from './DetailState';

export function ValidatorsPanel({ summary, detail, detailError, retry }: { summary: SubnetSummary; detail: SubnetDetail | undefined; detailError: Error | null; retry: () => void }) {
  if (detail === undefined) return <DetailState error={detailError} retry={retry} what="validators" />;
  const symbol = summary.symbol.trim() || 'α';
  const rows = rankValidators(detail.validators);
  const n = detail.neurons;
  return (
    <div className={css.panel}>
      {n !== null && (
        <div className={css.tiles}>
          <StatTile label="Neurons" value={fmtNum(n.total)} hint={n.maxUids !== null ? `of ${fmtNum(n.maxUids)} slots` : undefined} />
          <StatTile label="Validators" value={fmtNum(n.validators)} />
          <StatTile label="Miners" value={fmtNum(n.miners)} />
        </div>
      )}
      <Card flush title="Top validators by stake" subtitle="Stake weight as reported by the metagraph (alpha plus TAO-weighted root stake)">
        {rows.length === 0 ? (
          <EmptyState compact icon={<IconUsers size={24} />} title="No validators reported" />
        ) : (
          <div className="tbl-wrap">
            <table className="tbl" aria-label={`Validators on SN${summary.netuid}`}>
              <thead>
                <tr>
                  <th scope="col" className="num">
                    #
                  </th>
                  <th scope="col" className="num">
                    UID
                  </th>
                  <th scope="col">Validator (hotkey)</th>
                  <th scope="col">Coldkey</th>
                  <th scope="col" className="num">
                    Stake weight
                  </th>
                  <th scope="col">Share of listed</th>
                  <th scope="col" className="num">
                    Take
                  </th>
                  <th scope="col" className="num">
                    Dividends
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((v) => (
                  <tr key={v.hotkey}>
                    <td className="num t-muted">{v.rank}</td>
                    <td className="num">{v.uid}</td>
                    <td>
                      <span className={css.hotkey} title={v.hotkey}>
                        {v.name?.trim() ? <span className="truncate">{v.name.trim()}</span> : <span className="mono">{shortAddr(v.hotkey, 6, 6)}</span>}
                        <CopyButton value={v.hotkey} label="Copy hotkey" />
                      </span>
                    </td>
                    <td>
                      <Address address={v.coldkey} netuid={summary.netuid} compact />
                    </td>
                    <td className="num">{fmtAlpha(v.stakeAlpha, symbol, { compact: true })}</td>
                    <td>
                      <span className={css.shareCell}>
                        <span className={css.shareTrack} aria-hidden="true">
                          <span className={css.shareFill} style={{ width: `${Math.max(1, v.share * 100)}%` }} />
                        </span>
                        <span className={css.shareText}>{fmtPct(v.share, { decimals: 1 })}</span>
                      </span>
                    </td>
                    <td className="num">{fmtPct(v.take, { decimals: 1 })}</td>
                    <td className="num">{fmtPct(v.dividends, { decimals: 2 })}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
