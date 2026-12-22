import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

/**
 * SQLite schema shared by the worker (owns the migrations, sole writer of the analysis tables) and
 * the web app (reads analyses, writes only `people_configs`).
 * PLAN §2: an analysis is keyed by (normalized instance, numeric project id, branch, analysed sha,
 * algoVersion, rulesHash) and published atomically: its rows are written while it is `building`,
 * then one short transaction flips it to `ready`. Readers only ever see `ready` analyses.
 */

/** The worker publishes the rules it uses for jobs at startup (singleton row with id 1). */
export const analysisRules = sqliteTable('analysis_rules', {
  id: integer('id').primaryKey(),
  rulesHash: text('rules_hash').notNull(),
  excludePaths: text('exclude_paths', { mode: 'json' }).$type<string[]>().notNull(),
});

export const ANALYSIS_STATES = ['building', 'ready'] as const;
export type AnalysisState = (typeof ANALYSIS_STATES)[number];

export const analyses = sqliteTable(
  'analyses',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    instance: text('instance').notNull(),
    projectId: integer('project_id').notNull(),
    branch: text('branch').notNull(),
    sha: text('sha').notNull(),
    algoVersion: integer('algo_version').notNull(),
    rulesHash: text('rules_hash').notNull(),
    state: text('state', { enum: ANALYSIS_STATES }).notNull(),
    gitVersion: text('git_version').notNull(),
    firstParentCommits: integer('first_parent_commits').notNull(),
    /** Epoch milliseconds. */
    createdAt: integer('created_at').notNull(),
    publishedAt: integer('published_at'),
    durationMs: integer('duration_ms'),
    /**
     * When the branch head was last seen at another sha (epoch ms); null while it is the head.
     * Superseded analyses are deleted 15 minutes later.
     */
    supersededAt: integer('superseded_at'),
    /**
     * `path_with_namespace` of the project when it was analysed (display and grouping by parent
     * group); null for analyses published before it was recorded.
     */
    projectPath: text('project_path'),
  },
  (t) => [
    uniqueIndex('analyses_key').on(
      t.instance,
      t.projectId,
      t.branch,
      t.sha,
      t.algoVersion,
      t.rulesHash,
      t.state,
    ),
    index('analyses_branch').on(t.instance, t.projectId, t.branch),
  ],
);

/** Mailmapped identities of one analysis (ids are local to the analysis). */
export const identities = sqliteTable(
  'identities',
  {
    analysisId: integer('analysis_id')
      .notNull()
      .references(() => analyses.id, { onDelete: 'cascade' }),
    id: integer('id').notNull(),
    name: text('name').notNull(),
    email: text('email').notNull(),
  },
  (t) => [primaryKey({ columns: [t.analysisId, t.id] })],
);

/** First-parent commits of one analysis (PLAN §2). Dates are ISO 8601 UTC. */
export const commits = sqliteTable(
  'commits',
  {
    analysisId: integer('analysis_id')
      .notNull()
      .references(() => analyses.id, { onDelete: 'cascade' }),
    idx: integer('idx').notNull(),
    sha: text('sha').notNull(),
    authorDate: text('author_date').notNull(),
    committerDate: text('committer_date').notNull(),
    /** Committer date made monotonic: the ownership x-axis. */
    axisDate: text('axis_date').notNull(),
    identityId: integer('identity_id').notNull(),
    isMerge: integer('is_merge', { mode: 'boolean' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.analysisId, t.idx] })],
);

export const ownershipDelta = sqliteTable(
  'ownership_delta',
  {
    analysisId: integer('analysis_id')
      .notNull()
      .references(() => analyses.id, { onDelete: 'cascade' }),
    commitIdx: integer('commit_idx').notNull(),
    identityId: integer('identity_id').notNull(),
    language: text('language').notNull(),
    component: text('component'),
    excluded: integer('excluded', { mode: 'boolean' }).notNull(),
    delta: integer('delta').notNull(),
  },
  (t) => [index('ownership_delta_analysis').on(t.analysisId, t.commitIdx)],
);

export const churnDay = sqliteTable(
  'churn_day',
  {
    analysisId: integer('analysis_id')
      .notNull()
      .references(() => analyses.id, { onDelete: 'cascade' }),
    /** UTC day of the author date, YYYY-MM-DD. */
    dayUtc: text('day_utc').notNull(),
    identityId: integer('identity_id').notNull(),
    language: text('language').notNull(),
    component: text('component'),
    excluded: integer('excluded', { mode: 'boolean' }).notNull(),
    added: integer('added').notNull(),
    removed: integer('removed').notNull(),
  },
  (t) => [index('churn_day_analysis').on(t.analysisId, t.dayUtc)],
);

export const JOB_STATES = ['queued', 'running', 'done', 'failed', 'interrupted'] as const;
export type JobState = (typeof JOB_STATES)[number];
export const JOB_PHASES = [
  'queued',
  'cloning',
  'replaying',
  'churn',
  'publishing',
  'done',
] as const;
export type JobPhase = (typeof JOB_PHASES)[number];

/** Analysis jobs. The queue itself lives in the worker's memory; this is its visible status. */
export const jobs = sqliteTable(
  'jobs',
  {
    id: text('id').primaryKey(),
    instance: text('instance').notNull(),
    projectId: integer('project_id').notNull(),
    branch: text('branch').notNull(),
    /** Branch head seen by the requester (dedup only); the analysed sha is the cloned one. */
    expectedSha: text('expected_sha').notNull(),
    force: integer('force', { mode: 'boolean' }).notNull().default(false),
    scheduled: integer('scheduled', { mode: 'boolean' }).notNull().default(false),
    algoVersion: integer('algo_version').notNull(),
    rulesHash: text('rules_hash').notNull(),
    state: text('state', { enum: JOB_STATES }).notNull(),
    phase: text('phase', { enum: JOB_PHASES }).notNull(),
    /** Progress within the phase (first-parent commits replayed / total). */
    progressDone: integer('progress_done').notNull().default(0),
    progressTotal: integer('progress_total').notNull().default(0),
    /** Analysed (cloned) sha, once known. */
    sha: text('sha'),
    analysisId: integer('analysis_id').references(() => analyses.id, { onDelete: 'set null' }),
    errorCode: text('error_code'),
    /** Scrubbed, user-facing message (never a token, URL credentials or raw git output). */
    errorMessage: text('error_message'),
    createdAt: integer('created_at').notNull(),
    startedAt: integer('started_at'),
    finishedAt: integer('finished_at'),
    updatedAt: integer('updated_at')
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (t) => [index('jobs_branch').on(t.instance, t.projectId, t.branch, t.createdAt)],
);

/**
 * People & teams of one GitLab user on one instance (PLAN §5): which git identities are one
 * person, and the teams of each person. Written by the web app, never
 * purged, applied at read time only (analyses and their caches never change). `data` is the
 * versioned JSON document of `apps/web/lib/people.ts` (also the import/export format);
 * `previous` is the document before the last change (one-step undo); `revision` grows with every
 * change (optimistic concurrency between tabs).
 */
export const peopleConfigs = sqliteTable(
  'people_configs',
  {
    /** Normalized instance base URL. */
    instance: text('instance').notNull(),
    /** GitLab user id of the token (a group/project token's bot user). */
    userId: integer('user_id').notNull(),
    revision: integer('revision').notNull(),
    data: text('data').notNull(),
    previous: text('previous'),
    /** Epoch milliseconds. */
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.instance, t.userId] })],
);

/** Private saved views and pinned branches. Independent of analysis retention. */
export const personalSpaces = sqliteTable(
  'personal_spaces',
  {
    instance: text('instance').notNull(),
    userId: integer('user_id').notNull(),
    revision: text('revision').notNull(),
    data: text('data').notNull(),
  },
  (t) => [primaryKey({ columns: [t.instance, t.userId] })],
);

/** One published and one resumable snapshot per branch. Each has exactly one owner. */
export const checkpoints = sqliteTable(
  'checkpoints',
  {
    scope: text('scope').notNull(),
    stage: text('stage', { enum: ['partial', 'final'] }).notNull(),
    jobId: text('job_id').references(() => jobs.id, { onDelete: 'cascade' }),
    analysisId: integer('analysis_id').references(() => analyses.id, { onDelete: 'cascade' }),
    payload: text('payload').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.scope, t.stage] }),
    index('checkpoints_job').on(t.jobId),
    index('checkpoints_analysis').on(t.analysisId),
  ],
);

/** One row per configured target. Empty selector follows the GitLab default branch. */
export const schedules = sqliteTable(
  'schedules',
  {
    instance: text('instance').notNull(),
    projectId: integer('project_id').notNull(),
    selector: text('selector').notNull(),
    branch: text('branch'),
    intervalMs: integer('interval_ms').notNull(),
    state: text('state', {
      enum: ['pending', 'running', 'updated', 'unchanged', 'failed'],
    }).notNull(),
    lastAt: integer('last_at'),
    nextAt: integer('next_at').notNull(),
    failures: integer('failures').notNull().default(0),
    error: text('error'),
    analysisId: integer('analysis_id'),
    keepUntil: integer('keep_until'),
  },
  (t) => [primaryKey({ columns: [t.instance, t.projectId, t.selector] })],
);
