// End-to-end tests for `production-run.js run`: the verdict a run records.
//
// The runner decides `succeeded` / `failed` from four return codes, and every
// other test covers its pure helpers; recording a failed run as succeeded broke
// none of them (review 2026-12-22, ops-14). Here the real script runs in a copy
// of src/ against a local bare "origin". Only the pipeline (scripts/run.sh),
// npm and curl are stubs, so nothing reaches the network or an LLM.

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const DATE = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });

// Stands in for the pipeline: optionally publishes the day's report with the
// real commit.js, then exits as told.
const RUN_SH = `#!/usr/bin/env bash
echo "run.sh $*" >> "$CALLS"
if [ -n "\${STUB_PUBLISH:-}" ]; then
  mkdir -p data/reports && echo '{}' > "data/reports/$STUB_PUBLISH.json"
  node src/lib/commit.js "$STUB_PUBLISH" "report: $STUB_PUBLISH" "data/reports/$STUB_PUBLISH.json" || exit 9
fi
if [ -n "\${STUB_ALSO:-}" ]; then
  echo '{}' > "data/reports/$STUB_ALSO.json"
  node src/lib/commit.js "$STUB_ALSO" "report: $STUB_ALSO" "data/reports/$STUB_ALSO.json" || exit 9
  rm data/unpublished.json
fi
echo "\${STUB_LINE:-}"
exit "\${STUB_RUN_RC:-0}"
`;
const NPM = `#!/usr/bin/env bash
echo "npm $*" >> "$CALLS"
exit "\${STUB_VALIDATE_RC:-0}"
`;
const CURL = `#!/usr/bin/env bash
echo curl >> "$CALLS"
printf '%s' "\${STUB_HTTP:-204}"
`;

let root;
let work;
let stateDir;

const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'prod-run-it-'));
  work = path.join(root, 'work');
  stateDir = path.join(root, 'state');
  const origin = path.join(root, 'origin.git');
  git(['init', '-q', '--bare', '--initial-branch=main', origin], root);
  git(['clone', '-q', origin, work], root);
  git(['config', 'user.name', 'Test'], work);
  git(['config', 'user.email', 'test@example.com'], work);
  // A copy, not a symlink: the runner finds its repo from its own real path.
  fs.cpSync(path.join(REPO_ROOT, 'src'), path.join(work, 'src'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(work, 'package.json'));
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(work, 'node_modules'));
  for (const [file, body] of [
    ['scripts/run.sh', RUN_SH],
    ['bin/npm', NPM],
    ['bin/curl', CURL],
  ]) {
    fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    fs.writeFileSync(path.join(work, file), body, { mode: 0o755 });
  }
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function runProduction(stubs = {}, args = []) {
  const res = spawnSync(
    'node',
    ['src/ops/production-run.js', 'run', '--state-dir', stateDir, ...args],
    {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${path.join(work, 'bin')}:${process.env.PATH}`,
        HOME: root,
        // commit.integration.test.js looks for leftovers in the shared temp dir.
        TMPDIR: root,
        GITHUB_TOKEN: 'test-token',
        REPORT_TIMEZONE: 'Asia/Taipei',
        CALLS: path.join(root, 'calls.log'),
        ...stubs,
      },
    },
  );
  const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
  const latest = JSON.parse(read(path.join(stateDir, 'latest.json')));
  const calls = read(path.join(root, 'calls.log'))?.trim().split('\n') ?? [];
  return { exit: res.status, latest, calls };
}

describe('production-run.js run — the recorded verdict', () => {
  it('succeeds when the report is published, valid and dispatched', () => {
    const { exit, latest, calls } = runProduction({ STUB_PUBLISH: DATE });
    expect(exit).toBe(0);
    expect(latest).toMatchObject({
      status: 'succeeded',
      report_date: DATE,
      publish: { attempted: true, report_present_remote: true, dispatch_rc: 0 },
      rc: { run: 0, validate: 0, remote: 0, dispatch: 0, final: 0 },
    });
    expect(calls).toEqual(['run.sh --full', 'npm run validate:report', 'curl']);
    // The history entry and the latest state are the same record.
    const history = path.join(stateDir, 'runs', `${latest.run_id}.json`);
    expect(JSON.parse(fs.readFileSync(history, 'utf8'))).toEqual(latest);
  });

  it('records a day an earlier run could not push', () => {
    fs.mkdirSync(path.join(work, 'data'), { recursive: true });
    const owed = path.join(work, 'data', 'unpublished.json');
    fs.writeFileSync(owed, JSON.stringify({ dates: ['2026-01-01'] }));
    const kept = runProduction({ STUB_PUBLISH: DATE });
    expect(kept.latest.publish.caught_up).toEqual([]);

    const done = runProduction({ STUB_PUBLISH: DATE, STUB_ALSO: '2026-01-01' });
    expect(done.latest.publish.caught_up).toEqual(['2026-01-01']);
  });

  it('counts a failed push as attempted', () => {
    const line = JSON.stringify({ stage: 'publish', status: 'failed', error: 'no route' });
    const { latest } = runProduction({ STUB_RUN_RC: '1', STUB_LINE: line });
    expect(latest).toMatchObject({
      status: 'failed',
      publish: { attempted: true, report_present_remote: null },
      stages: { publish: { status: 'failed', error: 'no route' } },
    });
  });

  // The staging metadata of an earlier run of the day must not stand in for a
  // collect that failed or never finished in this one (ops-18).
  it('reports the collect of this run, not of an earlier one the same day', () => {
    const staging = path.join(work, 'data', 'staging');
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(
      path.join(staging, 'metadata.json'),
      JSON.stringify({ date: DATE, sources: {}, degraded: ['lobsters'] }),
    );
    const collect = (stub) => {
      fs.rmSync(stateDir, { recursive: true, force: true }); // logs are named by the second
      return runProduction({ STUB_RUN_RC: '1', ...stub }).latest.stages.collect;
    };
    const line = (fields) => ({ STUB_LINE: JSON.stringify({ stage: 'collect', ...fields }) });

    expect(collect(line({ status: 'failed', error: 'boom' }))).toMatchObject({
      status: 'failed',
      error: 'boom',
    });
    expect(collect({})).toMatchObject({
      status: 'failed',
      error: 'the run ended before collect finished',
    });
    for (const status of ['ok', 'skipped']) {
      expect(collect(line({ status }))).toMatchObject({
        status: 'degraded',
        error: 'degraded sources: lobsters',
      });
    }
  });

  // It used to start a full, paid run (ops-21).
  it('refuses --recover-from without a stage before anything starts', () => {
    const { exit, latest, calls } = runProduction({}, ['--recover-from']);
    expect({ exit, latest, calls }).toEqual({ exit: 2, latest: null, calls: [] });
  });

  it('fails with the exit code of the pipeline, and publishes nothing', () => {
    const { exit, latest, calls } = runProduction({ STUB_RUN_RC: '4' });
    expect(exit).toBe(4);
    expect(latest).toMatchObject({
      status: 'failed',
      publish: { attempted: false, dispatch_rc: null },
      rc: { run: 4, validate: null, remote: null, dispatch: null, final: 4 },
    });
    expect(calls).toEqual(['run.sh --full']);
  });

  it('fails when the pipeline exits 0 but the report is not on the data branch', () => {
    const { exit, latest } = runProduction({ STUB_PUBLISH: '2026-01-01' });
    expect(exit).toBe(1);
    expect(latest).toMatchObject({
      status: 'failed',
      publish: { report_present_remote: false },
      rc: { run: 0, remote: 1, final: 1 },
    });
  });

  it('fails when the published report does not validate', () => {
    const { exit, latest } = runProduction({ STUB_PUBLISH: DATE, STUB_VALIDATE_RC: '2' });
    expect(exit).toBe(2);
    expect(latest).toMatchObject({ status: 'failed', rc: { validate: 2, remote: 0, final: 2 } });
  });

  // A 4xx is not retried, so this does not wait out the 30 s retry delay.
  it('fails when the Pages build cannot be dispatched', () => {
    const { exit, latest } = runProduction({ STUB_PUBLISH: DATE, STUB_HTTP: '401' });
    expect(exit).toBe(22);
    expect(latest).toMatchObject({
      status: 'failed',
      publish: { report_present_remote: true, dispatch_rc: 22 },
      rc: { remote: 0, final: 22 },
    });
  });

  it('validates but neither checks the remote nor dispatches on --skip-push', () => {
    const { exit, latest, calls } = runProduction({}, ['--skip-push']);
    expect(exit).toBe(0);
    expect(latest).toMatchObject({
      status: 'succeeded',
      skip_push: true,
      publish: { attempted: false, report_present_remote: null, dispatch_rc: null },
    });
    expect(calls).toEqual(['run.sh --skip-push', 'npm run validate:report']);
  });
});
