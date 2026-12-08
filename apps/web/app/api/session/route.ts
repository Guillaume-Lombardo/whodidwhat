import {
  configErrorResponse,
  cookieOptions,
  errorResponse,
  jsonResponse,
  sessionFromRequest,
} from '@/lib/api';
import { forgetViewer, viewerKey } from '@/lib/access';
import { type AppConfig, getConfig } from '@/lib/config';
import { GitLabClient, GitLabError } from '@/lib/gitlab/client';
import { inspectToken, TokenRejected } from '@/lib/gitlab/token';
import { InstanceError, resolveInstance } from '@/lib/instance';
import { withOriginCheck } from '@/lib/origin';
import { clientKey, takeSignInAttempt } from '@/lib/rate-limit';
import {
  clearSessionCookieHeader,
  sealSession,
  sessionCookieHeader,
  toPublicSession,
} from '@/lib/session';

export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 4096;
/** A sign-in never waits longer on GitLab than this, whatever the number of calls. */
const SIGN_IN_DEADLINE_MS = 20_000;
/** Printable ASCII without spaces: every GitLab token format. */
const TOKEN_FORMAT = /^[\x21-\x7e]{8,512}$/;

function config(): AppConfig | Response {
  try {
    return getConfig();
  } catch {
    return configErrorResponse();
  }
}

/** Current session (without the token). */
export async function GET(request: Request): Promise<Response> {
  const cfg = config();
  if (cfg instanceof Response) return cfg;
  const session = await sessionFromRequest(request, cfg);
  if (!session) return errorResponse(401, 'no_session', 'You are not signed in.');
  return jsonResponse(toPublicSession(session));
}

class BodyTooLarge extends Error {}

/** Reads at most MAX_BODY_BYTES, whatever Content-Length claims (or omits). */
async function readText(request: Request): Promise<string> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) throw new BodyTooLarge();
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readBody(request: Request): Promise<{ instance?: unknown; token?: unknown } | null> {
  const text = await readText(request);
  try {
    const body: unknown = JSON.parse(text);
    return typeof body === 'object' && body !== null ? body : null;
  } catch {
    return null;
  }
}

/** Sign in: allowed instance + token with read_api and read_repository. */
export const POST = withOriginCheck(async (request: Request): Promise<Response> => {
  const cfg = config();
  if (cfg instanceof Response) return cfg;
  if (!(request.headers.get('content-type') ?? '').startsWith('application/json')) {
    return errorResponse(415, 'bad_request', 'Expected a JSON body.');
  }
  let body;
  try {
    body = await readBody(request);
  } catch (err) {
    if (err instanceof BodyTooLarge) return errorResponse(413, 'bad_request', 'Request too large.');
    throw err;
  }
  if (!body) return errorResponse(400, 'bad_request', 'Malformed request.');

  let instance: string;
  try {
    const raw = typeof body.instance === 'string' ? body.instance : cfg.defaultInstance;
    instance = resolveInstance(raw, cfg.allowedInstances, cfg.allowHttp);
  } catch (err) {
    if (err instanceof InstanceError) return errorResponse(400, err.code, err.message);
    throw err;
  }
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  if (!TOKEN_FORMAT.test(token)) {
    return errorResponse(400, 'invalid_token_format', 'Paste a GitLab access token.');
  }

  // Counted once the request is valid, right before GitLab is called: only calls to GitLab cost.
  const wait = takeSignInAttempt(clientKey(request, cfg.trustedProxyHops));
  if (wait !== null) {
    return errorResponse(
      429,
      'rate_limited',
      `Too many sign-in attempts. Try again in ${String(wait)} s.`,
      { 'Retry-After': String(wait) },
    );
  }

  try {
    const info = await inspectToken(
      new GitLabClient({
        baseUrl: instance,
        token,
        signal: AbortSignal.timeout(SIGN_IN_DEADLINE_MS),
      }),
    );
    const session = { instance, token, user: info.user, rights: info.rights };
    const sealed = await sealSession(session, cfg.sessionKey);
    return jsonResponse(toPublicSession(session), 200, {
      'Set-Cookie': sessionCookieHeader(sealed, cookieOptions(cfg)),
    });
  } catch (err) {
    if (err instanceof TokenRejected) {
      return errorResponse(err.code === 'invalid_token' ? 401 : 403, err.code, err.message);
    }
    if (err instanceof GitLabError) {
      return errorResponse(502, `gitlab_${err.code}`, err.message);
    }
    console.error('whodidwhat: unexpected error during sign-in:', (err as Error).name);
    return errorResponse(500, 'internal_error', 'Unexpected server error.');
  }
});

/** Sign out: clears the cookie and every cached access grant of this token. */
export const DELETE = withOriginCheck(async (request: Request): Promise<Response> => {
  const cfg = config();
  if (cfg instanceof Response) return cfg;
  const session = await sessionFromRequest(request, cfg);
  if (session) forgetViewer(viewerKey(cfg.accessCacheKey, session.instance, session.token));
  return new Response(null, {
    status: 204,
    headers: {
      'Cache-Control': 'no-store',
      'Set-Cookie': clearSessionCookieHeader(cookieOptions(cfg)),
    },
  });
});
