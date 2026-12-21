/** Where the data comes from and how every derived number is computed, with the live network values it uses. */
import type { ReactNode } from 'react';
import { BLOCKS_PER_DAY } from '../../../shared/types';
import { fmtBlock, fmtNum, fmtTao, fmtUsd } from '../../lib/format';
import { SECOND_EXPLORER_NAME } from '../../lib/links';
import { useStore } from '../../lib/store';
import { Card } from '../ui';
import css from './Settings.module.css';

function Formula({ name, formula, children }: { name: string; formula?: string; children: ReactNode }) {
  return (
    <div className={css.formula}>
      <dt>{name}</dt>
      <dd>
        {formula && <code>{formula}</code>}
        <span>{children}</span>
      </dd>
    </div>
  );
}

export function AboutCard() {
  const network = useStore((s) => s.network);
  const whaleTao = useStore((s) => s.config?.alerts.whaleTao ?? null);
  const usd = network?.taoUsd ?? null;
  const usdSource = network?.taoUsdSource === 'chain' ? 'the on-chain oracle' : network?.taoUsdSource === 'coingecko' ? 'CoinGecko' : null;

  return (
    <Card title="About the data" subtitle="Where the numbers come from and how they are computed.">
      <div className={css.about}>
        <div className={css.aboutText}>
          <h3 className={css.aboutTitle}>Sources</h3>
          <p>
            This server reads everything from the Bittensor chain (Subtensor): pool prices and reserves at every block, the transactions of every block,
            and wallet balances when you open them. Apart from a TAO/USD fallback, no third-party API is used.
          </p>
          <p>
            New transactions appear from the newest block first, marked pending, and are confirmed once their block is finalized. Alerts are evaluated on
            the server, so they keep running while no browser is open.
          </p>
          <p>
            TAO/USD comes from the price oracle on chain, which updates every 25 blocks; CoinGecko is used only when the chain has no price.
            {usd !== null && usdSource && (
              <>
                {' '}
                Now: {fmtUsd(usd)} from {usdSource}.
              </>
            )}
          </p>
          <p>
            Explorer links open taostats and {SECOND_EXPLORER_NAME}. Their market caps can differ from the ones here: taostats subtracts burned alpha, and{' '}
            {SECOND_EXPLORER_NAME} also subtracts protocol-owned alpha.
          </p>
        </div>
        <div className={css.aboutText}>
          <h3 className={css.aboutTitle}>Formulas</h3>
          <dl className={css.formulas}>
            <Formula name="Price">Spot price of the subnet pool in TAO per alpha, from the chain&apos;s swap runtime API.</Formula>
            <Formula name="Market cap" formula="price × (α in pool + α outstanding)">
              The btcli convention.
            </Formula>
            <Formula name="Circulating market cap" formula="price × (α outstanding − protocol α − burned α)">
              The value that holders own.
            </Formula>
            <Formula name="FDV" formula="price × 21,000,000">
              Alpha has the same 21M supply cap as TAO.
            </Formula>
            <Formula name="Pool TVL" formula="τ in pool + α in pool × price">
              Liquidity on both sides of the pool.
            </Formula>
            <Formula name="Exit liquidity" formula="τ in pool × α outstanding ÷ (α in pool + α outstanding)">
              The most TAO that selling all outstanding alpha could return, before fees.
            </Formula>
            <Formula name="Emission share">
              Each subnet&apos;s slow moving-average price, discounted for recent buys that have not matured yet, then passed through a price gate that
              sharply cuts subnets outside the top {network?.barRank ?? 48} (Hill exponent 3), and normalized to 100%. TAO per day is what the
              subnet receives per block (pool injection plus protocol buys) × {fmtNum(BLOCKS_PER_DAY)} blocks: about its share of the{' '}
              {network ? fmtTao(network.dailyEmission, { decimals: 0 }) : 'TAO'} the network emits per day.
            </Formula>
            <Formula name="Root (SN0)">Stake and unstake at a fixed 1:1 price, so it has no market cap.</Formula>
            <Formula name="Whale">
              A successful pool buy or sell of at least {whaleTao === null ? 'the whale size' : fmtTao(whaleTao)} (set under Alerts → Rules) or of
              1% of the pool. TAO transfers, root stakes and other rows without a pool swap never count. Owner trades are trades by the subnet
              owner&apos;s coldkey.
            </Formula>
          </dl>
          {network && <p className="t-small">Network values as of block {fmtBlock(network.block)}.</p>}
        </div>
      </div>
    </Card>
  );
}
