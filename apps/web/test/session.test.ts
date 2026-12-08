import { describe, expect, it } from 'vitest';
import { deriveKey } from '../lib/config';
import {
  clearSessionCookieHeader,
  readCookie,
  sealSession,
  SESSION_TTL_SECONDS,
  type SessionData,
  sessionCookieHeader,
  unsealSession,
} from '../lib/session';

const key = deriveKey('k'.repeat(40), 'session-cookie-v1');
const otherKey = deriveKey('o'.repeat(40), 'session-cookie-v1');
const TOKEN = 'glpat-SECRET-TOKEN-VALUE';

const session: SessionData = {
  instance: 'https://gitlab.example.com',
  token: TOKEN,
  user: { id: 1, username: 'alice', name: 'Alice', avatarUrl: null, bot: false },
  rights: {
    source: 'token_self',
    scopes: ['read_api', 'read_repository'],
    readApi: true,
    readRepository: true,
    expiresAt: '2027-01-31',
  },
};

/** Parses a Set-Cookie header into name/value and lower-cased attributes. */
function parseSetCookie(header: string) {
  const [pair = '', ...attrs] = header.split(';').map((s) => s.trim());
  const eq = pair.indexOf('=');
  const map = new Map<string, string>();
  for (const a of attrs) {
    const i = a.indexOf('=');
    map.set((i === -1 ? a : a.slice(0, i)).toLowerCase(), i === -1 ? '' : a.slice(i + 1));
  }
  return { name: pair.slice(0, eq), value: pair.slice(eq + 1), attrs: map };
}

describe('session encryption', () => {
  it('round-trips and does not expose the token', async () => {
    const sealed = await sealSession(session, key);
    expect(sealed).not.toContain(TOKEN);
    expect(Buffer.from(sealed.replaceAll('.', ''), 'base64url').toString('latin1')).not.toContain(
      'glpat',
    );
    expect(await unsealSession(sealed, key)).toEqual(session);
  });

  it('rejects another key, tampering, garbage and oversized values', async () => {
    const sealed = await sealSession(session, key);
    expect(await unsealSession(sealed, otherKey)).toBeNull();
    const parts = sealed.split('.');
    const ct = parts[3] ?? '';
    parts[3] = (ct[0] === 'A' ? 'B' : 'A') + ct.slice(1);
    expect(await unsealSession(parts.join('.'), key)).toBeNull();
    expect(await unsealSession('not-a-jwe', key)).toBeNull();
    expect(await unsealSession(undefined, key)).toBeNull();
    expect(await unsealSession('a'.repeat(5000), key)).toBeNull();
  });

  it('expires after the TTL (8 hours)', async () => {
    const issued = new Date('2026-12-08T08:00:00Z');
    const sealed = await sealSession(session, key, issued);
    const almost = new Date(issued.getTime() + (SESSION_TTL_SECONDS - 60) * 1000);
    const after = new Date(issued.getTime() + (SESSION_TTL_SECONDS + 1) * 1000);
    expect(SESSION_TTL_SECONDS).toBe(8 * 3600);
    expect(await unsealSession(sealed, key, almost)).not.toBeNull();
    expect(await unsealSession(sealed, key, after)).toBeNull();
  });
});

describe('session cookie attributes', () => {
  it('under BASE_PATH=/whodidwhat', () => {
    const c = parseSetCookie(sessionCookieHeader('v', { basePath: '/whodidwhat', secure: true }));
    expect(c.name).toBe('wdw_session');
    expect(c.value).toBe('v');
    expect(c.attrs.get('path')).toBe('/whodidwhat');
    expect(c.attrs.has('httponly')).toBe(true);
    expect(c.attrs.has('secure')).toBe(true);
    expect(c.attrs.get('samesite')).toBe('Lax');
    expect(c.attrs.get('max-age')).toBe(String(8 * 3600));
    expect(c.attrs.has('domain')).toBe(false);
  });

  it('at the root, and without Secure only with the development flag', () => {
    const c = parseSetCookie(sessionCookieHeader('v', { basePath: '', secure: false }));
    expect(c.attrs.get('path')).toBe('/');
    expect(c.attrs.has('secure')).toBe(false);
    expect(c.attrs.has('httponly')).toBe(true);
  });

  it('clears with the same scope', () => {
    const c = parseSetCookie(clearSessionCookieHeader({ basePath: '/whodidwhat', secure: true }));
    expect(c.value).toBe('');
    expect(c.attrs.get('max-age')).toBe('0');
    expect(c.attrs.get('path')).toBe('/whodidwhat');
  });

  it('reads one cookie from a Cookie header', () => {
    expect(readCookie('a=1; wdw_session=abc.def; b=2', 'wdw_session')).toBe('abc.def');
    expect(readCookie('xwdw_session=1', 'wdw_session')).toBeUndefined();
    expect(readCookie(null, 'wdw_session')).toBeUndefined();
  });
});
