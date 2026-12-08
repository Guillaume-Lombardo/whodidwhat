import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../lib/config';

const SECRET = 'x'.repeat(32);

describe('loadConfig', () => {
  it('refuses to start without SESSION_SECRET or with a short one', () => {
    expect(() => loadConfig({ GITLAB_DEFAULT_URL: 'gitlab.example.com' })).toThrow(ConfigError);
    expect(() =>
      loadConfig({ GITLAB_DEFAULT_URL: 'gitlab.example.com', SESSION_SECRET: 'short' }),
    ).toThrow(/SESSION_SECRET/);
  });

  it('requires GITLAB_DEFAULT_URL', () => {
    expect(() => loadConfig({ SESSION_SECRET: SECRET })).toThrow(/GITLAB_DEFAULT_URL/);
  });

  it('allows the default instance only, by default', () => {
    const config = loadConfig({
      SESSION_SECRET: SECRET,
      GITLAB_DEFAULT_URL: 'https://gitlab.example.com/',
    });
    expect(config.defaultInstance).toBe('https://gitlab.example.com');
    expect(config.allowedInstances).toEqual(['https://gitlab.example.com']);
    expect(config.allowHttp).toBe(false);
    expect(config.insecureCookie).toBe(false);
    expect(config.trustedProxyHops).toBe(0);
    expect(config.sessionKey).toHaveLength(32);
  });

  it('validates the shared retention settings', () => {
    const env = { SESSION_SECRET: SECRET, GITLAB_DEFAULT_URL: 'a.example' };
    expect(
      loadConfig({ ...env, WDW_ANALYSIS_RETENTION: 'never', WDW_PURGE_INTERVAL: '10s' }).retention,
    ).toEqual({ analysisRetentionMs: null, purgeIntervalMs: 10_000 });
    expect(() => loadConfig({ ...env, WDW_ANALYSIS_RETENTION: '0d' })).toThrow(
      /WDW_ANALYSIS_RETENTION/,
    );
    expect(() => loadConfig({ ...env, WDW_PURGE_INTERVAL: 'never' })).toThrow(/WDW_PURGE_INTERVAL/);
  });

  it('reads the allowlist and validates it', () => {
    const config = loadConfig({
      SESSION_SECRET: SECRET,
      GITLAB_DEFAULT_URL: 'gitlab.example.com',
      GITLAB_ALLOWED_HOSTS: 'gitlab.example.com,https://example.com/gitlab',
    });
    expect(config.allowedInstances).toEqual([
      'https://gitlab.example.com',
      'https://example.com/gitlab',
    ]);
    expect(() =>
      loadConfig({
        SESSION_SECRET: SECRET,
        GITLAB_DEFAULT_URL: 'gitlab.example.com',
        GITLAB_ALLOWED_HOSTS: 'other.example.com',
      }),
    ).toThrow(ConfigError);
  });

  it('refuses an http:// default instance without WDW_ALLOW_HTTP_GITLAB', () => {
    const env = { SESSION_SECRET: SECRET, GITLAB_DEFAULT_URL: 'http://127.0.0.1:4010/gitlab' };
    expect(() => loadConfig(env)).toThrow(/WDW_ALLOW_HTTP_GITLAB/);
    expect(loadConfig({ ...env, WDW_ALLOW_HTTP_GITLAB: 'true' }).allowHttp).toBe(true);
    expect(() => loadConfig({ ...env, WDW_ALLOW_HTTP_GITLAB: 'yes' })).toThrow(ConfigError);
  });

  it('keeps http:// instances and the insecure cookie as separate flags', () => {
    const env = { SESSION_SECRET: SECRET, GITLAB_DEFAULT_URL: 'http://127.0.0.1:4010/gitlab' };
    const http = loadConfig({ ...env, WDW_ALLOW_HTTP_GITLAB: 'true' });
    expect(http).toMatchObject({ allowHttp: true, insecureCookie: false });
    const cookie = loadConfig({
      SESSION_SECRET: SECRET,
      GITLAB_DEFAULT_URL: 'a.example',
      WDW_INSECURE_COOKIE: '1',
    });
    expect(cookie).toMatchObject({ allowHttp: false, insecureCookie: true });
    expect(() => loadConfig({ ...env, WDW_INSECURE_COOKIE: 'true' })).toThrow(
      /WDW_ALLOW_HTTP_GITLAB/,
    );
  });

  it('reads the number of trusted proxy hops', () => {
    const env = { SESSION_SECRET: SECRET, GITLAB_DEFAULT_URL: 'a.example' };
    expect(loadConfig({ ...env, WDW_TRUSTED_PROXY_HOPS: '1' }).trustedProxyHops).toBe(1);
    expect(() => loadConfig({ ...env, WDW_TRUSTED_PROXY_HOPS: 'x' })).toThrow(ConfigError);
  });

  it('refuses a short or reused worker secret, a bad worker URL and bad flags', () => {
    const env = { SESSION_SECRET: SECRET, GITLAB_DEFAULT_URL: 'a.example' };
    expect(() => loadConfig({ ...env, WORKER_INTERNAL_SECRET: 'short' })).toThrow(
      /WORKER_INTERNAL_SECRET must be at least 32/,
    );
    expect(() => loadConfig({ ...env, WORKER_INTERNAL_SECRET: SECRET })).toThrow(
      /must differ from SESSION_SECRET/,
    );
    expect(loadConfig({ ...env, WORKER_INTERNAL_SECRET: 'w'.repeat(32) }).worker).toEqual({
      url: 'http://worker:8080',
      secret: 'w'.repeat(32),
    });
    expect(loadConfig(env).worker).toBeNull();
    for (const url of [
      'ftp://worker',
      'http://worker:8080/path',
      'http://user@worker',
      'http://worker:65536',
      'http://worker:8080\\internal',
    ])
      expect(() =>
        loadConfig({ ...env, WORKER_INTERNAL_SECRET: 'w'.repeat(32), WORKER_URL: url }),
      ).toThrow(/WORKER_URL/);
    expect(() => loadConfig({ ...env, WDW_INSECURE_COOKIE: 'yes' })).toThrow(
      /WDW_INSECURE_COOKIE must be "true" or "false"/,
    );
    expect(() => loadConfig({ ...env, WDW_TRUSTED_PROXY_HOPS: '10' })).toThrow(
      /WDW_TRUSTED_PROXY_HOPS must be a number from 0 to 9/,
    );
  });

  it('names the default instance missing from the allowlist', () => {
    expect(() =>
      loadConfig({
        SESSION_SECRET: SECRET,
        GITLAB_DEFAULT_URL: 'https://gitlab.example.com',
        GITLAB_ALLOWED_HOSTS: 'https://other.example.com',
      }),
    ).toThrow(/GITLAB_DEFAULT_URL \(https:\/\/gitlab.example.com\) is not in GITLAB_ALLOWED_HOSTS/);
  });

  it('derives different keys from different secrets', () => {
    const a = loadConfig({ SESSION_SECRET: SECRET, GITLAB_DEFAULT_URL: 'a.example' });
    const b = loadConfig({ SESSION_SECRET: `${SECRET}y`, GITLAB_DEFAULT_URL: 'a.example' });
    expect(Buffer.from(a.sessionKey).equals(Buffer.from(b.sessionKey))).toBe(false);
    expect(Buffer.from(a.sessionKey).toString()).not.toContain(SECRET);
  });
});
