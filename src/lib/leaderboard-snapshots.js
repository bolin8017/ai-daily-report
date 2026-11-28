// Per-leaderboard ranking snapshot ledger — each benchmark's ranking as of the
// last PUBLISHED report, which is what today's rankings are diffed against.
// Lives on the `data` branch (committed by run.sh's publish tail).
//
// Shape: { "<bench>": [{ model_id, rank, score, ... }] }
//
// The ledger advances at publish, not at collect. Collect only stages the
// fresh rankings (DEFAULT_STAGED_PATH, same shape); run.sh promotes them into
// the ledger right before it commits, and rolls the promotion back if that
// commit fails. A run that never publishes therefore leaves the baseline where
// it was, and the next run still sees the rank changes it would have reported.
//
// Paths are parameterised so tests never touch the real files.

import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFileSync } from './fs-atomic.js';

export const DEFAULT_SNAPSHOTS_PATH = 'data/leaderboard-snapshots.json';
export const DEFAULT_STAGED_PATH = 'data/staging/leaderboard-snapshots.next.json';
// The ledger as it was before the last promotion, for rollbackSnapshots.
export const DEFAULT_BACKUP_PATH = 'data/staging/leaderboard-snapshots.prev.json';

export function loadSnapshots(path = DEFAULT_SNAPSHOTS_PATH) {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    console.error(`[leaderboard-snapshots] file unreadable (${err.message}) — treating as empty`);
    return {};
  }
}

export function getPrev(bench, path = DEFAULT_SNAPSHOTS_PATH) {
  const all = loadSnapshots(path);
  return Array.isArray(all[bench]) ? all[bench] : null;
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Merge the staged rankings into the ledger, board by board. A board that
 * staged nothing (its fetch failed or was skipped) keeps its ledger entry.
 * Idempotent: the result depends only on the two files, so promoting the same
 * staging again rewrites nothing. Atomic: one temp-file + rename.
 *
 * @returns {{promoted: string[], skipped?: string}} `skipped` names why the
 *   ledger was left alone (nothing staged / a file unreadable).
 */
export function promoteSnapshots({
  ledgerPath = DEFAULT_SNAPSHOTS_PATH,
  stagedPath = DEFAULT_STAGED_PATH,
  backupPath = DEFAULT_BACKUP_PATH,
} = {}) {
  // A backup describes one promotion. Drop the previous one first, so a
  // rollback after a skipped promotion can never restore an older ledger.
  rmSync(backupPath, { force: true });

  if (!existsSync(stagedPath)) return { promoted: [], skipped: 'no staged snapshots' };
  let staged;
  try {
    staged = JSON.parse(readFileSync(stagedPath, 'utf8'));
    if (!isPlainObject(staged)) throw new Error('not an object');
  } catch (err) {
    return { promoted: [], skipped: `staged snapshots unreadable (${err.message})` };
  }

  const before = existsSync(ledgerPath) ? readFileSync(ledgerPath, 'utf8') : null;
  let ledger = {};
  if (before !== null) {
    try {
      ledger = JSON.parse(before);
      if (!isPlainObject(ledger)) throw new Error('not an object');
    } catch (err) {
      // Rebuilding from {} here would wipe every other board's baseline and
      // make each one re-emit a spurious cold-start item next diff. Losing
      // one day's baseline advance is the cheaper failure.
      return { promoted: [], skipped: `ledger unreadable (${err.message}) — not overwritten` };
    }
  }

  const promoted = [];
  for (const [bench, ranking] of Object.entries(staged)) {
    if (!Array.isArray(ranking) || ranking.length === 0) continue;
    ledger[bench] = ranking;
    promoted.push(bench);
  }

  const after = `${JSON.stringify(ledger, null, 2)}\n`;
  if (promoted.length > 0 && after !== before) {
    mkdirSync(dirname(backupPath), { recursive: true });
    atomicWriteFileSync(backupPath, JSON.stringify({ ledger: before }));
    mkdirSync(dirname(ledgerPath), { recursive: true });
    atomicWriteFileSync(ledgerPath, after);
  }
  return { promoted };
}

/**
 * Undo the last promotion that changed the ledger (the publish it was part of
 * failed). A no-op when there is nothing to undo; safe to call twice.
 *
 * @returns {{restored: boolean}}
 */
export function rollbackSnapshots({
  ledgerPath = DEFAULT_SNAPSHOTS_PATH,
  backupPath = DEFAULT_BACKUP_PATH,
} = {}) {
  if (!existsSync(backupPath)) return { restored: false };
  const { ledger } = JSON.parse(readFileSync(backupPath, 'utf8'));
  if (ledger === null) rmSync(ledgerPath, { force: true });
  else atomicWriteFileSync(ledgerPath, ledger);
  rmSync(backupPath, { force: true });
  return { restored: true };
}

// --- Standalone mode: `node src/lib/leaderboard-snapshots.js promote|rollback`
// (run.sh's publish tail). ---

function runStandalone() {
  const cmd = process.argv[2];
  if (cmd === 'promote') {
    const { promoted, skipped } = promoteSnapshots();
    console.error(
      skipped
        ? `[leaderboard-snapshots] promotion skipped: ${skipped}`
        : `[leaderboard-snapshots] promoted ${promoted.length} board(s): ${promoted.join(', ')}`,
    );
  } else if (cmd === 'rollback') {
    const { restored } = rollbackSnapshots();
    console.error(
      `[leaderboard-snapshots] rollback: ${restored ? 'ledger restored to its pre-promotion state' : 'nothing to restore'}`,
    );
  } else {
    console.error('usage: node src/lib/leaderboard-snapshots.js promote|rollback');
    process.exit(1);
  }
}

const isMain = (() => {
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1] ?? '');
  } catch {
    return false;
  }
})();
if (isMain) runStandalone();
