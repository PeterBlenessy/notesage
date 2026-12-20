#!/usr/bin/env node
// Decide whether the test suite a release ran lets the release go on.
//
// `release.yml` runs the whole of `test.yml` against the tagged commit as a
// reusable workflow (its `tests` job) and used to wait for that job with
// `needs: tests`. That waits for EVERY job in `test.yml` to succeed, which is
// one job too many: each macOS check there is a primary on macOS 26, a backup
// on macOS 15 that starts when the primary never gets a runner, and a verdict
// job that says whether the check passed. When a primary is dropped by GitHub
// for want of a runner and its backup passes, the verdict is green and the
// check has passed, but the primary is still a job that did not succeed, so
// the `tests` job as a whole failed and the release stopped. A day without
// macOS 26 runners was a day without releases, with a green suite.
//
// So the release asks this script, which reads the jobs of the run and judges
// them the way branch protection does:
//
//   - a job named "<check> (primary)" or "<check> (backup, ...)" is a runner
//     job. It is not judged; the job named "<check>" speaks for it and must
//     exist;
//   - every required check must have run and succeeded;
//   - any other job must have succeeded or been skipped.
//
// Usage:
//   ci-release-tests-gate.mjs --caller "Run Tests" jobs.jsonl
//
// `jobs.jsonl` holds one JSON object per line with `name`, `status` and
// `conclusion`, as `gh api .../actions/runs/<id>/jobs --jq '.jobs[]'` prints
// them. A JSON array, or an object with a `jobs` array, is read as well.
// `--caller` is the name of the job in the release that calls `test.yml`: the
// jobs of a reusable workflow are listed as "<caller> / <job>".
//
// Exit status: 0 the release may go on; 1 it may not; 2 a job this script
// judges has not finished yet (the caller waits and asks again); 64 the
// script was called wrongly or could not read its input.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * The checks a release needs, by the name of the job that answers for each.
 * The first five are what branch protection on `main` requires; a release
 * also ships the iPhone app's native code paths, so the native checks are
 * held to the same standard here.
 */
export const REQUIRED_CHECKS = [
  'Frontend Tests & Coverage',
  'Playwright E2E Tests',
  'Rust Backend Tests',
  'Real Tauri E2E Tests',
  'iOS Simulator Build',
  'iOS Native Checks',
];

/** "<check> (primary)" and "<check> (backup, macOS 15)". */
const RUNNER_JOB = / \((?:primary|backup, [^()]+)\)$/;

/** The check a runner job belongs to, or null for any other job. */
export function checkOfRunnerJob(name) {
  return RUNNER_JOB.test(name) ? name.replace(RUNNER_JOB, '') : null;
}

/**
 * @param {Array<{name: string, status?: string, conclusion?: string | null}>} jobs
 * @param {string} caller
 * @returns {{verdict: 'pass' | 'fail' | 'pending', problems: string[], notes: string[]}}
 */
export function judge(jobs, caller) {
  const prefix = `${caller} / `;
  const mine = jobs
    .filter((job) => typeof job?.name === 'string' && job.name.startsWith(prefix))
    .map((job) => ({ ...job, check: job.name.slice(prefix.length) }));
  if (mine.length === 0) {
    return {
      verdict: 'fail',
      problems: [`no job named "${prefix}..." in this run: the test suite did not run, or the calling job was renamed`],
      notes: [],
    };
  }

  const runners = mine.filter((job) => checkOfRunnerJob(job.check) !== null);
  const judged = mine.filter((job) => checkOfRunnerJob(job.check) === null);

  const unfinished = judged.filter((job) => job.status !== 'completed');
  if (unfinished.length > 0) {
    return {
      verdict: 'pending',
      problems: unfinished.map((job) => `"${job.check}" has not finished (${job.status ?? 'no status'})`),
      notes: [],
    };
  }

  const problems = [];
  const notes = [];

  for (const check of REQUIRED_CHECKS) {
    const found = judged.filter((job) => job.check === check);
    if (found.length === 0) {
      problems.push(`"${check}" did not run`);
      continue;
    }
    for (const job of found) {
      if (job.conclusion !== 'success') problems.push(`"${check}" ended ${job.conclusion ?? 'without a conclusion'}`);
    }
  }

  for (const job of judged) {
    if (REQUIRED_CHECKS.includes(job.check)) continue;
    if (job.conclusion !== 'success' && job.conclusion !== 'skipped') {
      problems.push(`"${job.check}" ended ${job.conclusion ?? 'without a conclusion'}`);
    }
  }

  for (const job of runners) {
    const check = checkOfRunnerJob(job.check);
    const verdicts = judged.filter((other) => other.check === check);
    if (verdicts.length === 0) {
      // Nothing speaks for this job, so ignoring it would ignore the check.
      problems.push(`"${job.check}" has no verdict job named "${check}"`);
    } else if (
      job.check.endsWith(' (primary)') &&
      job.conclusion !== 'success' &&
      job.conclusion !== 'skipped' &&
      verdicts.every((verdict) => verdict.conclusion === 'success')
    ) {
      notes.push(`"${check}" passed on its backup runner; the primary ended ${job.conclusion ?? 'without a conclusion'}`);
    }
  }

  return { verdict: problems.length === 0 ? 'pass' : 'fail', problems, notes };
}

/** Parse the jobs file: JSON lines, a JSON array, or `{ jobs: [...] }`. */
export function parseJobs(text) {
  const trimmed = text.trim();
  if (trimmed === '') return [];
  try {
    const whole = JSON.parse(trimmed);
    if (Array.isArray(whole)) return whole;
    if (Array.isArray(whole?.jobs)) return whole.jobs;
    if (whole && typeof whole === 'object') return [whole];
  } catch {
    // Not one document: one per line.
  }
  return trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function main(argv) {
  let caller = null;
  let file = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--caller') {
      caller = argv[i + 1] ?? null;
      i += 1;
    } else if (file === null) {
      file = argv[i];
    } else {
      file = undefined;
    }
  }
  if (!caller || !file) {
    console.error('usage: ci-release-tests-gate.mjs --caller "<name of the calling job>" <jobs file>');
    return 64;
  }

  let jobs;
  try {
    jobs = parseJobs(readFileSync(file, 'utf8'));
  } catch (error) {
    console.error(`Could not read the jobs from ${file}: ${error instanceof Error ? error.message : error}`);
    return 64;
  }

  const { verdict, problems, notes } = judge(jobs, caller);
  for (const note of notes) console.log(`::notice::${note}`);
  if (verdict === 'pass') {
    console.log('Every check the release needs passed.');
    return 0;
  }
  if (verdict === 'pending') {
    for (const problem of problems) console.log(problem);
    return 2;
  }
  for (const problem of problems) console.log(`::error::${problem}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
