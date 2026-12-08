/**
 * Test-only git smart-HTTP server over HTTPS (worker tests and the web app's fake GitLab), with a
 * throwaway self-signed certificate generated at start. Only erasable TypeScript, so Node runs it
 * directly. Production never trusts this certificate: tests hand it to git (WDW_GIT_CA_FILE) and
 * Node (NODE_EXTRA_CA_CERTS) explicitly.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';

/** A child environment (cast: the web app's Next.js types make NODE_ENV required). */
const childEnv = (vars: Record<string, string | undefined>) => vars as NodeJS.ProcessEnv;

export interface TestCert {
  key: string;
  cert: string;
  /** PEM file to trust (the self-signed certificate itself). */
  caFile: string;
}

/** Self-signed certificate for 127.0.0.1 / localhost, valid two days. */
export function createTestCert(dir: string): TestCert {
  mkdirSync(dir, { recursive: true });
  const keyFile = join(dir, 'key.pem');
  const certFile = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyFile,
      '-out',
      certFile,
      '-days',
      '2',
      '-subj',
      '/CN=whodidwhat test',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
    ],
    { stdio: 'ignore' },
  );
  return {
    key: readFileSync(keyFile, 'utf8'),
    cert: readFileSync(certFile, 'utf8'),
    caFile: certFile,
  };
}

export interface GitRequestInfo {
  /** Repository path relative to the root, e.g. `group/project.git`. */
  repo: string;
  username: string | null;
  password: string | null;
}

/**
 * Serves `git http-backend` (smart protocol, read-only) for bare repositories under `root`.
 * `authorize` decides per request: true = serve, false = 401 (git then asks GIT_ASKPASS),
 * 'forbidden' = 403, 'missing' = 404.
 */
export function handleGit(
  req: IncomingMessage,
  res: ServerResponse,
  pathInfo: string,
  root: string,
  authorize: (info: GitRequestInfo) => boolean | 'forbidden' | 'missing',
): void {
  const m = /^\/(.+\.git)(\/.*)$/.exec(pathInfo);
  if (!m?.[1] || !m[2] || m[1].includes('..')) {
    res.writeHead(404).end();
    return;
  }
  let username: string | null = null;
  let password: string | null = null;
  const auth = req.headers.authorization ?? '';
  if (auth.startsWith('Basic ')) {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    username = decoded.slice(0, colon);
    password = decoded.slice(colon + 1);
  }
  const verdict = authorize({ repo: m[1], username, password });
  if (verdict === false) {
    res
      .writeHead(401, { 'WWW-Authenticate': 'Basic realm="GitLab"' })
      .end('HTTP Basic: Access denied');
    return;
  }
  if (verdict === 'forbidden') {
    res.writeHead(403).end('forbidden');
    return;
  }
  if (verdict === 'missing') {
    res.writeHead(404).end('not found');
    return;
  }
  const url = new URL(req.url ?? '/', 'https://localhost');
  const child = spawn('git', ['http-backend'], {
    env: childEnv({
      PATH: process.env.PATH,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: '1',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      PATH_INFO: `/${m[1]}${m[2]}`,
      REQUEST_METHOD: req.method ?? 'GET',
      QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: req.headers['content-type'] ?? '',
      HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '',
      GIT_PROTOCOL: String(req.headers['git-protocol'] ?? ''),
      REMOTE_USER: username ?? '',
      REMOTE_ADDR: '127.0.0.1',
    }),
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  req.pipe(child.stdin);
  let head = Buffer.alloc(0);
  let headersDone = false;
  child.stdout.on('data', (chunk: Buffer) => {
    if (headersDone) {
      res.write(chunk);
      return;
    }
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf('\r\n\r\n');
    if (end === -1) return;
    headersDone = true;
    let status = 200;
    const headers: Record<string, string> = {};
    for (const line of head.subarray(0, end).toString('latin1').split('\r\n')) {
      const colon = line.indexOf(':');
      const name = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (name.toLowerCase() === 'status') status = Number(value.split(' ')[0]);
      else headers[name] = value;
    }
    res.writeHead(status, headers);
    res.write(head.subarray(end + 4));
  });
  child.on('close', () => {
    if (!headersDone) res.writeHead(500);
    res.end();
  });
}

export interface FixtureCommit {
  author: string;
  email: string;
  /** ISO date (author and committer). */
  date: string;
  files: Record<string, string | null>;
  message?: string;
}

/** Creates a bare repository at `<root>/<repo>` with the given linear history on `branch`. */
export function createBareRepo(
  root: string,
  repo: string,
  branch: string,
  history: FixtureCommit[],
): string {
  const bare = join(root, repo);
  const work = `${bare}.work`;
  mkdirSync(work, { recursive: true });
  const env = childEnv({
    PATH: process.env.PATH,
    HOME: work,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    LC_ALL: 'C',
  });
  const git = (args: string[], extra: Record<string, string> = {}) =>
    execFileSync('git', args, {
      cwd: work,
      env: { ...env, ...extra },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  git(['init', '-q', '-b', branch]);
  history.forEach((c, i) => {
    for (const [file, content] of Object.entries(c.files)) {
      const path = join(work, file);
      if (content === null) {
        git(['rm', '-q', '--', file]);
        continue;
      }
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, content);
      git(['add', '--', file]);
    }
    git(['commit', '-q', '--allow-empty', '-m', c.message ?? `commit ${String(i + 1)}`], {
      GIT_AUTHOR_NAME: c.author,
      GIT_AUTHOR_EMAIL: c.email,
      GIT_AUTHOR_DATE: c.date,
      GIT_COMMITTER_NAME: c.author,
      GIT_COMMITTER_EMAIL: c.email,
      GIT_COMMITTER_DATE: c.date,
    });
  });
  execFileSync('git', ['clone', '-q', '--bare', work, bare], { env, stdio: 'ignore' });
  return bare;
}

/** Head sha of a branch in a bare repository. */
export function headSha(bare: string, branch: string): string {
  return execFileSync('git', ['--git-dir', bare, 'rev-parse', `refs/heads/${branch}`], {
    env: childEnv({
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    }),
  })
    .toString()
    .trim();
}
