/**
 * Calls to the worker's internal API (compose network, `WORKER_INTERNAL_SECRET`). The viewer's
 * token travels in the request body only, for the clone, and is never stored by either side.
 */

export class WorkerUnavailable extends Error {
  constructor(message = 'The analysis worker is not available.') {
    super(message);
    this.name = 'WorkerUnavailable';
  }
}

const BUSY_MESSAGES = {
  branch: 'You can force refresh this branch 3 times per hour.',
  refresh: 'You can force refresh up to 10 analyses per hour.',
  user: 'You already have several analyses waiting or running. Start this one when they finish.',
  retries: 'You retried failed analyses too often. Try again later.',
  queue: 'Too many analyses are waiting. Try again in a few minutes.',
};

/** The worker refuses a new job (HTTP 429): queue full, for this user, or retries: try later. */
export class WorkerBusy extends Error {
  constructor(
    readonly scope: keyof typeof BUSY_MESSAGES,
    readonly retryAfter: number,
  ) {
    super(
      BUSY_MESSAGES[scope] +
        (scope === 'branch' || scope === 'refresh'
          ? ` Try again in ${String(Math.ceil(retryAfter / 60))} min.`
          : ''),
    );
    this.name = 'WorkerBusy';
  }
}

export interface WorkerTarget {
  url: string;
  secret: string;
}

export interface EnqueueBody {
  instance: string;
  projectId: number;
  projectPath: string;
  branch: string;
  expectedSha: string;
  userId: number;
  username: string;
  token: string;
  force?: boolean;
}

async function post(
  worker: WorkerTarget,
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<Response> {
  try {
    return await fetch(`${worker.url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${worker.secret}` },
      body: JSON.stringify(body),
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new WorkerUnavailable();
  }
}

/**
 * Queues (or joins) the analysis. Returns the id of the failed job when the worker refused to
 * retry a head that recently failed for good, else null.
 */
export async function enqueueAnalysis(
  worker: WorkerTarget,
  body: EnqueueBody,
): Promise<{ failedJobId: string | null }> {
  const res = await post(worker, '/jobs', body, 10_000);
  const text = await res.text().catch(() => '');
  if (res.status === 429) {
    const scope =
      (Object.keys(BUSY_MESSAGES) as (keyof typeof BUSY_MESSAGES)[]).find((key) =>
        text.includes(`busy_${key}`),
      ) ?? 'queue';
    throw new WorkerBusy(scope, Number(res.headers.get('Retry-After')) || 30);
  }
  if (res.status !== 202) {
    throw new WorkerUnavailable(
      `The analysis worker refused the request (HTTP ${String(res.status)}).`,
    );
  }
  try {
    const reply = JSON.parse(text) as { state?: unknown; jobId?: unknown };
    if (reply.state === 'failed' && typeof reply.jobId === 'string') {
      return { failedJobId: reply.jobId };
    }
  } catch {
    // Accepted all the same: the status read below tells the rest.
  }
  return { failedJobId: null };
}

/** Fire and forget: the head the viewer's check just returned (old analyses expire from it). */
export function reportHead(
  worker: WorkerTarget | null,
  head: { instance: string; projectId: number; branch: string; sha: string },
): void {
  if (!worker) return;
  post(worker, '/heads', head, 5000).then(
    (res) => res.body?.cancel(),
    () => undefined,
  );
}
