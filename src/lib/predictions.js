// Prediction ledger: every `signals.predictions` entry a report has issued, and
// its contrarian call, and how each was later resolved. Before it existed the synthesizer never saw
// its past predictions, so none was ever marked right or wrong.
//
// Shape: { updated: "<YYYY-MM-DD of the last published run>", predictions: [entry] }.
// Lives on the `data` branch. Stage 2.5 (context) reads it to offer the due
// predictions to the synthesizer; Stage 4 (merge) applies the returned
// `prediction_updates` and appends the day's new predictions.
//
// The ledger advances at publish, not at merge (the leaderboard-snapshots
// model, not the seen-items one): merge only stages the next ledger under
// data/staging/, and run.sh promotes it right before the commit and rolls it
// back if the commit fails. A resolution is a published fact, so a
// `--skip-push` rehearsal must not be able to leave one behind for the next
// real run to commit. Applying a day is also a pure function of (the ledger
// without that day's effects, that day's editorial) — see rewindDay — so a
// same-day re-merge or re-publish lands on the same ledger.
//
// Read order and provenance guard are seen-items.js's: local file → data
// branch → cold start seeded from data/reports/; a failed read is never taken
// for "empty". Nothing is ever pruned: ~6 small entries a day.

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { atomicWriteFileSync } from './fs-atomic.js';
import { isCheckable } from './prediction-targets.js';
import { gitShowBranchFile } from './seen-items.js';

export const DEFAULT_LEDGER_PATH = 'data/predictions.json';
export const DEFAULT_REPORTS_DIR = 'data/reports';
export const DEFAULT_STAGING_DIR = 'data/staging';
// A prediction can only be judged from material near its resolution date. One
// still without a hit / miss verdict this many days after it is closed as
// `unclear` at merge: `judged` if the synthesizer ever answered it,
// `expired_unjudged` if it was never reached. A cold start closes everything
// that fell due before the ledger existed the same way (`seed_stale`). This is
// what bounds the queue — due dates are lumpy (the model favours month ends: 98
// on 2026-11-30, 380 on 2026-12-31 in the production host's reports), so no
// daily cap sized for a smooth inflow would hold.
export const STALE_AFTER_DAYS = 14;
// Due predictions offered to the synthesizer per day: the smallest cap that
// offers the largest lump in the ledger (383 due on 2026-12-31, plus a dozen
// due just before it) in full within the 14-day judging window. A lump that size
// cannot recur while MAX_NEW_PREDICTIONS holds (at most 3 a day are issued),
// so this is a ceiling and an ordinary day stays far below it.
export const MAX_DUE_PER_DAY = 29;
// Fixed notes of the two unjudged closures. Never rendered: these entries are
// not in a report's `prediction_updates`, only in its scoreboard.
const UNJUDGED_NOTE = {
  seed_stale: 'Fell due before resolution tracking existed; not judged.',
  expired_unjudged: `Not judged within ${STALE_AFTER_DAYS} days of its resolution date.`,
};
// New predictions a report may issue per day; the rest are dropped at merge.
// The contrarian call, at most one a day, comes on top.
export const MAX_NEW_PREDICTIONS = 3;
// A due prediction answered `unclear` stays open and is offered again, but
// only this many times (on separate days) before it is closed as `unclear`.
export const UNCLEAR_LIMIT = 3;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isoDate = z.string().regex(DATE_RE);

export const PredictionEntry = z.object({
  id: z.string(), // "<issued>:<the prediction's own id>" — ids repeat across days
  issued: isoDate,
  source_report: isoDate,
  text: z.string(),
  rationale: z.string().optional(),
  resolution_date: z.string(),
  status: z.enum(['pending', 'hit', 'miss', 'unclear']),
  resolved_on: isoDate.nullable(),
  note: z.string().nullable(),
  unclear_on: z.array(isoDate).default([]), // days it was answered `unclear`
  // Why a closed entry is closed: `judged` — the synthesizer answered it (an
  // `unclear` took UNCLEAR_LIMIT answers, or fewer and then the window closed);
  // the other two were never judged. Until 2026-12-22 the second kind of
  // `unclear` was stored as `expired_unjudged`; scoreboardOf reads `unclear_on`.
  closed_reason: z.enum(['judged', 'seed_stale', 'expired_unjudged']).optional(),
});

export const PredictionLedgerSchema = z.object({
  updated: isoDate.nullable(),
  predictions: z.array(PredictionEntry),
});

// The contrarian call as a prediction. How to check it goes into the text, the
// one field the synthesizer and the evidence lookup judge it by. Its date is
// optional in the schema; without a real one nothing could ever fall due.
function contrarianAsPrediction(call) {
  if (typeof call?.title !== 'string' || !DATE_RE.test(call.resolution_date ?? '')) return [];
  const check = call.verification ? `（驗證方式：${call.verification}）` : '';
  const { id = 'contrarian', resolution_date } = call;
  return [{ id, text: `唱反調：${call.title}${check}`, resolution_date }];
}

/**
 * Ledger entries for the predictions one report issued, its contrarian call last
 * (first occurrence of an id wins; an entry without an id or text is skipped).
 * @param {object} signals a report's or editorial's `signals` block
 * @param {string} date YYYY-MM-DD the report date
 * @param {number} [cap] how many predictions to keep, the contrarian call aside
 * @returns {object[]}
 */
export function entriesFromSignals(signals, date, cap = Number.POSITIVE_INFINITY) {
  const out = new Map();
  const predictions = Array.isArray(signals?.predictions) ? signals.predictions : [];
  for (const p of [...predictions.slice(0, cap), ...contrarianAsPrediction(signals?.contrarian)]) {
    if (typeof p?.id !== 'string' || typeof p.text !== 'string') continue;
    const id = `${date}:${p.id}`;
    if (out.has(id)) continue;
    out.set(id, {
      id,
      issued: date,
      source_report: date,
      text: p.text,
      ...(typeof p.rationale === 'string' ? { rationale: p.rationale } : {}),
      resolution_date: String(p.resolution_date ?? ''),
      status: 'pending',
      resolved_on: null,
      note: null,
      unclear_on: [],
    });
  }
  return [...out.values()];
}

/**
 * The entries as they stood before `date` touched them: that day's new
 * predictions gone, its resolutions and `unclear` answers undone. Returns copies.
 */
export function rewindDay(entries, date) {
  return entries
    .filter((e) => e.issued !== date)
    .map(({ closed_reason, ...e }) => {
      const unclear_on = e.unclear_on.filter((d) => d !== date);
      // A seed closure carries the seed day's date but is not that day's doing.
      return e.resolved_on === date && closed_reason !== 'seed_stale'
        ? { ...e, status: 'pending', resolved_on: null, note: null, unclear_on }
        : { ...e, unclear_on, ...(closed_reason ? { closed_reason } : {}) };
    });
}

// The last resolution date still inside the judging window on `date`.
function windowStart(date) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - STALE_AFTER_DAYS);
  return d.toISOString().slice(0, 10);
}
const isPastWindow = (e, date) =>
  DATE_RE.test(e.resolution_date) && e.resolution_date < windowStart(date);
const closeUnjudged = (e, date, closed_reason) =>
  Object.assign(e, {
    status: 'unclear',
    resolved_on: date,
    note: UNJUDGED_NOTE[closed_reason],
    closed_reason,
  });
const wasAnswered = (e) => e.unclear_on.length > 0;
const closePastWindow = (e, date) =>
  wasAnswered(e)
    ? Object.assign(e, {
        status: 'unclear',
        resolved_on: date,
        note: `Answered unclear on ${e.unclear_on.join(', ')}; nothing settled it within ${STALE_AFTER_DAYS} days.`,
        closed_reason: 'judged',
      })
    : closeUnjudged(e, date, 'expired_unjudged');

/**
 * Pending predictions whose resolution date is over and still inside the
 * judging window, capped. The run is at 07:00, so one due today still has the
 * day to come true and is offered tomorrow. Those Stage 2.5 can look up
 * (prediction-targets.js) come first, once each: a lump is far larger than the
 * cap, and an offer without evidence nearly always ends `unclear`. Then by
 * earliest resolution date, the closest to expiring unjudged. One answered
 * `unclear` waits from that answer's date, so it goes to the back instead of
 * being re-asked the next morning.
 * @param {object[]} entries already rewound to `date`
 */
export function selectDue(entries, date, cap = MAX_DUE_PER_DAY) {
  const since = (e) => e.unclear_on.at(-1) ?? e.resolution_date;
  const tier = (e) => (e.unclear_on.length === 0 && isCheckable(e.text) ? 0 : 1);
  return entries
    .filter(
      (e) =>
        e.status === 'pending' &&
        DATE_RE.test(e.resolution_date) &&
        e.resolution_date < date &&
        !isPastWindow(e, date),
    )
    .sort((a, b) => tier(a) - tier(b) || (since(a) + a.id < since(b) + b.id ? -1 : 1))
    .slice(0, cap);
}

/** `unclear` counts what was answered so; `expired` is everything never answered. */
export function scoreboardOf(entries) {
  const board = { hit: 0, miss: 0, unclear: 0, expired: 0, pending: 0 };
  for (const e of entries) {
    const closedUnjudged = ['seed_stale', 'expired_unjudged'].includes(e.closed_reason);
    board[closedUnjudged && !wasAnswered(e) ? 'expired' : e.status]++;
  }
  return board;
}

/**
 * Apply one day's editorial to the ledger. An update whose id is not in the
 * day's due set (invented, not yet due, already answered above) is dropped and
 * reported — the same cure-don't-abort stance as a dangling source_link.
 * @param {object[]} entries ledger entries (not mutated)
 * @param {object} signals the day's editorial `signals`
 * @param {string} date YYYY-MM-DD
 * @returns {{entries: object[], resolved: object[], scoreboard: object, dropped: string[],
 *   expired: number}} `resolved` — the entries this day's verdicts closed, for
 *   the report page; `expired` — how many it closed never answered (score only).
 */
export function applyDay(entries, signals, date) {
  const next = rewindDay(entries, date);
  const due = new Map(selectDue(next, date).map((e) => [e.id, e]));
  const resolved = [];
  const dropped = [];
  for (const u of Array.isArray(signals?.prediction_updates) ? signals.prediction_updates : []) {
    const e = due.get(u?.id);
    if (!e || !['hit', 'miss', 'unclear'].includes(u.status)) {
      dropped.push(String(u?.id));
      continue;
    }
    due.delete(e.id);
    if (u.status === 'unclear') e.unclear_on.push(date);
    if (u.status !== 'unclear' || e.unclear_on.length >= UNCLEAR_LIMIT) {
      Object.assign(e, {
        status: u.status,
        resolved_on: date,
        note: String(u.note ?? ''),
        closed_reason: 'judged',
      });
      resolved.push(e);
    }
  }
  const expiring = next.filter((e) => e.status === 'pending' && isPastWindow(e, date));
  for (const e of expiring) closePastWindow(e, date);
  next.push(...entriesFromSignals(signals, date, MAX_NEW_PREDICTIONS));
  return {
    entries: next,
    resolved,
    scoreboard: scoreboardOf(next),
    dropped,
    expired: expiring.filter((e) => !wasAnswered(e)).length,
  };
}

// Cold-start seed: every prediction the local reports dated before `date`
// issued — pending, except those already past the judging window, which are
// closed as `seed_stale`. An unreadable report is skipped (best-effort).
function seedFromReports(reportsDir, date) {
  const predictions = [];
  let updated = null;
  let files = [];
  try {
    files = readdirSync(reportsDir).sort();
  } catch {}
  for (const file of files) {
    const day = file.replace(/\.json$/, '');
    if (!file.endsWith('.json') || !DATE_RE.test(day) || day >= date) continue;
    try {
      const report = JSON.parse(readFileSync(join(reportsDir, file), 'utf8'));
      for (const e of entriesFromSignals(report.signals, day)) {
        predictions.push(isPastWindow(e, date) ? closeUnjudged(e, date, 'seed_stale') : e);
      }
      updated = day;
    } catch (err) {
      console.error(`[predictions] seed: skipping unreadable ${file} (${err.message})`);
    }
  }
  return { updated, predictions };
}

/**
 * Load the ledger. provenance: 'local' | 'branch' — a real ledger; 'seeded' —
 * none exists anywhere, rebuilt from the local reports; 'unavailable' — prior
 * state exists (or may exist) but could not be read, so nothing may be written.
 * @param {string} date YYYY-MM-DD the run's report date (bounds the seed)
 * @param {{ledgerPath?: string, reportsDir?: string, branchRead?: function}} [opts]
 * @returns {{ledger: {updated: string|null, predictions: object[]}, provenance: string}}
 */
export function loadPredictions(
  date,
  {
    ledgerPath = DEFAULT_LEDGER_PATH,
    reportsDir = DEFAULT_REPORTS_DIR,
    branchRead = gitShowBranchFile,
  } = {},
) {
  const empty = { updated: null, predictions: [] };
  const parse = (raw) => PredictionLedgerSchema.parse(JSON.parse(raw));
  const localExists = existsSync(ledgerPath);
  if (localExists) {
    try {
      return { ledger: parse(readFileSync(ledgerPath, 'utf8')), provenance: 'local' };
    } catch (err) {
      console.error(`[predictions] local ledger unreadable (${err.message}) — trying data branch`);
    }
  }
  const br = branchRead(ledgerPath);
  if (br.status === 'ok') {
    try {
      return { ledger: parse(br.raw), provenance: 'branch' };
    } catch (err) {
      console.error(`[predictions] data-branch ledger unreadable (${err.message})`);
    }
    return { ledger: empty, provenance: 'unavailable' };
  }
  if (br.status === 'error') {
    console.error(`[predictions] data-branch read failed (${br.detail})`);
    return { ledger: empty, provenance: 'unavailable' };
  }
  // Branch says absent: a cold start only if no local file existed either.
  if (localExists) return { ledger: empty, provenance: 'unavailable' };
  return { ledger: seedFromReports(reportsDir, date), provenance: 'seeded' };
}

const nextPath = (stagingDir) => join(stagingDir, 'predictions.next.json');
const backupPath = (stagingDir) => join(stagingDir, 'predictions.prev.json');

/**
 * Stage 4: apply the day's editorial and stage the resulting ledger for
 * run.sh to promote. Returns null — and stages nothing — when the ledger must
 * be left alone: prior state unreadable, or `date` is older than the ledger
 * (re-merging a past day cannot be replayed onto later resolutions).
 * @returns {{resolved: object[], scoreboard: object, dropped: string[], added: number,
 *   total: number, provenance: string}|null}
 */
export function stagePredictionDay(signals, date, opts = {}) {
  const stagingDir = opts.stagingDir ?? DEFAULT_STAGING_DIR;
  rmSync(nextPath(stagingDir), { force: true });
  const { ledger, provenance } = loadPredictions(date, opts);
  if (provenance === 'unavailable') {
    console.error(
      '[predictions] prior ledger could not be read — refusing to start fresh. ' +
        'Restore the file or `git fetch origin data`, then re-run.',
    );
    return null;
  }
  if (ledger.updated && ledger.updated > date) {
    console.error(`[predictions] ledger is at ${ledger.updated}, after ${date} — left untouched`);
    return null;
  }
  const day = applyDay(ledger.predictions, signals, date);
  const next = PredictionLedgerSchema.parse({ updated: date, predictions: day.entries });
  mkdirSync(stagingDir, { recursive: true });
  atomicWriteFileSync(nextPath(stagingDir), `${JSON.stringify(next, null, 2)}\n`);
  const added = day.entries.filter((e) => e.issued === date).length;
  return { ...day, added, total: day.entries.length, provenance };
}

/**
 * Publish tail: make the ledger staged for `date` the ledger, keeping the old
 * content for rollbackPredictions. A staged file for another day is ignored.
 * @returns {{promoted: boolean, reason?: string}}
 */
export function promotePredictions(
  date,
  { ledgerPath = DEFAULT_LEDGER_PATH, stagingDir = DEFAULT_STAGING_DIR } = {},
) {
  // A backup describes one promotion; never let a rollback restore an older one.
  rmSync(backupPath(stagingDir), { force: true });
  if (!existsSync(nextPath(stagingDir))) return { promoted: false, reason: 'nothing staged' };
  const after = readFileSync(nextPath(stagingDir), 'utf8');
  try {
    const { updated } = PredictionLedgerSchema.parse(JSON.parse(after));
    if (updated !== date) return { promoted: false, reason: `staged for ${updated}, not ${date}` };
  } catch (err) {
    return { promoted: false, reason: `staged ledger unreadable (${err.message})` };
  }
  const before = existsSync(ledgerPath) ? readFileSync(ledgerPath, 'utf8') : null;
  if (after === before) return { promoted: false, reason: 'unchanged' };
  atomicWriteFileSync(backupPath(stagingDir), JSON.stringify({ ledger: before }));
  mkdirSync(dirname(ledgerPath), { recursive: true });
  atomicWriteFileSync(ledgerPath, after);
  return { promoted: true };
}

/** Undo the last promotion (its commit failed). No-op when there is none. */
export function rollbackPredictions({
  ledgerPath = DEFAULT_LEDGER_PATH,
  stagingDir = DEFAULT_STAGING_DIR,
} = {}) {
  if (!existsSync(backupPath(stagingDir))) return { restored: false };
  const { ledger } = JSON.parse(readFileSync(backupPath(stagingDir), 'utf8'));
  if (ledger === null) rmSync(ledgerPath, { force: true });
  else atomicWriteFileSync(ledgerPath, ledger);
  rmSync(backupPath(stagingDir), { force: true });
  return { restored: true };
}

// --- Standalone: `node src/lib/predictions.js promote <date> | rollback` (run.sh).
function runStandalone() {
  const [cmd, date] = process.argv.slice(2);
  if (cmd === 'promote' && DATE_RE.test(date ?? '')) {
    const { promoted, reason } = promotePredictions(date);
    console.error(
      `[predictions] ${promoted ? `promoted ledger for ${date}` : `not promoted: ${reason}`}`,
    );
  } else if (cmd === 'rollback') {
    const { restored } = rollbackPredictions();
    console.error(`[predictions] rollback: ${restored ? 'ledger restored' : 'nothing to restore'}`);
  } else {
    console.error('usage: node src/lib/predictions.js promote <YYYY-MM-DD> | rollback');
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
