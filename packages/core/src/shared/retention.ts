const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

export interface RetentionConfig {
  /** null disables age-based deletion of analyses and finished jobs. */
  analysisRetentionMs: number | null;
  purgeIntervalMs: number;
}

export class RetentionConfigError extends Error {}

function durationMs(name: string, raw: string, min: number, max: number, range: string): number {
  const match = /^(\d+)([smhd])$/.exec(raw);
  const ms = match ? Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS] : NaN;
  if (!Number.isSafeInteger(ms) || ms < min || ms > max) {
    throw new RetentionConfigError(`${name} must be ${range} (whole units: s, m, h, d).`);
  }
  return ms;
}

/** Shared by the worker and web app so stored analyses and derived data use the same policy. */
export function loadRetentionConfig(env: Record<string, string | undefined>): RetentionConfig {
  const retention = env.WDW_ANALYSIS_RETENTION?.trim() || '7d';
  const interval = env.WDW_PURGE_INTERVAL?.trim() || '1h';
  return {
    analysisRetentionMs:
      retention === 'never'
        ? null
        : durationMs(
            'WDW_ANALYSIS_RETENTION',
            retention,
            UNIT_MS.h,
            365 * UNIT_MS.d,
            'a duration from 1h to 365d or "never"',
          ),
    purgeIntervalMs: durationMs(
      'WDW_PURGE_INTERVAL',
      interval,
      10 * UNIT_MS.s,
      UNIT_MS.d,
      'a duration from 10s to 1d',
    ),
  };
}

export function analysisRetentionLabel(ms: number | null): string {
  if (ms === null) return 'Analyses are not purged by age';
  for (const [unit, unitMs] of [
    ['day', UNIT_MS.d],
    ['hour', UNIT_MS.h],
    ['minute', UNIT_MS.m],
  ] as const) {
    if (ms % unitMs === 0) {
      const count = ms / unitMs;
      return `Analyses kept ${String(count)} ${unit}${count === 1 ? '' : 's'}`;
    }
  }
  return `Analyses kept ${String(ms / UNIT_MS.s)} seconds`;
}
