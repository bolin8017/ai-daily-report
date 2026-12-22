// Shell-level tests for scripts/run.sh — the flag → mode → publish decision.
//
// `node` and the stage scripts are stubbed via PATH and a sandbox scripts/ dir,
// so the dispatch is exercised without running a stage. Each stub appends its
// argv and the SKIP_PUSH it saw to a log, which is what the assertions read.
//
// The publish decision is the part worth pinning. run.sh defaults to
// SKIP_PUSH=1 and each flag reopens it differently: --full unsets it,
// --skip-push forces it, --analyze leaves the default in place, and
// --recover-from honors a caller-supplied SKIP_PUSH=1 rehearsal via
// ORIG_SKIP_PUSH while publishing otherwise. Getting that wrong either strands
// a finished report unpublished or publishes one the operator meant to inspect
// first — and --recover-from is the path a missed day is recovered through.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
// Records "node <args…> SKIP_PUSH=<value-or-unset>" per invocation.
// STUB_FAIL is matched against the argv so a single stage can be failed on its
// own, rather than every invocation at once.
const STUB = `#!/usr/bin/env bash
echo "$(basename "$0") $* SKIP_PUSH=\${SKIP_PUSH:-unset}" >> "$RUN_LOG"
case "$*" in
  *"\${STUB_FAIL:-__never__}"*) exit 1 ;;
esac
exit 0
`;

let sb;

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'run-sh-'));
  fs.mkdirSync(path.join(root, 'bin'));
  fs.mkdirSync(path.join(root, 'scripts'));

  fs.symlinkSync(path.join(REPO_ROOT, 'scripts', 'run.sh'), path.join(root, 'scripts', 'run.sh'));
  // Stage scripts run.sh shells out to directly — stubbed, not symlinked.
  for (const s of ['curate.sh', 'context.sh', 'synthesize.sh']) {
    fs.writeFileSync(path.join(root, 'scripts', s), STUB, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(root, 'bin', 'node'), STUB, { mode: 0o755 });

  return { root, log: path.join(root, 'run.log') };
}

function runRun(args, env = {}) {
  const r = spawnSync('bash', [path.join(sb.root, 'scripts', 'run.sh'), ...args], {
    cwd: sb.root,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${path.join(sb.root, 'bin')}:${process.env.PATH}`,
      RUN_LOG: sb.log,
      ...env,
    },
  });
  const log = fs.existsSync(sb.log) ? fs.readFileSync(sb.log, 'utf8').trim().split('\n') : [];
  return { ...r, log };
}

// Publishing is the sequencer's last stage; run.sh decides whether it is in scope.
const sequencerLine = (log) => log.find((l) => l.includes('src/pipeline/run.js'));
const publishes = (log) => / --publish /.test(sequencerLine(log));
const catchesUp = (log) => log.some((l) => l.includes('src/pipeline/publish.js --catch-up'));

beforeEach(() => {
  sb = makeSandbox();
});
afterEach(() => {
  fs.rmSync(sb.root, { recursive: true, force: true });
});

describe('run.sh mode dispatch', () => {
  it('runs collect only, no push, with no flags', () => {
    const r = runRun([]);
    expect(r.status).toBe(0);
    expect(r.log).toHaveLength(1);
    expect(r.log[0]).toMatch(/src\/collect\.js --skip-push/);
  });

  // Collect runs inside the sequencer: started from here, a failure ended the
  // day before the retry declared for it could happen (ops-11).
  it('catches up, then runs the sequencer from collect on --full', () => {
    const r = runRun(['--full']);
    expect(r.status).toBe(0);
    expect(r.log).toHaveLength(2);
    expect(r.log[0]).toMatch(/src\/pipeline\/publish\.js --catch-up/);
    expect(r.log[1]).toMatch(/src\/pipeline\/run\.js --from collect --auto-recover --publish/);
  });

  it('resumes the sequencer without publishing on --analyze', () => {
    const r = runRun(['--analyze']);
    expect(r.status).toBe(0);
    expect(r.log).toHaveLength(1);
    expect(r.log[0]).toMatch(/src\/pipeline\/run\.js --resume SKIP_PUSH=1/);
  });

  it('runs the named stage plus downstream on --recover-from', () => {
    const r = runRun(['--recover-from', 'merge']);
    expect(r.status).toBe(0);
    expect(r.log).toHaveLength(1);
    expect(r.log[0]).toMatch(/src\/pipeline\/run\.js --from merge --publish/);
  });

  it('rejects --recover-from with no stage', () => {
    const r = runRun(['--recover-from']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/requires a <stage>/);
  });

  it('rejects an unknown flag with usage', () => {
    const r = runRun(['--nope']);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/unknown flag: --nope/);
    expect(r.stderr).toMatch(/usage: run\.sh/);
  });
});

describe('run.sh publish decision', () => {
  it('publishes on --full and on --recover-from', () => {
    for (const args of [['--full'], ['--recover-from', 'merge']]) {
      fs.rmSync(sb.log, { force: true });
      expect(publishes(runRun(args).log)).toBe(true);
    }
  });

  // ORIG_SKIP_PUSH exists for the last case: a deliberate no-push rehearsal of a
  // recovery must not publish just because --recover-from normally does. An
  // owed report must not go out during a rehearsal either.
  it('publishes nothing on a no-push run', () => {
    for (const [args, env] of [
      [['--skip-push'], {}],
      [['--analyze'], {}],
      [['--recover-from', 'merge'], { SKIP_PUSH: '1' }],
    ]) {
      fs.rmSync(sb.log, { force: true });
      const { status, log } = runRun(args, env);
      expect(status).toBe(0);
      expect(sequencerLine(log)).toBeDefined();
      expect(publishes(log)).toBe(false);
      expect(catchesUp(log)).toBe(false);
    }
  });

  it('goes on with the day when catching up fails', () => {
    const r = runRun(['--full'], { STUB_FAIL: '--catch-up' });
    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/catching up on unpublished reports failed/);
    expect(publishes(r.log)).toBe(true);
  });

  it('fails when the sequencer fails', () => {
    expect(runRun(['--full'], { STUB_FAIL: 'pipeline/run.js' }).status).not.toBe(0);
  });
});
