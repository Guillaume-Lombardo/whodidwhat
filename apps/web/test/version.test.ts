import { ALGO_VERSION, rulesHash } from '@whodidwhat/core/db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildInfo } from '../lib/version';

afterEach(() => vi.unstubAllEnvs());

describe('build info', () => {
  it('reports the image version and revision with the algorithm and rules', () => {
    vi.stubEnv('WDW_VERSION', '1.2.0');
    vi.stubEnv('WDW_REVISION', '0123456789abcdef0123456789abcdef01234567');
    expect(buildInfo()).toEqual({
      version: '1.2.0',
      revision: '0123456789abcdef0123456789abcdef01234567',
      algoVersion: ALGO_VERSION,
      rulesHash: rulesHash(),
      excludePaths: [],
    });
  });

  it('falls back to "dev" outside a published image and ignores odd values', () => {
    vi.stubEnv('WDW_VERSION', '');
    vi.stubEnv('WDW_REVISION', '');
    expect(buildInfo()).toMatchObject({ version: 'dev', revision: null });
    vi.stubEnv('WDW_VERSION', '<script>');
    expect(buildInfo().version).toBe('dev');
  });
});
