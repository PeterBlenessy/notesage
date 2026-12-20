// The macOS backup runners in `.github/workflows/test.yml`.
//
// Every job that needs a Mac runs on the macOS 26 image, and in December 2026
// GitHub repeatedly had no such runner to give: the job was cancelled after
// fifteen minutes in the queue, and a cancelled required check blocks a merge
// like a failed one. Each macOS job therefore has a backup on `macos-15` that
// runs only when the primary never finished, and a verdict job that carries
// the name branch protection requires.
//
// None of this can be watched working from a laptop, and the first time it
// matters is a day CI is already broken. So the structure is pinned here, and
// the two pieces of logic that decide anything (the verdict, and which Xcode
// the backup builds with) are RUN here, not read.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { runInNewContext } from 'vm';
import { parse as parseYaml } from 'yaml';

const ROOT = resolve(__dirname, '../../..');
const WORKFLOW_PATH = resolve(ROOT, '.github/workflows/test.yml');
const SELECT_XCODE = resolve(ROOT, 'scripts/ci-select-xcode.sh');

interface StepYaml {
  name?: string;
  uses?: string;
  run?: string;
  [key: string]: unknown;
}

interface JobYaml {
  name?: string;
  'runs-on'?: string;
  needs?: string | string[];
  if?: string;
  env?: Record<string, string>;
  steps?: StepYaml[];
  'timeout-minutes'?: number;
  [key: string]: unknown;
}

interface WorkflowYaml {
  on: { workflow_dispatch?: { inputs?: Record<string, { type?: string; default?: unknown }> } };
  jobs: Record<string, JobYaml>;
}

const text = readFileSync(WORKFLOW_PATH, 'utf8');
const wf = parseYaml(text) as WorkflowYaml;

/** The macOS jobs, and the check name each one answers for. */
const MACOS_JOBS: Record<string, string> = {
  'ios-swift-syntax': 'iOS Native Checks',
  'ios-build': 'iOS Simulator Build',
  'rust-tests': 'Rust Backend Tests',
  'real-e2e-tests': 'Real Tauri E2E Tests',
};

/** What branch protection on `main` requires, by name. */
const REQUIRED_CHECKS = [
  'Frontend Tests & Coverage',
  'Playwright E2E Tests',
  'Rust Backend Tests',
  'Real Tauri E2E Tests',
  'iOS Simulator Build',
];

function needsOf(job: JobYaml | undefined): string[] {
  const needs = job?.needs;
  return Array.isArray(needs) ? needs : needs ? [needs] : [];
}

describe('macOS backup runners (test.yml)', () => {
  it('knows every job that runs on a Mac', () => {
    // A macOS job added later without a backup and a verdict would be the one
    // job a runner shortage still blocks. This fails until it is listed here,
    // and the tests below then ask for the rest.
    const onMac = Object.entries(wf.jobs)
      .filter(([id, job]) => String(job['runs-on']).startsWith('macos') && !id.endsWith('-backup'))
      .map(([id]) => id)
      .sort();
    expect(onMac).toEqual(Object.keys(MACOS_JOBS).sort());
  });

  describe.each(Object.entries(MACOS_JOBS))('%s', (id, check) => {
    const primary = wf.jobs[id];
    const backup = wf.jobs[`${id}-backup`];
    const verdict = wf.jobs[`${id}-verdict`];

    it('has a backup on macos-15 that runs the same steps', () => {
      expect(backup).toBeDefined();
      expect(backup['runs-on']).toBe('macos-15');
      expect(backup.steps).toEqual(primary.steps);
      expect(backup.steps?.length).toBeGreaterThan(0);
    });

    it('shares the steps by alias, so the two cannot drift apart', () => {
      const anchor = new RegExp(`\\n  ${id}:\\n[\\s\\S]*?\\n    steps: &(\\w+)\\n`).exec(text)?.[1];
      expect(anchor, 'the primary job anchors its steps').toBeTruthy();
      expect(text).toMatch(new RegExp(`\\n  ${id}-backup:\\n[\\s\\S]*?\\n    steps: \\*${anchor}\\n`));
    });

    it('keeps the primary time limit on the backup', () => {
      expect(backup['timeout-minutes']).toBe(primary['timeout-minutes']);
    });

    it('starts the backup only when the primary never finished, never when it failed', () => {
      expect(needsOf(backup)).toEqual([id]);
      const condition = backup.if ?? '';
      // Without a status function a job whose dependency did not succeed is
      // skipped before its condition is even read.
      expect(condition).toContain('!cancelled()');
      // `abandoned` is what `needs.<job>.result` holds for a job that never
      // got a runner, though the API calls that job "cancelled". Found on a
      // real shortage (run 50119342025): a condition that waited only for
      // `cancelled` skipped the backup on the one occasion it was for.
      expect(condition).toContain(`needs.${id}.result == 'abandoned'`);
      expect(condition).toContain(`needs.${id}.result == 'cancelled'`);
      expect(condition).not.toContain('failure');
      expect(condition).not.toContain('always()');
    });

    describe('the backup condition, evaluated', () => {
      interface Situation {
        /** `needs.<job>.result` of the primary. */
        result: string;
        /** The run itself was cancelled. */
        cancelled?: boolean;
        event?: string;
        forced?: boolean;
      }

      /** Whether the backup starts, by evaluating the condition as written. */
      function starts(situation: Situation): boolean {
        const inner = /^\$\{\{([\s\S]*)\}\}$/.exec((backup.if ?? '').trim())?.[1];
        expect(inner, 'the condition is one expression').toBeTruthy();
        const js = (inner ?? 'false')
          .split('!cancelled()')
          .join(String(!situation.cancelled))
          .split(`needs.${id}.result`)
          .join(JSON.stringify(situation.result))
          .split('github.event_name')
          .join(JSON.stringify(situation.event ?? 'pull_request'))
          .split('inputs.force_backup')
          .join(String(Boolean(situation.forced)));
        // Only literals, comparisons and boolean operators may be left.
        expect(js).toMatch(/^[\s()&|=!"'a-z_]+$/);
        return Boolean(runInNewContext(js));
      }

      it('starts when the primary never got a runner', () => {
        expect(starts({ result: 'abandoned' })).toBe(true);
        expect(starts({ result: 'abandoned', event: 'schedule' })).toBe(true);
      });

      it('starts for an abandoned primary whatever cancelled() says on such a day', () => {
        // Nothing documents `abandoned`, so nothing documents whether
        // `cancelled()` is true beside it. If it is, a condition that led
        // with `!cancelled() &&` would skip the backup on exactly the day
        // it is for, as the first version did for another reason.
        expect(starts({ result: 'abandoned', cancelled: true })).toBe(true);
      });

      it('starts when the primary hit its time limit, and not when the run was cancelled', () => {
        expect(starts({ result: 'cancelled' })).toBe(true);
        // Somebody cancelling a run must not get four backups for it.
        expect(starts({ result: 'cancelled', cancelled: true })).toBe(false);
      });

      it.each(['success', 'failure', 'skipped'])('does not start when the primary ended %s', (result) => {
        expect(starts({ result })).toBe(false);
        expect(starts({ result, cancelled: true })).toBe(false);
        // The force input belongs to a manual run only.
        expect(starts({ result, event: 'pull_request', forced: true })).toBe(false);
      });

      it('starts beside the primary on a manual run that asked for backups', () => {
        expect(starts({ result: 'success', event: 'workflow_dispatch', forced: true })).toBe(true);
        expect(starts({ result: 'failure', event: 'workflow_dispatch', forced: true })).toBe(true);
        expect(starts({ result: 'success', event: 'workflow_dispatch', forced: false })).toBe(false);
        // Not for a check the change did not need, and not after a cancel.
        expect(starts({ result: 'skipped', event: 'workflow_dispatch', forced: true })).toBe(false);
        expect(starts({ result: 'success', event: 'workflow_dispatch', forced: true, cancelled: true })).toBe(false);
      });
    });

    it('selects Xcode 26 before anything is built', () => {
      const steps = primary.steps ?? [];
      expect(steps[0]?.uses).toMatch(/^actions\/checkout@/);
      expect(steps[1]?.run).toBe('./scripts/ci-select-xcode.sh');
    });

    it('gives the name that is required to the verdict, and to nothing else', () => {
      expect(verdict).toBeDefined();
      expect(verdict.name).toBe(check);
      expect(primary.name).not.toBe(check);
      expect(backup.name).not.toBe(check);
      // The release looks for a job whose name ENDS with the check's name.
      expect(primary.name?.endsWith(check)).toBe(false);
      expect(backup.name?.endsWith(check)).toBe(false);
    });

    it('always runs the verdict, on Linux, from the three results it judges', () => {
      // `always()`: a skipped job counts as passing for a required check, so
      // a verdict that could be skipped would turn a cancelled run green.
      expect(verdict.if).toBe('always()');
      expect(String(verdict['runs-on'])).toMatch(/^ubuntu/);
      expect(needsOf(verdict).sort()).toEqual(['check-changes', id, `${id}-backup`].sort());
      expect(verdict.env).toMatchObject({
        CHANGES: '${{ needs.check-changes.result }}',
        PRIMARY: `\${{ needs.${id}.result }}`,
        BACKUP: `\${{ needs.${id}-backup.result }}`,
      });
      expect(verdict.steps).toEqual(wf.jobs['ios-swift-syntax-verdict'].steps);
    });
  });

  it('has exactly one job for each check branch protection requires', () => {
    const names = Object.values(wf.jobs).map((job) => job.name);
    for (const check of REQUIRED_CHECKS) {
      expect(names.filter((name) => name === check), check).toHaveLength(1);
    }
  });

  it('can be asked by hand to run the backups', () => {
    expect(wf.on.workflow_dispatch?.inputs?.force_backup).toMatchObject({ type: 'boolean', default: false });
    for (const id of Object.keys(MACOS_JOBS)) {
      const condition = wf.jobs[`${id}-backup`].if ?? '';
      expect(condition).toContain("github.event_name == 'workflow_dispatch' && inputs.force_backup");
      // Not for a job the change did not need in the first place.
      expect(condition).toContain(`needs.${id}.result != 'skipped'`);
    }
  });
});

describe('the verdict', () => {
  const script = wf.jobs['ios-swift-syntax-verdict'].steps?.[0]?.run ?? '';

  function verdict(changes: string, primary: string, backup: string, forced = 'false') {
    const result = spawnSync('bash', ['-c', script], {
      env: { PATH: process.env.PATH ?? '', CHANGES: changes, PRIMARY: primary, BACKUP: backup, FORCED: forced },
      encoding: 'utf8',
    });
    return { passed: result.status === 0, output: result.stdout + result.stderr };
  }

  it('is a script', () => {
    expect(script).toContain('case "$PRIMARY" in');
  });

  it.each([
    // changes, primary, backup, forced, passes
    ['success', 'success', 'skipped', 'false', true],
    ['success', 'skipped', 'skipped', 'false', true], // a docs-only change
    ['success', 'abandoned', 'success', 'false', true], // no runner; the backup stood in
    ['success', 'abandoned', 'failure', 'false', false],
    ['success', 'abandoned', 'abandoned', 'false', false], // no runner of either kind
    // What the first real shortage produced: no runner, and no backup run.
    ['success', 'abandoned', 'skipped', 'false', false],
    ['success', 'abandoned', 'success', 'true', true],
    ['success', 'cancelled', 'success', 'false', true], // the primary hit its time limit
    ['success', 'cancelled', 'failure', 'false', false],
    ['success', 'cancelled', 'cancelled', 'false', false], // no runner of either kind
    ['success', 'cancelled', 'skipped', 'false', false], // the whole run was cancelled
    ['success', 'failure', 'skipped', 'false', false],
    // A failed test stays failed even if somebody's backup run passed.
    ['success', 'failure', 'success', 'false', false],
    ['success', 'failure', 'success', 'true', false],
    // Asked for by hand: the backup has to pass as well.
    ['success', 'success', 'success', 'true', true],
    ['success', 'success', 'failure', 'true', false],
    ['success', 'success', 'cancelled', 'true', false],
    ['success', 'cancelled', 'success', 'true', true],
    // Without change detection nothing says a skipped job was not needed.
    ['failure', 'skipped', 'skipped', 'false', false],
    ['cancelled', 'cancelled', 'skipped', 'false', false],
    ['skipped', 'skipped', 'skipped', 'false', false],
    // A result this script has never heard of is not a pass.
    ['success', '', '', 'false', false],
    ['success', 'neutral', 'success', 'false', false],
  ])('changes %s, primary %s, backup %s, forced %s → passes: %s', (changes, primary, backup, forced, passes) => {
    expect(verdict(changes, primary, backup, forced).passed).toBe(passes);
  });

  it('treats an unset "forced" as not forced', () => {
    // On a pull request the expression behind FORCED is empty.
    expect(verdict('success', 'success', 'skipped', '').passed).toBe(true);
  });

  it('says which runner the pass came from', () => {
    expect(verdict('success', 'abandoned', 'success').output).toMatch(/::notice::.*\(abandoned: .*macOS 15 backup/);
    expect(verdict('success', 'cancelled', 'success').output).toMatch(/::notice::.*macOS 15 backup/);
    expect(verdict('success', 'success', 'skipped').output).toContain('Passed on the primary runner.');
    expect(verdict('success', 'abandoned', 'failure').output).toMatch(/::error::.*never finished \(abandoned\).*backup did not pass \(failure\)/);
  });
});

describe('scripts/ci-select-xcode.sh', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'select-xcode-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Run the script on a made-up runner. */
  function select(active: string, installed: string[]) {
    const root = mkdtempSync(join(dir, 'case-'));
    const bin = join(root, 'bin');
    const apps = join(root, 'Applications');
    const log = join(root, 'sudo.log');
    mkdirSync(bin);
    mkdirSync(apps);
    for (const app of installed) mkdirSync(join(apps, app));
    writeFileSync(log, '');
    writeFileSync(join(bin, 'xcodebuild'), `#!/bin/sh\nprintf '%s\\n' '${active}' 'Build version 17A000'\n`);
    writeFileSync(join(bin, 'sudo'), `#!/bin/sh\necho "$@" >> '${log}'\n`);
    chmodSync(join(bin, 'xcodebuild'), 0o755);
    chmodSync(join(bin, 'sudo'), 0o755);
    const result = spawnSync('bash', [SELECT_XCODE], {
      env: { PATH: `${bin}:${process.env.PATH ?? ''}`, XCODE_APPS_DIR: apps },
      encoding: 'utf8',
    });
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      selected: readFileSync(log, 'utf8').trim().replace(`${apps}/`, ''),
    };
  }

  it('does nothing where Xcode 26 is already the default (the primary runner)', () => {
    const run = select('Xcode 26.6', ['Xcode_26.6.app', 'Xcode_16.4.app']);
    expect(run.status).toBe(0);
    expect(run.selected).toBe('');
    // A later major is at least as new, and is left alone too.
    expect(select('Xcode 27.0', ['Xcode_27.0.app', 'Xcode_26.6.app']).selected).toBe('');
  });

  it('selects the newest Xcode 26 where the default is older (the backup runner)', () => {
    const run = select('Xcode 16.4', ['Xcode_16.4.app', 'Xcode_26.1.app', 'Xcode_26.3.app', 'Xcode_15.4.app']);
    expect(run.status).toBe(0);
    expect(run.selected).toBe('xcode-select -s Xcode_26.3.app/Contents/Developer');
  });

  it('compares versions as versions, not as text', () => {
    const run = select('Xcode 16.4', ['Xcode_26.2.app', 'Xcode_26.10.app', 'Xcode_26.9.app']);
    expect(run.selected).toBe('xcode-select -s Xcode_26.10.app/Contents/Developer');
  });

  it('passes over betas and release candidates', () => {
    const run = select('Xcode 16.4', ['Xcode_26.3.app', 'Xcode_26.4_beta_2.app', 'Xcode_26.4_Release_Candidate.app']);
    expect(run.selected).toBe('xcode-select -s Xcode_26.3.app/Contents/Developer');
  });

  it('fails, saying why, where there is no Xcode 26 to select', () => {
    const run = select('Xcode 16.4', ['Xcode_16.4.app', 'Xcode_15.4.app']);
    expect(run.status).not.toBe(0);
    expect(run.output).toMatch(/::error::Xcode 16 is active and no Xcode 26 is installed/);
    expect(run.selected).toBe('');
  });

  it('fails when the active Xcode cannot be read', () => {
    const run = select('xcode-select: error: tool requires Xcode', ['Xcode_26.3.app']);
    expect(run.status).not.toBe(0);
    expect(run.selected).toBe('');
  });
});
