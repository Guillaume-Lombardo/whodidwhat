import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { conditions: ['wdw-source'] },
  test: { include: ['test/**/*.test.ts'] },
});
