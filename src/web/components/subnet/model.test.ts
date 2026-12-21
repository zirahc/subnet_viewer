import { describe, expect, it } from 'vitest';
import type { SubnetIdentity } from '../../../shared/types';
import {
  discordUrl,
  emissionParts,
  epochEta,
  fmtAge,
  githubUrl,
  hasOwner,
  identityLinks,
  logoUrl,
  rangePosition,
  rankValidators,
  ratio,
  safeUrl,
  supplyParts,
  ZERO_ACCOUNT,
} from './model';

const identity = (patch: Partial<SubnetIdentity>): SubnetIdentity => ({
  subnetName: '',
  githubRepo: '',
  subnetContact: '',
  subnetUrl: '',
  discord: '',
  description: '',
  logoUrl: '',
  additional: '',
  ...patch,
});

describe('safeUrl', () => {
  it('accepts http(s) URLs and bare domains', () => {
    expect(safeUrl('https://chutes.ai')).toBe('https://chutes.ai/');
    expect(safeUrl('chutes.ai/docs')).toBe('https://chutes.ai/docs');
    expect(safeUrl('http://example.org:8080/x?y=1')).toBe('http://example.org:8080/x?y=1');
  });

  it('rejects other schemes, emails, spaces and junk', () => {
    expect(safeUrl('javascript:alert(1)')).toBeNull();
    expect(safeUrl('data:text/html,hi')).toBeNull();
    expect(safeUrl('me@example.com')).toBeNull();
    expect(safeUrl('not a url')).toBeNull();
    expect(safeUrl('localhost')).toBeNull();
    expect(safeUrl('')).toBeNull();
    expect(safeUrl(`https://x.io/${'a'.repeat(400)}`)).toBeNull();
  });
});

describe('githubUrl / discordUrl / logoUrl', () => {
  it('expands owner/repo paths', () => {
    expect(githubUrl('opentensor/bittensor')).toBe('https://github.com/opentensor/bittensor');
    expect(githubUrl('opentensor/')).toBe('https://github.com/opentensor');
    expect(githubUrl('github.com/rayonlabs/chutes')).toBe('https://github.com/rayonlabs/chutes');
    expect(githubUrl('javascript:alert(1)')).toBeNull();
  });

  it('links only Discord hosts', () => {
    expect(discordUrl('discord.gg/abc')).toBe('https://discord.gg/abc');
    expect(discordUrl('https://www.discord.com/invite/abc')).toBe('https://www.discord.com/invite/abc');
    expect(discordUrl('someone#1234')).toBeNull();
    expect(discordUrl('https://evil.example/discord.gg')).toBeNull();
  });

  it('serves logos over https only', () => {
    expect(logoUrl(identity({ logoUrl: 'https://cdn.x.io/logo.png' }))).toBe('https://cdn.x.io/logo.png');
    expect(logoUrl(identity({ logoUrl: 'http://cdn.x.io/logo.png' }))).toBeNull();
    expect(logoUrl(null)).toBeNull();
  });
});

describe('identityLinks', () => {
  it('builds labelled links and keeps unlinkable text', () => {
    const links = identityLinks(
      identity({ subnetUrl: 'www.chutes.ai', githubRepo: 'https://github.com/rayonlabs/chutes', discord: 'chutes#0001', subnetContact: 'team@chutes.ai' }),
    );
    expect(links).toEqual([
      { kind: 'website', label: 'Website', text: 'chutes.ai', href: 'https://www.chutes.ai/' },
      { kind: 'github', label: 'GitHub', text: 'rayonlabs/chutes', href: 'https://github.com/rayonlabs/chutes' },
      { kind: 'discord', label: 'Discord', text: 'chutes#0001', href: null },
      { kind: 'contact', label: 'Contact', text: 'team@chutes.ai', href: 'mailto:team@chutes.ai' },
    ]);
    expect(identityLinks(null)).toEqual([]);
    expect(identityLinks(identity({}))).toEqual([]);
  });
});

describe('composition', () => {
  it('splits supply into parts that sum to alphaIn + alphaOut', () => {
    const parts = supplyParts({ alphaIn: 400, alphaCirculating: 500, protocolAlpha: 60, alphaBurned: 40 });
    expect(parts.map((p) => p.share)).toEqual([0.4, 0.5, 0.06, 0.04]);
    expect(parts.map((p) => p.slot)).toEqual([1, 2, 3, 'other']);
  });

  it('keeps emission slots fixed when a part is zero', () => {
    const parts = emissionParts({ owner: 0.18, validator: 0.41, miner: 0.41, burn: 0, recycle: 0 });
    expect(parts.map((p) => [p.key, p.slot])).toEqual([
      ['validator', 1],
      ['owner', 2],
      ['miner', 3],
      ['burn', 4],
      ['recycle', 5],
    ]);
    expect(parts[1].share).toBeCloseTo(0.18, 10);
    expect(parts[3].share).toBe(0);
  });

  it('treats negative or missing values as zero', () => {
    const parts = supplyParts({ alphaIn: -1, alphaCirculating: Number.NaN, protocolAlpha: 0, alphaBurned: 0 });
    expect(parts.every((p) => p.share === 0)).toBe(true);
  });
});

describe('ratios, ranges and time', () => {
  it('ratio and rangePosition guard bad input', () => {
    expect(ratio(1, 4)).toBe(0.25);
    expect(ratio(1, 0)).toBeNull();
    expect(ratio(null, 4)).toBeNull();
    expect(rangePosition(5, 0, 10)).toBe(0.5);
    expect(rangePosition(15, 0, 10)).toBe(1);
    expect(rangePosition(5, 10, 10)).toBeNull();
  });

  it('epochEta counts blocks of 12 s', () => {
    expect(epochEta(1_000_050, 1_000_000)).toEqual({ blocks: 50, ms: 600_000 });
    expect(epochEta(10, 20)).toEqual({ blocks: 0, ms: 0 });
    expect(epochEta(null, 20)).toBeNull();
  });

  it('fmtAge picks a readable unit', () => {
    expect(fmtAge(0.2)).toBe('<1 day');
    expect(fmtAge(1.5)).toBe('1 day');
    expect(fmtAge(45.9)).toBe('45 days');
    expect(fmtAge(250)).toBe('8 months');
    expect(fmtAge(840)).toBe('2.3 years');
    expect(fmtAge(null)).toBe('—');
  });
});

describe('owners and validators', () => {
  it('root and the zero account have no owner', () => {
    expect(hasOwner({ netuid: 0, ownerColdkey: '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY' })).toBe(false);
    expect(hasOwner({ netuid: 4, ownerColdkey: ZERO_ACCOUNT })).toBe(false);
    expect(hasOwner({ netuid: 4, ownerColdkey: '' })).toBe(false);
    expect(hasOwner({ netuid: 4, ownerColdkey: '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY' })).toBe(true);
  });

  it('ranks validators by stake with their share', () => {
    const v = (uid: number, stakeAlpha: number) => ({ uid, hotkey: `h${uid}`, coldkey: `c${uid}`, name: null, stakeAlpha, take: 0.09, dividends: 0.1 });
    const rows = rankValidators([v(3, 100), v(1, 300), v(2, 100)]);
    expect(rows.map((r) => [r.rank, r.uid, r.share])).toEqual([
      [1, 1, 0.6],
      [2, 2, 0.2],
      [3, 3, 0.2],
    ]);
  });
});
