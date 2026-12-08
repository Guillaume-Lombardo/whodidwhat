// @ts-check
/**
 * Container start: validates BASE_PATH and materialises the app with it in WDW_WEB_RUNTIME_DIR
 * (the image itself stays pristine and read-only). node_modules are linked, not copied.
 */
import { cp, mkdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { applyBasePath, validateBasePath } from '../scripts/base-path.mjs';

const source = process.env.WDW_WEB_SOURCE_DIR ?? '/app';
const target = process.env.WDW_WEB_RUNTIME_DIR ?? '/tmp/wdw-web';

let basePath;
try {
  basePath = validateBasePath(process.env.BASE_PATH);
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(64);
}

await rm(target, { recursive: true, force: true });
await mkdir(target, { recursive: true });
await symlink(join(source, 'node_modules'), join(target, 'node_modules'));
await cp(join(source, 'apps/web'), join(target, 'apps/web'), {
  recursive: true,
  verbatimSymlinks: true,
  filter: (src) => src !== join(source, 'apps/web/node_modules'),
});
await symlink(join(source, 'apps/web/node_modules'), join(target, 'apps/web/node_modules'));
const changed = await applyBasePath(join(target, 'apps/web'), basePath);
process.stdout.write(`base path "${basePath || '/'}" applied to ${String(changed)} files\n`);
