/**
 * Base path of the app (PLAN §4), inlined at build by next.config `env` (container images get the
 * placeholder, rewritten at start), so it is the same value on the server and in the browser.
 */
export const basePath: string = process.env.WDW_BASE_PATH ?? '';

/** Prefixes an app-absolute path (`/api/...`) with the base path. */
export function withBasePath(path: string): string {
  return `${basePath}${path}`;
}
