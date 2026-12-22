// Reads a file from the published `data` branch. Shared by the ledgers, which
// fall back to it on a host that has no local copy.

import { execFileSync } from 'node:child_process';

const DATA_BRANCH_REF = 'refs/remotes/origin/data';

/**
 * @param {string} file path inside the branch, e.g. data/seen-repos.json
 * @returns {{status: 'ok', raw: string} | {status: 'absent'} | {status: 'error', detail: string}}
 *   `absent`: the ref exists and holds no such file, a genuine cold start.
 *   `error`: the ref is missing or git failed, so the prior state is unknowable,
 *   NOT known-empty; a fresh clone without the fetched data branch lands here.
 */
export function gitShowBranchFile(file) {
  try {
    const raw = execFileSync('git', ['show', `${DATA_BRANCH_REF}:${file}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: Number.POSITIVE_INFINITY, // the default, 1 MiB, is less than a ledger
    });
    return { status: 'ok', raw };
  } catch (err) {
    const stderr = err?.stderr?.toString?.() ?? '';
    if (/does not exist in|exists on disk, but not in/.test(stderr)) return { status: 'absent' };
    return { status: 'error', detail: stderr.trim() || err.message };
  }
}
