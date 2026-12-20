// A release on a day GitHub has no macOS 26 runner (`release.yml`).
//
// `test.yml` gives every macOS check a backup on macOS 15 and a verdict job,
// so a primary that never gets a runner no longer blocks a merge. It still
// blocked a release, twice over: the release waited for every job of the test
// run to succeed (a dropped primary never does, whatever its verdict says),
// and it built the app on a macOS runner with no backup of its own.
//
// The release now judges the test run by its verdicts
// (`scripts/ci-release-tests-gate.mjs`, run by the `tests-gate` job) and has
// a backup build. Like the backups in `test.yml`, none of this can be watched
// working from a laptop, and the first time it matters is a release day that
// is already going wrong. So the script is RUN here against the job lists it
// will meet, and the shape of the workflow that depends on it is pinned.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { runInNewContext } from 'vm';
import { parse as parseYaml } from 'yaml';

const ROOT = resolve(__dirname, '../../..');
const GATE = resolve(ROOT, 'scripts/ci-release-tests-gate.mjs');
const RELEASE_PATH = resolve(ROOT, '.github/workflows/release.yml');
const TESTS_PATH = resolve(ROOT, '.github/workflows/test.yml');

interface StepYaml {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  [key: string]: unknown;
}

interface JobYaml {
  name?: string;
  'runs-on'?: string;
  uses?: string;
  needs?: string | string[];
  if?: string;
  steps?: StepYaml[];
  permissions?: Record<string, string>;
  'continue-on-error'?: boolean;
  [key: string]: unknown;
}

interface WorkflowYaml {
  jobs: Record<string, JobYaml>;
}

const releaseText = readFileSync(RELEASE_PATH, 'utf8');
const release = parseYaml(releaseText) as WorkflowYaml;
const tests = parseYaml(readFileSync(TESTS_PATH, 'utf8')) as WorkflowYaml;
const gateSource = readFileSync(GATE, 'utf8');

/** What branch protection on `main` requires, by name. */
const BRANCH_PROTECTION = [
  'Frontend Tests & Coverage',
  'Playwright E2E Tests',
  'Rust Backend Tests',
  'Real Tauri E2E Tests',
  'iOS Simulator Build',
];

/** The checks the gate script says a release needs, read from the script. */
function requiredChecksInScript(): string[] {
  const block = /export const REQUIRED_CHECKS = \[([\s\S]*?)\];/.exec(gateSource)?.[1] ?? '';
  return [...block.matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

function needsOf(job: JobYaml | undefined): string[] {
  const needs = job?.needs;
  return Array.isArray(needs) ? needs : needs ? [needs] : [];
}

/** A condition with its line breaks and runs of spaces folded away. */
function flat(condition: string | undefined): string {
  return (condition ?? '').replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// The script, run against job lists
// ---------------------------------------------------------------------------

interface ListedJob {
  name: string;
  status?: string;
  conclusion?: string | null;
}

const CALLER = 'Run Tests';

/** A job of the called workflow, as the API lists it. */
function job(check: string, conclusion: string | null = 'success', status = 'completed'): ListedJob {
  return { name: `${CALLER} / ${check}`, status, conclusion };
}

/** One macOS check: its primary, its backup and its verdict. */
function macCheck(check: string, primary: string, backup: string, verdict: string): ListedJob[] {
  return [job(`${check} (primary)`, primary), job(`${check} (backup, macOS 15)`, backup), job(check, verdict)];
}

/** The run every release hopes for: everything green on the primaries. */
function greenRun(): ListedJob[] {
  return [
    job('Detect changed paths'),
    job('Frontend Tests & Coverage'),
    job('Playwright E2E Tests'),
    job('Rust Dependency Audit'),
    ...macCheck('iOS Native Checks', 'success', 'skipped', 'success'),
    ...macCheck('iOS Simulator Build', 'success', 'skipped', 'success'),
    ...macCheck('Rust Backend Tests', 'success', 'skipped', 'success'),
    ...macCheck('Real Tauri E2E Tests', 'success', 'skipped', 'success'),
    // The release's own jobs are in the same list and are none of the gate's
    // business, whatever state they are in.
    { name: 'Tests Verdict', status: 'in_progress', conclusion: null },
    { name: 'create-release', status: 'queued', conclusion: null },
  ];
}

/** `run` with the jobs of one check replaced. */
function withCheck(run: ListedJob[], check: string, replacement: ListedJob[]): ListedJob[] {
  const names = new Set([check, `${check} (primary)`, `${check} (backup, macOS 15)`].map((n) => `${CALLER} / ${n}`));
  return [...run.filter((j) => !names.has(j.name)), ...replacement];
}

describe('the release judges its test run by the verdicts (ci-release-tests-gate.mjs)', () => {
  let dir: string;
  let counter = 0;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'release-gate-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(jobs: ListedJob[] | string, args?: string[]) {
    counter += 1;
    const file = join(dir, `jobs-${counter}.jsonl`);
    writeFileSync(file, typeof jobs === 'string' ? jobs : jobs.map((j) => JSON.stringify(j)).join('\n') + '\n');
    const result = spawnSync('node', [GATE, ...(args ?? ['--caller', CALLER, file])], { encoding: 'utf8' });
    return { status: result.status, out: `${result.stdout}${result.stderr}` };
  }

  it('lets a green run through', () => {
    const { status, out } = run(greenRun());
    expect(out).toContain('Every check the release needs passed.');
    expect(status).toBe(0);
  });

  it('lets through a run whose primary was dropped and whose backup passed', () => {
    // The case this exists for. The API calls a job no runner picked up
    // "cancelled"; the calling job as a whole is then not a success.
    for (const check of ['iOS Native Checks', 'iOS Simulator Build', 'Rust Backend Tests', 'Real Tauri E2E Tests']) {
      const { status, out } = run(withCheck(greenRun(), check, macCheck(check, 'cancelled', 'success', 'success')));
      expect(out, check).toContain(`::notice::"${check}" passed on its backup runner; the primary ended cancelled`);
      expect(status, check).toBe(0);
    }
  });

  it('lets through a run where every macOS check fell back at once', () => {
    let jobs = greenRun();
    for (const check of ['iOS Native Checks', 'iOS Simulator Build', 'Rust Backend Tests', 'Real Tauri E2E Tests']) {
      jobs = withCheck(jobs, check, macCheck(check, 'cancelled', 'success', 'success'));
    }
    expect(run(jobs).status).toBe(0);
  });

  it('stops on a primary that FAILED: the verdict is red, and nothing ran it again', () => {
    const jobs = withCheck(
      greenRun(),
      'Rust Backend Tests',
      macCheck('Rust Backend Tests', 'failure', 'skipped', 'failure'),
    );
    const { status, out } = run(jobs);
    expect(out).toContain('::error::"Rust Backend Tests" ended failure');
    expect(status).toBe(1);
  });

  it('stops when the primary was dropped and the backup did not pass either', () => {
    for (const backup of ['failure', 'cancelled', 'skipped']) {
      const jobs = withCheck(
        greenRun(),
        'Real Tauri E2E Tests',
        macCheck('Real Tauri E2E Tests', 'cancelled', backup, 'failure'),
      );
      const { status, out } = run(jobs);
      expect(out, backup).toContain('::error::"Real Tauri E2E Tests" ended failure');
      expect(status, backup).toBe(1);
    }
  });

  it.each([
    ['Frontend Tests & Coverage', 'failure'],
    ['Playwright E2E Tests', 'failure'],
    ['Playwright E2E Tests', 'cancelled'],
    ['Frontend Tests & Coverage', 'timed_out'],
  ])('stops when %s ended %s', (check, conclusion) => {
    const { status, out } = run(withCheck(greenRun(), check, [job(check, conclusion)]));
    expect(out).toContain(`::error::"${check}" ended ${conclusion}`);
    expect(status).toBe(1);
  });

  it('does not accept a required check that was skipped', () => {
    // Skipped is how a pull request passes a check it does not need. A
    // release runs everything; a skipped check there is one that did not
    // happen.
    for (const check of ['Frontend Tests & Coverage', 'iOS Simulator Build']) {
      const { status, out } = run(withCheck(greenRun(), check, [job(check, 'skipped')]));
      expect(out, check).toContain(`::error::"${check}" ended skipped`);
      expect(status, check).toBe(1);
    }
  });

  it('does not accept a required check that is missing from the run', () => {
    for (const check of requiredChecksInScript()) {
      const { status, out } = run(withCheck(greenRun(), check, []));
      expect(out, check).toContain(`::error::"${check}" did not run`);
      expect(status, check).toBe(1);
    }
  });

  it('stops on any other job that did not succeed, and lets a skipped one pass', () => {
    const failed = run(withCheck(greenRun(), 'Rust Dependency Audit', [job('Rust Dependency Audit', 'failure')]));
    expect(failed.out).toContain('::error::"Rust Dependency Audit" ended failure');
    expect(failed.status).toBe(1);

    const changes = run(withCheck(greenRun(), 'Detect changed paths', [job('Detect changed paths', 'failure')]));
    expect(changes.status).toBe(1);

    const skipped = run(withCheck(greenRun(), 'Rust Dependency Audit', [job('Rust Dependency Audit', 'skipped')]));
    expect(skipped.status).toBe(0);
  });

  it('stops when a runner job has no verdict to speak for it', () => {
    // A macOS job added to test.yml with the "(primary)" name and no verdict
    // would otherwise be ignored altogether.
    const jobs = [...greenRun(), job('Notarisation Check (primary)', 'cancelled')];
    const { status, out } = run(jobs);
    expect(out).toContain('::error::"Notarisation Check (primary)" has no verdict job named "Notarisation Check"');
    expect(status).toBe(1);
  });

  it('reports every problem, not only the first', () => {
    let jobs = withCheck(greenRun(), 'Playwright E2E Tests', [job('Playwright E2E Tests', 'failure')]);
    jobs = withCheck(jobs, 'Rust Backend Tests', macCheck('Rust Backend Tests', 'failure', 'skipped', 'failure'));
    const { out } = run(jobs);
    expect(out).toContain('"Playwright E2E Tests" ended failure');
    expect(out).toContain('"Rust Backend Tests" ended failure');
  });

  it('asks to be called again while a job it judges has not finished', () => {
    const jobs = withCheck(greenRun(), 'Rust Backend Tests', [
      job('Rust Backend Tests (primary)', 'success'),
      job('Rust Backend Tests (backup, macOS 15)', 'skipped'),
      job('Rust Backend Tests', null, 'in_progress'),
    ]);
    const { status, out } = run(jobs);
    expect(out).toContain('"Rust Backend Tests" has not finished (in_progress)');
    expect(out).not.toContain('::error::');
    expect(status).toBe(2);
  });

  it('does not wait for a runner job: its verdict has finished, and that is the answer', () => {
    const jobs = withCheck(greenRun(), 'Rust Backend Tests', [
      job('Rust Backend Tests (primary)', null, 'queued'),
      job('Rust Backend Tests (backup, macOS 15)', 'success'),
      job('Rust Backend Tests', 'success'),
    ]);
    expect(run(jobs).status).toBe(0);
  });

  it('stops when the test suite is not in the run at all', () => {
    const { status, out } = run([{ name: 'create-release', status: 'queued', conclusion: null }]);
    expect(out).toContain('no job named "Run Tests / ..."');
    expect(status).toBe(1);
    expect(run('').status).toBe(1);
  });

  it('only reads the jobs of the workflow it was pointed at', () => {
    // The same green jobs under another caller's name are not this suite.
    const elsewhere = greenRun().map((j) => ({ ...j, name: j.name.replace(`${CALLER} / `, 'Nightly / ') }));
    expect(run(elsewhere).status).toBe(1);
    // And a failure under another caller's name is not this suite's failure.
    const mixed = [...greenRun(), { name: 'Nightly / Rust Backend Tests', status: 'completed', conclusion: 'failure' }];
    expect(run(mixed).status).toBe(0);
  });

  it('reads the list as lines, as an array, and as the API object', () => {
    const jobs = greenRun();
    expect(run(JSON.stringify(jobs)).status).toBe(0);
    expect(run(JSON.stringify({ total_count: jobs.length, jobs })).status).toBe(0);
    const failing = withCheck(jobs, 'Playwright E2E Tests', [job('Playwright E2E Tests', 'failure')]);
    expect(run(JSON.stringify(failing)).status).toBe(1);
    expect(run(JSON.stringify({ jobs: failing })).status).toBe(1);
  });

  it('refuses to guess when it is called wrongly or cannot read the list', () => {
    expect(run(greenRun(), []).status).toBe(64);
    expect(run(greenRun(), ['--caller', CALLER]).status).toBe(64);
    expect(run(greenRun(), ['--caller', CALLER, join(dir, 'no-such-file.jsonl')]).status).toBe(64);
    expect(run('{"name": "Run Tests / x"\nnot json').status).toBe(64);
  });
});

// ---------------------------------------------------------------------------
// The script and test.yml agree
// ---------------------------------------------------------------------------

describe('the gate script and test.yml describe the same jobs', () => {
  const required = requiredChecksInScript();
  const jobNames = Object.values(tests.jobs).map((j) => j.name ?? '');

  it('requires everything branch protection requires, and the native checks', () => {
    expect(required).toEqual(expect.arrayContaining(BRANCH_PROTECTION));
    expect(required).toContain('iOS Native Checks');
    expect(required).toHaveLength(BRANCH_PROTECTION.length + 1);
  });

  it('requires only checks that test.yml has a job for, by that exact name', () => {
    for (const check of required) {
      expect(jobNames.filter((name) => name === check), check).toHaveLength(1);
    }
  });

  it('finds a verdict in test.yml for every runner job there', () => {
    const runnerJob = / \((?:primary|backup, [^()]+)\)$/;
    const runners = jobNames.filter((name) => runnerJob.test(name));
    // Four macOS checks, a primary and a backup each.
    expect(runners).toHaveLength(8);
    for (const name of runners) {
      expect(jobNames, name).toContain(name.replace(runnerJob, ''));
    }
    // And the script's own pattern is the one used here.
    expect(gateSource).toContain('const RUNNER_JOB = / \\((?:primary|backup, [^()]+)\\)$/;');
  });

  it('has no advisory job in test.yml that the gate would hold a release for', () => {
    // The gate stops on any job that neither succeeded nor was skipped. A job
    // marked `continue-on-error` is one the suite itself does not stop for,
    // so the day one is added, the gate has to learn to tell it apart.
    const advisory = Object.entries(tests.jobs)
      .filter(([, j]) => j['continue-on-error'])
      .map(([id]) => id);
    expect(advisory).toEqual([]);
  });

  it('judges a run made of the jobs test.yml really has', () => {
    // Every job name in test.yml, all green: the gate must pass it. A job
    // whose name the gate cannot place would make this fail.
    const dir = mkdtempSync(join(tmpdir(), 'release-gate-names-'));
    try {
      const file = join(dir, 'jobs.jsonl');
      const lines = jobNames.map((name) =>
        JSON.stringify({
          name: `${CALLER} / ${name}`,
          status: 'completed',
          conclusion: name.includes('(backup') ? 'skipped' : 'success',
        }),
      );
      writeFileSync(file, lines.join('\n'));
      const result = spawnSync('node', [GATE, '--caller', CALLER, file], { encoding: 'utf8' });
      expect(`${result.stdout}${result.stderr}`).toContain('Every check the release needs passed.');
      expect(result.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// release.yml
// ---------------------------------------------------------------------------

describe('release.yml on a day without macOS 26 runners', () => {
  const gate = release.jobs['tests-gate'];
  const build = release.jobs['build-tauri'];
  const backup = release.jobs['build-tauri-backup'];
  const publish = release.jobs['publish-release'];

  it('still runs the whole suite against the tagged commit', () => {
    expect(release.jobs.tests?.uses).toBe('./.github/workflows/test.yml');
  });

  describe('tests-gate', () => {
    it('runs when the tests job did not succeed, which is when it has something to decide', () => {
      expect(gate).toBeDefined();
      expect(needsOf(gate)).toEqual(['tests']);
      // Without a status function a job is skipped as soon as a job it needs
      // did not succeed.
      expect(flat(gate.if)).toBe('${{ !cancelled() }}');
      expect(gate['runs-on']).toBe('ubuntu-latest');
    });

    it('may read the jobs of the run, and nothing more than it needs', () => {
      expect(gate.permissions).toEqual({ contents: 'read', actions: 'read' });
    });

    it('runs the gate script on the jobs of this run, under the name the tests job has', () => {
      const step = (gate.steps ?? []).find((s) => (s.run ?? '').includes('ci-release-tests-gate.mjs'));
      expect(step, 'a step that runs the gate script').toBeDefined();
      // The script finds its jobs by "<caller> / ": a renamed `tests` job
      // would leave it looking at nothing, and failing every release.
      expect(step?.env?.CALLER).toBe(release.jobs.tests?.name);
      expect(step?.run).toContain('--caller "$CALLER"');
      expect(step?.run).toContain('actions/runs/$GITHUB_RUN_ID/jobs');
      expect(step?.run).toContain('--paginate');
      // The script must be in the checkout before it is run.
      const steps = gate.steps ?? [];
      expect(steps[0]?.uses).toMatch(/^actions\/checkout@/);
    });

    it('waits when the script says a job has not reported, and passes every other answer on', () => {
      const run = (gate.steps ?? []).find((s) => (s.run ?? '').includes('ci-release-tests-gate.mjs'))?.run ?? '';
      expect(run).toContain('set -euo pipefail');
      expect(run).toContain('if [ "$status" -ne 2 ]; then exit "$status"; fi');
      // Running out of patience is a failure, not a pass.
      expect(run.trim().endsWith('exit 1')).toBe(true);
    });
  });

  it('creates the release only on the word of the gate', () => {
    const create = release.jobs['create-release'];
    expect(needsOf(create)).toEqual(['tests-gate']);
    expect(flat(create.if)).toBe("${{ !cancelled() && needs.tests-gate.result == 'success' }}");
  });

  it('states a condition on every job after the tests, each naming the results it depends on', () => {
    // A job without `if` gets `success()`, which looks at every job behind it
    // in the chain, `tests` included: it would be skipped on exactly the day
    // the gate exists for. So none of these may fall back to the default.
    for (const [id, j] of Object.entries(release.jobs)) {
      if (id === 'tests') continue;
      const condition = flat(j.if);
      expect(condition, `${id} has a condition`).not.toBe('');
      expect(condition, `${id} must not run after a cancel`).toContain('!cancelled()');
      expect(condition, id).not.toContain('always()');
      if (id === 'tests-gate') continue;
      // It depends on something having succeeded, and says what.
      expect(condition, id).toMatch(/needs\.[a-z-]+\.result == 'success'/);
      for (const match of condition.matchAll(/needs\.([a-z-]+)\./g)) {
        expect(needsOf(j), `${id} reads needs.${match[1]} and must list it`).toContain(match[1]);
      }
    }
  });

  describe('the backup build', () => {
    it('is the same steps on macos-15, shared by alias so the two cannot drift apart', () => {
      expect(backup).toBeDefined();
      expect(build['runs-on']).toBe('macos-latest');
      expect(backup['runs-on']).toBe('macos-15');
      expect(backup.steps).toEqual(build.steps);
      expect(backup.steps?.length).toBeGreaterThan(5);
      const anchor = /\n {2}build-tauri:\n[\s\S]*?\n {4}steps: &(\w+)\n/.exec(releaseText)?.[1];
      expect(anchor, 'the primary job anchors its steps').toBeTruthy();
      expect(releaseText).toMatch(new RegExp(`\\n  build-tauri-backup:\\n[\\s\\S]*?\\n    steps: \\*${anchor}\\n`));
    });

    it('selects Xcode 26 before anything is built', () => {
      const steps = build.steps ?? [];
      expect(steps[0]?.uses).toMatch(/^actions\/checkout@/);
      expect(steps[1]?.run).toBe('./scripts/ci-select-xcode.sh');
    });

    it('starts only when the primary was never picked up by a runner', () => {
      expect(needsOf(backup).sort()).toEqual(['build-tauri', 'create-release']);
      const condition = flat(backup.if);
      expect(condition).toBe(
        "${{ !cancelled() && needs.create-release.result == 'success' && needs.build-tauri.result == 'abandoned' }}",
      );
      // Not when it failed, and not when it was stopped part-way: that build
      // may already have replaced some of the release's assets.
      expect(condition).not.toContain("'cancelled'");
      expect(condition).not.toContain('failure');
    });

    it('gives the two builds different names', () => {
      expect(build.name).toBeTruthy();
      expect(backup.name).toBeTruthy();
      expect(backup.name).not.toBe(build.name);
    });
  });

  describe('publish-release', () => {
    const condition = flat(publish.if);

    it('needs both builds, so that it waits for the backup when there is one', () => {
      expect(needsOf(publish).sort()).toEqual(['build-tauri', 'build-tauri-backup', 'create-release']);
    });

    /** Evaluate the condition for one set of results. */
    function publishes(results: { create: string; build: string; backup: string; cancelled?: boolean }): boolean {
      const inner = /^\$\{\{([\s\S]*)\}\}$/.exec(condition)?.[1];
      expect(inner, 'the condition is one expression').toBeTruthy();
      const js = (inner ?? 'false')
        .replace(/!cancelled\(\)/g, String(!results.cancelled))
        .replace(/needs\.create-release\.result/g, JSON.stringify(results.create))
        .replace(/needs\.build-tauri-backup\.result/g, JSON.stringify(results.backup))
        .replace(/needs\.build-tauri\.result/g, JSON.stringify(results.build));
      // Only literals, comparisons and boolean operators may be left.
      expect(js).toMatch(/^[\s()&|=!"'a-z_]+$/);
      return Boolean(runInNewContext(js));
    }

    it.each([
      // create, build, backup, published?
      ['success', 'success', 'skipped', true],
      ['success', 'abandoned', 'success', true],
      ['success', 'abandoned', 'failure', false],
      ['success', 'abandoned', 'abandoned', false],
      ['success', 'abandoned', 'skipped', false],
      ['success', 'abandoned', 'cancelled', false],
      ['success', 'failure', 'skipped', false],
      ['success', 'cancelled', 'skipped', false],
      // A backup that somehow ran beside a primary that did not succeed
      // never rescues it: only `abandoned` is a build that did not happen.
      ['success', 'failure', 'success', false],
      ['success', 'cancelled', 'success', false],
      ['failure', 'skipped', 'skipped', false],
      ['skipped', 'skipped', 'skipped', false],
      ['failure', 'success', 'skipped', false],
    ])('create-release %s, build %s, backup %s -> publishes: %s', (create, build_, backup_, expected) => {
      expect(publishes({ create, build: build_, backup: backup_ })).toBe(expected);
    });

    it('never publishes a run that was cancelled', () => {
      expect(publishes({ create: 'success', build: 'success', backup: 'skipped', cancelled: true })).toBe(false);
      expect(publishes({ create: 'success', build: 'abandoned', backup: 'success', cancelled: true })).toBe(false);
    });
  });

  it('moves the alpha pointer only after a release was published', () => {
    const alpha = release.jobs['update-latest-alpha'];
    expect(needsOf(alpha)).toContain('publish-release');
    const condition = flat(alpha.if);
    expect(condition).toContain("contains(github.ref_name, '-alpha')");
    expect(condition).toContain("needs.publish-release.result == 'success'");
  });

  it('still finds the real-E2E verdict by the end of its name', () => {
    // `update-latest-alpha` looks for a job whose name ENDS with the check's
    // name. The primary and backup must not match, or it could read the
    // result of the wrong one.
    const names = Object.values(tests.jobs).map((j) => `${CALLER} / ${j.name ?? ''}`);
    expect(names.filter((name) => name.endsWith('Real Tauri E2E Tests'))).toEqual([`${CALLER} / Real Tauri E2E Tests`]);
  });
});
