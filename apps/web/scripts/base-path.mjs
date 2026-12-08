// @ts-check
/**
 * Runtime base path (PLAN §4). Next.js freezes `basePath` at build time, so the image is built
 * with PLACEHOLDER and the entrypoint rewrites it to BASE_PATH in a runtime copy of the app.
 */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Unique, regex-inert ([a-z0-9_] only) build-time base path. */
export const PLACEHOLDER = '/__wdw_base_path_placeholder_7c1f__';

const SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * Validates BASE_PATH: empty (served at the root) or `/segment(/segment)*` with segments in
 * [A-Za-z0-9._-], no trailing slash, no `.`/`..` segments.
 * @param {string | undefined} value
 * @returns {string}
 */
export function validateBasePath(value) {
  const v = value ?? '';
  if (v === '') return '';
  if (!v.startsWith('/') || v.endsWith('/')) {
    throw new Error(
      `BASE_PATH must be empty or /segment(/segment)* without trailing slash: "${v}"`,
    );
  }
  if (v.includes(PLACEHOLDER)) throw new Error('BASE_PATH must not contain the build placeholder');
  for (const segment of v.slice(1).split('/')) {
    if (!SEGMENT.test(segment) || segment === '.' || segment === '..') {
      throw new Error(`BASE_PATH segment "${segment}" is not allowed (use [A-Za-z0-9._-])`);
    }
  }
  return v;
}

const TEXT_FILE = /\.(?:js|cjs|mjs|json|html|rsc|txt|css|map|meta|body|segments)$/;

/** @param {string} value */
const escapeRegex = (value) => value.replace(/[.\-\\^$*+?()[\]{}|/]/g, '\\$&');

/**
 * Replaces the placeholder in a JSON document; values of "regex" keys (routes manifest) get
 * the regex-escaped base path.
 * @param {unknown} node
 * @param {string} basePath
 * @param {string} [key]
 * @returns {unknown}
 */
function rewriteJson(node, basePath, key) {
  if (typeof node === 'string') {
    return node.replaceAll(PLACEHOLDER, key === 'regex' ? escapeRegex(basePath) : basePath);
  }
  if (Array.isArray(node)) return node.map((v) => rewriteJson(v, basePath));
  if (node !== null && typeof node === 'object') {
    return Object.fromEntries(
      Object.entries(node).map(([k, v]) => [k, rewriteJson(v, basePath, k)]),
    );
  }
  return node;
}

/**
 * Rewrites PLACEHOLDER into `basePath` in every text file under `dir` (node_modules excluded).
 * @param {string} dir
 * @param {string} basePath validated value
 * @returns {Promise<number>} number of files changed
 */
export async function applyBasePath(dir, basePath) {
  let changed = 0;
  /** @param {string} current */
  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') await walk(path);
      } else if (entry.isFile() && TEXT_FILE.test(entry.name)) {
        const before = await readFile(path, 'utf8');
        if (!before.includes(PLACEHOLDER)) continue;
        const after = entry.name.endsWith('.json')
          ? JSON.stringify(rewriteJson(JSON.parse(before), basePath))
          : before.replaceAll(PLACEHOLDER, basePath);
        if (after.includes(PLACEHOLDER)) throw new Error(`placeholder left in ${path}`);
        await writeFile(path, after);
        changed++;
      }
    }
  }
  await walk(dir);
  return changed;
}
