import {
  parseComponents,
  ComponentsError,
  type ComponentRule,
  ExcludePathsError,
  parseExcludePaths,
} from '@whodidwhat/core';
import {
  InstanceError,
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
