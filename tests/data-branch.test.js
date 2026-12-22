import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitShowBranchFile } from '../src/lib/data-branch.js';

const cwd = process.cwd();
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
let root;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'data-branch-'));
  process.chdir(root);
  git('init', '-q');
});
afterEach(() => {
  process.chdir(cwd);
  fs.rmSync(root, { recursive: true, force: true });
});

function commitToDataBranch(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  git('add', '.');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'data');
  git('update-ref', 'refs/remotes/origin/data', 'HEAD');
}

describe('gitShowBranchFile', () => {
  // star-history.json passed 1 MiB, the default output limit of a child process.
  // Every read from the branch then failed, so a new host kept no star history.
  it('reads a ledger larger than 1 MiB', () => {
    const body = JSON.stringify({ a: 'x'.repeat(3 * 1024 * 1024) });
    commitToDataBranch('data/star-history.json', body);
    const r = gitShowBranchFile('data/star-history.json');
    expect(r.status).toBe('ok');
    expect(r.raw === body).toBe(true);
  });

  it('tells a ledger the branch does not have from a branch it cannot read', () => {
    expect(gitShowBranchFile('data/seen-repos.json')).toMatchObject({ status: 'error' });
    commitToDataBranch('data/other.json', '{}');
    expect(gitShowBranchFile('data/seen-repos.json')).toEqual({ status: 'absent' });
  });
});
