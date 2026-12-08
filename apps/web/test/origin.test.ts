import { describe, expect, it } from 'vitest';
import { checkOrigin, withOriginCheck } from '../lib/origin';

function req(method: string, headers: Record<string, string>): Request {
  return new Request('http://app.example.com/whodidwhat/api/session', { method, headers });
}

describe('checkOrigin', () => {
  it('lets safe methods through', () => {
    expect(checkOrigin(req('GET', {})).ok).toBe(true);
    expect(checkOrigin(req('HEAD', {})).ok).toBe(true);
  });

  it('accepts a same-origin mutation', () => {
    const r = req('POST', { host: 'app.example.com', origin: 'https://app.example.com' });
    expect(checkOrigin(r).ok).toBe(true);
    const proxied = req('DELETE', {
      host: 'web:3000',
      'x-forwarded-host': 'team.example.com',
      'x-forwarded-proto': 'https',
      origin: 'https://team.example.com',
      'sec-fetch-site': 'same-origin',
    });
    expect(checkOrigin(proxied).ok).toBe(true);
  });

  it.each([
    ['no Origin', { host: 'app.example.com' }],
    ['Origin null', { host: 'app.example.com', origin: 'null' }],
    ['other site', { host: 'app.example.com', origin: 'https://evil.example.com' }],
    ['other port', { host: 'app.example.com', origin: 'https://app.example.com:8443' }],
    ['suffix trick', { host: 'app.example.com', origin: 'https://app.example.com.evil.com' }],
    ['malformed', { host: 'app.example.com', origin: 'not a url' }],
    [
      'scheme mismatch behind a proxy',
      { host: 'app.example.com', 'x-forwarded-proto': 'https', origin: 'http://app.example.com' },
    ],
    [
      'cross-site fetch metadata',
      {
        host: 'app.example.com',
        origin: 'https://app.example.com',
        'sec-fetch-site': 'cross-site',
      },
    ],
  ])('refuses a mutation with %s', (_name, headers) => {
    expect(checkOrigin(req('POST', headers)).ok).toBe(false);
  });

  it('wraps handlers with a 403', async () => {
    let called = false;
    const handler = withOriginCheck(() => {
      called = true;
      return Promise.resolve(new Response('ok'));
    });
    const refused = await handler(req('POST', { host: 'app.example.com' }), {});
    expect(refused.status).toBe(403);
    expect(called).toBe(false);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('bad_origin');
    const ok = await handler(
      req('POST', { host: 'app.example.com', origin: 'http://app.example.com' }),
      {},
    );
    expect(ok.status).toBe(200);
  });
});
