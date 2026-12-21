import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { JsonRepresentation, encode, latestRepresentation, negotiateEncoding } from './compress.js';

describe('negotiateEncoding', () => {
  it('prefers br, then gzip, by q-value', () => {
    expect(negotiateEncoding('gzip, deflate, br, zstd')).toBe('br');
    expect(negotiateEncoding('gzip, deflate')).toBe('gzip');
    expect(negotiateEncoding('br;q=0.5, gzip')).toBe('gzip');
    expect(negotiateEncoding('br;q=0, gzip;q=0.1')).toBe('gzip');
    expect(negotiateEncoding('GZIP')).toBe('gzip');
    expect(negotiateEncoding('*')).toBe('br');
    expect(negotiateEncoding('*;q=0.5, br;q=0')).toBe('gzip');
  });

  it('sends identity without a usable coding', () => {
    expect(negotiateEncoding(undefined)).toBe('identity');
    expect(negotiateEncoding('')).toBe('identity');
    expect(negotiateEncoding('deflate, zstd')).toBe('identity');
    expect(negotiateEncoding('identity')).toBe('identity');
    expect(negotiateEncoding('gzip;q=0, br;q=0')).toBe('identity');
    expect(negotiateEncoding('gzip;q=0.2, identity;q=0.9')).toBe('identity');
  });
});

describe('JsonRepresentation', () => {
  const value = { subnets: Array.from({ length: 50 }, (_, netuid) => ({ netuid, name: `SN${netuid}` })) };

  it('has a strong ETag per tag and content, with one variant per coding', () => {
    const rep = new JsonRepresentation(value, '7000');
    expect(rep.etag('identity')).toMatch(/^"7000-[\w-]{16}"$/);
    expect(rep.etag('gzip')).toBe(`${rep.etag('identity').slice(0, -1)}-gz"`);
    expect(rep.etag('br')).toBe(`${rep.etag('identity').slice(0, -1)}-br"`);
    expect(new JsonRepresentation(structuredClone(value), '7000').etag('identity')).toBe(rep.etag('identity'));
    expect(new JsonRepresentation({ ...value, more: 1 }, '7000').etag('identity')).not.toBe(rep.etag('identity'));
    expect(new JsonRepresentation(value, '7001').etag('identity')).not.toBe(rep.etag('identity'));
  });

  it('matches If-None-Match by weak comparison, naming the stored variant', () => {
    const rep = new JsonRepresentation(value, '7000');
    expect(rep.matchedTag(undefined, 'br')).toBeNull();
    expect(rep.matchedTag('"elsewhere"', 'br')).toBeNull();
    expect(rep.matchedTag(rep.etag('br'), 'br')).toBe(rep.etag('br'));
    expect(rep.matchedTag(`W/${rep.etag('gzip')}`, 'gzip')).toBe(rep.etag('gzip'));
    expect(rep.matchedTag(`"x", ${rep.etag('identity')}, ${rep.etag('gzip')}`, 'gzip')).toBe(rep.etag('gzip'));
    // a copy in another coding is still this representation
    expect(rep.matchedTag(rep.etag('gzip'), 'br')).toBe(rep.etag('gzip'));
    expect(rep.matchedTag('*', 'identity')).toBe(rep.etag('identity'));
  });

  it('compresses once per coding', async () => {
    const rep = new JsonRepresentation(value, '1');
    const gz = rep.encoded('gzip');
    expect(rep.encoded('gzip')).toBe(gz);
    expect(zlib.gunzipSync(await gz).equals(rep.body)).toBe(true);
    expect(zlib.brotliDecompressSync(await rep.encoded('br')).toString()).toBe(JSON.stringify(value));
  });

  it('is rebuilt only for a different source object', () => {
    let calls = 0;
    const latest = latestRepresentation((_v: object) => String(++calls));
    const a = { n: 1 };
    expect(latest(a)).toBe(latest(a));
    expect(latest({ n: 1 }).tag.startsWith('2-')).toBe(true);
    expect(calls).toBe(2);
  });
});

describe('encode', () => {
  it('round-trips both codings at both levels', async () => {
    const data = Buffer.from(JSON.stringify({ text: 'τ α −'.repeat(500) }));
    for (const effort of ['fast', 'once'] as const) {
      expect(zlib.gunzipSync(await encode(data, 'gzip', effort)).equals(data)).toBe(true);
      expect(zlib.brotliDecompressSync(await encode(data, 'br', effort)).equals(data)).toBe(true);
    }
  });
});
