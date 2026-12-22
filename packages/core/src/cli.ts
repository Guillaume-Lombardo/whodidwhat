#!/usr/bin/env node
import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { LocalAttributesError, analyze, gitVersion, type AnalyzeOptions } from './analyze.js';
import {
  DEFAULT_RULES,
  parseExcludePaths,
  parseComponents,
  ComponentsError,
  ExcludePathsError,
} from './rules.js';
import { PINNED_GIT_VERSION } from './version.js';

const USAGE = `Usage: wdw-replay <bare-repo> --branch <name> [options]

Replays the first-parent history of <branch> and prints NDJSON records:
analysis, identity, commit, ownership_delta, verify, churn_day, final_ownership, stats.

Options:
  --branch <name>        branch to analyse (refs/heads/<name>), required
  --sha <sha>            analyse this exact commit instead of the branch head
  --jobs <n>             concurrent git blame processes (default 4)
  --verify               compare ownership with git blame --porcelain at several commits
  --verify-points <n>    number of evenly spaced first-parent commits to verify (default 5)
  --verify-all           verify at every first-parent commit
  --no-churn             skip the churn pass
  --out <file>           write records to <file> instead of stdout
  -h, --help             show this help

WDW_EXCLUDE_PATHS adds comma-separated file exclusion patterns (unset or empty: the
default list of data, document, office, archive and package files; none: no pattern).

WDW_COMPONENTS enables ordered name=glob rules separated by commas.

Exit code: 0 ok, 1 verification mismatches, 2 usage or analysis error.
The git version should be ${PINNED_GIT_VERSION} (pinned in the worker image).`;

class UsageError extends Error {}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      branch: { type: 'string' },
      'checkpoint-scope': { type: 'string' },
      sha: { type: 'string' },
      jobs: { type: 'string' },
      verify: { type: 'boolean' },
      'verify-points': { type: 'string' },
      'verify-all': { type: 'boolean' },
      'no-churn': { type: 'boolean' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const gitDir = positionals[0];
  if (!gitDir || positionals.length !== 1 || !values.branch) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const jobs = values.jobs === undefined ? 4 : Number(values.jobs);
  if (!Number.isInteger(jobs) || jobs < 1)
    throw new UsageError('--jobs must be a positive integer');
  let verify: AnalyzeOptions['verify'];
  if (values['verify-all']) verify = 'all';
  else if (values.verify || values['verify-points'] !== undefined) {
    const points = values['verify-points'] === undefined ? 5 : Number(values['verify-points']);
    if (!Number.isInteger(points) || points < 1)
      throw new UsageError('--verify-points must be a positive integer');
    verify = { points };
  }

  const excludePaths = parseExcludePaths(process.env.WDW_EXCLUDE_PATHS);
  const components = parseComponents(process.env.WDW_COMPONENTS);
  const version = await gitVersion();
  if (version !== PINNED_GIT_VERSION) {
    process.stderr.write(`warning: git ${version} is not the pinned ${PINNED_GIT_VERSION}\n`);
  }

  const out = values.out ? createWriteStream(values.out) : process.stdout;
  let outError: Error | undefined;
  out.on('error', (err: Error) => {
    outError ??= err;
  });
  const checkOut = (): void => {
    if (outError) throw outError;
  };
  if (out !== process.stdout) await once(out, 'open');
  let verifyFailures = 0;
  const options: AnalyzeOptions = {
    gitDir,
    branch: values.branch,
    jobs,
    churn: !values['no-churn'],
    rules: { ...DEFAULT_RULES, excludePaths, components },
  };
  // Private worker protocol. No repository path or credential is sent on stdin.
  if (values['checkpoint-scope']) {
    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const part of process.stdin) input += String(part);
    options.checkpoint = {
      scope: values['checkpoint-scope'],
      input: JSON.parse(input) as string[],
      report(reason) {
        out.write(JSON.stringify({ type: 'checkpoint_status', reason }) + '\n');
      },
      async save(payload, final) {
        if (!out.write(JSON.stringify({ type: 'checkpoint', payload, final }) + '\n'))
          await once(out, 'drain');
      },
    };
  }
  if (values.sha !== undefined) options.sha = values.sha;
  if (verify !== undefined) options.verify = verify;
  for await (const record of analyze(options)) {
    checkOut();
    if (record.type === 'verify') {
      for (const mismatch of record.mismatches) mismatch.path = '[redacted]';
    }
    if (!out.write(`${JSON.stringify(record)}\n`)) await once(out, 'drain');
    if (record.type === 'verify' && record.mismatchCount > 0) {
      process.stderr.write(
        `verify: ${String(record.mismatchCount)} mismatches at commit #${String(record.commitIdx)} ${record.sha}\n`,
      );
    }
    if (record.type === 'stats') {
      verifyFailures = record.verifyFailures;
      const peakRssMiB = Math.round(process.resourceUsage().maxRSS / 1024);
      process.stderr.write(
        `done: ${String(record.commits)} commits (${String(record.merges)} merges), ${String(record.blames)} blames, ` +
          `${String(record.blobProbes)} blob probes, ${String(record.churnCommits)} churn commits, ` +
          `verified ${String(record.verifiedCommits)} commits (${String(record.verifyFailures)} failing), ` +
          `${String(record.durationMs)} ms, node peak RSS ${String(peakRssMiB)} MiB\n`,
      );
    }
  }
  checkOut();
  // The exit code is final only once every record is flushed (stdout) or the file is closed.
  if (out === process.stdout) {
    await new Promise<void>((resolve, reject) => {
      out.write('', (err) => (err ? reject(err) : resolve()));
    });
  } else {
    out.end();
    await finished(out);
  }
  checkOut();
  return verifyFailures > 0 ? 1 : 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    // Never relay arbitrary diagnostics from Git or the parser.
    let reason = 'Replay failed.';
    if (
      err instanceof UsageError ||
      err instanceof ComponentsError ||
      err instanceof ExcludePathsError ||
      err instanceof LocalAttributesError
    )
      reason = err.message;
    else {
      const code = err instanceof Error && 'code' in err ? err.code : undefined;
      if (code === 'ENOENT') reason = code;
      if (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS_')) reason = USAGE;
    }
    process.stderr.write(`error: ${reason}\n`);
    process.exitCode = 2;
  },
);
