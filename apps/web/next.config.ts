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
  // The build type-checks the app only: tests and e2e (which import worker test helpers absent
  // from the image) are checked by `pnpm typecheck`.
  typescript: { tsconfigPath: 'tsconfig.build.json' },
  // Same value on the server and in the browser (API calls, cookie path); the container
  // entrypoint rewrites the placeholder like every other occurrence.
  env: { WDW_BASE_PATH: basePath },
  ...(basePath ? { basePath } : {}),
  // No framing (clickjacking on the sign-in form); links to GitLab carry no selection URL.
  headers: () =>
    Promise.resolve([
      {
        source: '/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
          { key: 'Referrer-Policy', value: 'same-origin' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
        ],
      },
    ]),
};

export default config;
