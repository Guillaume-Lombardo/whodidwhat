/**
 * Deterministic repositories served by the fake GitLab in the end-to-end tests: a year of history
 * by several people in several languages, so the dashboard has something realistic to draw.
 */
import { createBareRepo, type FixtureCommit } from '../../../worker/test/support/git-http.ts';

const PEOPLE = [
  { author: 'Alice Martin', email: 'alice@example.com' },
  { author: 'Bob Durand', email: 'bob@example.com' },
  { author: 'Chloé Petit', email: 'chloe@example.com' },
  { author: 'David Bernard', email: 'david@example.com' },
  { author: 'Emma Leroy', email: 'emma@example.com' },
  { author: 'Farid Haddad', email: 'farid@example.com' },
];

const FILES = [
  'src/server.ts',
  'src/hidden-marker/routes.ts',
  'src/db.ts',
  'web/app.tsx',
  'web/styles.css',
  'scripts/migrate.py',
  'scripts/report.py',
  'docs/guide.md',
  'deploy/values.yaml',
  'README.md',
];

function lcg(seed: number): () => number {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
}

/** About `count` commits from 2024-01 on, weighted so a few people own most lines. */
export function apiHistory(count = 140): FixtureCommit[] {
  const rand = lcg(42);
  const content = new Map<string, string[]>();
  const history: FixtureCommit[] = [];
  const start = Date.parse('2024-01-08T09:00:00Z');
  for (let i = 0; i < count; i++) {
    const r = rand();
    // Alice dominates early, Chloé and Farid arrive later.
    const pool =
      i < count / 3
        ? [0, 0, 0, 1, 1, 3]
        : i < (2 * count) / 3
          ? [0, 1, 1, 2, 2, 3, 4]
          : [1, 2, 2, 4, 5, 5, 0];
    const person = PEOPLE[pool[Math.floor(r * pool.length)] ?? 0] ?? PEOPLE[0];
    const files: Record<string, string | null> = {};
    const touched = 1 + Math.floor(rand() * 3);
    for (let f = 0; f < touched; f++) {
      const file = FILES[Math.floor(rand() * FILES.length)] ?? 'README.md';
      const lines = content.get(file) ?? [];
      // Rewrite a slice and append new lines.
      const keep = Math.floor(lines.length * (0.6 + rand() * 0.4));
      const added = 3 + Math.floor(rand() * 25);
      const next = [
        ...lines.slice(0, keep),
        ...Array.from(
          { length: added },
          (_, k) => `${file} line ${String(i)}.${String(k)} by ${person?.author ?? ''}`,
        ),
      ];
      content.set(file, next);
      files[file] = `${next.join('\n')}\n`;
    }
    if (i === 0) files['data/sample.csv'] = 'id,name\n1,example\n';
    if (i === Math.floor(count / 2)) files['package-lock.json'] = '{\n  "lockfileVersion": 3\n}\n';
    history.push({
      author: person?.author ?? 'Alice Martin',
      email: person?.email ?? 'alice@example.com',
      date: new Date(
        start + i * 2.7 * 86_400_000 + Math.floor(rand() * 8) * 3_600_000,
      ).toISOString(),
      files,
      message: `change ${String(i + 1)}`,
    });
  }
  return history;
}

/**
 * The cli project is written by the same people under other identities (another email, another
 * spelling of the name), as happens across machines: People & teams suggests merging them.
 */
const CLI_IDENTITIES: Record<string, { author: string; email: string }> = {
  'alice@example.com': { author: 'Alice MARTIN', email: 'alice@corp.example' },
  'bob@example.com': { author: 'bob durand', email: 'bob.durand@corp.example' },
};

/** Bare repositories for the fake GitLab's projects (path = namespace/path.git). */
export function createE2eRepos(dir: string): void {
  createBareRepo(dir, 'platform/api.git', 'main', apiHistory());
  createBareRepo(dir, 'data/pipeline.git', 'main', apiHistory(28));
  createBareRepo(
    dir,
    'platform/tools/cli.git',
    'develop',
    apiHistory(12).map((c) => ({ ...c, ...CLI_IDENTITIES[c.email] })),
  );
}
