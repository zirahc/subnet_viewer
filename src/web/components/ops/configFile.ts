/**
 * Config backup files: the exported JSON (an AppConfig) and a shape check of
 * an imported one before it is sent. The server validates every field on
 * PUT /api/config; this only catches files that are not a config at all. Pure.
 */
import type { AppConfig } from '../../../shared/types';

export const MAX_CONFIG_FILE_BYTES = 256 * 1024;

export interface ConfigSummary {
  watchlist: number;
  wallets: number;
  priceLevels: number;
  updatedAt: number | null;
}

export type ConfigFileResult = { ok: true; config: AppConfig; summary: ConfigSummary } | { ok: false; error: string };

const ALERT_SECTIONS = ['largeTx', 'owner', 'wallets', 'priceMove', 'liquidity', 'emissionGate', 'network'] as const;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function configJson(config: AppConfig): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

export function parseConfigFile(text: string): ConfigFileResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: 'This file is not valid JSON.' };
  }
  if (isObject(data) && isObject(data.config)) data = data.config;
  if (!isObject(data)) return { ok: false, error: 'This file does not contain a configuration object.' };
  if (data.version !== 1) return { ok: false, error: 'Unsupported configuration version (expected version 1).' };
  if (!Array.isArray(data.watchlist)) return { ok: false, error: 'The configuration has no watchlist list.' };
  if (!Array.isArray(data.wallets)) return { ok: false, error: 'The configuration has no wallets list.' };
  const alerts = data.alerts;
  if (!isObject(alerts)) return { ok: false, error: 'The configuration has no alert settings.' };
  const missing = ALERT_SECTIONS.filter((k) => !isObject(alerts[k]));
  if (missing.length > 0) return { ok: false, error: `Alert settings are incomplete (missing ${missing.join(', ')}).` };
  if (typeof alerts.whaleTao !== 'number') return { ok: false, error: 'Alert settings are incomplete (missing whaleTao).' };
  if (!Array.isArray(alerts.priceLevels)) return { ok: false, error: 'Alert settings are incomplete (missing priceLevels).' };
  const config = data as unknown as AppConfig;
  return {
    ok: true,
    config,
    summary: {
      watchlist: data.watchlist.length,
      wallets: data.wallets.length,
      priceLevels: alerts.priceLevels.length,
      updatedAt: typeof data.updatedAt === 'number' && Number.isFinite(data.updatedAt) ? data.updatedAt : null,
    },
  };
}
