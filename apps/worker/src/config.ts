import {
  parseComponents,
  ComponentsError,
  type ComponentRule,
  ExcludePathsError,
  parseExcludePaths,
} from '@whodidwhat/core';
import {
  InstanceError,
  isValidBranchName,
  resolveInstance,
  loadRetentionConfig,
  normalizeInstanceUrl,
  parseAllowlist,
  type RetentionConfig,
  RetentionConfigError,
} from '@whodidwhat/core/shared';

/** Worker configuration, read from the environment at start. */
export interface WorkerConfig {
  dataDir: string;
  port: number;
  /** Shared with the web app: every call to the internal API carries it (Bearer). */
  internalSecret: string;
  /** Normalized base URLs the worker may clone from (same allowlist as the web app). */
  allowedInstances: string[];
  schedule?: ScheduleTarget[];
  /** Jobs running at the same time (1–2). */
  concurrency: number;
  /** Wall-clock limit of one job (clone + analysis). */
  jobTimeoutMs: number;
  /** Largest clone on disk; the clone is stopped beyond it. */
  maxRepoBytes: number;
  /** A clone is refused or stopped when the data volume has less free space than this. */
  minFreeBytes: number;
  /** Concurrent `git blame` processes per analysis. */
  blameJobs: number;
  retention: RetentionConfig;
  /** Additional path exclusions, normalized at startup. */
  excludePaths: string[];
  components?: ComponentRule[];
  /** CA bundle for git over HTTPS (instance behind a private CA); undefined = system CAs. */
  gitCaFile: string | undefined;
  /** Accept a git version other than the pinned one (local development only). */
  allowUnpinnedGit: boolean;
}

export class WorkerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkerConfigError';
  }
}

export const MIN_INTERNAL_SECRET_LENGTH = 32;

function intVar(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = (env[name] ?? '').trim();
  if (raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new WorkerConfigError(
      `${name} must be an integer from ${String(min)} to ${String(max)}, got "${raw}".`,
    );
  }
  return n;
}

export function loadWorkerConfig(env: Record<string, string | undefined>): WorkerConfig {
  const internalSecret = env.WORKER_INTERNAL_SECRET ?? '';
  if (internalSecret.length < MIN_INTERNAL_SECRET_LENGTH) {
    throw new WorkerConfigError(
      `WORKER_INTERNAL_SECRET must be set to a random string of at least ${String(MIN_INTERNAL_SECRET_LENGTH)} characters, shared with the web app.`,
    );
  }
  const rawDefault = env.GITLAB_DEFAULT_URL ?? '';
  if (rawDefault.trim() === '') {
    throw new WorkerConfigError('GITLAB_DEFAULT_URL must be set (same value as the web app).');
  }
  let allowedInstances: string[];
  let retention: RetentionConfig;
  let excludePaths: string[];
  let components: ComponentRule[] | undefined;
  try {
    // http:// entries parse (development setups share the web configuration) but are never
    // cloned from: clones are HTTPS only.
    const defaultInstance = normalizeInstanceUrl(rawDefault, true);
    allowedInstances = parseAllowlist(env.GITLAB_ALLOWED_HOSTS, defaultInstance, true);
    retention = loadRetentionConfig(env);
    components = parseComponents(env.WDW_COMPONENTS);
    excludePaths = parseExcludePaths(env.WDW_EXCLUDE_PATHS);
  } catch (err) {
    if (
      err instanceof InstanceError ||
      err instanceof RetentionConfigError ||
      err instanceof ComponentsError ||
      err instanceof ExcludePathsError
    ) {
      throw new WorkerConfigError(err.message);
    }
    throw err;
  }
  const caFile = (env.WDW_GIT_CA_FILE ?? '').trim();
  return {
    dataDir: env.WDW_DATA_DIR ?? '/data',
    port: intVar(env, 'WORKER_PORT', 8080, 1, 65535),
    internalSecret,
    allowedInstances,
    schedule: parseSchedule(env.WDW_SCHEDULE, allowedInstances),
    concurrency: intVar(env, 'WDW_WORKER_CONCURRENCY', 1, 1, 2),
    jobTimeoutMs: intVar(env, 'WDW_JOB_TIMEOUT_MINUTES', 30, 1, 24 * 60) * 60_000,
    maxRepoBytes: intVar(env, 'WDW_MAX_REPO_MB', 2048, 1, 1024 * 1024) * 1024 * 1024,
    minFreeBytes: intVar(env, 'WDW_MIN_FREE_MB', 1024, 0, 1024 * 1024) * 1024 * 1024,
    blameJobs: intVar(env, 'WDW_BLAME_JOBS', 4, 1, 16),
    retention,
    excludePaths,
    components,
    gitCaFile: caFile === '' ? undefined : caFile,
    allowUnpinnedGit: env.WDW_ALLOW_UNPINNED_GIT === '1',
  };
}

export interface ScheduleTarget {
  instance: string;
  projectId: number;
  selector: string;
  intervalMs: number;
  secret: { file: string } | { env: string };
}

function parseSchedule(raw: string | undefined, allowed: string[]): ScheduleTarget[] {
  if (!raw?.trim()) return [];
  const invalid = new WorkerConfigError(
    'WDW_SCHEDULE requires an intervalMinutes (15–1440), allowed HTTPS instances, one tokenFile or tokenEnv each and 1–200 distinct project targets.',
  );
  function record(value: unknown, fields: string[]): Record<string, unknown> {
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.keys(value).some((k) => !fields.includes(k))
    )
      throw invalid;
    return value as Record<string, unknown>;
  }
  try {
    const { intervalMinutes, instances } = record(JSON.parse(raw), [
      'intervalMinutes',
      'instances',
    ]);
    if (
      typeof intervalMinutes !== 'number' ||
      !Number.isInteger(intervalMinutes) ||
      intervalMinutes < 15 ||
      intervalMinutes > 1440 ||
      !Array.isArray(instances)
    )
      throw invalid;
    const seen = new Set<string>();
    const refs = new Set<string>();
    const targets: ScheduleTarget[] = [];
    for (const item of instances) {
      const { url, tokenFile, tokenEnv, projects } = record(item, [
        'url',
        'tokenFile',
        'tokenEnv',
        'projects',
      ]);
      if (typeof url !== 'string' || !Array.isArray(projects) || !projects.length) throw invalid;
      const instance = resolveInstance(url, allowed, false);
      if (seen.has(instance)) throw invalid;
      seen.add(instance);
      let secret: ScheduleTarget['secret'];
      if (
        typeof tokenFile === 'string' &&
        /^\/[^\0\r\n]+$/.test(tokenFile) &&
        tokenEnv === undefined
      )
        secret = { file: tokenFile };
      else if (
        typeof tokenEnv === 'string' &&
        /^WDW_SCHEDULE_TOKEN_[A-Z0-9_]+$/.test(tokenEnv) &&
        tokenFile === undefined
      )
        secret = { env: tokenEnv };
      else throw invalid;
      const ref = JSON.stringify(secret);
      if (refs.has(ref)) throw invalid;
      refs.add(ref);
      for (const project of projects) {
        const { id, branch } = record(project, ['id', 'branch']);
        if (
          typeof id !== 'number' ||
          !Number.isSafeInteger(id) ||
          id < 1 ||
          (branch !== undefined &&
            (typeof branch !== 'string' || /\p{Cs}/u.test(branch) || !isValidBranchName(branch)))
        )
          throw invalid;
        const selector = branch ?? '';
        if (
          targets.length >= 200 ||
          targets.some(
            (t) =>
              t.instance === instance &&
              t.projectId === id &&
              (!selector || !t.selector || t.selector === selector),
          )
        )
          throw invalid;
        targets.push({
          instance,
          projectId: id,
          selector,
          intervalMs: intervalMinutes * 60_000,
          secret,
        });
      }
    }
    if (!targets.length) throw invalid;
    return targets;
  } catch {
    // JSON parser diagnostics and instance errors may include input.
    throw invalid;
  }
}
