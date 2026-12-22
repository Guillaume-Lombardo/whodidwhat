import type { Rules } from '../src/rules.js';
import { expect } from 'vitest';
import { openRepository } from '../src/analyze.js';
import {
  checkpointScope,
  compatibility,
  restore,
  type CheckpointOptions,
} from '../src/checkpoint.js';
import { collect, type Collected } from './helpers.js';

export function capture(
  input?: string,
  scope = checkpointScope('https://example.test', 1, 'main'),
) {
  const reports: string[] = [];
  const snapshots: string[] = [];
  const checkpoint: CheckpointOptions = {
    scope,
    input: input ? [input] : [],
    report(reason) {
      reports.push(reason);
    },
    save(payload) {
      if (payload) snapshots.push(payload);
      return Promise.resolve();
    },
  };
  return { checkpoint, reports, snapshots };
}

export function outputs(c: Collected) {
  return { ...c, stats: { ...c.stats, durationMs: 0 } };
}

export async function checkCuts(gitDir: string, rules?: Rules) {
  const options = { gitDir, branch: 'main', rules };
  const complete = capture();
  const full = await collect({ ...options, checkpoint: complete.checkpoint });
  const expected = outputs(await collect(options));
  expect(outputs(full)).toEqual(expected);
  const { ctx, objectFormat, dispose } = await openRepository(gitDir, 'main');
  try {
    const key = await compatibility(
      ctx,
      complete.checkpoint.scope,
      full.analysis.gitVersion,
      full.analysis.rulesHash,
      objectFormat,
    );
    const files = async (input?: string) => {
      const result = await restore(ctx, key, capture(input).checkpoint, full.commits.length);
      expect(result).toBeDefined();
      return result?.prefix.files;
    };
    const owners = await files(complete.snapshots.at(-1));
    const n = full.commits.length;
    for (const i of new Set([0, Math.floor(n / 2), n - 2, n - 1])) {
      if (i < 0) continue;
      const cut = capture();
      await collect({ ...options, sha: full.commits[i]!.sha, checkpoint: cut.checkpoint });
      const resumed = capture(cut.snapshots.at(-1));
      const actual = await collect({ ...options, checkpoint: resumed.checkpoint });
      expect(resumed.reports).toEqual([`reused ${String(i + 1)} commits`]);
      expect(outputs(actual)).toEqual(expected);
      expect(await files(resumed.snapshots.at(-1))).toEqual(owners);
    }
  } finally {
    await dispose();
  }
}
