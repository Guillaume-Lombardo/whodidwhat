import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { ReadableStreamDefaultReader } from 'node:stream/web';
import { ALGO_VERSION, jobs, schedules } from '@whodidwhat/core/db';
import { isFullSha, isValidBranchName, isValidProjectPath } from '@whodidwhat/core/shared';
import { and, eq } from 'drizzle-orm';
import type { ScheduleTarget } from './config.js';
import { JobQueue, QueueFull } from './queue.js';
import type { Store } from './store.js';

class ScheduleError extends Error {}

const errors: Record<number, string> = {
  401: 'token_rejected',
  403: 'access_denied',
  404: 'not_found',
  429: 'rate_limited',
};

async function readSecret(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) return;
    const bytes = Buffer.alloc(1025);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead < bytes.length) return bytes.toString('utf8', 0, bytesRead);
  } finally {
    await file.close();
  }
}

async function get(
  url: string,
  token: string,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  try {
    const response = await fetch(url, {
      headers: { 'PRIVATE-TOKEN': token },
      redirect: 'manual',
      signal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new ScheduleError(
        response.status >= 300 && response.status < 400
          ? 'redirect'
          : (errors[response.status] ?? 'gitlab_error'),
      );
    }
    const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader();
    if (!reader) throw new ScheduleError('bad_response');
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const value = chunk.value;
      size += value.length;
      if (size > 1024 * 1024) {
        void reader.cancel().catch(() => undefined);
        throw new ScheduleError('bad_response');
      }
      chunks.push(value);
    }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString());
    if (!body || typeof body !== 'object') throw new ScheduleError('bad_response');
    return body as Record<string, unknown>;
  } catch (e) {
    if (e instanceof ScheduleError) throw e;
    throw new ScheduleError(
      signal.aborted ? 'api_timeout' : e instanceof SyntaxError ? 'bad_response' : 'unreachable',
    );
  }
}

async function prepare(
  target: ScheduleTarget,
  stop: AbortSignal,
  resolved: (branch: string) => void,
) {
  const { instance, projectId, secret, selector } = target;
  const token = (
    'file' in secret
      ? await readSecret(secret.file).catch(() => undefined)
      : process.env[secret.env]
  )?.trim();
  if (!token || !/^[\x21-\x7e]{8,512}$/.test(token)) throw new ScheduleError('token_unavailable');
  const signal = AbortSignal.any([stop, AbortSignal.timeout(20_000)]);
  const url = instance + '/api/v4/projects/' + String(projectId);
  const project = await get(url, token, signal);
  const projectPath = project.path_with_namespace;
  if (
    project.id !== projectId ||
    typeof projectPath !== 'string' ||
    !isValidProjectPath(projectPath) ||
    projectPath.includes(token)
  )
    throw new ScheduleError('bad_project');
  const branch = selector || project.default_branch;
  if (
    typeof branch !== 'string' ||
    !isValidBranchName(branch) ||
    /\p{Cs}/u.test(branch) ||
    branch.includes(token)
  )
    throw new ScheduleError('invalid_branch');
  resolved(branch);
  const ref = await get(url + '/repository/branches/' + encodeURIComponent(branch), token, signal);
  const expectedSha = (ref.commit as { id?: unknown } | null)?.id;
  if (
    ref.name !== branch ||
    typeof expectedSha !== 'string' ||
    !isFullSha(expectedSha) ||
    expectedSha.includes(token)
  )
    throw new ScheduleError('bad_branch');
  return {
    instance,
    projectId,
    projectPath,
    branch,
    expectedSha,
    username: 'oauth2',
    token,
    origin: 'schedule' as const,
  };
}

type Row = typeof schedules.$inferSelect;
function delay(row: Row) {
  return Math.min(86_400_000, row.intervalMs * 2 ** Math.min(row.failures, 7));
}

/** Single worker, one background job at a time. Persist deadlines, never a backlog or a credential. */
export function startSchedule(targets: ScheduleTarget[], store: Store, queue: JobQueue) {
  const { db } = store;
  const entries = db.transaction(
    (tx) => {
      const saved = tx.select().from(schedules).all();
      tx.delete(schedules).run();
      return targets.map((target) => {
        const { instance, projectId, selector, intervalMs } = target;
        const previous = saved.find(
          (r) => r.instance === instance && r.projectId === projectId && r.selector === selector,
        );
        const row: Row = previous ?? {
          instance,
          projectId,
          selector,
          intervalMs,
          branch: selector || null,
          state: 'pending',
          lastAt: null,
          nextAt: Date.now(),
          failures: 0,
          error: null,
          analysisId: null,
          keepUntil: null,
        };
        // A cadence change must not drop the retention pin before startup purge.
        if (row.intervalMs !== intervalMs) {
          row.intervalMs = intervalMs;
          row.nextAt = Date.now();
        }
        if (row.state === 'running') {
          row.failures++;
          row.error = 'interrupted';
          // Allow one immediate recovery, then bound crash loops across restarts.
          row.state = row.failures === 1 ? 'pending' : 'failed';
          row.nextAt = Date.now() + (row.failures === 1 ? 0 : delay(row));
        }
        tx.insert(schedules).values(row).run();
        return { row, target };
      });
    },
    { behavior: 'immediate' },
  );
  if (!entries.length) return;
  const stop = new AbortController();
  let timer: NodeJS.Timeout;
  const save = (row: Row, change: Partial<Row>) => {
    db.update(schedules)
      .set(change)
      .where(
        and(
          eq(schedules.instance, row.instance),
          eq(schedules.projectId, row.projectId),
          eq(schedules.selector, row.selector),
        ),
      )
      .run();
    Object.assign(row, change);
  };
  async function run(row: Row, target: ScheduleTarget) {
    save(row, { state: 'running' });
    let analysisId: number | undefined;
    let unchanged = false;
    let error: string | null = null;
    try {
      const request = await prepare(target, stop.signal, (branch) => save(row, { branch }));
      stop.signal.throwIfAborted();
      const { instance, projectId, branch, expectedSha: sha } = request;
      const head = { instance, projectId, branch, sha };
      store.observeHead(head);
      const key = { ...head, algoVersion: ALGO_VERSION, rulesHash: queue.rulesHash };
      analysisId = store.readyAnalysis(key)?.id;
      if (analysisId) {
        request.token = '';
        unchanged = true;
      } else {
        const id = await queue.enqueueScheduled(request);
        if (stop.signal.aborted) return;
        const job = db.select().from(jobs).where(eq(jobs.id, id)).get();
        if (job?.state !== 'done') throw new ScheduleError(job?.errorCode ?? 'job_failed');
        // A force refresh can replace the result during clone cleanup, clearing the job link.
        analysisId = job.analysisId ?? store.readyAnalysis(key)?.id;
        if (!analysisId) throw new ScheduleError('job_failed');
      }
    } catch (e) {
      error =
        e instanceof ScheduleError
          ? e.message
          : e instanceof QueueFull
            ? 'busy_' + e.scope
            : 'internal_error';
    }
    if (stop.signal.aborted) return;
    const lastAt = Date.now();
    const failures = error ? row.failures + 1 : 0;
    const nextAt = lastAt + delay({ ...row, failures });
    save(row, {
      lastAt,
      nextAt,
      failures,
      error,
      state: error ? 'failed' : unchanged ? 'unchanged' : 'updated',
      ...(analysisId && { analysisId, keepUntil: nextAt + 15 * 60_000 }),
    });
    if (error)
      process.stderr.write(
        `worker: scheduled refresh target ${String(targets.indexOf(target) + 1)} failed (${error})\n`,
      );
  }
  function arm(ms: number) {
    timer = setTimeout(
      () =>
        void tick().catch(() => {
          if (stop.signal.aborted) return;
          process.stderr.write('worker: schedule storage error\n');
          arm(60_000);
        }),
      ms,
    );
    timer.unref();
  }
  async function tick() {
    const now = Date.now();
    for (const { row } of entries) {
      // Bound the wait after a backwards wall-clock adjustment, including across restart.
      const limit = now + delay(row);
      if (row.nextAt > limit)
        save(row, {
          nextAt: limit,
          keepUntil: row.keepUntil === null ? null : Math.min(row.keepUntil, limit + 15 * 60_000),
        });
    }
    const first = entries.sort((a, b) => a.row.nextAt - b.row.nextAt)[0];
    if (!first) return;
    if (first.row.nextAt > now) return arm(Math.min(60_000, first.row.nextAt - now));
    await run(first.row, first.target);
    if (!stop.signal.aborted) arm(1000 + Math.floor(Math.random() * 4000));
  }
  arm(0);
  return () => {
    stop.abort();
    clearTimeout(timer);
  };
}
