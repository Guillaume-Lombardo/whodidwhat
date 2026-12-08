import { basePath } from './base-path';
import { type AppConfig, getConfig } from './config';
import { GitLabClient, GitLabError } from './gitlab/client';
import {
  type CookieOptions,
  clearSessionCookieHeader,
  readCookie,
  SESSION_COOKIE,
  type SessionData,
  unsealSession,
} from './session';

/** Helpers shared by the API route handlers. */

export const NO_STORE = { 'Cache-Control': 'no-store' } as const;

export function jsonResponse(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  const h = new Headers(headers);
  h.set('Cache-Control', 'no-store');
  return Response.json(body, { status, headers: h });
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  headers: HeadersInit = {},
): Response {
  return jsonResponse({ error: { code, message } }, status, headers);
}

export function cookieOptions(config: AppConfig): CookieOptions {
  return { basePath, secure: !config.insecureCookie };
}

/** The session of a request, or null; a session for an instance no longer allowed is ignored. */
export async function sessionFromRequest(
  request: Request,
  config: AppConfig,
): Promise<SessionData | null> {
  const session = await unsealSession(
    readCookie(request.headers.get('cookie'), SESSION_COOKIE),
    config.sessionKey,
  );
  if (!session || !config.allowedInstances.includes(session.instance)) return null;
  return session;
}

/** A GitLab-backed route never waits longer than this (a shared selection makes ~2 calls per project). */
export const ROUTE_DEADLINE_MS = 20_000;

export function clientFor(session: SessionData, signal?: AbortSignal): GitLabClient {
  const deadline = AbortSignal.timeout(ROUTE_DEADLINE_MS);
  return new GitLabClient({
    baseUrl: session.instance,
    token: session.token,
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
}

const GITLAB_STATUS: Record<GitLabError['code'], number> = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  redirect: 502,
  timeout: 504,
  unreachable: 502,
  rate_limited: 503,
  server_error: 502,
  bad_response: 502,
};

/** Normalized GitLab error → JSON response (messages never contain the token). */
export function gitlabErrorResponse(err: GitLabError, config: AppConfig): Response {
  if (err.code === 'unauthorized') {
    // The token was revoked or expired: end the session.
    return errorResponse(401, 'token_rejected', 'GitLab rejected your token. Sign in again.', {
      'Set-Cookie': clearSessionCookieHeader(cookieOptions(config)),
    });
  }
  return errorResponse(GITLAB_STATUS[err.code], `gitlab_${err.code}`, err.message);
}

export function configErrorResponse(): Response {
  return errorResponse(500, 'server_misconfigured', 'The server configuration is invalid.');
}

/**
 * Runs a read-only GitLab call for the signed-in user. No session → 401; GitLab errors are
 * normalized; unexpected errors become a generic 500 (details never reach the browser).
 */
export async function withGitLab(
  request: Request,
  fn: (client: GitLabClient, session: SessionData) => Promise<unknown>,
): Promise<Response> {
  let config: AppConfig;
  try {
    config = getConfig();
  } catch {
    return configErrorResponse();
  }
  const session = await sessionFromRequest(request, config);
  if (!session) return errorResponse(401, 'no_session', 'You are not signed in.');
  try {
    return jsonResponse(await fn(clientFor(session, request.signal), session));
  } catch (err) {
    if (err instanceof GitLabError) return gitlabErrorResponse(err, config);
    // An access check GitLab answered 401: the token was revoked or expired, end the session.
    if (err instanceof RequestError && err.code === 'access_unauthorized')
      return gitlabErrorResponse(new GitLabError('unauthorized', err.message), config);
    if (err instanceof RequestError)
      return errorResponse(err.status, err.code, err.message, err.headers);
    console.error('whodidwhat: unexpected error in a GitLab route:', (err as Error).name);
    return errorResponse(500, 'internal_error', 'Unexpected server error.');
  }
}

/** A refusal of the request itself (its message reaches the browser). */
export class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Extra response headers (e.g. `Retry-After`). */
    readonly headers: HeadersInit = {},
  ) {
    super(message);
  }
}

export class BadRequest extends RequestError {
  constructor(message: string) {
    super(400, 'bad_request', message);
  }
}

export function positiveInt(value: string | null | undefined, name: string): number {
  if (!value || !/^[1-9]\d{0,15}$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new BadRequest(`${name} must be a positive integer.`);
  }
  return Number(value);
}

export function pageParam(url: URL, name = 'page'): number {
  const value = url.searchParams.get(name);
  return value === null ? 1 : Math.min(positiveInt(value, name), 10_000);
}

export function searchParam(url: URL): string {
  return (url.searchParams.get('search') ?? '').trim().slice(0, 100);
}

export class BodyTooLarge extends Error {}

/** Reads at most `max` bytes of the body, whatever Content-Length claims (or omits). */
export async function readLimitedText(request: Request, max: number): Promise<string> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > max) throw new BodyTooLarge();
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
