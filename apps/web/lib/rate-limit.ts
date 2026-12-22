/**
 * In-memory rate limits (one web process): per key and global, fixed one-minute windows.
 *
 * - Sign-in: each attempt calls GitLab from this server's IP; refused git attempts count towards
 *   GitLab's Rack::Attack ban of that IP, which would also break the worker's clones.
 * - People & teams changes (change, undo, delete all, import): each one rewrites a document of up
 *   to 1 MB in SQLite; counted per GitLab user (instance and user id), whatever the token.
 */

export const WINDOW_MS = 60_000;
/** Sign-in attempts per client per minute. */
export const PER_CLIENT_LIMIT = 10;
/** Sign-in attempts per minute, all clients together. */
export const GLOBAL_LIMIT = 30;
/** People & teams changes per GitLab user per minute. */
export const PEOPLE_PER_USER_LIMIT = 60;
/** People & teams changes per minute, all users together. */
export const PEOPLE_GLOBAL_LIMIT = 600;
const MAX_KEYS = 10_000;

interface Window {
  count: number;
  resetAt: number;
}

function hit(window: Window, limit: number, now: number): Window | number {
  const current = window.resetAt <= now ? { count: 0, resetAt: now + WINDOW_MS } : window;
  if (current.count >= limit) return current.resetAt - now;
  return { count: current.count + 1, resetAt: current.resetAt };
}

/** A per-key budget and a global one, both per fixed one-minute window. */
class Limiter {
  private readonly keys = new Map<string, Window>();
  private global: Window = { count: 0, resetAt: 0 };

  constructor(
    private readonly perKey: number,
    private readonly overall: number,
  ) {}

  /** Counts one request; returns the seconds to wait when a limit is reached, else null. */
  take(key: string, now: number): number | null {
    const g = hit(this.global, this.overall, now);
    const c = hit(this.keys.get(key) ?? { count: 0, resetAt: 0 }, this.perKey, now);
    if (typeof g === 'number' || typeof c === 'number') {
      // Both budgets may be spent: announce the longer wait. A refused request is not counted.
      const wait = Math.max(typeof g === 'number' ? g : 0, typeof c === 'number' ? c : 0);
      return Math.ceil(wait / 1000);
    }
    if (this.keys.size >= MAX_KEYS && !this.keys.has(key)) {
      for (const [k, w] of this.keys) if (w.resetAt <= now) this.keys.delete(k);
      if (this.keys.size >= MAX_KEYS) return Math.ceil(WINDOW_MS / 1000);
    }
    this.global = g;
    this.keys.set(key, c);
    return null;
  }

  reset(): void {
    this.keys.clear();
    this.global = { count: 0, resetAt: 0 };
  }
}

const signIn = new Limiter(PER_CLIENT_LIMIT, GLOBAL_LIMIT);
const peopleChanges = new Limiter(PEOPLE_PER_USER_LIMIT, PEOPLE_GLOBAL_LIMIT);
const spaceChanges = new Limiter(PEOPLE_PER_USER_LIMIT, PEOPLE_GLOBAL_LIMIT);
// Each open can require up to two fresh GitLab calls per branch.
export const SPACE_OPENS_PER_USER = 15;
const spaceOpens = new Limiter(SPACE_OPENS_PER_USER, 150);
export const takeSpaceOpen = (key: string) => spaceOpens.take(key, Date.now());
export const takeSpaceChange = (key: string) => spaceChanges.take(key, Date.now());

/**
 * The client's address. X-Forwarded-For is client-controlled unless trusted proxies append to it:
 * with N trusted proxies the client is the N-th entry from the right. Without a trusted proxy
 * (or a header shorter than expected), every client shares one budget.
 */
export function clientKey(request: Request, trustedProxyHops: number): string {
  if (trustedProxyHops === 0) return 'shared';
  const hops = (request.headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  return hops.length >= trustedProxyHops
    ? `ip:${hops[hops.length - trustedProxyHops] ?? ''}`
    : 'shared';
}

/** Counts one sign-in attempt; returns the seconds to wait when a limit is reached, else null. */
export function takeSignInAttempt(key: string, now = Date.now()): number | null {
  return signIn.take(key, now);
}

/** Counts one people & teams change of a GitLab user; seconds to wait when limited, else null. */
export function takePeopleChange(userKey: string, now = Date.now()): number | null {
  return peopleChanges.take(userKey, now);
}

/** Tests only. */
export function resetRateLimits(): void {
  signIn.reset();
  peopleChanges.reset();
  spaceChanges.reset();
  spaceOpens.reset();
}
