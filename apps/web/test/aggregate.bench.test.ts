import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALGO_VERSION, DB_FILE, openDatabase, rulesHash, type Db } from '@whodidwhat/core/db';
import { migrateDatabase } from '@whodidwhat/core/db/migrate';
import { loadRetentionConfig } from '@whodidwhat/core/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aggregate, type ProjectCube } from '../lib/aggregate';
import { cachedCube, clearCubeCache } from '../lib/cubes';

/**
 * Aggregation speed on synthetic data: 50 projects × 10,000 first-parent commits (3 years each,
 * staggered starts), ~5 ownership deltas and ~2 churn rows per commit, 40 authors per project
 * out of 300, 8 languages: 2.5 million delta rows. Opt-in (`WDW_BENCH=1 pnpm exec vitest run
 * test/aggregate.bench.test.ts`): it writes ~200 MB to a temporary database.
 */
const enabled = process.env.WDW_BENCH === '1';
const retention = loadRetentionConfig({});
const PROJECTS = 50;
const COMMITS = 10_000;
const LANGS = ['TypeScript', 'Go', 'Python', 'Java', 'CSS', 'Markdown', 'YAML', 'Shell'];

let dir: string;
let db: Db;
const analysesRows: {
  id: number;
  instance: string;
  projectId: number;
  branch: string;
  sha: string;
  rulesHash: string;
  createdAt: number;
  projectPath: string;
}[] = [];

/** Deterministic pseudo-random numbers. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function seed(): void {
  const client = db.$client;
  const insAnalysis = client.prepare(
    `insert into analyses (instance, project_id, branch, sha, algo_version, rules_hash, state,
       git_version, first_parent_commits, created_at, published_at, project_path)
     values ('https://gitlab.example.com', ?, 'main', ?, ?, ?, 'ready', 'bench', ?, ?, ?, ?)`,
  );
  const insIdentity = client.prepare(
    'insert into identities (analysis_id, id, name, email) values (?, ?, ?, ?)',
  );
  const insCommit = client.prepare(
    `insert into commits (analysis_id, idx, sha, author_date, committer_date, axis_date,
       identity_id, is_merge) values (?, ?, ?, ?, ?, ?, ?, 0)`,
  );
  const insDelta = client.prepare(
    `insert into ownership_delta (analysis_id, commit_idx, identity_id, language, excluded, delta)
     values (?, ?, ?, ?, ?, ?)`,
  );
  const insChurn = client.prepare(
    `insert into churn_day (analysis_id, day_utc, identity_id, language, excluded, added, removed)
     values (?, ?, ?, ?, 0, ?, ?)`,
  );
  const now = Date.now();
  for (let p = 0; p < PROJECTS; p++) {
    client.transaction(() => {
      const rand = rng(p + 1);
      const path = `org/team-${String(p % 7)}/project-${String(p)}`;
      const id = Number(
        insAnalysis.run(
          1000 + p,
          p.toString(16).padStart(40, '0'),
          ALGO_VERSION,
          rulesHash(),
          COMMITS,
          now,
          now,
          path,
        ).lastInsertRowid,
      );
      analysesRows.push({
        id,
        instance: 'https://gitlab.example.com',
        projectId: 1000 + p,
        branch: 'main',
        sha: p.toString(16).padStart(40, '0'),
        rulesHash: rulesHash(),
        createdAt: now,
        projectPath: path,
      });
      const people = Array.from({ length: 40 }, (_, i) => (p * 13 + i * 7) % 300);
      people.forEach((person, i) =>
        insIdentity.run(id, i, `Person ${String(person)}`, `p${String(person)}@example.com`),
      );
      // Starts staggered over 2 years, then 3 years of history.
      const start = Date.UTC(2020, 0, 1) + p * 15 * 86_400_000;
      const step = (3 * 365 * 86_400_000) / COMMITS;
      const owned = new Map<string, number>();
      for (let c = 0; c < COMMITS; c++) {
        const t = new Date(start + c * step).toISOString().replace(/\.\d{3}Z$/, 'Z');
        const author = Math.floor(rand() * 40);
        insCommit.run(id, c, c.toString(16).padStart(40, '0'), t, t, t, author);
        for (let k = 0; k < 5; k++) {
          const lang = LANGS[Math.floor(rand() * LANGS.length)] ?? 'Go';
          const owner = k === 0 ? author : Math.floor(rand() * 40);
          const key = `${String(owner)}:${lang}`;
          const have = owned.get(key) ?? 0;
          const delta =
            k === 0 ? 1 + Math.floor(rand() * 40) : -Math.floor(rand() * Math.min(have, 10));
          if (delta === 0) continue;
          owned.set(key, have + delta);
          insDelta.run(id, c, owner, lang, rand() < 0.05 ? 1 : 0, delta);
        }
        if (c % 5 === 0) {
          for (let k = 0; k < 2; k++) {
            insChurn.run(
              id,
              t.slice(0, 10),
              Math.floor(rand() * 40),
              LANGS[Math.floor(rand() * LANGS.length)] ?? 'Go',
              Math.floor(rand() * 200),
              Math.floor(rand() * 100),
            );
          }
        }
      }
    })();
  }
}

function time<T>(fn: () => T): { ms: number; value: T } {
  const t0 = performance.now();
  const value = fn();
  return { ms: performance.now() - t0, value };
}

describe.skipIf(!enabled)('aggregation performance (50 projects × 10k commits)', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'wdw-bench-'));
    db = openDatabase(join(dir, DB_FILE));
    migrateDatabase(db);
    const seeded = time(seed);
    const rows = db.$client.prepare('select count(*) n from ownership_delta').get() as {
      n: number;
    };
    console.log(
      `seeded ${String(rows.n)} delta rows in ${seeded.ms.toFixed(0)} ms (${String(PROJECTS)} projects)`,
    );
  }, 600_000);
  afterAll(async () => {
    db.$client.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('reads the projects once, then aggregates quickly', () => {
    clearCubeCache();
    const load = (): ProjectCube[] =>
      db.transaction(() => analysesRows.map((a) => cachedCube(db, a, retention)), {
        behavior: 'deferred',
      });
    const cold = time(load);
    const warmLoad = time(load);
    const cubes = cold.value;
    const runs = {
      'person, auto bucket': { groupBy: 'person', bucket: 'auto' },
      'person, daily buckets': { groupBy: 'person', bucket: 'day' },
      'language, weekly, period': {
        groupBy: 'language',
        bucket: 'week',
        period: [Date.UTC(2021, 0, 1) / 86_400_000, Date.UTC(2021, 6, 1) / 86_400_000],
      },
      'group, filtered (2 languages, 10 projects)': {
        groupBy: 'group',
        bucket: 'auto',
        filters: {
          languages: new Set(['Go', 'TypeScript']),
          projects: new Set(Array.from({ length: 10 }, (_, i) => 1000 + i)),
        },
      },
    } as const;
    const report: string[] = [
      `cold read of ${String(cubes.length)} projects: ${cold.ms.toFixed(0)} ms`,
      `cached read: ${warmLoad.ms.toFixed(1)} ms`,
    ];
    for (const [name, o] of Object.entries(runs)) {
      const run = time(() =>
        aggregate(cubes, { top: 8, period: null, filters: {}, ...o } as Parameters<
          typeof aggregate
        >[1]),
      );
      const json = JSON.stringify(run.value).length;
      report.push(
        `aggregate ${name}: ${run.ms.toFixed(1)} ms, ${String(run.value.buckets.length)} buckets, ${String(run.value.rows.length)} rows, ${(json / 1024).toFixed(0)} KiB JSON`,
      );
      expect(run.ms).toBeLessThan(2000);
    }
    console.log(report.join('\n'));
    expect(warmLoad.ms).toBeLessThan(cold.ms);
  }, 600_000);
});
