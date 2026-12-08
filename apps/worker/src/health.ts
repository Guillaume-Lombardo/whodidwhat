import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ALGO_VERSION, gitVersion, PINNED_GIT_VERSION } from '@whodidwhat/core';

export interface HealthConfig {
  dataDir: string;
  /** Accept a git version other than the pinned one (local development only). */
  allowUnpinnedGit: boolean;
}

export interface HealthReport {
  status: 'ok' | 'error';
  /** Image version (WDW_VERSION, set by the image build), `dev` otherwise. */
  version: string;
  algoVersion: number;
  gitVersion: string | null;
  checks: { git: boolean; dataDir: boolean };
}

async function dataDirWritable(dir: string): Promise<boolean> {
  const probe = join(dir, `.health-${randomUUID()}`);
  try {
    await writeFile(probe, '');
    await rm(probe);
    return true;
  } catch {
    return false;
  }
}

/** Healthy when git is the pinned version and the shared data volume is writable. */
export async function checkHealth(config: HealthConfig): Promise<HealthReport> {
  let version: string | null;
  try {
    version = await gitVersion();
  } catch {
    version = null;
  }
  const git = version !== null && (config.allowUnpinnedGit || version === PINNED_GIT_VERSION);
  const dataDir = await dataDirWritable(config.dataDir);
  return {
    status: git && dataDir ? 'ok' : 'error',
    version: /^[A-Za-z0-9._+-]{1,64}$/.test(process.env.WDW_VERSION ?? '')
      ? (process.env.WDW_VERSION ?? 'dev')
      : 'dev',
    algoVersion: ALGO_VERSION,
    gitVersion: version,
    checks: { git, dataDir },
  };
}
