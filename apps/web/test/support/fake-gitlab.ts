/**
 * Fake GitLab instance for unit and end-to-end tests, served under a sub-path (`/gitlab`) like an
 * instance behind a reverse proxy. Only erasable TypeScript, so Node runs it directly.
 *
 * - `<base>/api/v4/...`: the REST endpoints the app uses (offset pagination, scope enforcement).
 * - `<base>/<project path>.git/info/refs`: git smart-HTTP probe (read_repository).
 * - `/moved/...`: answers every request with a redirect (an instance URL that is not exact).
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { handleGit, headSha } from '../../../worker/test/support/git-http.ts';

export const FAKE_BASE = '/gitlab';
export const MOVED_BASE = '/moved';

interface Token {
  user: number;
  /** null: `/personal_access_tokens/self` answers 404 (fine-grained or unavailable). */
  scopes: string[] | null;
  /** Rights when scopes are unknown (fine-grained tokens). */
  api?: boolean;
  code?: boolean;
  active?: boolean;
  /** Fine-grained token whose git probe succeeds on public projects only. */
  publicCode?: boolean;
  /** Its user is Guest everywhere: every private repository is refused (403). */
  guest?: boolean;
}

export const TOKENS: Record<string, Token> = {
  'glpat-good-token-0001': { user: 1, scopes: ['read_api', 'read_repository'] },
  'glpat-api-token-00001': { user: 1, scopes: ['api'] },
  'glpat-no-repo-token-1': { user: 1, scopes: ['read_api'] },
  'glpat-read-user-only1': { user: 1, scopes: ['read_user'] },
  'glpat-repo-only-token': { user: 1, scopes: ['read_repository'] },
  'glpat-revoked-token-1': { user: 1, scopes: ['read_api', 'read_repository'], active: false },
  'glpat-fine-grained-ok': { user: 1, scopes: null, api: true, code: true },
  'glpat-fine-grained-no': { user: 1, scopes: null, api: true, code: false },
  'glpat-project-bot-tok': { user: 2, scopes: ['read_api', 'read_repository'] },
  'glpat-bot-api-scope-1': { user: 2, scopes: ['api'] },
  'glpat-fine-public-yes': { user: 1, scopes: null, api: true, code: false, publicCode: true },
  'glpat-fine-guest-only': { user: 1, scopes: null, api: true, code: true, guest: true },
};

const USERS: Record<number, Record<string, unknown>> = {
  1: { id: 1, username: 'alice', name: 'Alice Martin', avatar_url: null, bot: false },
  2: { id: 2, username: 'project_42_bot', name: 'whodidwhat bot', avatar_url: null, bot: true },
};

interface Group {
  id: number;
  name: string;
  path: string;
  parent: number | null;
  /** Not visible to the token's user (its subgroup 51 is shared on its own). */
  hidden?: boolean;
}
interface Project {
  id: number;
  name: string;
  path: string;
  group: number | null;
  namespace: string;
  default_branch: string | null;
  branches: string[];
  archived?: boolean;
  member?: boolean;
  visibility?: 'public' | 'internal' | 'private';
  /** The user's role (default 30, Developer); below 20 (Reporter) a private repository is refused. */
  access?: number;
  /** Project visible, repository refused (403), e.g. repository access restricted to members. */
  repoForbidden?: boolean;
}

const GROUPS: Group[] = [
  { id: 10, name: 'Platform', path: 'platform', parent: null },
  { id: 11, name: 'Tools', path: 'tools', parent: 10 },
  { id: 12, name: 'Infra', path: 'infra', parent: 10 },
  { id: 20, name: 'Data', path: 'data', parent: null },
  { id: 30, name: 'Mobile', path: 'mobile', parent: null },
  { id: 50, name: 'Partners', path: 'partners', parent: null, hidden: true },
  { id: 51, name: 'Shared', path: 'shared', parent: 50 },
];

const BRANCHES = ['main', 'develop', 'release/1.0', 'release/2.0', 'feature/login'];

const PROJECTS: Project[] = [
  {
    id: 101,
    name: 'api',
    path: 'api',
    group: 10,
    namespace: 'platform',
    default_branch: 'main',
    branches: BRANCHES,

    visibility: 'public',
  },
  {
    id: 102,
    name: 'web',
    path: 'web',
    group: 10,
    namespace: 'platform',
    default_branch: 'main',
    branches: ['main', 'next'],
    access: 10, // Guest: its repository is refused whatever the token's scopes
  },
  {
    id: 111,
    name: 'cli',
    path: 'cli',
    group: 11,
    namespace: 'platform/tools',
    default_branch: 'develop',
    branches: ['develop', 'main'],
  },
  {
    id: 112,
    name: 'linters',
    path: 'linters',
    group: 11,
    namespace: 'platform/tools',
    default_branch: 'main',
    branches: ['main'],
    archived: true,
  },
  {
    id: 121,
    name: 'terraform',
    path: 'terraform',
    group: 12,
    namespace: 'platform/infra',
    default_branch: 'main',
    branches: ['main'],
  },
  {
    id: 201,
    name: 'pipeline',
    path: 'pipeline',
    group: 20,
    namespace: 'data',
    default_branch: 'main',
    branches: ['main'],
  },
  {
    id: 202,
    name: 'warehouse',
    path: 'warehouse',
    group: 20,
    namespace: 'data',
    default_branch: null,
    branches: [],
  },
  {
    id: 301,
    name: 'ios',
    path: 'ios',
    group: 30,
    namespace: 'mobile',
    default_branch: 'main',
    branches: ['main'],
    member: false,
  },
  {
    id: 511,
    name: 'contracts',
    path: 'contracts',
    group: 51,
    namespace: 'partners/shared',
    default_branch: 'main',
    branches: ['main'],
    repoForbidden: true,
  },
  {
    id: 401,
    name: 'dotfiles',
    path: 'dotfiles',
    group: null,
    namespace: 'alice',
    default_branch: 'main',
    branches: ['main'],
  },
];

function groupFullPath(g: Group): string {
  const parent = g.parent === null ? undefined : GROUPS.find((x) => x.id === g.parent);
  return parent ? `${groupFullPath(parent)}/${g.path}` : g.path;
}
function groupFullName(g: Group): string {
  const parent = g.parent === null ? undefined : GROUPS.find((x) => x.id === g.parent);
  return parent ? `${groupFullName(parent)} / ${g.name}` : g.name;
}

function groupJson(g: Group) {
  return {
    id: g.id,
    name: g.name,
    path: g.path,
    full_path: groupFullPath(g),
    full_name: groupFullName(g),
    parent_id: g.parent,
  };
}

export function renameProject(id: number, name: string) {
  const project = PROJECTS.find((p) => p.id === id);
  if (project) project.name = name;
}

function projectJson(p: Project, base: string) {
  const path = `${p.namespace}/${p.path}`;
  const nsName =
    p.group === null
      ? 'Alice Martin'
      : groupFullName(GROUPS.find((g) => g.id === p.group) as Group);
  return {
    id: p.id,
    name: p.name,
    path: p.path,
    path_with_namespace: path,
    name_with_namespace: `${nsName} / ${p.name}`,
    default_branch: p.default_branch,
    web_url: `${base}/${path}`,
    // Deliberately bogus: the app must never use API-provided clone URLs.
    http_url_to_repo: `https://evil.example.com/${path}.git`,
    archived: p.archived === true,
    visibility: p.visibility ?? 'private',
  };
}

function descendants(groupId: number): number[] {
  const out = [groupId];
  for (const g of GROUPS) if (g.parent === groupId) out.push(...descendants(g.id));
  return out;
}

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function paginate(res: ServerResponse, items: unknown[], url: URL) {
  const page = Math.max(1, Number(url.searchParams.get('page') ?? '1'));
  const perPage = Math.min(100, Math.max(1, Number(url.searchParams.get('per_page') ?? '20')));
  const slice = items.slice((page - 1) * perPage, page * perPage);
  const hasNext = page * perPage < items.length;
  send(res, 200, slice, {
    'X-Page': String(page),
    'X-Per-Page': String(perPage),
    'X-Next-Page': hasNext ? String(page + 1) : '',
    'X-Total': String(items.length),
  });
}

/** Per-token refusals set by tests: `${token}:${projectId}` answers 404, like a removed member. */
const REVOKED = new Set<string>();

export function setProjectAccess(token: string, projectId: number, allowed: boolean): void {
  if (allowed) REVOKED.delete(`${token}:${String(projectId)}`);
  else REVOKED.add(`${token}:${String(projectId)}`);
}

/** This project's branch endpoint fails (HTTP 500), to test that a failed check denies. */
export const FAILING_PROJECT = 101_500;

/** Branch heads moved by tests (rebase, force-push); others are derived from the names. */
const HEADS = new Map<string, string>();

export function setBranchHead(projectId: number, branch: string, sha: string | null): void {
  if (sha === null) HEADS.delete(`${String(projectId)}:${branch}`);
  else HEADS.set(`${String(projectId)}:${branch}`, sha);
}

function branchHead(p: Project, name: string, reposDir: string | undefined): string {
  const moved = HEADS.get(`${String(p.id)}:${name}`);
  if (moved) return moved;
  const repo = reposDir === undefined ? null : join(reposDir, `${p.namespace}/${p.path}.git`);
  if (repo !== null && existsSync(repo)) {
    try {
      return headSha(repo, name);
    } catch {
      // branch not in the repository: fall through
    }
  }
  return createHash('sha1')
    .update(`${String(p.id)}:${name}`)
    .digest('hex');
}

const matches = (search: string | null, ...values: string[]) =>
  !search || values.some((v) => v.toLowerCase().includes(search.toLowerCase()));

export interface FakeGitLab {
  server: Server;
  /** e.g. http://127.0.0.1:12345/gitlab */
  url: string;
  /** e.g. http://127.0.0.1:12345/moved (every request redirected) */
  movedUrl: string;
  origin: string;
  /** Requests seen (method, path, whether a token header was present). */
  requests: { method: string; path: string; authorization?: string }[];
  close: () => Promise<void>;
}

function handle(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string,
  log: FakeGitLab['requests'],
  reposDir?: string,
) {
  const url = new URL(req.url ?? '/', origin);
  log.push({
    method: req.method ?? 'GET',
    path: url.pathname,
    authorization: req.headers.authorization,
  });
  const base = `${origin}${FAKE_BASE}`;

  if (url.pathname.startsWith(`${MOVED_BASE}/`)) {
    res.writeHead(301, { Location: `${base}${url.pathname.slice(MOVED_BASE.length)}` });
    res.end();
    return;
  }
  if (!url.pathname.startsWith(`${FAKE_BASE}/`))
    return send(res, 404, { message: '404 Not Found' });
  const path = url.pathname.slice(FAKE_BASE.length);

  // git smart HTTP probe
  const git = /^\/(.+)\.git\/(?:info\/refs|git-upload-pack)$/.exec(path);
  if (git) {
    const auth = req.headers.authorization ?? '';
    const decoded = auth.startsWith('Basic ')
      ? Buffer.from(auth.slice(6), 'base64').toString()
      : '';
    const colon = decoded.indexOf(':');
    const token = TOKENS[decoded.slice(colon + 1)];
    const project = PROJECTS.find((p) => `${p.namespace}/${p.path}` === git[1]);
    // Like GitLab, a token is accepted with any non-empty username.
    if (!token || token.active === false || colon < 1) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="GitLab"' });
      return res.end();
    }
    if (!project) return send(res, 404, {});
    const code =
      token.scopes === null
        ? token.code === true
        : token.scopes.some((s) => ['api', 'read_repository', 'write_repository'].includes(s));
    // Public repositories answer anonymous-like requests whatever the token's rights.
    const isPublic = project.visibility === 'public';
    if (!code && !(token.publicCode === true && isPublic)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="GitLab"' });
      return res.end('HTTP Basic: Access denied');
    }
    // Refusals for this project only: role below Reporter, HTTP disabled for the group (SSH only).
    const refused = (project.access ?? 30) < 20 || project.repoForbidden === true || token.guest;
    if (refused === true && !isPublic) {
      res.writeHead(403);
      return res.end('You are not allowed to download code from this project.');
    }

    // With real repositories (end-to-end tests), serve the clone itself.
    if (reposDir !== undefined && existsSync(join(reposDir, `${git[1]}.git`))) {
      return handleGit(req, res, path, reposDir, () => true);
    }
    res.writeHead(200, { 'Content-Type': 'application/x-git-upload-pack-advertisement' });
    return res.end('001e# service=git-upload-pack\n0000');
  }

  if (!path.startsWith('/api/v4/')) return send(res, 404, { message: '404 Not Found' });
  const api = path.slice('/api/v4'.length);
  const header = req.headers['private-token'];
  const token = typeof header === 'string' ? TOKENS[header] : undefined;
  if (!token || token.active === false) return send(res, 401, { message: '401 Unauthorized' });
  const canApi =
    token.scopes === null
      ? token.api === true
      : token.scopes.some((s) => s === 'api' || s === 'read_api');
  const user = USERS[token.user];

  if (api === '/user') {
    if (!canApi && !(token.scopes ?? []).includes('read_user')) {
      return send(res, 403, { error: 'insufficient_scope' });
    }
    return send(res, 200, user);
  }
  if (api === '/personal_access_tokens/self') {
    if (token.scopes === null) return send(res, 404, { message: '404 Not Found' });
    return send(res, 200, {
      id: 7,
      name: 'whodidwhat',
      revoked: false,
      active: true,
      scopes: token.scopes,
      expires_at: '2027-01-31',
      user_id: token.user,
    });
  }
  if (!canApi) return send(res, 403, { error: 'insufficient_scope' });

  const search = url.searchParams.get('search');
  if (api === '/groups') {
    const top = url.searchParams.get('top_level_only') === 'true';
    const list = GROUPS.filter(
      (g) => !g.hidden && (!top || g.parent === null) && matches(search, g.name, g.path),
    )
      .sort((a, b) => groupFullPath(a).localeCompare(groupFullPath(b)))
      .map(groupJson);
    return paginate(res, list, url);
  }
  let m = /^\/groups\/(\d+)\/subgroups$/.exec(api);
  if (m) {
    const id = Number(m[1]);
    if (!GROUPS.some((g) => g.id === id)) return send(res, 404, { message: '404 Group Not Found' });
    return paginate(
      res,
      GROUPS.filter((g) => g.parent === id)
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(groupJson),
      url,
    );
  }
  m = /^\/groups\/(\d+)\/projects$/.exec(api);
  if (m) {
    const id = Number(m[1]);
    if (!GROUPS.some((g) => g.id === id)) return send(res, 404, { message: '404 Group Not Found' });
    const ids = url.searchParams.get('include_subgroups') === 'true' ? descendants(id) : [id];
    const list = PROJECTS.filter((p) => p.group !== null && ids.includes(p.group)).map((p) =>
      projectJson(p, base),
    );
    return paginate(res, list, url);
  }
  if (api === '/projects') {
    const membership = url.searchParams.get('membership') === 'true';
    const list = PROJECTS.filter(
      (p) =>
        (!membership || p.member !== false) && matches(search, p.name, `${p.namespace}/${p.path}`),
    ).map((p) => projectJson(p, base));
    return paginate(res, list, url);
  }
  const revoked = /^\/projects\/(\d+)/.exec(api);
  if (revoked && REVOKED.has(`${String(req.headers['private-token'] ?? '')}:${revoked[1] ?? ''}`)) {
    return send(res, 404, { message: '404 Project Not Found' });
  }
  if (revoked && Number(revoked[1]) === FAILING_PROJECT) {
    return send(res, 500, { message: '500 Internal Server Error' });
  }
  m = /^\/projects\/(\d+)$/.exec(api);
  if (m) {
    const p = PROJECTS.find((x) => x.id === Number(m?.[1]) && x.member !== false);
    return p
      ? send(res, 200, projectJson(p, base))
      : send(res, 404, { message: '404 Project Not Found' });
  }
  m = /^\/projects\/(\d+)\/repository\/branches(?:\/(.+))?$/.exec(api);
  if (m) {
    const p = PROJECTS.find((x) => x.id === Number(m?.[1]) && x.member !== false);
    if (!p) return send(res, 404, { message: '404 Project Not Found' });
    if (p.repoForbidden) return send(res, 403, { message: '403 Forbidden' });
    const toJson = (name: string) => ({
      name,
      default: name === p.default_branch,
      commit: { id: branchHead(p, name, reposDir) },
    });
    if (m[2] !== undefined) {
      const name = decodeURIComponent(m[2]);
      return p.branches.includes(name)
        ? send(res, 200, toJson(name))
        : send(res, 404, { message: '404 Branch Not Found' });
    }
    return paginate(res, p.branches.filter((b) => matches(search, b)).map(toJson), url);
  }
  return send(res, 404, { message: '404 Not Found' });
}

export interface FakeGitLabOptions {
  /** Serve over HTTPS with this certificate (the clone only accepts HTTPS). */
  tls?: { key: string; cert: string };
  /** Bare repositories `<namespace>/<path>.git` served to git clients (smart HTTP). */
  reposDir?: string;
}

export async function startFakeGitLab(
  port = 0,
  host = '127.0.0.1',
  opts: FakeGitLabOptions = {},
): Promise<FakeGitLab> {
  const requests: FakeGitLab['requests'] = [];
  let origin = '';
  const listener = (req: IncomingMessage, res: ServerResponse) =>
    handle(req, res, origin, requests, opts.reposDir);
  const server: Server = opts.tls
    ? createHttpsServer({ key: opts.tls.key, cert: opts.tls.cert }, listener)
    : createServer(listener);
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const { port: actual } = server.address() as AddressInfo;
  origin = `${opts.tls ? 'https' : 'http'}://${host}:${String(actual)}`;
  return {
    server,
    origin,
    url: `${origin}${FAKE_BASE}`,
    movedUrl: `${origin}${MOVED_BASE}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// `node test/support/fake-gitlab.ts <port>`: standalone server for the e2e tests.
// `node test/support/fake-gitlab.ts <port> [<tls dir> <repos dir>]`: standalone server for the
// end-to-end tests (HTTPS with the certificate of <tls dir>, real repositories of <repos dir>).
if (import.meta.url === `file://${process.argv[1] ?? ''}`) {
  const [, , port = '4010', tlsDir, reposDir] = process.argv;
  const { readFileSync } = await import('node:fs');
  const fake = await startFakeGitLab(Number(port), '127.0.0.1', {
    ...(tlsDir
      ? {
          tls: {
            key: readFileSync(join(tlsDir, 'key.pem'), 'utf8'),
            cert: readFileSync(join(tlsDir, 'cert.pem'), 'utf8'),
          },
        }
      : {}),
    ...(reposDir ? { reposDir } : {}),
  });
  process.stdout.write(`fake GitLab listening on ${fake.url}\n`);
}
