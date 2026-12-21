import { BLOCK_TIME_MS, ROOT_NETUID, type TxKind, type TxSide } from '../../shared/types.js';
import type { ChainNotice } from '../chain/parseBlock.js';
import type { GateCrossing, LiquidityHit, PriceMoveHit, SubnetChange, TxGroup, TxMatch } from './alertRules.js';

/**
 * Alert titles and bodies (plain text; the notifier escapes per channel).
 * Titles are short: "SN64 Chutes: OWNER SOLD 1,234 α (64.5 τ)". Bodies add price,
 * impact, the parties (short addresses) and the block. Bodies are stored and shown
 * in the app as they are: no URLs and nothing that goes stale (such as a block not
 * being finalized yet); explorer links are added to pushes when they are sent.
 * Negative numbers use the minus sign (U+2212).
 */

export interface AlertText {
  title: string;
  body: string;
}

const EXPLORER = 'https://taostats.io';

/** Adaptive precision: 12,345 / 123.4 / 12.34 / 0.1234 / 0.00123. */
export function fmtAmount(v: number): string {
  const abs = Math.abs(v);
  if (abs !== 0 && abs < 0.01) return v.toPrecision(3);
  const digits = abs >= 1_000 ? 0 : abs >= 100 ? 1 : abs >= 1 ? 2 : 4;
  return v.toLocaleString('en-US', { maximumFractionDigits: digits });
}

/** Prices with four significant digits (0.05234, 1.235). */
export function fmtPrice(p: number): string {
  return p.toLocaleString('en-US', { maximumSignificantDigits: 4 });
}

/** Minus sign (U+2212) for negative values in alert text. */
export const MINUS = '\u2212';

/** Fraction as a signed percent: 0.0623 -> "+6.2%", -0.1 -> "−10.0%". */
export function fmtChange(fraction: number, digits = 1): string {
  const pct = fraction * 100;
  return `${pct >= 0 ? '+' : MINUS}${Math.abs(pct).toFixed(digits)}%`;
}

export function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

export function subnetLabel(netuid: number, name: string): string {
  if (netuid === ROOT_NETUID) return 'Root';
  return name.trim() ? `SN${netuid} ${name.trim()}` : `SN${netuid}`;
}

export function explorerTxUrl(block: number, extIndex: number | null): string {
  return extIndex !== null ? `${EXPLORER}/extrinsic/${block}-${String(extIndex).padStart(4, '0')}` : `${EXPLORER}/block/${block}/extrinsics`;
}

const fmtBlock = (n: number): string => `#${n.toLocaleString('en-US')}`;

function fmtDuration(ms: number): string {
  const h = ms / 3_600_000;
  return h >= 48 ? `${(h / 24).toFixed(1)} days` : h >= 1 ? `${h.toFixed(1)} h` : `${Math.max(1, Math.round(ms / 60_000))} min`;
}

/** [past-tense verb, noun] for a row of `kind` on its `side`. */
function verbs(kind: TxKind, side: TxSide): [string, string] {
  const split = (base: string, past: string): [string, string] =>
    side === 'sell' ? [`${past} OUT`, `${base} OUT`] : side === 'buy' ? [`${past} IN`, `${base} IN`] : [past, base];
  switch (kind) {
    case 'buy':
      return ['BOUGHT', 'BUY'];
    case 'sell':
      return ['SOLD', 'SELL'];
    case 'root_stake':
      return ['STAKED', 'STAKE'];
    case 'root_unstake':
      return ['UNSTAKED', 'UNSTAKE'];
    case 'fee_sell':
      return ['SOLD FOR FEES', 'FEE SELL'];
    case 'move':
      return split('MOVE', 'MOVED');
    case 'swap':
      return split('SWAP', 'SWAPPED');
    case 'transfer':
      return split('TRANSFER', 'TRANSFERRED');
    case 'basket_swap':
      return split('BASKET', 'BASKET SWAPPED');
    case 'buy_burn':
      return ['BOUGHT & BURNED', 'BUY & BURN'];
    case 'burn':
      return ['BURNED', 'BURN'];
    case 'recycle':
      return ['RECYCLED', 'RECYCLE'];
    case 'gamma_mint':
      return ['MINTED GAMMA', 'GAMMA MINT'];
    case 'short_open':
      return ['OPENED SHORT', 'SHORT OPEN'];
    case 'short_close':
      return ['CLOSED SHORT', 'SHORT CLOSE'];
    case 'long_open':
      return ['OPENED LONG', 'LONG OPEN'];
    case 'long_close':
      return ['CLOSED LONG', 'LONG CLOSE'];
    case 'limit_order':
      return ['PLACED LIMIT ORDER', 'LIMIT ORDER'];
    case 'tao_transfer':
      return ['SENT', 'TRANSFER'];
    default: {
      const unknown: never = kind;
      return [String(unknown).toUpperCase(), String(unknown).toUpperCase()];
    }
  }
}

/** "1,234 α (64.5 τ)" for sells, "64.5 τ (1,234 α)" for buys, TAO only for root and plain transfers. */
function tradeAmount(g: TxGroup): string {
  const tao = `${fmtAmount(g.tao)} τ`;
  if (g.alpha === null || g.netuid === null || g.netuid === ROOT_NETUID) return tao;
  const alpha = `${fmtAmount(g.alpha)} α`;
  if (g.side === 'buy') return `${tao} (${alpha})`;
  if (g.side === 'sell') return `${alpha} (${tao})`;
  return g.tao > 0 ? `${alpha} (≈${tao})` : alpha;
}

export interface TxTextContext {
  subnetName(netuid: number): string;
  /** Tracked-wallet label of an address (null when untracked or unlabeled). */
  label(address: string): string | null;
  /** Estimated signed price impact of the trade on the current pool, percent. */
  impactPct: number | null;
}

function party(address: string, ctx: TxTextContext): string {
  const label = ctx.label(address);
  return label ? `${shortAddress(address)} (${label})` : shortAddress(address);
}

export function txAlertText(g: TxGroup, m: TxMatch, ctx: TxTextContext): AlertText {
  const [past, noun] = m.incoming ? ['RECEIVED', 'TRANSFER IN'] : verbs(g.kind, g.side);
  let action: string;
  if (m.kind === 'owner') action = `OWNER ${past}`;
  else if (m.kind === 'wallet') action = `${m.wallet?.label || (m.address ? shortAddress(m.address) : 'Wallet')} ${past}`;
  else action = `${m.whale ? 'WHALE' : 'LARGE'} ${noun}`;
  const head = `${action} ${tradeAmount(g)}`;
  const title = g.netuid === null ? head : `${subnetLabel(g.netuid, ctx.subnetName(g.netuid))}: ${head}`;

  const first = g.rows[0];
  const lines: string[] = [];
  const market: string[] = [];
  if (g.price !== null) market.push(`${g.rows.length > 1 ? 'Avg price' : 'Price'} ${fmtPrice(g.price)} τ/α`);
  if (ctx.impactPct !== null && Number.isFinite(ctx.impactPct)) market.push(`impact ≈${ctx.impactPct >= 0 ? '+' : MINUS}${Math.abs(ctx.impactPct).toFixed(2)}%`);
  if (g.poolPct !== null) market.push(`${(g.poolPct * 100).toFixed(2)}% of pool`);
  if (market.length > 0) lines.push(market.join(' · '));

  if (g.coldkey !== null) {
    let who = `Coldkey ${party(g.coldkey, ctx)}`;
    if (g.destColdkey !== null && g.destColdkey !== g.coldkey) who += ` → ${party(g.destColdkey, ctx)}`;
    lines.push(who);
  }
  if (first.originNetuid !== null && first.destNetuid !== null && first.originNetuid !== first.destNetuid) {
    lines.push(`Route SN${first.originNetuid} → SN${first.destNetuid}`);
  }
  const meta = [`Block ${fmtBlock(g.block)}`];
  if (g.rows.length > 1) meta.push(`${g.rows.length} trades`);
  if (first.via) meta.push(`via ${first.via}`);
  if (first.shielded) meta.push('MEV-shielded');
  lines.push(meta.join(' · '));
  return { title, body: lines.join('\n') };
}

/** Explorer page of a group's (first) extrinsic, for pushed notifications. */
export function txExplorerLink(g: TxGroup): { label: string; url: string } {
  const first = g.rows[0];
  return { label: first.extIndex !== null ? 'Transaction on Taostats' : 'Block on Taostats', url: explorerTxUrl(first.block, first.extIndex) };
}

export function priceMoveText(hit: PriceMoveHit, name: string): AlertText {
  const before = hit.price / (1 + hit.change);
  const lines = [`${fmtPrice(before)} → ${fmtPrice(hit.price)} τ/α over ${hit.window}`];
  if (hit.low !== null && hit.high !== null) lines.push(`${hit.window} range ${fmtPrice(hit.low)} – ${fmtPrice(hit.high)} τ/α`);
  return {
    title: `${subnetLabel(hit.netuid, name)}: PRICE ${hit.change >= 0 ? 'UP' : 'DOWN'} ${fmtChange(hit.change).slice(1)} IN ${hit.window.toUpperCase()}`,
    body: lines.join('\n'),
  };
}

export function liquidityText(hit: LiquidityHit, name: string): AlertText {
  return {
    title: `${subnetLabel(hit.netuid, name)}: LIQUIDITY ${fmtChange(-hit.drop)} IN 1H`,
    body: `Pool TAO ${fmtAmount(hit.fromTao)} τ → ${fmtAmount(hit.toTao)} τ (${MINUS}${fmtAmount(hit.fromTao - hit.toTao)} τ) within an hour.\nSlippage on this subnet is higher now.`,
  };
}

export function gateText(c: GateCrossing, name: string): AlertText {
  const label = subnetLabel(c.netuid, name);
  return c.side === 'below'
    ? {
        title: `${label}: FELL BELOW EMISSION GATE`,
        body: `Gate distance ${c.distance.toFixed(3)}. Below 1 the price gate suppresses this subnet's emission.`,
      }
    : {
        title: `${label}: BACK ABOVE EMISSION GATE`,
        body: `Gate distance ${c.distance.toFixed(3)}. The price gate no longer suppresses this subnet's emission.`,
      };
}

export function priceLevelText(level: { netuid: number; direction: 'above' | 'below'; price: number; once: boolean }, price: number, name: string): AlertText {
  const dir = level.direction === 'above' ? 'ABOVE' : 'BELOW';
  return {
    title: `${subnetLabel(level.netuid, name)}: PRICE ${dir} ${fmtPrice(level.price)} τ`,
    body: `Spot ${fmtPrice(price)} τ/α crossed ${level.direction} your level of ${fmtPrice(level.price)} τ/α.\n${
      level.once ? 'One-time level: it is now disabled.' : 'It re-arms after the price moves back past the level by 1%.'
    }`,
  };
}

export function subnetChangeText(c: SubnetChange): AlertText {
  switch (c.type) {
    case 'added':
      return {
        title: `SN${c.netuid} REGISTERED: ${c.name.trim() || 'unnamed subnet'}`,
        body: `Owner ${shortAddress(c.owner)} · registered at block ${fmtBlock(c.registeredAt)}${c.replaced !== null ? `\nReplaces ${c.replaced.trim() || 'the previous subnet'} on this netuid.` : ''}`,
      };
    case 'removed':
      return { title: `${subnetLabel(c.netuid, c.name)}: SUBNET REMOVED`, body: `SN${c.netuid} is no longer in the subnet list.` };
    case 'owner':
      return { title: `${subnetLabel(c.netuid, c.name)}: OWNER CHANGED`, body: `Owner coldkey ${shortAddress(c.from)} → ${shortAddress(c.to)}` };
  }
}

const str = (v: string | number | null | undefined): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const numOrNull = (v: string | number | null | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Text for the notices the alert engine reports (dissolutions, queued registrations); null for others. */
export function noticeText(n: ChainNotice, name: string): AlertText | null {
  if (n.kind === 'dissolve_scheduled' && n.netuid !== null) {
    const at = numOrNull(n.data.executionBlock);
    const by = str(n.data.account);
    const lines = [at !== null ? `Executes at block ${fmtBlock(at)}${at > n.block ? ` (in about ${fmtDuration((at - n.block) * BLOCK_TIME_MS)})` : ''}.` : 'Execution block unknown.'];
    if (by) lines.push(`Scheduled by ${shortAddress(by)}`);
    return { title: `${subnetLabel(n.netuid, name)}: DISSOLUTION SCHEDULED`, body: lines.join('\n') };
  }
  if (n.kind === 'registration_queued') {
    const subnetName = str(n.data.name);
    const lock = numOrNull(n.data.lockTao);
    const at = numOrNull(n.data.registrationBlock);
    const coldkey = str(n.data.coldkey);
    const facts = [lock !== null ? `Lock ${fmtAmount(lock)} τ` : null, at !== null ? `registers at block ${fmtBlock(at)}` : null].filter((x): x is string => x !== null);
    const lines = facts.length > 0 ? [facts.join(' · ')] : [];
    if (coldkey) lines.push(`Coldkey ${shortAddress(coldkey)}`);
    return { title: `NEW SUBNET QUEUED${subnetName ? `: ${subnetName}` : ''}`, body: lines.join('\n') || `Queued at block ${fmtBlock(n.block)}.` };
  }
  return null;
}
