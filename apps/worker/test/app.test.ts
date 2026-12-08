import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

describe('worker health', () => {
  let dir: string;
  let base: string;
  const app = () => server;
  let server: ReturnType<typeof createApp>;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'wdw-worker-'));
    server = createApp({ dataDir: dir, allowUnpinnedGit: true });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${String((app().address() as AddressInfo).port)}`;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  it('reports ok when git runs and the data dir is writable', async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; checks: { dataDir: boolean } };
    expect(body.status).toBe('ok');
    expect(body.checks.dataDir).toBe(true);
  });

  it('fails when the data dir is not writable', async () => {
    const broken = createApp({ dataDir: join(dir, 'missing'), allowUnpinnedGit: true });
    await new Promise<void>((r) => broken.listen(0, '127.0.0.1', r));
    const port = (broken.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${String(port)}/health`);
    await new Promise((r) => broken.close(r));
    expect(res.status).toBe(503);
  });

  it('answers 404 elsewhere', async () => {
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });
});
