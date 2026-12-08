import type { SessionUser, TokenRights } from '../session';
import { GitLabError, type GitLabClient } from './client';

/**
 * Token rights detection (PLAN §3). Required: read the API (`read_api`) and download code
 * (`read_repository`). Legacy scopes come from `GET /personal_access_tokens/self` (personal,
 * group and project access tokens). When it is unavailable or the token is fine-grained (scopes
 * we do not know), the rights are probed: list a project through the API, then fetch its git refs.
 */

export type TokenRejectionCode = 'invalid_token' | 'missing_scope';

export class TokenRejected extends Error {
  readonly code: TokenRejectionCode;
  readonly missing: string[];
  constructor(code: TokenRejectionCode, message: string, missing: string[] = []) {
    super(message);
    this.name = 'TokenRejected';
    this.code = code;
    this.missing = missing;
  }
}

export interface TokenInfo {
  user: SessionUser;
  rights: TokenRights;
}

/** Scopes of classic tokens; anything else means a fine-grained token, so we probe. */
const LEGACY_SCOPES = new Set([
  'api',
  'read_api',
  'read_user',
  'read_repository',
  'write_repository',
  'read_registry',
  'write_registry',
  'read_virtual_registry',
  'write_virtual_registry',
  'sudo',
  'admin_mode',
  'create_runner',
  'manage_runner',
  'ai_features',
  'k8s_proxy',
  'read_service_ping',
  'self_rotate',
  'read_observability',
  'write_observability',
]);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

const SCOPE_HELP: Record<string, string> = {
  read_api: 'read_api (to list groups, projects and branches)',
  read_repository: 'read_repository (to download the code)',
};

function missingScopes(missing: string[]): TokenRejected {
  const list = missing.map((s) => SCOPE_HELP[s] ?? s).join(' and ');
  return new TokenRejected(
    'missing_scope',
    `This token is missing the ${list} ${missing.length > 1 ? 'scopes' : 'scope'}. Create a token with read_api and read_repository.`,
    missing,
  );
}

function parseUser(body: unknown): SessionUser {
  if (!isObject(body) || typeof body.id !== 'number' || typeof body.username !== 'string') {
    throw new GitLabError('bad_response', 'GitLab returned an unexpected user format.');
  }
  return {
    id: body.id,
    username: body.username,
    name: typeof body.name === 'string' && body.name !== '' ? body.name : body.username,
    avatarUrl: typeof body.avatar_url === 'string' ? body.avatar_url : null,
    bot: body.bot === true,
  };
}

async function selfScopes(
  client: GitLabClient,
): Promise<{ scopes: string[]; expiresAt: string | null } | null> {
  let body: unknown;
  try {
    body = await client.get('/personal_access_tokens/self');
  } catch (err) {
    if (err instanceof GitLabError && err.code === 'unauthorized') throw invalidToken();
    return null; // endpoint unavailable or refused: fall back to probing
  }
  if (!isObject(body)) return null;
  if (body.active === false || body.revoked === true) throw invalidToken();
  const scopes = Array.isArray(body.scopes)
    ? body.scopes.filter((s): s is string => typeof s === 'string')
    : [];
  if (scopes.length === 0 || !scopes.every((s) => LEGACY_SCOPES.has(s))) return null;
  return { scopes, expiresAt: typeof body.expires_at === 'string' ? body.expires_at : null };
}

function invalidToken(): TokenRejected {
  return new TokenRejected(
    'invalid_token',
    'GitLab rejected the token: it is invalid, expired or revoked.',
  );
}

/** Projects the token's user is a member of (needs API read access). */
async function memberProjects(client: GitLabClient): Promise<unknown[]> {
  const page = await client.getPage(
    '/projects',
    { membership: true, order_by: 'last_activity_at' },
    1,
    20,
  );
  return page.items;
}

/** Reporter: the lowest role that may download a private repository's code. */
const REPORTER = 20;

function accessLevel(project: Record<string, unknown>): number {
  const perms = isObject(project.permissions) ? project.permissions : {};
  const level = (v: unknown) =>
    isObject(v) && typeof v.access_level === 'number' ? v.access_level : 0;
  return Math.max(level(perms.project_access), level(perms.group_access));
}

/**
 * Code download proven on git info/refs of a non-public project where the user's role allows it
 * (a public repository answers whatever the token's rights; a Guest is refused whatever its
 * scopes), so the answer only depends on the token. null when no such project is visible.
 */
async function probeCodeDownload(
  client: GitLabClient,
  projects: unknown[],
): Promise<boolean | null> {
  for (const project of projects) {
    if (!isObject(project) || typeof project.path_with_namespace !== 'string') continue;
    if (project.default_branch === null || project.empty_repo === true) continue;
    if (project.visibility !== 'private' && project.visibility !== 'internal') continue;
    if (accessLevel(project) < REPORTER) continue;
    const allowed = await client.canDownloadCode(project.path_with_namespace);
    if (allowed !== null) return allowed;
  }
  return null;
}

async function probe(client: GitLabClient): Promise<TokenRights> {
  let projects: unknown[];
  try {
    projects = await memberProjects(client);
  } catch (err) {
    if (err instanceof GitLabError && err.code === 'forbidden') {
      return { source: 'probe', scopes: [], readApi: false, readRepository: null, expiresAt: null };
    }
    throw err;
  }
  const readRepository = await probeCodeDownload(client, projects);
  return { source: 'probe', scopes: [], readApi: true, readRepository, expiresAt: null };
}

/** Identifies the token's user and checks its rights; throws TokenRejected when insufficient. */
export async function inspectToken(client: GitLabClient): Promise<TokenInfo> {
  let user: SessionUser;
  try {
    user = parseUser(await client.get('/user'));
  } catch (err) {
    if (err instanceof GitLabError && err.code === 'unauthorized') throw invalidToken();
    // GET /user accepts read_user, read_api and api: a refusal means no API access at all.
    if (err instanceof GitLabError && err.code === 'forbidden') throw missingScopes(['read_api']);
    throw err;
  }

  const self = await selfScopes(client);
  let rights: TokenRights;
  if (self) {
    const has = (s: string) => self.scopes.includes(s);
    let readRepository: boolean | null = has('read_repository') || has('write_repository');
    // `api` implies code download for personal tokens; for group and project tokens (bot users)
    // GitLab does not document it, so it is proven instead.
    if (!readRepository && has('api')) {
      readRepository = user.bot
        ? await probeCodeDownload(client, await memberProjects(client))
        : true;
    }
    rights = {
      source: 'token_self',
      scopes: self.scopes,
      readApi: has('api') || has('read_api'),
      readRepository,
      expiresAt: self.expiresAt,
    };
  } else {
    rights = await probe(client);
  }

  const missing: string[] = [];
  if (!rights.readApi) missing.push('read_api');
  if (rights.readRepository === false) missing.push('read_repository');
  if (missing.length > 0) throw missingScopes(missing);
  return { user, rights };
}
