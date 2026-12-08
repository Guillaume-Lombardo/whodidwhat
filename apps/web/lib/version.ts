import { ALGO_VERSION, rulesHash } from '@whodidwhat/core/db';

/** What runs, for support: image version, the algorithm and rules analyses are keyed by. */
export interface BuildInfo {
  /** Release (`1.2.0`), branch build (`main`) or `dev` outside a published image. */
  version: string;
  /** Commit the image was built from; null outside a published image. */
  revision: string | null;
  algoVersion: number;
  /** SHA-256 of the exclusion and language rules (`rulesHash` of the analyses). */
  rulesHash: string;
}

const RULES_HASH = rulesHash();
const clean = (v: string | undefined, max: number): string | null => {
  const s = (v ?? '').trim();
  return /^[A-Za-z0-9._+-]+$/.test(s) ? s.slice(0, max) : null;
};

/** Read at runtime: WDW_VERSION and WDW_REVISION are set in the image by the build. */
export function buildInfo(): BuildInfo {
  return {
    version: clean(process.env.WDW_VERSION, 64) ?? 'dev',
    revision: clean(process.env.WDW_REVISION, 40),
    algoVersion: ALGO_VERSION,
    rulesHash: RULES_HASH,
  };
}
