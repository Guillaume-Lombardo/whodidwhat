/** Validation of names that reach git command lines or URLs (shared by the web app and the worker). */

const MAX_BRANCH_LENGTH = 255;

/**
 * Branch names as git accepts them (`git check-ref-format --branch`, conservatively): a branch
 * from a shared link must never look like an option, a revision expression or a path trick.
 */
export function isValidBranchName(branch: string): boolean {
  return (
    branch !== '' &&
    branch.length <= MAX_BRANCH_LENGTH &&
    branch !== '@' &&
    !branch.startsWith('-') &&
    !branch.startsWith('/') &&
    !branch.endsWith('/') &&
    !branch.endsWith('.') &&
    !branch.endsWith('.lock') &&
    !branch.includes('..') &&
    !branch.includes('@{') &&
    !branch.includes('//') &&
    !branch.includes('/.') &&
    !branch.startsWith('.') &&
    !branch.includes('.lock/') &&
    !/[\s~^:?*[\\]|\p{Cc}/u.test(branch)
  );
}

/**
 * GitLab `path_with_namespace`: slash-separated segments of letters, digits, `_`, `-` and `.`,
 * never `.`/`..` or a segment starting with `-` or `.`. Used to build clone URLs from the allowed
 * instance base URL (never from `http_url_to_repo`).
 */
export function isValidProjectPath(path: string): boolean {
  if (path.length === 0 || path.length > 1024) return false;
  const segments = path.split('/');
  return (
    segments.length >= 2 &&
    segments.every(
      (s) => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(s) && !s.endsWith('.git') && s !== '..',
    )
  );
}

/** A full commit id (sha1 or sha256), lowercase hex. */
export function isFullSha(value: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}
