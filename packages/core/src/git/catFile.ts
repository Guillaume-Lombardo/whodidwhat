import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  BIG_FILE_THRESHOLD,
  BINARY_PROBE_BYTES,
  CAT_FILE_ARGS,
  type GitContext,
} from './commands.js';
import { spawnGit, waitForExit } from './process.js';

interface Pending {
  sha: string;
  resolve: (binary: boolean) => void;
  reject: (err: Error) => void;
}

/**
 * Persistent `git cat-file --batch` answering "is this blob binary?" with git's heuristic: a NUL
 * byte in the first 8000 bytes, or a blob larger than core.bigFileThreshold. Requests are pipelined; answers are cached by blob id.
 */
export class BlobProbe {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly queue: Pending[] = [];
  private readonly cache = new Map<string, Promise<boolean>>();
  private readonly exited: Promise<void>;
  private failure: Error | undefined;
  requests = 0;

  // Parser state for the response being read.
  private buf: Buffer = Buffer.alloc(0);
  private remaining = -1; // bytes of content (+ trailing LF) still to consume, -1 = expecting header
  private sawNul = false;
  private probed = 0;

  constructor(ctx: GitContext) {
    this.child = spawnGit(ctx, CAT_FILE_ARGS);
    this.exited = waitForExit(this.child, 'git cat-file');
    this.exited.catch((err: Error) => this.fail(err));
    this.child.stdout.on('data', (chunk: Buffer) => {
      try {
        this.onData(chunk);
      } catch (err) {
        this.fail(err as Error);
      }
    });
    this.child.stdin.on('error', (err) => this.fail(err));
  }

  isBinary(sha: string): Promise<boolean> {
    let p = this.cache.get(sha);
    if (!p) {
      p = new Promise<boolean>((resolve, reject) => {
        if (this.failure) {
          reject(this.failure);
          return;
        }
        this.queue.push({ sha, resolve, reject });
        this.requests++;
        this.child.stdin.write(`${sha}\n`);
      });
      this.cache.set(sha, p);
    }
    return p;
  }

  private fail(err: Error): void {
    if (this.failure) return;
    this.failure = err;
    for (const p of this.queue.splice(0)) p.reject(err);
  }

  private onData(chunk: Buffer): void {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    let pos = 0;
    while (pos < this.buf.length) {
      if (this.remaining === -1) {
        const lf = this.buf.indexOf(0x0a, pos);
        if (lf === -1) break;
        const header = this.buf.subarray(pos, lf).toString('latin1');
        pos = lf + 1;
        const head = this.queue[0];
        if (!head) throw new Error(`unexpected cat-file output: ${header}`);
        const [sha, type, size] = header.split(' ');
        if (sha !== head.sha || type !== 'blob' || size === undefined) {
          throw new Error(`cat-file: unexpected answer "${header}" for ${head.sha}`);
        }
        this.remaining = Number(size) + 1;
        this.sawNul = Number(size) > BIG_FILE_THRESHOLD;
        this.probed = 0;
        continue;
      }
      const take = Math.min(this.remaining, this.buf.length - pos);
      const contentLeft = Math.max(0, this.remaining - 1);
      const probeEnd = Math.min(take, contentLeft, BINARY_PROBE_BYTES - this.probed);
      if (probeEnd > 0 && !this.sawNul) {
        if (this.buf.subarray(pos, pos + probeEnd).includes(0)) this.sawNul = true;
      }
      this.probed += Math.max(0, probeEnd);
      pos += take;
      this.remaining -= take;
      if (this.remaining === 0) {
        this.remaining = -1;
        this.queue.shift()?.resolve(this.sawNul);
      }
    }
    this.buf = this.buf.subarray(pos);
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    try {
      await this.exited;
    } catch {
      // Reported through pending requests.
    }
  }

  kill(): void {
    this.child.kill('SIGKILL');
  }
}
