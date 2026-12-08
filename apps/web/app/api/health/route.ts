import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const dynamic = 'force-dynamic';

/** Healthy when the shared data volume is writable. */
export async function GET(): Promise<Response> {
  const probe = join(process.env.WDW_DATA_DIR ?? '/data', `.health-web-${randomUUID()}`);
  try {
    await writeFile(probe, '');
    await rm(probe);
    return Response.json({ status: 'ok' });
  } catch {
    return Response.json({ status: 'error', checks: { dataDir: false } }, { status: 503 });
  }
}
