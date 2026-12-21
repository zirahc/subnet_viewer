/**
 * Slippage tab: a buy / sell calculator quoted by the server (chain simulation,
 * offline model as its fallback), the impact curve with the calculator's size
 * marked, and the largest trade that stays within common impact limits.
 */
import { useMemo, useState } from 'react';
import type { SubnetSummary } from '../../../shared/types';
import { api, errorMessage } from '../../lib/api';
import { DASH, fmtAlpha, fmtCompact, fmtPct, fmtPrice, fmtTao, isFiniteNum } from '../../lib/format';
import { useDebouncedValue, useFetch } from '../../lib/hooks';
import { IconAlertTriangle } from '../icons';
import { Badge, Button, Card, Delta, EmptyState, Input, KeyValue, Segmented } from '../ui';
import { ImpactCurveChart } from './ImpactCurveChart';
import css from './Panels.module.css';
import { maxTradeWithin, poolFromSummary, quoteBuy, quoteSell, spotPrice } from './slippage';
import type { Pool, SwapSide } from './slippage';

const QUICK_SIZES = [10, 100, 1000, 10_000];
const IMPACT_LIMITS = [0.5, 1, 2, 5];

function parseAmount(text: string): number | null {
  const v = Number(text);
  return text.trim() !== '' && Number.isFinite(v) && v > 0 ? v : null;
}

export function SlippagePanel({ summary: s }: { summary: SubnetSummary }) {
  const { netuid, taoIn, alphaIn, price, feePct } = s;
  const pool = useMemo(() => poolFromSummary({ netuid, taoIn, alphaIn, price, feePct }), [netuid, taoIn, alphaIn, price, feePct]);
  const symbol = s.symbol.trim() || 'α';
  const [side, setSide] = useState<SwapSide>('buy');
  const [text, setText] = useState('100');
  const amount = parseAmount(useDebouncedValue(text, 350));
  const typed = parseAmount(text);

  if (pool === null) {
    return <EmptyState title="No pool to quote">This subnet has no pool reserves yet, so trades cannot be quoted.</EmptyState>;
  }
  const spot = spotPrice(pool);
  const sizeTao = amount === null ? null : side === 'buy' ? amount : amount * spot;
  const inUnit = side === 'buy' ? 'τ' : symbol;

  return (
    <div className={css.panel}>
      <div className={css.slipGrid}>
        <Card title="Trade calculator" subtitle={`Spot ${fmtPrice(spot, { unit: true })} per ${symbol}`}>
          <div className={css.calc}>
            <Segmented
              ariaLabel="Trade side"
              value={side}
              onChange={setSide}
              options={[
                { value: 'buy', label: `BUY ${symbol}` },
                { value: 'sell', label: `SELL ${symbol}` },
              ]}
            />
            <label className={css.amountField}>
              <span className="field-label">{side === 'buy' ? 'TAO to spend' : `${symbol} to sell`}</span>
              <Input
                type="number"
                min={0}
                step="any"
                inputMode="decimal"
                value={text}
                onChange={(e) => setText(e.target.value)}
                trailing={inUnit}
                invalid={text.trim() !== '' && typed === null}
              />
            </label>
            <div className={css.quick} role="group" aria-label="Quick sizes">
              {QUICK_SIZES.map((v) => (
                <Button key={v} size="sm" variant={typed === v ? 'primary' : 'secondary'} aria-pressed={typed === v} onClick={() => setText(String(v))}>
                  {fmtCompact(v)} {inUnit}
                </Button>
              ))}
            </div>
            {amount !== null ? <QuoteResult netuid={netuid} pool={pool} side={side} amount={amount} symbol={symbol} /> : <p className="t-muted">Enter an amount to quote.</p>}
          </div>
        </Card>
        <Card title="Largest trade within impact" subtitle="Model on the latest reserves" flush>
          <LimitsTable pool={pool} symbol={symbol} />
        </Card>
      </div>
      <Card>
        <ImpactCurveChart pool={pool} sizeTao={sizeTao} impact={s.impact} />
      </Card>
    </div>
  );
}

function QuoteResult({ netuid, pool, side, amount, symbol }: { netuid: number; pool: Pool; side: SwapSide; amount: number; symbol: string }) {
  const quote = useFetch(`quote:${netuid}:${side}:${amount}`, (signal) => api.quote(netuid, { side, amount }, { signal }));
  // The previous server quote stays (dimmed) while the next loads; the offline model fills in
  // before the first one and when the server cannot quote this amount.
  const pending = quote.loading || quote.refreshing;
  const failed = quote.error !== null && !pending;
  const server = quote.data !== undefined && quote.data.side === side && !failed ? quote.data : undefined;
  const q = server ?? (side === 'buy' ? quoteBuy(pool, amount) : quoteSell(pool, amount));
  const source = server?.source ?? 'offline';
  const inFmt = (v: number | null | undefined): string => (side === 'buy' ? fmtTao(v) : fmtAlpha(v, symbol));
  const outFmt = (v: number | null | undefined): string => (side === 'buy' ? fmtAlpha(v, symbol) : fmtTao(v));

  if (q === null) return <p className="t-muted">This amount cannot be quoted.</p>;
  return (
    <div className={css.quoteBox} data-refreshing={pending || undefined} aria-busy={pending || undefined}>
      <div className={css.quoteOut}>
        <span className={css.quoteLabel}>You receive</span>
        <span className={css.quoteValue}>{outFmt(q.amountOut)}</span>
      </div>
      <KeyValue
        items={[
          { key: 'in', label: side === 'buy' ? 'You pay' : 'You sell', value: inFmt(q.amountIn) },
          { key: 'eff', label: 'Effective price', value: fmtPrice(q.effPrice, { unit: true }) },
          {
            key: 'impact',
            label: 'Price impact',
            value: <Delta value={isFiniteNum(q.impactPct) ? q.impactPct / 100 : null} />,
            hint: 'vs spot, fee included',
          },
          { key: 'fee', label: 'Swap fee', value: inFmt(q.fee) },
          { key: 'after', label: 'Spot after', value: fmtPrice(q.priceAfter, { unit: true }) },
          {
            key: 'source',
            label: 'Source',
            value:
              source === 'chain' ? (
                <Badge variant="info" title="Simulated by the chain runtime at the latest block">
                  Chain simulation
                </Badge>
              ) : (
                <Badge variant="neutral" title="Weighted-pool math on the latest snapshot reserves">
                  Offline model
                </Badge>
              ),
          },
        ]}
      />
      {failed && quote.error !== null && (
        <p className={css.quoteNote} role="status">
          <IconAlertTriangle size={12} className={css.feedErrorIcon} />
          Server quote unavailable ({errorMessage(quote.error)}): showing the offline estimate.{' '}
          <Button size="sm" variant="ghost" onClick={quote.reload}>
            Retry
          </Button>
        </p>
      )}
    </div>
  );
}

function LimitsTable({ pool, symbol }: { pool: Pool; symbol: string }) {
  const rows = useMemo(
    () => IMPACT_LIMITS.map((pct) => ({ pct, buy: maxTradeWithin(pool, 'buy', pct), sell: maxTradeWithin(pool, 'sell', pct) })),
    [pool],
  );
  return (
    <div className="tbl-wrap">
      <table className="tbl">
        <caption className="sr-only">Largest buy and sell that keep the price impact within each limit</caption>
        <thead>
          <tr>
            <th scope="col">Impact up to</th>
            <th scope="col" className="num">
              Buy with
            </th>
            <th scope="col" className="num">
              Sell
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.pct}>
              <td>{fmtPct(r.pct / 100, { decimals: 1 })}</td>
              <td className="num">{r.buy ? fmtTao(r.buy.amountIn, { compact: true }) : DASH}</td>
              <td className="num">
                {r.sell ? (
                  <>
                    {fmtAlpha(r.sell.amountIn, symbol, { compact: true })}
                    <span className={css.cellHint}> → {fmtTao(r.sell.amountOut, { compact: true })}</span>
                  </>
                ) : (
                  DASH
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
