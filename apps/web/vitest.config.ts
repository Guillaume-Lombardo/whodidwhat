import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { alias: { '@': path.resolve(import.meta.dirname) }, conditions: ['wdw-source'] },
  test: {
    include: ['test/**/*.test.ts'],
    env: { WDW_BASE_PATH: '/whodidwhat' },
  },
});
