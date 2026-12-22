import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  isFullSha,
  isValidBranchName,
  isValidProjectPath,
  normalizeInstanceUrl,
} from '@whodidwhat/core/shared';
import { checkHealth, type HealthConfig } from './health.js';
import { type JobQueue, QueueFull } from './queue.js';
import type { Store } from './store.js';

/**
 * Internal HTTP API of the worker, reachable only on the compose network (no published port).
 * Every route but /health requires `Authorization: Bearer <WORKER_INTERNAL_SECRET>`.
 *
 * - `POST /jobs` {instance, projectId, projectPath, branch, expectedSha, userId, username, token, force?}:
 *   queue (or join this requester's) analysis. The token is held in memory until the clone ends
 *   or the job expires in the queue.
 * - `POST /heads` {instance, projectId, branch, sha}: the branch head the web app just saw;
 *   analyses of other shas are deleted 15 minutes later.
 */

export interface AppDeps {
  health: HealthConfig;
  secret: string;
  allowedInstances: readonly string[];
  queue: JobQueue;
  store: Store;
}

const MAX_BODY_BYTES = 16 * 1024;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function authorized(req: IncomingMessage, secret: string): boolean {
  const header = req.headers.authorization ?? '';
  const given = header.startsWith('Bearer ') ? header.slice(7) : '';
  return timingSafeEqual(digest(given), digest(secret)) && given.length > 0;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!(req.headers['content-type'] ?? '').startsWith('application/json'))
    throw new HttpError(415, 'bad_request');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'too_large');
    chunks.push(chunk as Buffer);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad_request');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    throw new HttpError(400, 'bad_request');
  return body as Record<string, unknown>;
}

function str(v: unknown): string {
  if (typeof v !== 'string') throw new HttpError(400, 'bad_request');
  return v;
}

function positiveId(v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1)
    throw new HttpError(400, 'bad_request');
  return v;
}

/** Normalized instance that must be on the worker's own allowlist. */
function instance(v: unknown, allowed: readonly string[]): string {
  let normalized: string;
  try {
    normalized = normalizeInstanceUrl(str(v), true);
  } catch {
    throw new HttpError(400, 'bad_request');
  }
  if (!allowed.includes(normalized)) throw new HttpError(403, 'instance_not_allowed');
  return normalized;
}

function branch(v: unknown): string {
  const b = str(v);
  if (!isValidBranchName(b)) throw new HttpError(400, 'bad_request');
  return b;
}

function sha(v: unknown): string {
  const s = str(v);
  if (!isFullSha(s)) throw new HttpError(400, 'bad_request');
  return s;
}

export function createApp(deps: AppDeps): Server {
  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = (req.url ?? '').split('?')[0];
    if (req.method === 'GET' && path === '/health') {
      const report = await checkHealth(deps.health);
      send(res, report.status === 'ok' ? 200 : 503, report);
      return;
    }
    if (path !== '/jobs' && path !== '/heads') throw new HttpError(404, 'not_found');
    if (!authorized(req, deps.secret)) throw new HttpError(401, 'unauthorized');
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
    const body = await readJson(req);
    if (path === '/heads') {
      deps.store.observeHead({
        instance: instance(body.instance, deps.allowedInstances),
        projectId: positiveId(body.projectId),
        branch: branch(body.branch),
        sha: sha(body.sha),
      });
      send(res, 200, { ok: true });
      return;
    }
    const projectPath = str(body.projectPath);
    const username = str(body.username);
    const token = str(body.token);
    if (!isValidProjectPath(projectPath) || !/^[\w.-]{1,255}$/.test(username)) {
      throw new HttpError(400, 'bad_request');
    }
    if (!/^[\x21-\x7e]{8,512}$/.test(token)) throw new HttpError(400, 'bad_request');
    const inst = instance(body.instance, deps.allowedInstances);
    if (!inst.startsWith('https://')) throw new HttpError(400, 'protocol_refused');
    if (body.force !== undefined && typeof body.force !== 'boolean')
      throw new HttpError(400, 'bad_request');
    let result;
    try {
      result = deps.queue.enqueue({
        instance: inst,
        projectId: positiveId(body.projectId),
        projectPath,
        branch: branch(body.branch),
        expectedSha: sha(body.expectedSha),
        force: body.force === true,
        userId: positiveId(body.userId),
        username,
        token,
      });
    } catch (err) {
      if (err instanceof QueueFull) {
        res.setHeader('Retry-After', String(err.retryAfter));
        throw new HttpError(429, `busy_${err.scope}`);
      }
      throw err;
    }
    send(res, 202, result);
  };
  return createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) send(res, err.status, { error: err.code });
      else {
        process.stderr.write(`worker: unexpected error: ${(err as Error).name}\n`);
        send(res, 500, { error: 'internal_error' });
      }
    });
  });
}
