import { createHmac, randomBytes } from 'node:crypto';

/**
 * The single GitLab HTTP client of the web app (PLAN §3): base URL from the session, timeouts,
 * pagination, redirects never followed, errors normalized. The token only ever travels in request
 * headers; it is held in a private field and never appears in errors or messages.
 */

export type GitLabErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'redirect'
  | 'timeout'
  | 'unreachable'
  | 'rate_limited'
  | 'server_error'
  | 'bad_response';

export class GitLabError extends Error {
  readonly code: GitLabErrorCode;
  /** HTTP status returned by GitLab, when there was one. */
  readonly status: number | null;
  constructor(code: GitLabErrorCode, message: string, status: number | null = null) {
    super(message);
    this.name = 'GitLabError';
    this.code = code;
    this.status = status;
  }
}

export type Query = Record<string, string | number | boolean | undefined>;

export interface Page<T> {
  items: T[];
  nextPage: number | null;
}

export interface GitLabClientOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  /** Overall deadline of the operation using this client (every request stops when it fires). */
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

export const DEFAULT_TIMEOUT_MS = 10_000;
/** How long a git `info/refs` answer is reused for the same token, instance and project. */
export const CODE_DOWNLOAD_CACHE_MS = 5 * 60_000;
const CODE_DOWNLOAD_CACHE_SIZE = 1000;
/** Per-process key: cache entries are keyed by an HMAC, never by the token itself. */
const CACHE_KEY = randomBytes(32);
const codeDownloadCache = new Map<string, { value: boolean | null; expires: number }>();
/**
 * Probes in flight, shared by concurrent callers so one answer costs one git request. A probe has
 * its own network timeout (not a caller's deadline) and is aborted once nobody waits for it.
 */
interface InFlightProbe {
  promise: Promise<boolean | null>;
  controller: AbortController;
  waiters: number;
}
const codeDownloadInFlight = new Map<string, InFlightProbe>();
const MAX_PER_PAGE = 100;

function statusError(response: Response): GitLabError {
  const { status } = response;
  if (status >= 300 && status < 400) {
    // The target is not echoed: it is attacker-influenced and may carry credentials.
    return new GitLabError(
      'redirect',
      `The GitLab instance answered with a redirect (HTTP ${String(status)}). Redirects are not followed: check that the instance URL is exact.`,
      status,
    );
  }
  if (status === 401) {
    return new GitLabError(
      'unauthorized',
      'GitLab rejected the token: it is invalid, expired or revoked.',
      status,
    );
  }
  if (status === 403) {
    return new GitLabError('forbidden', 'GitLab refused access with this token.', status);
  }
  if (status === 404) return new GitLabError('not_found', 'Not found on GitLab.', status);
  if (status === 429) {
    return new GitLabError(
      'rate_limited',
      'GitLab is rate limiting requests; retry later.',
      status,
    );
  }
  if (status >= 500) {
    return new GitLabError(
      'server_error',
      `GitLab answered with an error (HTTP ${String(status)}).`,
      status,
    );
  }
  return new GitLabError(
    'bad_response',
    `Unexpected answer from GitLab (HTTP ${String(status)}).`,
    status,
  );
}

function parseNextPage(value: string | null): number | null {
  if (!value) return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export class GitLabClient {
  readonly baseUrl: string;
  readonly #token: string;
  readonly #timeoutMs: number;
  readonly #deadline: AbortSignal | undefined;
  readonly #fetch: typeof fetch;

  constructor(options: GitLabClientOptions) {
    this.baseUrl = options.baseUrl;
    this.#token = options.token;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#deadline = options.signal;
    this.#fetch = options.fetch ?? fetch;
  }

  /** Never serialize the token, even by accident. */
  toJSON(): { baseUrl: string } {
    return { baseUrl: this.baseUrl };
  }

  apiUrl(path: string, query: Query = {}): URL {
    if (!path.startsWith('/') || path.includes('..') || path.includes('?')) {
      throw new Error(`invalid GitLab API path: ${path}`);
    }
    const url = new URL(`${this.baseUrl}/api/v4${path}`);
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    }
    return url;
  }

  async #send(url: URL, headers: Record<string, string>, stop = this.#deadline): Promise<Response> {
    try {
      return await this.#fetch(url, {
        method: 'GET',
        headers,
        redirect: 'manual',
        cache: 'no-store',
        signal: stop
          ? AbortSignal.any([AbortSignal.timeout(this.#timeoutMs), stop])
          : AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (err) {
      if (this.#deadline?.aborted) {
        throw new GitLabError('timeout', 'The GitLab instance is too slow: try again later.');
      }
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new GitLabError(
          'timeout',
          `The GitLab instance did not answer within ${String(this.#timeoutMs / 1000)} s.`,
        );
      }
      throw new GitLabError('unreachable', `Could not reach the GitLab instance ${this.baseUrl}.`);
    }
  }

  async #request(path: string, query: Query): Promise<Response> {
    const response = await this.#send(this.apiUrl(path, query), {
      Accept: 'application/json',
      'PRIVATE-TOKEN': this.#token,
    });
    // `redirect: 'manual'` yields the 3xx itself (Node) or an opaque redirect (browsers).
    if (response.type === 'opaqueredirect' || !response.ok) {
      await response.body?.cancel();
      throw statusError(response);
    }
    return response;
  }

  async #json(response: Response): Promise<unknown> {
    try {
      return (await response.json()) as unknown;
    } catch (err) {
      // The body is read under the same signals as the request.
      if (
        this.#deadline?.aborted ||
        (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError'))
      ) {
        throw new GitLabError('timeout', 'The GitLab instance is too slow: try again later.');
      }
      throw new GitLabError('bad_response', 'GitLab returned a response that is not JSON.');
    }
  }

  async get(path: string, query: Query = {}): Promise<unknown> {
    return this.#json(await this.#request(path, query));
  }

  /** One page of a list endpoint (offset pagination, `X-Next-Page`). */
  async getPage(path: string, query: Query, page: number, perPage: number): Promise<Page<unknown>> {
    const response = await this.#request(path, {
      ...query,
      page,
      per_page: Math.min(perPage, MAX_PER_PAGE),
    });
    const body = await this.#json(response);
    if (!Array.isArray(body)) {
      throw new GitLabError('bad_response', 'GitLab returned an unexpected list format.');
    }
    return {
      items: body as unknown[],
      nextPage: parseNextPage(response.headers.get('x-next-page')),
    };
  }

  /** Every page, up to `limit` items; `truncated` tells whether more were available. */
  async getAll(
    path: string,
    query: Query,
    limit: number,
  ): Promise<{ items: unknown[]; truncated: boolean }> {
    const items: unknown[] = [];
    let page: number | null = 1;
    while (page !== null) {
      const result: Page<unknown> = await this.getPage(path, query, page, MAX_PER_PAGE);
      items.push(...result.items);
      if (items.length > limit) return { items: items.slice(0, limit), truncated: true };
      if (result.nextPage !== null && result.nextPage <= page) break;
      page = result.nextPage;
    }
    return { items, truncated: false };
  }

  /**
   * Checks that the token may download a repository's code over git HTTP (read_repository or a
   * fine-grained equivalent): `info/refs` of the smart protocol. URL built from the instance base
   * URL and a project path (read from the API, checked against a strict pattern), so the token
   * only goes to the instance's own origin.
   * true = allowed. false = the token is not accepted for git (401: GitLab authenticates git
   * clients only with a token holding a code scope; the token itself is known valid). null =
   * inconclusive, including 403/404: a refusal for this project (role, protocol restricted to
   * SSH, IP restriction...) says nothing about the token's scopes.
   * Sent as the token's user (`username` from `/user`, as GitLab documents for git over HTTPS),
   * never as a fixed account name.
   * Answers are cached a few minutes and concurrent probes are shared: every refused attempt
   * counts against the instance's git authentication ban (Rack::Attack) for this server's IP.
   */
  async canDownloadCode(projectPath: string, username: string): Promise<boolean | null> {
    if (!/^[\w.-]+(?:\/[\w.-]+)+$/.test(projectPath) || projectPath.includes('..')) return null;
    if (!/^[\w.-]+$/.test(username)) return null;
    const key = createHmac('sha256', CACHE_KEY)
      .update(`${this.baseUrl}\n${projectPath}\n${username}\n${this.#token}`)
      .digest('base64url');
    const now = Date.now();
    const cached = codeDownloadCache.get(key);
    if (cached && cached.expires > now) return cached.value;
    codeDownloadCache.delete(key);
    const deadline = this.#deadline;
    if (deadline?.aborted) return null;

    let entry = codeDownloadInFlight.get(key);
    if (!entry) {
      const controller = new AbortController();
      const promise = this.#probeCode(projectPath, username, key, controller.signal);
      const created: InFlightProbe = { promise, controller, waiters: 0 };
      void promise.finally(() => {
        if (codeDownloadInFlight.get(key) === created) codeDownloadInFlight.delete(key);
      });
      codeDownloadInFlight.set(key, created);
      entry = created;
    }
    const probe = entry;
    probe.waiters += 1;
    try {
      if (!deadline) return await probe.promise;
      if (deadline.aborted) return null; // may have fired while the probe started
      // Each caller stops at its own deadline; the probe goes on for the others.
      return await new Promise<boolean | null>((resolve) => {
        const onAbort = () => resolve(null);
        deadline.addEventListener('abort', onAbort, { once: true });
        void probe.promise.then((value) => {
          deadline.removeEventListener('abort', onAbort);
          resolve(value);
        });
      });
    } finally {
      probe.waiters -= 1;
      if (probe.waiters === 0 && !probe.controller.signal.aborted) {
        probe.controller.abort(); // no-op when already answered
        if (codeDownloadInFlight.get(key) === probe) codeDownloadInFlight.delete(key);
      }
    }
  }

  async #probeCode(
    projectPath: string,
    username: string,
    key: string,
    stop: AbortSignal,
  ): Promise<boolean | null> {
    const url = new URL(`${this.baseUrl}/${projectPath}.git/info/refs`);
    url.searchParams.set('service', 'git-upload-pack');
    const basic = Buffer.from(`${username}:${this.#token}`).toString('base64');
    let response: Response;
    try {
      response = await this.#send(
        url,
        { Authorization: `Basic ${basic}`, 'Git-Protocol': 'version=2' },
        stop,
      );
    } catch {
      return null; // not cached: unreachable or too slow says nothing
    }
    try {
      await response.body?.cancel();
    } catch {
      // the status is already known
    }
    if (stop.aborted) return null; // abandoned: never overwrite a newer probe's answer
    const value = response.status === 200 ? true : response.status === 401 ? false : null;
    if (codeDownloadCache.size >= CODE_DOWNLOAD_CACHE_SIZE) {
      const oldest = codeDownloadCache.keys().next();
      if (!oldest.done) codeDownloadCache.delete(oldest.value);
    }
    codeDownloadCache.set(key, { value, expires: Date.now() + CODE_DOWNLOAD_CACHE_MS });
    return value;
  }
}
