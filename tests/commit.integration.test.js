// Integration tests for commitAndPush against a temp bare-repo "origin".
//
// Catches the regressions that mocking spawn() can't:
//   - GIT_INDEX_FILE isolation (caller's index/working tree untouched)
//   - empty-tree shortcut (no-op call returns pushed:false)
//   - explicit-path-missing fails loud
//   - bootstrap path (origin/data missing → orphan commit)
//
// No network: origin is a local bare repo at $TMPDIR/<rand>/origin.git.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commitAndPush } from '../src/lib/commit.js';

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

let tmpRoot;
let bareRepo;
let workingRepo;
let prevCwd;

function setupRepoWithDataBranch() {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-it-'));
  bareRepo = path.join(tmpRoot, 'origin.git');
  workingRepo = path.join(tmpRoot, 'work');

  git(['init', '--bare', '--initial-branch=main', bareRepo]);
  git(['clone', bareRepo, workingRepo]);
  git(['config', 'user.name', 'Test'], workingRepo);
  git(['config', 'user.email', 'test@example.com'], workingRepo);

  // Seed main with one commit so HEAD exists
  fs.writeFileSync(path.join(workingRepo, 'README.md'), '# test\n');
  git(['add', 'README.md'], workingRepo);
  git(['commit', '-m', 'initial'], workingRepo);
  git(['push', 'origin', 'main'], workingRepo);

  // Seed the data orphan branch via a throwaway second clone, so we
  // never disturb workingRepo's checkout (avoids "checkout main would
  // overwrite README.md" when the orphan dance leaves it untracked).
  const seedClone = path.join(tmpRoot, 'seed');
  git(['clone', bareRepo, seedClone]);
  git(['config', 'user.name', 'Test'], seedClone);
  git(['config', 'user.email', 'test@example.com'], seedClone);
  git(['checkout', '--orphan', 'data'], seedClone);
  git(['rm', '-rf', '.'], seedClone);
  fs.mkdirSync(path.join(seedClone, 'data', 'reports'), { recursive: true });
  fs.writeFileSync(
    path.join(seedClone, 'data', 'reports', '2026-01-01.json'),
    '{"date":"2026-01-01"}\n',
  );
  git(['add', 'data'], seedClone);
  git(['commit', '-m', 'seed data'], seedClone);
  git(['push', '-u', 'origin', 'data'], seedClone);
  fs.rmSync(seedClone, { recursive: true, force: true });
}

describe('commitAndPush — plumbing path against temp bare repo', () => {
  beforeEach(() => {
    // commit.js reads GITHUB_TOKEN to rewrite origin URL — but our origin
    // is a local bare repo, not GitHub, so unset it for these tests.
    vi.stubEnv('GITHUB_TOKEN', '');
    setupRepoWithDataBranch();
    prevCwd = process.cwd();
    process.chdir(workingRepo);
  });

  afterEach(() => {
    process.chdir(prevCwd);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('pushes new file to data branch and leaves main untouched', async () => {
    const indexBefore = git(['ls-files', '--stage'], workingRepo);
    const headBefore = git(['rev-parse', 'HEAD'], workingRepo);
    const tmpFilesBefore = fs
      .readdirSync(os.tmpdir())
      .filter((f) => f.startsWith('ai-daily-report-'));

    fs.mkdirSync(path.join(workingRepo, 'data', 'reports'), { recursive: true });
    fs.writeFileSync(
      path.join(workingRepo, 'data', 'reports', '2026-04-14.json'),
      '{"date":"2026-04-14"}\n',
    );

    const result = await commitAndPush({
      date: '2026-04-14',
      message: 'test: report 2026-04-14',
      paths: ['data/reports/2026-04-14.json'],
    });

    expect(result.pushed).toBe(true);
    expect(result.sha).toMatch(/^[a-f0-9]{7}$/);

    // Caller's main remains exactly where it was — no commit on main, no
    // changes to main's index, no checkout to data branch happened.
    expect(git(['rev-parse', 'HEAD'], workingRepo)).toBe(headBefore);
    expect(git(['ls-files', '--stage'], workingRepo)).toBe(indexBefore);
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], workingRepo)).toBe('main');

    // Data branch advanced and contains both seed file and new file
    git(['fetch', 'origin', 'data'], workingRepo);
    const tree = git(['ls-tree', '-r', 'origin/data'], workingRepo);
    expect(tree).toContain('data/reports/2026-01-01.json');
    expect(tree).toContain('data/reports/2026-04-14.json');

    // Tmp index dir was cleaned up
    const tmpFilesAfter = fs
      .readdirSync(os.tmpdir())
      .filter((f) => f.startsWith('ai-daily-report-'));
    expect(tmpFilesAfter).toEqual(tmpFilesBefore);
  });

  it('returns pushed:false when called twice with the same content', async () => {
    fs.mkdirSync(path.join(workingRepo, 'data', 'reports'), { recursive: true });
    fs.writeFileSync(path.join(workingRepo, 'data', 'reports', '2026-04-14.json'), '{"x":1}\n');

    const first = await commitAndPush({
      date: '2026-04-14',
      message: 'first',
      paths: ['data/reports/2026-04-14.json'],
    });
    expect(first.pushed).toBe(true);

    git(['fetch', 'origin', 'data'], workingRepo);
    const tipAfterFirst = git(['rev-parse', 'origin/data'], workingRepo);

    // Same file content, no real change — should be no-op
    const second = await commitAndPush({
      date: '2026-04-14',
      message: 'second',
      paths: ['data/reports/2026-04-14.json'],
    });
    expect(second.pushed).toBe(false);
    expect(second.sha).toBe(null);

    git(['fetch', 'origin', 'data'], workingRepo);
    expect(git(['rev-parse', 'origin/data'], workingRepo)).toBe(tipAfterFirst);
  });

  it('throws when an explicit path is missing on disk', async () => {
    await expect(
      commitAndPush({
        date: '2026-04-14',
        message: 'should-fail',
        paths: ['data/reports/does-not-exist.json'],
      }),
    ).rejects.toThrow(/explicit path missing/);
  });

  it('bootstraps an orphan commit when origin/data does not exist', async () => {
    // Tear down the seeded data branch so we hit the bootstrap path.
    // (No local `data` branch exists in workingRepo — only the remote-
    // tracking ref — because seeding happened in a throwaway clone.)
    git(['push', 'origin', '--delete', 'data'], workingRepo);
    git(['update-ref', '-d', 'refs/remotes/origin/data'], workingRepo);

    fs.mkdirSync(path.join(workingRepo, 'data', 'reports'), { recursive: true });
    fs.writeFileSync(
      path.join(workingRepo, 'data', 'reports', '2026-04-14.json'),
      '{"date":"2026-04-14"}\n',
    );

    const result = await commitAndPush({
      date: '2026-04-14',
      message: 'bootstrap report',
      paths: ['data/reports/2026-04-14.json'],
    });
    expect(result.pushed).toBe(true);

    git(['fetch', 'origin', 'data'], workingRepo);
    // Orphan: no parent
    const parents = git(['rev-list', '--parents', '-n', '1', 'origin/data'], workingRepo).split(
      ' ',
    );
    expect(parents).toHaveLength(1);
    // And contains the file
    expect(git(['ls-tree', '-r', 'origin/data'], workingRepo)).toContain(
      'data/reports/2026-04-14.json',
    );
  });

  // A `git` first on PATH that runs a line of shell before the real git, once,
  // when the given subcommand is called. Lets a test act between commit.js's
  // fetch and its push, or fail the fetch.
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  function interceptGit(subcommand, script) {
    const bin = path.join(tmpRoot, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'git'),
      `#!/usr/bin/env bash
if [ "$1" = "${subcommand}" ] && [ ! -e "${bin}/done" ]; then touch "${bin}/done"; ${script}; fi
exec ${realGit} "$@"
`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  }

  function writeReport(date) {
    fs.mkdirSync(path.join(workingRepo, 'data', 'reports'), { recursive: true });
    fs.writeFileSync(path.join(workingRepo, 'data', 'reports', `${date}.json`), '{}\n');
    return { date, message: `report ${date}`, paths: [`data/reports/${date}.json`] };
  }

  it('aborts instead of overwriting a commit pushed after its own fetch', async () => {
    const report = writeReport('2026-04-14');
    // Another writer: a commit on top of data, pushed while ours is being built.
    const seeded = git(['rev-parse', 'data'], bareRepo);
    const tree = git(['rev-parse', 'data^{tree}'], bareRepo);
    const id = ['-c', 'user.name=Other', '-c', 'user.email=other@example.com'];
    const theirs = git([...id, 'commit-tree', tree, '-p', seeded, '-m', 'other'], bareRepo);
    interceptGit('push', `${realGit} -C "${bareRepo}" update-ref refs/heads/data ${theirs}`);

    await expect(commitAndPush(report)).rejects.toThrow(/git push .*stale info/s);
    expect(git(['rev-parse', 'data'], bareRepo)).toBe(theirs);
  });

  it('gives up when the fetch fails, rather than starting a new data branch', async () => {
    const report = writeReport('2026-04-14');
    const before = git(['rev-parse', 'data'], bareRepo);
    interceptGit('fetch', `echo "fatal: Could not resolve host: github.com" >&2; exit 128`);

    await expect(commitAndPush(report)).rejects.toThrow(
      /fetch failed: fatal: Could not resolve host/,
    );
    expect(git(['rev-parse', 'data'], bareRepo)).toBe(before);
  });

  // Review finding docs-2: the removePaths / --remove mode is what the
  // monthly archive job (scripts/archive-month.sh) runs UNATTENDED to delete
  // archived reports from the data branch — previously zero coverage.
  it('removes paths from the data branch, leaving other files and main untouched', async () => {
    // Add a second report so the removal leaves a non-empty tree, like a
    // real archive run (one month leaves, the hot window stays).
    fs.mkdirSync(path.join(workingRepo, 'data', 'reports'), { recursive: true });
    fs.writeFileSync(
      path.join(workingRepo, 'data', 'reports', '2026-04-14.json'),
      '{"date":"2026-04-14"}\n',
    );
    await commitAndPush({
      date: '2026-04-14',
      message: 'add hot report',
      paths: ['data/reports/2026-04-14.json'],
    });

    const headBefore = git(['rev-parse', 'HEAD'], workingRepo);
    const indexBefore = git(['ls-files', '--stage'], workingRepo);

    const result = await commitAndPush({
      date: '2026-04-14',
      message: 'archive: move 2026-01 reports to Releases',
      removePaths: ['data/reports/2026-01-01.json'],
    });
    expect(result.pushed).toBe(true);

    git(['fetch', 'origin', 'data'], workingRepo);
    const tree = git(['ls-tree', '-r', 'origin/data'], workingRepo);
    expect(tree).not.toContain('data/reports/2026-01-01.json');
    expect(tree).toContain('data/reports/2026-04-14.json');

    // Remove-only mode must not stage the default add paths as a side effect,
    // and main's HEAD / index / checkout stay untouched.
    expect(git(['rev-parse', 'HEAD'], workingRepo)).toBe(headBefore);
    expect(git(['ls-files', '--stage'], workingRepo)).toBe(indexBefore);
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], workingRepo)).toBe('main');
  });

  it('re-running a removal is a no-op push (archive rerun after partial success)', async () => {
    const first = await commitAndPush({
      date: '2026-04-14',
      message: 'archive: remove seed',
      removePaths: ['data/reports/2026-01-01.json'],
    });
    expect(first.pushed).toBe(true);
    git(['fetch', 'origin', 'data'], workingRepo);
    const tipAfterFirst = git(['rev-parse', 'origin/data'], workingRepo);

    const second = await commitAndPush({
      date: '2026-04-14',
      message: 'archive: remove seed again',
      removePaths: ['data/reports/2026-01-01.json'],
    });
    expect(second.pushed).toBe(false);
    git(['fetch', 'origin', 'data'], workingRepo);
    expect(git(['rev-parse', 'origin/data'], workingRepo)).toBe(tipAfterFirst);
  });

  it('CLI --remove form (the exact archive-month.sh invocation) removes the path', () => {
    const commitJs = path.resolve(import.meta.dirname, '..', 'src', 'lib', 'commit.js');
    execFileSync(
      'node',
      [commitJs, '2026-04-14', 'archive: cli remove', '--remove', 'data/reports/2026-01-01.json'],
      { cwd: workingRepo, encoding: 'utf8', env: { ...process.env, GITHUB_TOKEN: '' } },
    );
    git(['fetch', 'origin', 'data'], workingRepo);
    expect(git(['ls-tree', '-r', 'origin/data'], workingRepo)).not.toContain(
      'data/reports/2026-01-01.json',
    );
  });
});
