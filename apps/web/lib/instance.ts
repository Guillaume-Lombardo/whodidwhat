/**
 * GitLab instance URLs (PLAN §3): an instance is identified by a normalized base URL
 * (scheme + host[:port] + optional sub-path, no trailing slash), never by a bare host, so an
 * instance served under a sub-path (https://example.com/gitlab) is supported.
 */

export type InstanceErrorCode = 'invalid_instance' | 'insecure_instance' | 'instance_not_allowed';

export class InstanceError extends Error {
  readonly code: InstanceErrorCode;
  constructor(code: InstanceErrorCode, message: string) {
    super(message);
    this.name = 'InstanceError';
    this.code = code;
  }
}

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * Normalizes an instance URL or bare host (`gitlab.example.com` means
 * `https://gitlab.example.com`). Rejects credentials, query strings, fragments, and http:// unless
 * `allowHttp` (WDW_ALLOW_HTTP_GITLAB) is set.
 */
export function normalizeInstanceUrl(input: string, allowHttp: boolean): string {
  const raw = input.trim();
  if (raw === '') throw new InstanceError('invalid_instance', 'The GitLab instance URL is empty.');
  let url: URL;
  try {
    url = new URL(SCHEME.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new InstanceError('invalid_instance', `"${raw}" is not a valid GitLab instance URL.`);
  }
  if (url.protocol === 'http:') {
    if (!allowHttp) {
      throw new InstanceError(
        'insecure_instance',
        'Only https:// GitLab instances are allowed (http:// needs WDW_ALLOW_HTTP_GITLAB=true, for tests and local development).',
      );
    }
  } else if (url.protocol !== 'https:') {
    throw new InstanceError('invalid_instance', 'A GitLab instance URL must use https://.');
  }
  if (url.username !== '' || url.password !== '') {
    throw new InstanceError(
      'invalid_instance',
      'A GitLab instance URL must not contain credentials.',
    );
  }
  if (url.search !== '' || url.hash !== '' || raw.includes('?') || raw.includes('#')) {
    throw new InstanceError(
      'invalid_instance',
      'A GitLab instance URL must not contain a query or a fragment.',
    );
  }
  if (url.hostname === '') throw new InstanceError('invalid_instance', 'The instance has no host.');
  const path = url.pathname.replace(/\/+$/, '');
  if (path.includes('//')) {
    throw new InstanceError('invalid_instance', 'The instance path contains an empty segment.');
  }
  return `${url.protocol}//${url.host}${path}`;
}

/** Parses GITLAB_ALLOWED_HOSTS (comma or whitespace separated hosts or base URLs). */
export function parseAllowlist(
  raw: string | undefined,
  defaultInstance: string,
  allowHttp: boolean,
): string[] {
  const entries = (raw ?? '').split(/[\s,]+/).filter((entry) => entry !== '');
  if (entries.length === 0) return [defaultInstance];
  const allowed = [...new Set(entries.map((entry) => normalizeInstanceUrl(entry, allowHttp)))];
  if (!allowed.includes(defaultInstance)) {
    throw new InstanceError(
      'instance_not_allowed',
      `GITLAB_DEFAULT_URL (${defaultInstance}) is not in GITLAB_ALLOWED_HOSTS.`,
    );
  }
  return allowed;
}

/** Normalizes a user-supplied instance and checks it against the allowlist. */
export function resolveInstance(
  input: string,
  allowed: readonly string[],
  allowHttp: boolean,
): string {
  const instance = normalizeInstanceUrl(input, allowHttp);
  if (!allowed.includes(instance)) {
    throw new InstanceError(
      'instance_not_allowed',
      `${instance} is not an allowed GitLab instance on this server.`,
    );
  }
  return instance;
}
