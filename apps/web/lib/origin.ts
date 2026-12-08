/**
 * CSRF defence for mutations (PLAN §3): on every non-safe method the browser-set `Origin` must be
 * this app's own origin. Browsers always send `Origin` on cross-site and same-origin POST/DELETE,
 * and a page on another site cannot forge it (nor `Host` / `X-Forwarded-Host`).
 */

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export type OriginCheck = { ok: true } | { ok: false; reason: string };

function firstHeaderValue(value: string | null): string | null {
  const first = value?.split(',')[0]?.trim();
  return first ? first.toLowerCase() : null;
}

export function checkOrigin(request: Request): OriginCheck {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return { ok: true };
  const origin = request.headers.get('origin');
  if (!origin || origin === 'null') return { ok: false, reason: 'missing Origin header' };
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return { ok: false, reason: 'malformed Origin header' };
  }
  const host =
    firstHeaderValue(request.headers.get('x-forwarded-host')) ??
    firstHeaderValue(request.headers.get('host'));
  if (!host || originUrl.host !== host) return { ok: false, reason: 'cross-origin request' };
  const proto = firstHeaderValue(request.headers.get('x-forwarded-proto'));
  if (proto && `${proto}:` !== originUrl.protocol) {
    return { ok: false, reason: 'cross-origin request' };
  }
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin') return { ok: false, reason: `Sec-Fetch-Site: ${site}` };
  return { ok: true };
}

type Handler<C> = (request: Request, context: C) => Promise<Response>;

/** Wraps a mutating route handler: requests without a valid same-site Origin get 403. */
export function withOriginCheck<C>(handler: Handler<C>): Handler<C> {
  return async (request, context) => {
    const check = checkOrigin(request);
    if (!check.ok) {
      return Response.json(
        { error: { code: 'bad_origin', message: `Request refused: ${check.reason}.` } },
        { status: 403, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    return handler(request, context);
  };
}
