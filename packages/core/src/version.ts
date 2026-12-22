/**
 * Version of the ownership algorithm. Bump it whenever the replay rules or the pinned git version
 * change, or a command in `gitCommandSpec` (./git/commands.ts) changes: analyses are keyed by it.
 */
export const ALGO_VERSION = 3;

/**
 * Fingerprint of the git command specification for each algorithm version. A test asserts that
 * the current specification matches the fingerprint recorded for ALGO_VERSION, so changing a
 * command without bumping the version fails CI.
 */
export const ALGO_FINGERPRINTS: Readonly<Record<number, string>> = {
  1: '28ddfe30d179ce54',
  2: '28ddfe30d179ce54',
  3: '28ddfe30d179ce54',
};

/** git version pinned in the worker image; the oracle and engine tests run against it. */
export const PINNED_GIT_VERSION = '2.52.1';
