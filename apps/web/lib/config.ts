import { hkdfSync } from 'node:crypto';
import {
  loadRetentionConfig,
  type RetentionConfig,
  RetentionConfigError,
} from '@whodidwhat/core/shared';
import { InstanceError, normalizeInstanceUrl, parseAllowlist } from './instance';

/** Server configuration, read from the environment at start (never inlined in bundles). */
export interface AppConfig {
  /** Normalized base URL preselected on the login form. */
  defaultInstance: string;
  /** Normalized base URLs a user may sign in to. */
  allowedInstances: string[];
  /** Accept http:// GitLab instances (WDW_ALLOW_HTTP_GITLAB; tests and local development). */
  allowHttp: boolean;
  /** Drop the cookie `Secure` attribute (WDW_INSECURE_COOKIE; local development over http only). */
  insecureCookie: boolean;
  /**
   * Reverse proxies in front of the app that append to X-Forwarded-For (WDW_TRUSTED_PROXY_HOPS).
   * 0: the header is client-controlled and never used to tell clients apart.
   */
  trustedProxyHops: number;
  /** 256-bit key for the session cookie (AES-256-GCM), derived from SESSION_SECRET. */
  sessionKey: Uint8Array;
  /** HMAC key of the access-check cache (never the token itself as a key). */
  accessCacheKey: Uint8Array;
  /** Shared data volume holding the SQLite database written by the worker (WDW_DATA_DIR). */
  dataDir: string;
  retention: RetentionConfig;
  /** Internal worker API (WORKER_URL + WORKER_INTERNAL_SECRET); null: analyses cannot start. */
  worker: { url: string; secret: string } | null;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export const MIN_SECRET_LENGTH = 32;

function parseFlag(name: string, value: string | undefined): boolean {
  const v = (value ?? '').trim().toLowerCase();
  if (v === '' || v === '0' || v === 'false') return false;
  if (v === '1' || v === 'true') return true;
  throw new ConfigError(`${name} must be "true" or "false", got "${value ?? ''}".`);
}

/** Derives the session key so the raw secret is never used directly as a cipher key. */
export function deriveKey(secret: string, purpose: string): Uint8Array {
  return new Uint8Array(hkdfSync('sha256', secret, 'whodidwhat', purpose, 32));
}

export function loadConfig(env: Record<string, string | undefined>): AppConfig {
  const secret = env.SESSION_SECRET ?? '';
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new ConfigError(
      `SESSION_SECRET must be set to a random string of at least ${MIN_SECRET_LENGTH} characters (e.g. openssl rand -base64 48).`,
    );
  }
  const allowHttp = parseFlag('WDW_ALLOW_HTTP_GITLAB', env.WDW_ALLOW_HTTP_GITLAB);
  const insecureCookie = parseFlag('WDW_INSECURE_COOKIE', env.WDW_INSECURE_COOKIE);
  const hops = (env.WDW_TRUSTED_PROXY_HOPS ?? '').trim() || '0';
  if (!/^\d$/.test(hops)) {
    throw new ConfigError(`WDW_TRUSTED_PROXY_HOPS must be a number from 0 to 9, got "${hops}".`);
  }
  const workerSecret = env.WORKER_INTERNAL_SECRET ?? '';
  if (workerSecret !== '' && workerSecret.length < MIN_SECRET_LENGTH) {
    throw new ConfigError(
      `WORKER_INTERNAL_SECRET must be at least ${String(MIN_SECRET_LENGTH)} characters (the same value as the worker's).`,
    );
  }
  if (workerSecret === secret) {
    // Each secret protects something else: one leaked value must not unlock both.
    throw new ConfigError('WORKER_INTERNAL_SECRET must differ from SESSION_SECRET.');
  }
  const workerUrl = (env.WORKER_URL ?? '').trim() || 'http://worker:8080';
  if (!/^https?:\/\/[^/\\?#@]+$/.test(workerUrl) || !URL.canParse(workerUrl)) {
    throw new ConfigError(`WORKER_URL must be an http(s) origin such as http://worker:8080.`);
  }
  const rawDefault = env.GITLAB_DEFAULT_URL ?? '';
  if (rawDefault.trim() === '') {
    throw new ConfigError('GITLAB_DEFAULT_URL must be set (e.g. https://gitlab.example.com).');
  }
  try {
    const defaultInstance = normalizeInstanceUrl(rawDefault, allowHttp);
    const allowedInstances = parseAllowlist(env.GITLAB_ALLOWED_HOSTS, defaultInstance, allowHttp);
    return {
      defaultInstance,
      allowedInstances,
      allowHttp,
      insecureCookie,
      trustedProxyHops: Number(hops),
      sessionKey: deriveKey(secret, 'session-cookie-v1'),
      accessCacheKey: deriveKey(secret, 'access-cache-v1'),
      dataDir: (env.WDW_DATA_DIR ?? '').trim() || '/data',
      retention: loadRetentionConfig(env),
      worker: workerSecret === '' ? null : { url: workerUrl, secret: workerSecret },
    };
  } catch (err) {
    if (err instanceof InstanceError || err instanceof RetentionConfigError)
      throw new ConfigError(err.message);
    throw err;
  }
}

let cached: AppConfig | undefined;

/** Memoized configuration of this process. Throws ConfigError when the environment is invalid. */
export function getConfig(): AppConfig {
  cached ??= loadConfig(process.env);
  return cached;
}

/** Tests only: forget the memoized configuration (the environment changed). */
export function resetConfig(): void {
  cached = undefined;
}
