import { EncryptJWT, jwtDecrypt } from 'jose';

/**
 * Session cookie (PLAN §3): the GitLab token and the signed-in user live in a JWE
 * (`dir` + A256GCM, authenticated encryption) in an HttpOnly cookie. Nothing is stored server side.
 */

export const SESSION_COOKIE = 'wdw_session';
export const SESSION_TTL_SECONDS = 8 * 60 * 60;

export interface SessionUser {
  id: number;
  username: string;
  name: string;
  avatarUrl: string | null;
  bot: boolean;
}

/** How the token's rights were established (PLAN §3: self endpoint, probe fallback). */
export interface TokenRights {
  source: 'token_self' | 'probe';
  /** Scopes reported by GitLab (`token_self` only). */
  scopes: string[];
  readApi: boolean;
  /** null when it could not be verified (probe without any visible project). */
  readRepository: boolean | null;
  expiresAt: string | null;
}

export interface SessionData {
  instance: string;
  token: string;
  user: SessionUser;
  rights: TokenRights;
}

/** What the browser may see: everything but the token. */
export type PublicSession = Omit<SessionData, 'token'>;

export function toPublicSession(session: SessionData): PublicSession {
  return { instance: session.instance, user: session.user, rights: session.rights };
}

export async function sealSession(
  data: SessionData,
  key: Uint8Array,
  now: Date = new Date(),
): Promise<string> {
  const iat = Math.floor(now.getTime() / 1000);
  return new EncryptJWT({ wdw: 1, ...data })
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setIssuedAt(iat)
    .setExpirationTime(iat + SESSION_TTL_SECONDS)
    .encrypt(key);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

function parseSession(payload: Record<string, unknown>): SessionData | null {
  const { wdw, instance, token, user, rights } = payload;
  if (wdw !== 1 || typeof instance !== 'string' || typeof token !== 'string') return null;
  if (!isObject(user) || typeof user.id !== 'number' || typeof user.username !== 'string') {
    return null;
  }
  if (!isObject(rights) || (rights.source !== 'token_self' && rights.source !== 'probe')) {
    return null;
  }
  return {
    instance,
    token,
    user: {
      id: user.id,
      username: user.username,
      name: typeof user.name === 'string' ? user.name : user.username,
      avatarUrl: typeof user.avatarUrl === 'string' ? user.avatarUrl : null,
      bot: user.bot === true,
    },
    rights: {
      source: rights.source,
      scopes: Array.isArray(rights.scopes)
        ? rights.scopes.filter((s): s is string => typeof s === 'string')
        : [],
      readApi: rights.readApi === true,
      readRepository: typeof rights.readRepository === 'boolean' ? rights.readRepository : null,
      expiresAt: typeof rights.expiresAt === 'string' ? rights.expiresAt : null,
    },
  };
}

/** Decrypts and validates a cookie value; null when absent, tampered, expired or malformed. */
export async function unsealSession(
  value: string | undefined,
  key: Uint8Array,
  now: Date = new Date(),
): Promise<SessionData | null> {
  if (!value || value.length > 4096) return null;
  try {
    const { payload } = await jwtDecrypt(value, key, {
      keyManagementAlgorithms: ['dir'],
      contentEncryptionAlgorithms: ['A256GCM'],
      currentDate: now,
      requiredClaims: ['exp', 'iat'],
      maxTokenAge: SESSION_TTL_SECONDS,
    });
    return parseSession(payload);
  } catch {
    return null;
  }
}

export interface CookieOptions {
  basePath: string;
  secure: boolean;
}

/**
 * Cookie scope: the app's base path. RFC 6265 path matching makes `Path=/whodidwhat` cover
 * `/whodidwhat` and `/whodidwhat/...` but never `/whodidwhatever`; `Path=/whodidwhat/` would not be
 * sent to the app's home page, which Next.js serves at `/whodidwhat` (no trailing slash).
 */
export function cookiePath(basePath: string): string {
  return basePath === '' ? '/' : basePath;
}

function attributes(opts: CookieOptions, maxAge: number): string {
  const parts = [`Path=${cookiePath(opts.basePath)}`, `Max-Age=${String(maxAge)}`];
  if (maxAge === 0) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  parts.push('HttpOnly');
  if (opts.secure) parts.push('Secure');
  parts.push('SameSite=Lax');
  return parts.join('; ');
}

export function sessionCookieHeader(value: string, opts: CookieOptions): string {
  return `${SESSION_COOKIE}=${value}; ${attributes(opts, SESSION_TTL_SECONDS)}`;
}

export function clearSessionCookieHeader(opts: CookieOptions): string {
  return `${SESSION_COOKIE}=; ${attributes(opts, 0)}`;
}

/** Reads one cookie from a `Cookie` request header. */
export function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}
