export {
  analyze,
  gitVersion,
  openRepository,
  type AnalysisRecord,
  type AnalyzeOptions,
} from './analyze.js';
export { computeChurn } from './churn.js';
export { gitCommandSpecFingerprint, type GitContext } from './git/commands.js';
export { IdentityTable } from './identities.js';
export { Replay, type ReplayCommitEvent, type ReplayStats } from './replay.js';
export {
  Classifier,
  ComponentsError,
  parseComponents,
  type ComponentRule,
  DEFAULT_EXCLUDE_PATHS,
  DEFAULT_RULES,
  ExcludePathsError,
  NO_EXCLUDE_PATHS,
  parseExcludePaths,
  rulesHash,
  type Rules,
} from './rules.js';
export type * from './types.js';
export { verifyOwnership, type OwnershipMismatch, type VerifyResult } from './verify.js';
export { ALGO_FINGERPRINTS, ALGO_VERSION, PINNED_GIT_VERSION } from './version.js';
export { checkpointScope, CHECKPOINT_LIMIT, type CheckpointOptions } from './checkpoint.js';
