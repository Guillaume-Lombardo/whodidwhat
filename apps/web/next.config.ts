import path from 'node:path';
import type { NextConfig } from 'next';
import { validateBasePath } from './scripts/base-path.mjs';

// Container images are built with the placeholder (WDW_BUILD_BASE_PATH) and rewritten at start;
// `next dev` / `next start` outside a container use BASE_PATH directly.
const basePath = process.env.WDW_BUILD_BASE_PATH ?? validateBasePath(process.env.BASE_PATH);

const config: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: path.join(import.meta.dirname, '../..'),
  poweredByHeader: false,
  // Same value on the server and in the browser (API calls, cookie path); the container
  // entrypoint rewrites the placeholder like every other occurrence.
  env: { WDW_BASE_PATH: basePath },
  ...(basePath ? { basePath } : {}),
};

export default config;
