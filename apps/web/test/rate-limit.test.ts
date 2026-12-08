import { beforeEach, describe, expect, it } from 'vitest';
import {
  clientKey,
  GLOBAL_LIMIT,
  PER_CLIENT_LIMIT,
  resetRateLimits,
  takeSignInAttempt,
} from '../lib/rate-limit';

beforeEach(() => resetRateLimits());

describe('sign-in rate limit', () => {
  it('announces the longer wait when both budgets are spent', () => {
    expect(takeSignInAttempt('b', 0)).toBeNull(); // global window: 0 → 60 s
    for (let i = 0; i < PER_CLIENT_LIMIT; i++) expect(takeSignInAttempt('a', 59_000)).toBeNull();
    for (let i = PER_CLIENT_LIMIT + 1; i < GLOBAL_LIMIT; i++) {
      expect(takeSignInAttempt(`c${String(i)}`, 59_000)).toBeNull();
    }
    // Global budget free again in 0.5 s, but client "a" in 59.5 s.
    expect(takeSignInAttempt('a', 59_500)).toBe(60);
    // A refused attempt is not counted.
    expect(takeSignInAttempt('d', 60_000)).toBeNull();
  });

  it('reads the client from X-Forwarded-For only behind trusted proxies', () => {
    const req = (xff: string) =>
      new Request('http://app.test/', { headers: { 'x-forwarded-for': xff } });
    expect(clientKey(req('203.0.113.1'), 0)).toBe('shared');
    expect(clientKey(req('198.51.100.7, 203.0.113.1'), 1)).toBe('ip:203.0.113.1');
    expect(clientKey(req('198.51.100.7, 203.0.113.1'), 2)).toBe('ip:198.51.100.7');
    expect(clientKey(req('203.0.113.1'), 2)).toBe('shared');
  });
});
