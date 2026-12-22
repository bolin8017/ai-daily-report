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
// day's, so its ledgers are published with it. Once the next day has replaced
// the staging, the owed report goes out alone.

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { commitAndPush } from '../lib/commit.js';
import { promoteSnapshots, rollbackSnapshots } from '../lib/leaderboard-snapshots.js';
import { promotePredictions, rollbackPredictions } from '../lib/predictions.js';
import { resolveReportSchema } from '../schemas/report.js';
import { setUnpublished, unpublishedDays } from './unpublished.js';

const STAGING_DIR = 'data/staging';
const DONE_PATH = `${STAGING_DIR}/published.json`;
const ERROR_LOG = `${STAGING_DIR}/curated/.logs/publish.err.txt`;
const reportPath = (date) => `data/reports/${date}.json`;

// Pushed along with the report of the day staging holds, when they exist.
const DAY_FILES = [
  'data/feeds-snapshot.json',
  'data/seen-repos.json',
  'data/seen-items.json',
  'data/star-history.json',
  'data/leaderboard-snapshots.json',
  'data/predictions.json',
];

// These ledgers advance only here: collect and merge stage the next state, so a
// failed run or a rehearsal leaves them at the last published day.
const STAGED_LEDGERS = [
  { name: 'predictions', promote: promotePredictions, rollback: rollbackPredictions },
  {
    name: 'leaderboard snapshots',
    promote: (date) => promoteSnapshots({ date }),
    rollback: rollbackSnapshots,
  },
];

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

// A ledger that cannot be moved must not strand a finished report.
function eachLedger(action, run) {
  for (const ledger of STAGED_LEDGERS) {
    try {
      console.error(`[publish] ${ledger.name} ${action}: ${JSON.stringify(run(ledger))}`);
    } catch (err) {
      console.error(`[publish] WARN: ${ledger.name} ${action} failed: ${err.message}`);
    }
  }
}

async function publishDay(date, { withDayFiles, commit }) {
  if (withDayFiles) eachLedger('promote', (l) => l.promote(date));
  const paths = [reportPath(date), ...(withDayFiles ? DAY_FILES.filter(existsSync) : [])];
  try {
    await commit({ date, message: `report: ${date} daily creative brief`, paths });
  } catch (err) {
    if (withDayFiles) eachLedger('rollback', (l) => l.rollback());
    throw err;
  }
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
        await publishDay(date, { withDayFiles: date === day, commit });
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
