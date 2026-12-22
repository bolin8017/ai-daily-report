// Stage 5: push the day's report, the feeds snapshot and the ledgers to the
// `data` branch, and with them any earlier report whose push failed.
//
//   node src/pipeline/publish.js              publish the day staging holds
//   node src/pipeline/publish.js --catch-up   only the days still owed
//
// A day is written to data/unpublished.json (unpublished.js) before its first push and struck
// off after a successful one. So a push that fails, or a process killed half
// way, leaves the day on record and the next run finishes it: on 2026-11-30 one
// DNS error lost a finished report (review 2026-12-22, ops-9). It is a record of
// intent, not a comparison with origin/data, because a `--skip-push` rehearsal
// leaves a report on disk too and nobody asked for that one to be published.
//
// run.sh catches up before it collects: the staging is then still the owed
// day's, so its staged ledgers are published with it. Once the next day has
// replaced the staging, the owed report goes out with only what it showed.

import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { commitAndPush } from '../lib/commit.js';
import { atomicWriteFileSync } from '../lib/fs-atomic.js';
import { promoteSnapshots } from '../lib/leaderboard-snapshots.js';
import { promotePredictions } from '../lib/predictions.js';
import { recordShown } from '../lib/seen-items.js';
import { appendSeen, shownRepos } from '../lib/seen-repos.js';
import { resolveReportSchema } from '../schemas/report.js';
import { setUnpublished, unpublishedDays } from './unpublished.js';

const STAGING_DIR = 'data/staging';
const DONE_PATH = `${STAGING_DIR}/published.json`;
const ERROR_LOG = `${STAGING_DIR}/curated/.logs/publish.err.txt`;
const reportPath = (date) => `data/reports/${date}.json`;

// Every ledger that says what readers have been given advances here and nowhere
// else, so a failed run or a rehearsal leaves it at the last published day. The
// first two are staged for one day by merge and collect; the other two follow
// from the report itself.
const LEDGERS = [
  { file: 'data/predictions.json', staged: true, advance: (date) => promotePredictions(date) },
  {
    file: 'data/leaderboard-snapshots.json',
    staged: true,
    advance: (date) => promoteSnapshots({ date }),
  },
  {
    file: 'data/seen-repos.json',
    advance: (date, report) => appendSeen(shownRepos(report), date),
  },
  { file: 'data/seen-items.json', advance: (date, report) => recordShown(report, date) },
];
// The ledgers as they were before the push that is under way. A file on disk, so
// that a run killed during it can be undone by the next one.
const LEDGER_BACKUP = `${STAGING_DIR}/ledgers.prev.json`;
// Pushed along with the report of the day staging holds, when they exist.
const DAY_FILES = ['data/feeds-snapshot.json', 'data/star-history.json'];

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

function stagingDay() {
  try {
    return readJson(`${STAGING_DIR}/metadata.json`).date;
  } catch {
    return null;
  }
}

// Why the day's report cannot be published, or null. merge validated it, but a
// caught-up one may be older than the schema that now builds the site.
async function reportProblem(date) {
  let report;
  try {
    report = readJson(reportPath(date));
  } catch (err) {
    return err.message;
  }
  const { success, error } = (await resolveReportSchema()).safeParse(report);
  if (success) return null;
  return error.issues
    .slice(0, 3)
    .map((i) => `${i.path.join('.')}: ${i.message}`)
    .join('; ');
}

function backUpLedgers() {
  const files = LEDGERS.map(({ file }) => [
    file,
    existsSync(file) ? readFileSync(file, 'utf8') : null,
  ]);
  atomicWriteFileSync(LEDGER_BACKUP, JSON.stringify(Object.fromEntries(files)));
}

// Undo a push that did not happen. No-op without a backup.
function restoreLedgers() {
  if (!existsSync(LEDGER_BACKUP)) return;
  for (const [file, content] of Object.entries(readJson(LEDGER_BACKUP))) {
    if (content === null) rmSync(file, { force: true });
    else atomicWriteFileSync(file, content);
  }
  rmSync(LEDGER_BACKUP);
  console.error('[publish] ledgers restored to the last published state');
}

async function publishDay(date, { fromStaging, commit }) {
  const report = readJson(reportPath(date));
  const ledgers = LEDGERS.filter((l) => fromStaging || !l.staged);
  backUpLedgers();
  for (const { file, advance } of ledgers) {
    // A ledger that cannot be moved must not strand a finished report.
    try {
      console.error(`[publish] ${file}: ${JSON.stringify(advance(date, report))}`);
    } catch (err) {
      console.error(`[publish] WARN: ${file} not advanced: ${err.message}`);
    }
  }
  const files = [...ledgers.map((l) => l.file), ...(fromStaging ? DAY_FILES : [])];
  try {
    await commit({
      date,
      message: `report: ${date} daily creative brief`,
      paths: [reportPath(date), ...files.filter((f) => existsSync(f))],
    });
  } catch (err) {
    restoreLedgers();
    throw err;
  }
  rmSync(LEDGER_BACKUP);
}

/**
 * Publish the owed days, oldest first, then (unless `catchUp`) the day staging
 * holds. Only that day's failure is thrown: an old report must not stop today's.
 *
 * @param {object} [opts]
 * @param {boolean} [opts.catchUp] only the owed days
 * @param {typeof commitAndPush} [opts.commit]
 * @param {(date: string) => Promise<string|null>} [opts.problemWith]
 * @returns {Promise<string[]>} the days published
 */
export async function publish({
  catchUp = false,
  commit = commitAndPush,
  problemWith = reportProblem,
} = {}) {
  restoreLedgers(); // the run before was killed during its push
  const day = stagingDay();
  if (!catchUp) {
    if (!day) throw new Error(`no day to publish: ${STAGING_DIR}/metadata.json is unreadable`);
    setUnpublished([...new Set([...unpublishedDays(), day])].sort());
  }
  const published = [];
  for (const date of unpublishedDays()) {
    const required = !catchUp && date === day;
    const problem = await problemWith(date);
    if (problem && required) throw new Error(`the report of ${date} is unusable: ${problem}`);
    if (problem) {
      console.error(`[publish] WARN: giving up on the report of ${date}: ${problem}`);
    } else {
      try {
        await publishDay(date, { fromStaging: date === day, commit });
        published.push(date);
      } catch (err) {
        if (required) throw err;
        console.error(`[publish] WARN: the report of ${date} is still unpublished: ${err.message}`);
        continue;
      }
    }
    setUnpublished(unpublishedDays().filter((d) => d !== date));
  }
  if (!catchUp) writeFileSync(DONE_PATH, `${JSON.stringify({ date: day, published })}\n`);
  return published;
}

const isMain = (() => {
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1] ?? '');
  } catch {
    return false;
  }
})();
if (isMain) {
  const args = process.argv.slice(2);
  if (args.some((a) => a !== '--catch-up')) {
    console.error('usage: node src/pipeline/publish.js [--catch-up]');
    process.exit(2);
  }
  try {
    const published = await publish({ catchUp: args.length > 0 });
    console.error(`[publish] published: ${published.join(', ') || 'none'}`);
  } catch (err) {
    console.error(`[publish] FATAL: ${err.message}`);
    // Where stage-error.js looks for the cause the notice prints.
    mkdirSync(path.dirname(ERROR_LOG), { recursive: true });
    writeFileSync(ERROR_LOG, err.message);
    process.exit(1);
  }
}
