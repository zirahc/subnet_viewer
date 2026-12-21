import { describe, expect, it } from 'vitest';
import { authHref, safeNextPath } from './links';

describe('safeNextPath', () => {
  it('keeps app paths with their query and hash', () => {
    expect(safeNextPath('/watchlist')).toBe('/watchlist');
    expect(safeNextPath('/alerts?tab=channels#x')).toBe('/alerts?tab=channels#x');
    expect(safeNextPath('/wallet/5F%2Fabc')).toBe('/wallet/5F%2Fabc');
  });

  it('refuses anything that could leave the app', () => {
    for (const bad of [null, undefined, '', 'watchlist', 'https://evil.example/', '//evil.example', '/\\evil.example', '/\t/evil.example', 'javascript:alert(1)']) {
      expect(safeNextPath(bad)).toBe('/');
    }
    expect(safeNextPath('//evil.example', '/settings')).toBe('/settings');
  });

  it('never returns to the sign-in pages', () => {
    expect(safeNextPath('/signin')).toBe('/');
    expect(safeNextPath('/signup?next=/x')).toBe('/');
  });
});

describe('authHref', () => {
  it('carries the page to return to', () => {
    expect(authHref('signin', '/alerts?tab=rules')).toBe('/signin?next=%2Falerts%3Ftab%3Drules');
    expect(authHref('signup', '/watchlist')).toBe('/signup?next=%2Fwatchlist');
    expect(authHref('signin', '/')).toBe('/signin');
    expect(authHref('signin')).toBe('/signin');
    expect(authHref('signin', '/signup')).toBe('/signin');
  });
});
