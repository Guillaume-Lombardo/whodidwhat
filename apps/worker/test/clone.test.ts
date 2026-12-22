import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  baseGitEnv,
  CloneError,
  cloneArgs,
  cloneUrl,
  hardenedClone,
  installAskpass,
  type CloneOptions,
} from '../src/clone.js';
import {
  createBareRepo,
  createTestCert,
  handleGit,
  headSha,
  type GitRequestInfo,
} from './support/git-http.ts';

const TOKEN = 'glpat-secret-token-value-0001';
const USER = 'alice';

interface Spawned {
  argv: string[];
  env: NodeJS.ProcessEnv;
}

describe('hardened clone', () => {
  let dir: string;
  let server: Server;
  let instance: string;
  let caFile: string;
  let askpassPath: string;
  let source: string;
  const requests: (GitRequestInfo & { path: string })[] = [];
  let spawned: Spawned[] = [];

  const spy = ((cmd: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
    spawned.push({ argv: [cmd, ...args], env: { ...options.env } });
    return spawn(cmd, args, options as Parameters<typeof spawn>[2]);
  }) as unknown as typeof spawn;

  const options = (over: Partial<CloneOptions> = {}): CloneOptions => ({
    jobDir: join(dir, 'jobs', String(Math.random()).slice(2)),
    volumeDir: dir,
    askpassPath,
    signal: AbortSignal.timeout(30_000),
    maxRepoBytes: 50 * 1024 * 1024,
    minFreeBytes: 0,
    caFile,
    spawn: spy,
    watchIntervalMs: 20,
    ...over,
  });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'wdw-clone-'));
    const cert = createTestCert(join(dir, 'tls'));
    caFile = cert.caFile;
    askpassPath = await installAskpass(join(dir, 'bin'));
    const repos = join(dir, 'repos');
    source = createBareRepo(repos, 'team/app.git', 'main', [
      {
        author: 'Alice',
        email: 'alice@example.com',
        date: '2024-01-01T10:00:00Z',
        files: { 'a.ts': 'one\ntwo\n' },
      },
      {
        author: 'Bob',
        email: 'bob@example.com',
        date: '2024-01-02T10:00:00Z',
        files: { 'b.py': 'x = 1\n' },
      },
    ]);
    createBareRepo(repos, 'team/other.git', 'main', [
      {
        author: 'Alice',
        email: 'alice@example.com',
        date: '2024-01-01T10:00:00Z',
        files: { 'c.md': 'hi\n' },
      },
    ]);
    server = createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
      const path = (req.url ?? '').split('?')[0] ?? '';
      if (path.startsWith('/gitlab/moved/')) {
        requests.push({ repo: '', username: null, password: null, path });
        res
          .writeHead(301, {
            Location: `${instance}/team/other.git/info/refs?service=git-upload-pack`,
          })
          .end();
        return;
      }
      if (path.startsWith('/gitlab/status/')) {
        res.writeHead(path.includes('limited') ? 429 : 503).end();
        return;
      }
      if (path.startsWith('/gitlab/slow/')) return; // never answers
      if (!path.startsWith('/gitlab/')) {
        res.writeHead(404).end();
        return;
      }
      handleGit(req, res, path.slice('/gitlab'.length), repos, (info) => {
        requests.push({ ...info, path });
        if (info.repo === 'team/missing.git') return 'missing';
        return info.username === USER && info.password === TOKEN;
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    instance = `https://127.0.0.1:${String((server.address() as AddressInfo).port)}/gitlab`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    spawned = [];
    requests.length = 0;
  });

  it('builds the URL from the allowed base URL and the encoded path, HTTPS only', () => {
    expect(cloneUrl('https://gitlab.example.com/sub', 'group/sub-group/my.project')).toBe(
      'https://gitlab.example.com/sub/group/sub-group/my.project.git',
    );
    expect(() => cloneUrl('http://gitlab.example.com', 'group/app')).toThrow(CloneError);
    for (const bad of [
      '../etc/passwd',
      'group',
      'group/../x',
      '-x/y',
      'a/b?c',
      'a/b#c',
      'a//b',
      'a/b c',
    ]) {
      expect(() => cloneUrl('https://gitlab.example.com', bad), bad).toThrow(CloneError);
    }
  });

  it('clones the branch bare, sends the token only through GIT_ASKPASS and returns the cloned sha', async () => {
    const opts = options();
    const result = await hardenedClone(
      { instance, projectPath: 'team/app', branch: 'main', username: USER, token: TOKEN },
      opts,
    );
    expect(result.sha).toBe(headSha(source, 'main'));
    // The server saw the user and the token over HTTP Basic, after a 401 challenge.
    expect(requests.some((r) => r.username === USER && r.password === TOKEN)).toBe(true);
    // Never in any argv; only the clone process holds it, in its environment.
    for (const s of spawned) expect(s.argv.join(' ')).not.toContain(TOKEN);
    const [clone, revParse] = spawned;
    expect(clone?.argv).toEqual([
      'git',
      ...cloneArgs(`${instance}/team/app.git`, 'main', join(opts.jobDir, 'repo.git')),
    ]);
    expect(clone?.argv).toEqual(
      expect.arrayContaining(['clone', '--bare', '--single-branch', '--no-tags', '--template=']),
    );
    for (const c of [
      'credential.helper=',
      'core.hooksPath=/dev/null',
      'http.followRedirects=false',
    ]) {
      expect(clone?.argv).toContain(c);
    }
    expect(clone?.env).toMatchObject({
      GIT_ASKPASS: askpassPath,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: 'https',
      GIT_CONFIG_NOSYSTEM: '1',
      WDW_GIT_USERNAME: USER,
      WDW_GIT_PASSWORD: TOKEN,
    });
    expect(
      Object.keys(clone?.env ?? {}).filter(
        (k) => !k.startsWith('GIT_') && !k.startsWith('WDW_GIT_'),
      ),
    ).toEqual(expect.arrayContaining(['PATH', 'HOME']));
    expect(JSON.stringify(revParse?.env)).not.toContain(TOKEN);
    // Only the requested branch, no tags, no hooks copied from a template.
    const refs = spawnSync('git', [
      '--git-dir',
      result.gitDir,
      'for-each-ref',
      '--format=%(refname)',
    ]).stdout.toString();
    expect(refs.trim()).toBe('refs/heads/main');
    expect(await readdir(result.gitDir)).not.toContain('hooks');
  });

  it('refuses a wrong token without leaking it in the error', async () => {
    const wrong = 'glpat-wrong-token-value-0002';
    const err = await hardenedClone(
      { instance, projectPath: 'team/app', branch: 'main', username: USER, token: wrong },
      options(),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CloneError);
    expect((err as CloneError).code).toBe('clone_denied');
    const text = `${(err as CloneError).message} ${(err as CloneError).diagnostic} ${JSON.stringify(err)}`;
    expect(text).not.toContain(wrong);
    expect(text).not.toContain(Buffer.from(`${USER}:${wrong}`).toString('base64'));
  });

  it('discards the HTTP Basic credentials if git echoes them', async () => {
    const basic = Buffer.from(`${USER}:${TOKEN}`).toString('base64');
    const echo = ((_cmd: string, _args: readonly string[], opts: object) =>
      spawn(
        'sh',
        ['-c', `echo "> Authorization: Basic ${basic}" >&2; exit 128`],
        opts,
      )) as unknown as typeof spawn;
    const err = await hardenedClone(
      { instance, projectPath: 'team/app', branch: 'main', username: USER, token: TOKEN },
      options({ spawn: echo }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CloneError);
    expect((err as CloneError).diagnostic).toBe('cause=unknown exit=128');
    expect(JSON.stringify(err) + String((err as CloneError).diagnostic)).not.toContain(basic);
  });

  it('reports a missing repository and a missing branch', async () => {
    const missing = await hardenedClone(
      { instance, projectPath: 'team/missing', branch: 'main', username: USER, token: TOKEN },
      options(),
    ).catch((e: unknown) => e);
    expect((missing as CloneError).code).toBe('clone_not_found');
    const branch = await hardenedClone(
      { instance, projectPath: 'team/app', branch: 'nope', username: USER, token: TOKEN },
      options(),
    ).catch((e: unknown) => e);
    expect((branch as CloneError).code).toBe('branch_not_found');
  });

  it('never follows a redirect', async () => {
    const err = await hardenedClone(
      { instance, projectPath: 'moved/app', branch: 'main', username: USER, token: TOKEN },
      options(),
    ).catch((e: unknown) => e);
    expect((err as CloneError).code).toBe('redirect');
    expect(requests.map((r) => r.path)).toEqual(['/gitlab/moved/app.git/info/refs']);
  });

  it('refuses non-HTTPS instances before running git, and git itself refuses them', async () => {
    const opts = options();
    const err = await hardenedClone(
      {
        instance: instance.replace('https:', 'http:'),
        projectPath: 'team/app',
        branch: 'main',
        username: USER,
        token: TOKEN,
      },
      opts,
    ).catch((e: unknown) => e);
    expect((err as CloneError).code).toBe('protocol_refused');
    expect(spawned).toEqual([]);
    // Defence in depth: the clone environment only allows https, whatever the URL.
    for (const url of [
      instance.replace('https:', 'http:') + '/team/app.git',
      `file://${source}`,
      `ext::sh -c id`,
    ]) {
      const run = spawnSync('git', cloneArgs(url, 'main', join(dir, 'never.git')), {
        env: { ...baseGitEnv(join(dir, 'bin'), caFile), GIT_ASKPASS: askpassPath },
      });
      expect(run.status, url).not.toBe(0);
      expect(run.stderr.toString(), url).toMatch(/not allowed|unsupported/i);
    }
  });

  it('stops at the size limit and at the deadline, and leaves no clone behind', async () => {
    const opts = options({ maxRepoBytes: 1 });
    const big = await hardenedClone(
      { instance, projectPath: 'team/app', branch: 'main', username: USER, token: TOKEN },
      opts,
    ).catch((e: unknown) => e);
    expect((big as CloneError).code).toBe('repo_too_large');
    expect(await readdir(opts.jobDir)).not.toContain('repo.git');

    const slow = await hardenedClone(
      { instance, projectPath: 'slow/app', branch: 'main', username: USER, token: TOKEN },
      options({ signal: AbortSignal.timeout(300) }),
    ).catch((e: unknown) => e);
    expect((slow as CloneError).code).toBe('timeout');
  });

  it('refuses to start when the volume lacks free space', async () => {
    const err = await hardenedClone(
      { instance, projectPath: 'team/app', branch: 'main', username: USER, token: TOKEN },
      options({ minFreeBytes: Number.MAX_SAFE_INTEGER }),
    ).catch((e: unknown) => e);
    expect((err as CloneError).code).toBe('disk_full');
    expect(spawned).toEqual([]);
  });

  it.each([
    ['status/limited', 'rate_limited'],
    ['status/down', 'server_5xx'],
    ['team/untrusted', 'tls_certificate'],
  ])('classifies git diagnostics for %s', async (projectPath, cause) => {
    await expect(
      hardenedClone(
        { instance, projectPath, branch: 'main', username: USER, token: TOKEN },
        options(projectPath === 'team/untrusted' ? { caFile: undefined } : {}),
      ),
    ).rejects.toMatchObject({ code: 'clone_failed', diagnostic: 'cause=' + cause + ' exit=128' });
  });

  it.each([
    ['Could not resolve host: example.test', 'dns'],
    ['Failed to connect to example.test port 443', 'connection_failed'],
    ['OpenSSL SSL_read: SSL_ERROR_SYSCALL, errno 0', 'connection_lost'],
    ['SSL certificate problem: self-signed certificate', 'tls_certificate'],
    ['SSL: no alternative certificate subject name matches target host name', 'tls_certificate'],
    ['server verification failed: certificate signer not trusted', 'tls_certificate'],
    ['fatal: early EOF', 'connection_lost'],
    ['No space left on device', 'disk_full'],
    ['unexpected remote output', 'unknown'],
  ])('maps %s to a closed diagnosis', (message, cause) => {
    const err = new CloneError(
      'clone_failed',
      message +
        '\nhttps://u:' +
        TOKEN +
        '@host/x ' +
        encodeURIComponent(TOKEN) +
        ' ' +
        Buffer.from(TOKEN).toString('base64'),
      128,
    );
    expect(err.diagnostic).toBe('cause=' + cause + ' exit=128');
    expect(JSON.stringify(err)).not.toContain(TOKEN);
    expect(JSON.stringify(err)).not.toContain(Buffer.from(TOKEN).toString('base64'));
  });

  it('classifies a missing executable without an exit code', () => {
    expect(new CloneError('clone_failed', '', null, 'ENOENT').diagnostic).toBe('cause=git_missing');
  });
});
