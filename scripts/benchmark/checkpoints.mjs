// One process per sample so that peak RSS excludes earlier replays and repository generation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { analyze, checkpointScope } from '../../packages/core/dist/index.js';
import { openDatabase } from '../../packages/core/dist/db/index.js';

const [gitDir, sha, jobs, mode, source, target] = process.argv.slice(2);
const db = openDatabase(join(gitDir, 'samples.sqlite')).$client;
db.exec('create table if not exists snapshots (name text primary key, payload text not null)');
const write = db.prepare('insert or replace into snapshots values (?,?)');
const read = db.prepare('select payload from snapshots where name=?');
const digest = createHash('sha256');
let writeMs = 0,
  writes = 0,
  bytes = 0;
const reports = [];
const start = performance.now();
const checkpoint =
  mode === 'off'
    ? undefined
    : {
        scope: checkpointScope('https://example.test', 1, 'main'),
        input: source ? read.get(source).payload : undefined,
        report(reason) {
          reports.push(reason);
        },
        async save(payload, final) {
          assert(payload);
          const before = performance.now();
          write.run(final ? target : 'partial', payload);
          writeMs += performance.now() - before;
          writes++;
          if (final) bytes = Buffer.byteLength(payload);
        },
      };
for await (const record of analyze({
  gitDir,
  branch: 'main',
  sha,
  jobs: Number(jobs),
  checkpoint,
})) {
  if (record.type === 'stats') record.durationMs = 0;
  digest.update(JSON.stringify(record));
}
const totalMs = performance.now() - start;
if (source) assert.match(reports[0], /^reused /);
console.log(
  JSON.stringify({
    mode,
    totalMs,
    writes,
    writeMs,
    bytes,
    nodePeakRssKiB: process.resourceUsage().maxRSS,
    reports,
    digest: digest.digest('hex'),
  }),
);
db.close();
