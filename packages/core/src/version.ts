/**
 * Version of the ownership algorithm. Bump it whenever the replay rules or any git command
 * (see `gitCommandSpec` in ./git/commands.ts) change: analyses are keyed by it.
 */
export const ALGO_VERSION = 1;

/**
 * Fingerprint of the git command specification for each algorithm version. A test asserts that
 * the current specification matches the fingerprint recorded for ALGO_VERSION, so changing a
 * command without bumping the version fails CI.
 */
export const ALGO_FINGERPRINTS: Readonly<Record<number, string>> = {
  1: '996ac6f7c61c83e6',
};

/** git version pinned in the worker image; the oracle and engine tests run against it. */
export const PINNED_GIT_VERSION = '2.47.3';
