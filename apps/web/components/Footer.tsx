import { analysisRetentionLabel } from '@whodidwhat/core/shared';
import { connection } from 'next/server';
import { getConfig } from '@/lib/config';
import { buildInfo } from '@/lib/version';

/** Version line for support: image version and revision, algorithm version and rules hash. */
export async function Footer() {
  await connection();
  const info = buildInfo();
  return (
    <footer
      className="mx-auto max-w-6xl px-4 pt-4 pb-8 text-xs text-zinc-500 dark:text-zinc-500"
      data-testid="build-info"
    >
      whodidwhat {info.version}
      {info.revision !== null && ` (${info.revision.slice(0, 12)})`} · algorithm v
      {String(info.algoVersion)} · rules {info.rulesHash.slice(0, 12)} ·{' '}
      {analysisRetentionLabel(getConfig().retention.analysisRetentionMs)}
    </footer>
  );
}
