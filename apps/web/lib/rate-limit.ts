/**
 * In-memory sign-in rate limit (one web process): per client and global, fixed one-minute windows.
 * Each sign-in calls GitLab from this server's IP; refused git attempts count towards GitLab's
 * Rack::Attack ban of that IP, which would also break the worker's clones.
 */

export const WINDOW_MS = 60_000;
/** Sign-in attempts per client per minute. */
export const PER_CLIENT_LIMIT = 10;
/** Sign-in attempts per minute, all clients together. */
export const GLOBAL_LIMIT = 30;
const MAX_CLIENTS = 10_000;

interface Window {
  count: number;
  resetAt: number;
}

const clients = new Map<string, Window>();
let global: Window = { count: 0, resetAt: 0 };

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

function hit(window: Window, limit: number, now: number): Window | number {
  const current = window.resetAt <= now ? { count: 0, resetAt: now + WINDOW_MS } : window;
  if (current.count >= limit) return current.resetAt - now;
  return { count: current.count + 1, resetAt: current.resetAt };
}

/** Counts one attempt; returns the seconds to wait when a limit is reached, else null. */
export function takeSignInAttempt(key: string, now = Date.now()): number | null {
  const g = hit(global, GLOBAL_LIMIT, now);
  const c = hit(clients.get(key) ?? { count: 0, resetAt: 0 }, PER_CLIENT_LIMIT, now);
  if (typeof g === 'number' || typeof c === 'number') {
    // Both budgets may be spent: announce the longer wait.
    const wait = Math.max(typeof g === 'number' ? g : 0, typeof c === 'number' ? c : 0);
    return Math.ceil(wait / 1000);
  }
  global = g;
  if (clients.size >= MAX_CLIENTS) {
    for (const [k, w] of clients) if (w.resetAt <= now) clients.delete(k);
    if (clients.size >= MAX_CLIENTS) return Math.ceil(WINDOW_MS / 1000);
  }
  clients.set(key, c);
  return null;
}

/** Tests only. */
export function resetRateLimits(): void {
  clients.clear();
  global = { count: 0, resetAt: 0 };
}
