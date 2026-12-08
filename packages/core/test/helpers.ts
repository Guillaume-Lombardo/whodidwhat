import { execFileSync } from 'node:child_process';
import { analyze, type AnalysisRecord, type AnalyzeOptions } from '../src/analyze.js';
import { PINNED_GIT_VERSION } from '../src/version.js';

type Of<T extends AnalysisRecord['type']> = Extract<AnalysisRecord, { type: T }>;

export interface Collected {
  analysis: Of<'analysis'>;
  identities: Of<'identity'>[];
  commits: Of<'commit'>[];
  deltas: Of<'ownership_delta'>[];
  verify: Of<'verify'>[];
  churn: Of<'churn_day'>[];
  final: Of<'final_ownership'>[];
  stats: Of<'stats'>;
}

export async function collect(opts: AnalyzeOptions): Promise<Collected> {
  const records: AnalysisRecord[] = [];
  for await (const r of analyze(opts)) records.push(r);
  const of = <T extends AnalysisRecord['type']>(t: T): Of<T>[] =>
    records.filter((r): r is Of<T> => r.type === t);
  const [analysis] = of('analysis');
  const [stats] = of('stats');
  if (!analysis || !stats) throw new Error('incomplete analysis');
  return {
    analysis,
    identities: of('identity'),
    commits: of('commit'),
    deltas: of('ownership_delta'),
    verify: of('verify'),
    churn: of('churn_day'),
    final: of('final_ownership'),
    stats,
  };
}

/** Name of an identity id. */
export function nameOf(c: Collected, id: number): string {
  const identity = c.identities.find((i) => i.id === id);
  if (!identity) throw new Error(`no identity ${String(id)}`);
  return identity.name;
}

/** Sum of deltas per "name|language|excluded", zero sums dropped. */
export function sumDeltas(c: Collected, rows = c.deltas): Record<string, number> {
  const out: Record<string, number> = {};
  for (const d of rows) {
    const key = `${nameOf(c, d.identityId)}|${d.language}|${String(d.excluded)}`;
    out[key] = (out[key] ?? 0) + d.delta;
  }
  for (const [k, v] of Object.entries(out)) if (v === 0) delete out[k];
  return out;
}

export function finalByKey(c: Collected): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of c.final)
    out[`${nameOf(c, f.identityId)}|${f.language}|${String(f.excluded)}`] = f.lines;
  return out;
}

export const hostGitVersion = execFileSync('git', ['--version'], { encoding: 'utf8' })
  .trim()
  .replace(/^git version /, '');

/**
 * Engine tests compare against `git blame`, whose output depends on the git version: they run
 * against the pinned version (worker image), are skipped elsewhere, and fail if
 * WDW_REQUIRE_PINNED_GIT=1 and the version differs.
 */
export const pinnedGit = hostGitVersion === PINNED_GIT_VERSION;
if (!pinnedGit && process.env.WDW_REQUIRE_PINNED_GIT === '1') {
  throw new Error(`git ${hostGitVersion} found, ${PINNED_GIT_VERSION} required`);
}
