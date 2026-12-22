// High-level production runner for ai-daily-report.
//
// Division of labour (see docs plan 2026-06-04): the bash launcher (Hermes
// cron wrapper) owns flock + the detached subshell that survives cron's pipe
// timeout + git branch sync; THIS script runs synchronously inside it and owns
// pipeline semantics — drive the sequencer (with auto-recovery), run the publish
// tail (validate → verify remote → dispatch Pages), and write structured state.
// Recovery itself lives in the sequencer (src/pipeline/run.js --auto-recover);
// here we only run, observe, and report.
//
// Commands:
//   node src/ops/production-run.js run     --state-dir D [--skip-push] [--recover-from STAGE]
//   node src/ops/production-run.js status  --state-dir D [--json]
//   node src/ops/production-run.js monitor --state-dir D
//
// `run --recover-from STAGE` resumes the sequencer from STAGE (reusing already-
// finished upstream stages — no re-collect, no re-spent LLM work) and still runs
// the full publish tail. Use it to re-publish after fixing a deterministic stage
// (e.g. merge) without re-running collect/curate/synthesize.
//
// Secrets: GITHUB_TOKEN is read from the environment for the Pages dispatch and
// is NEVER written to the run log or status JSON.

import { spawnSync } from 'node:child_process';
import { lookup as dnsLookup } from 'node:dns/promises';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allStageIds, isAuthExpiredError } from '../pipeline/stages.js';
import { UNPUBLISHED_PATH, unpublishedDays } from '../pipeline/unpublished.js';
import { DEFAULT_LOOKBACK_DAYS, parseReportDates, scanReportGaps } from './report-gaps.js';
import { parseStageResults, summarizeStages } from './stage-results.js';

const STATE_SCHEMA_VERSION = 1;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REPO_SLUG = 'bolin8017/ai-daily-report';

// ---- pure: monitor notice decision (unit-tested) --------------------------

/**
 * Decide what the monitor should print given the latest run state, the clock,
 * and which notices were already delivered. Returns `{marker, text}` to print +
 * record, or null to stay silent. Production success is announced once so the
 * owner knows when the report is ready to read.
 *
 * @param {object|null} latest  parsed latest.json
 * @param {object} ctx
 * @param {number} ctx.nowMs
 * @param {{['30m']?:boolean,['60m']?:boolean,failed?:boolean,orphan?:boolean,success?:boolean}} [ctx.delivered]
 * @returns {{marker: string, text: string}|null}
 */
export function decideNotice(latest, { nowMs, delivered = {}, pidAlive = true }) {
  if (!latest || typeof latest !== 'object') return null;

  // Absence, before anything about the last run's own outcome. On 2026-09-11 a
  // DNS blip killed the starter's `git pull` before any state was written, so
  // latest.json still held the previous day's `succeeded` run with its success
  // notice already delivered — decideNotice correctly stayed silent every 15
  // minutes all day while no report existed. This is also the only notice that
  // can survive that outage: the 07:00 Telegram send failed on the same DNS
  // fault, while a staleness alert fires hours later, once the network is back.
  const staleSinceMs = Date.parse(latest.started_at ?? '');
  if (Number.isFinite(staleSinceMs) && nowMs - staleSinceMs > STALE_AFTER_MS) {
    // Keyed by day so a multi-day outage reminds once a day, not once ever and
    // not every 15 minutes.
    const tz = process.env.REPORT_TIMEZONE ?? 'Asia/Taipei';
    const today = new Date(nowMs).toLocaleDateString('sv-SE', { timeZone: tz });
    const marker = `stale-${today}`;
    if (!delivered[marker]) {
      const hours = Math.floor((nowMs - staleSinceMs) / 3_600_000);
      return { marker, text: renderStale(latest, hours) };
    }
    return null;
  }

  if (latest.status === 'succeeded') {
    if (!delivered.success) return { marker: 'success', text: renderSuccess(latest) };
    // The deadline also gets a notice of its own, headed by the action: one
    // line near the bottom of a message that opens "completed successfully"
    // was read as good news on each of the 8 days before the 2026-11-21 expiry.
    // One notice per monitor tick, so this goes out on the tick after success.
    const marker = authWarnMarker(latest, nowMs);
    if (authWarning(latest.auth) && !delivered[marker]) {
      return { marker, text: renderAuthWarning(latest) };
    }
    return null;
  }
  if (latest.status === 'failed') {
    // An expired login is said again every few hours for as long as a /login
    // can still save the day's report: one notice at ~07:46 followed by 23
    // hours of silence is how eight days in a row were lost. Any other failure
    // keeps its single notice.
    const marker = authFailedMarker(latest, nowMs);
    return delivered[marker] ? null : { marker, text: renderFailure(latest) };
  }
  if (latest.status === 'running') {
    // The runner died without writing a final state — report the orphan once.
    // Takes priority over the long-running notices: a dead process isn't "still
    // running", and final-state would have flipped status away from 'running'.
    if (!pidAlive) {
      return delivered.orphan ? null : { marker: 'orphan', text: renderOrphan(latest) };
    }
    const startMs = Date.parse(latest.started_at ?? '');
    if (!Number.isFinite(startMs)) return null;
    const elapsedMin = Math.floor((nowMs - startMs) / 60000);
    if (elapsedMin >= 60 && !delivered['60m']) {
      return { marker: '60m', text: renderRunning(latest, elapsedMin) };
    }
    if (elapsedMin >= 30 && !delivered['30m']) {
      return { marker: '30m', text: renderRunning(latest, elapsedMin) };
    }
  }
  return null;
}

const AUTH_REPEAT_HOURS = 4;

function reportDay(nowMs) {
  const tz = process.env.REPORT_TIMEZONE ?? 'Asia/Taipei';
  return new Date(nowMs).toLocaleDateString('sv-SE', { timeZone: tz });
}

// Marker a failed run's notice is recorded under. `failed` (once per run)
// unless the run died on an expired login AND its report day is still running,
// in which case the marker carries the day and the 4-hour bucket's first hour
// (`failed-auth-2026-11-25-08`), so each bucket gets one notice. Shared with
// cmdMonitor, which has to look the same name up on disk.
function authFailedMarker(latest, nowMs) {
  const today = reportDay(nowMs);
  if (!isAuthFailure(latest.stages) || latest.report_date !== today) return 'failed';
  const tz = process.env.REPORT_TIMEZONE ?? 'Asia/Taipei';
  const hour = Number.parseInt(
    new Date(nowMs).toLocaleTimeString('sv-SE', { timeZone: tz }).slice(0, 2),
    10,
  );
  const bucket = Math.floor(hour / AUTH_REPEAT_HOURS) * AUTH_REPEAT_HOURS;
  return `failed-auth-${today}-${String(bucket).padStart(2, '0')}`;
}

// Keyed by the run's own report day rather than the clock: `auth.days_left` is
// measured when the run starts, so re-announcing it after midnight would repeat
// yesterday's number as today's.
function authWarnMarker(latest, nowMs) {
  return `auth-${latest.report_date ?? reportDay(nowMs)}`;
}

const BAD_STATUS = new Set(['failed', 'blocked']);
const WARN_STATUS = new Set(['degraded', 'suspicious-empty']);

function renderStages(stages) {
  if (!stages || typeof stages !== 'object') return '';
  return Object.entries(stages)
    .map(([id, s]) => {
      const mark = BAD_STATUS.has(s.status) ? '✗' : WARN_STATUS.has(s.status) ? '!' : '·';
      return `${mark} ${id}: ${s.status}${s.error ? ` — ${s.error}` : ''}`;
    })
    .join('\n');
}

// Stages worth naming in an otherwise-successful run. A run is `succeeded`
// whenever no *required* stage failed, so `faithfulness` (the only `optional`
// stage) can degrade — shipping an un-audited editorial — and a collect can
// lose a whole source half, without changing the verdict. renderFailure prints
// the full stage table; a success notice that prints nothing at all is how
// those went unnoticed.
function notableStages(stages) {
  if (!stages || typeof stages !== 'object') return [];
  return Object.entries(stages)
    .filter(([, s]) => BAD_STATUS.has(s?.status) || WARN_STATUS.has(s?.status))
    .map(([id, s]) => `${id}: ${s.status}${s.error ? ` — ${s.error}` : ''}`);
}

/**
 * Describe what Stage 1 actually collected, from the staging metadata it wrote.
 *
 * The sequencer knows only that Stage 1 ran, not which sources came back empty,
 * so on its own it reports a degraded collect as `ok`.
 *
 * Whether collect failed in this run is the sequencer's to say (see cmdRun): the
 * metadata of an earlier run the same day looks just as fresh. Metadata that is
 * missing, or dated another day (staging persists across days), is `failed` here
 * rather than yesterday's health echoed as today's.
 *
 * @param {string} stagingDir
 * @param {string} date  the run's report date (YYYY-MM-DD)
 * @returns {{status: 'ok'|'degraded'|'failed', error: string|null}}
 */
export function collectHealth(stagingDir, date) {
  const meta = readJson(path.join(stagingDir, 'metadata.json'));
  const found = meta && typeof meta === 'object' ? meta.date : undefined;
  if (found !== date) {
    return {
      status: 'failed',
      error: `collect wrote no metadata for ${date} (found ${found ?? 'none'})`,
    };
  }
  const sources = meta.sources && typeof meta.sources === 'object' ? meta.sources : {};
  const degraded = Array.isArray(meta.degraded) ? meta.degraded : [];
  // An empty bucket and the chain that emptied it are two measurements of one
  // failure, named in two different namespaces (bucket `arxiv` vs source id
  // `arxiv-cs-ai`), so listing both read as two independent problems. Stage 1
  // writes which chains feed each bucket; use it to report them as one note.
  // Absent (metadata written before the attribution existed) both are listed,
  // exactly as before.
  const chains = meta.source_chains && typeof meta.source_chains === 'object' ? {} : null;
  if (chains) {
    for (const [bucket, ids] of Object.entries(meta.source_chains)) {
      if (Array.isArray(ids)) chains[bucket] = ids;
    }
  }
  const attributed = new Set();
  const empty = Object.entries(sources)
    .filter(([, s]) => s && s.ok === false)
    .map(([id]) => {
      const culprits = (chains?.[id] ?? []).filter((c) => degraded.includes(c));
      for (const c of culprits) attributed.add(c);
      return culprits.length > 0 ? `${id}=empty (${culprits.join(', ')})` : `${id}=empty`;
    });
  const notes = [...empty, ...degraded.filter((d) => !attributed.has(d))];
  return {
    status: notes.length > 0 ? 'degraded' : 'ok',
    error: notes.length > 0 ? `degraded sources: ${notes.join(', ')}` : null,
  };
}

// Two outages 30 days apart (2026-08-26, 2026-09-26) were one failure mode:
// `claude -p` stops authenticating about a month after each interactive
// /login, because the OAuth refresh token rotates on every use WITHOUT its
// expiry moving forward. Only a person at a terminal can fix it, and the
// deadline is sitting in the credential file the whole time — so read it and
// say it out loud. Cross-day state (star-history, seen-repos) makes a missed
// day unrecoverable after 24h, which is why a week of warning matters.
//
// Since 2026-12-20 the host can run on a one-year token from `claude
// setup-token` instead (CLAUDE_CODE_OAUTH_TOKEN in .env, which wins over the
// stored login). The token is opaque and the command saves nothing, so its
// deadline is the date the operator wrote next to it.
const AUTH_WARN_DAYS = 7;

/**
 * Deadline of the credential `claude -p` will use: the setup-token when one is
 * set, else the stored login's refresh token.
 *
 * Returns null when there is no token and the credential file is missing or
 * carries no deadline — an unknown deadline must not be reported as a healthy
 * one, and the pipeline runs fine with no credential file at all when only
 * Stage 1 is exercised. A token without a readable date comes back with null
 * fields, which authWarning reports: nothing else would ever announce it.
 *
 * @param {string} [credentialsFile]
 * @param {number} [nowMs]
 * @param {Record<string, string|undefined>} [env]
 * @returns {{source: 'token'|'login', refresh_expires_at: string|null, days_left: number|null}|null}
 */
export function authHealth(
  credentialsFile = path.join(os.homedir(), '.claude', '.credentials.json'),
  nowMs = Date.now(),
  env = process.env,
) {
  // An empty value counts as unset, as it does for the claude CLI.
  if (env.CLAUDE_CODE_OAUTH_TOKEN) {
    const date = env.CLAUDE_CODE_OAUTH_TOKEN_EXPIRES ?? '';
    const expiresAt = /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(date) : Number.NaN;
    if (!Number.isFinite(expiresAt)) {
      return { source: 'token', refresh_expires_at: null, days_left: null };
    }
    return deadline('token', expiresAt, nowMs);
  }
  const expiresAt = readJson(credentialsFile)?.claudeAiOauth?.refreshTokenExpiresAt;
  return Number.isFinite(expiresAt) ? deadline('login', expiresAt, nowMs) : null;
}

function deadline(source, expiresAt, nowMs) {
  return {
    source,
    refresh_expires_at: new Date(expiresAt).toISOString(),
    days_left: Math.floor((expiresAt - nowMs) / 86_400_000),
  };
}

// What the notices call the credential and how to renew it. A state file
// written before `source` was recorded came from a login.
function credential(auth) {
  return auth?.source === 'token'
    ? {
        name: 'claude token',
        renew:
          'run `claude setup-token` and update CLAUDE_CODE_OAUTH_TOKEN and CLAUDE_CODE_OAUTH_TOKEN_EXPIRES in .env on the host',
      }
    : { name: 'claude login', renew: 'run /login on the host' };
}

function authWarning(auth) {
  if (auth?.source === 'token' && auth.days_left == null) {
    return 'CLAUDE_CODE_OAUTH_TOKEN_EXPIRES in .env is missing or not YYYY-MM-DD — set it to the date the claude token expires, or no warning will precede that day';
  }
  if (!auth || !Number.isFinite(auth.days_left) || auth.days_left > AUTH_WARN_DAYS) return null;
  const date = auth.refresh_expires_at.slice(0, 10);
  const left =
    auth.days_left < 0
      ? `expired ${-auth.days_left} days ago (${date})`
      : `expires in ${auth.days_left} days (${date})`;
  const { name, renew } = credential(auth);
  return `${name} ${left} — ${renew}, or tomorrow's run fails at the first curator`;
}

// Did this run die on expired auth? The four curators fan out in parallel, so
// the signature is all of them failing in ~2s with the same message; naming the
// one remedy beats a stage table that looks like four separate problems.
function isAuthFailure(stages) {
  return Object.values(stages ?? {}).some(
    (s) => s?.status === 'failed' && isAuthExpiredError(s.error),
  );
}

// The command every notice prints, with the run's own state dir so it can be
// pasted as-is (--env-file: the runner itself does not load .env, and needs the
// Pages dispatch token and the claude token from it); the placeholder remains
// only for a state file written before the run recorded it.
function recoveryCommand(latest, fromStage = null) {
  const run = `  node --env-file=.env src/ops/production-run.js run --state-dir ${latest.state_dir ?? '<state-dir>'}`;
  return fromStage ? `${run} \\\n    --recover-from ${fromStage}` : run;
}

function authFailureRemedy(latest) {
  if (!isAuthFailure(latest.stages)) return null;
  const { name, renew } = credential(latest.auth);
  return [
    `this is an expired ${name}, not a pipeline bug — only a person can renew it:`,
    `${renew}, then recover the SAME day`,
    '(staging inputs are gone tomorrow):',
    recoveryCommand(latest, 'curate.discoveries'),
  ].join('\n');
}

// The report is finished and only the push failed: say so, and that waiting is
// fine. On 2026-11-30 the notice listed nine stages marked ok and no way out.
function publishFailureRemedy(latest) {
  if (latest.stages?.publish?.status !== 'failed') return null;
  return [
    'the report is finished, only the push to the data branch failed;',
    'the next run publishes it before it starts. To publish it now:',
    recoveryCommand(latest, 'publish'),
  ].join('\n');
}

// How many days in a row, ending yesterday, have no report. Today is left out:
// it is the day this run can still save. 0 when the gap scan found yesterday's
// report or could not run at all — an unknown count is not printed as a count.
function lostStreak(latest) {
  const missing = new Set(latest.publish?.missing_days ?? []);
  const dayMs = Date.parse(`${latest.report_date}T00:00:00Z`);
  if (!Number.isFinite(dayMs)) return 0;
  let lost = 0;
  while (missing.has(new Date(dayMs - (lost + 1) * 86_400_000).toISOString().slice(0, 10))) {
    lost += 1;
  }
  return lost;
}

// The headline is the part of a notice that gets read. `FAILED` told the owner
// that something broke; this says what to do, and how long it has been broken.
function failureHeadline(latest) {
  if (!isAuthFailure(latest.stages)) return '[ai-daily-report production] FAILED';
  const lost = lostStreak(latest);
  const { name, renew } = credential(latest.auth);
  return (
    `[ai-daily-report production] ACTION REQUIRED: ${name} expired — ${renew}` +
    (lost > 0 ? ` (day ${lost + 1}, ${lost} reports lost)` : '')
  );
}

export function renderFailure(latest) {
  const rc = latest.rc ?? {};
  return [
    failureHeadline(latest),
    `run_id: ${latest.run_id ?? '?'}`,
    `repo_run_id: ${latest.repo_run_id ?? '?'}`,
    `report_date: ${latest.report_date ?? '?'}`,
    `final_rc: ${rc.final ?? '?'} (run=${rc.run ?? '?'}, validate=${rc.validate ?? '?'}, remote=${rc.remote ?? '?'}, dispatch=${rc.dispatch ?? '?'})`,
    latest.recovery?.retried?.length
      ? `auto-recovered: ${latest.recovery.retried.join(', ')}`
      : null,
    (() => {
      const failedRetries = (latest.recovery?.attempted ?? []).filter(
        (s) => !(latest.recovery?.retried ?? []).includes(s),
      );
      return failedRetries.length ? `retry attempted (failed): ${failedRetries.join(', ')}` : null;
    })(),
    latest.recovery?.rerolled?.length
      ? `empty re-rolled: ${latest.recovery.rerolled.join(', ')}`
      : null,
    latest.rc?.run === 0 &&
    latest.rc?.validate === 0 &&
    latest.rc?.remote === 0 &&
    latest.rc?.dispatch
      ? 'report published to the data branch but the Pages dispatch failed — the site is stale until the next data push; trigger manually: gh workflow run deploy.yml'
      : null,
    latest.publish?.missing_days?.length
      ? `missing reports (last ${DEFAULT_LOOKBACK_DAYS} days): ${latest.publish.missing_days.join(', ')}`
      : null,
    authFailureRemedy(latest),
    publishFailureRemedy(latest),
    `log: ${latest.log_file ?? '?'}`,
    '--- stage summary ---',
    renderStages(latest.stages),
  ]
    .filter((l) => l != null)
    .join('\n');
}

export function renderSuccess(latest) {
  const durationMin = Number.isFinite(latest.duration_ms)
    ? Math.max(1, Math.round(latest.duration_ms / 60000))
    : null;
  return [
    '[ai-daily-report production] completed successfully',
    `report_date: ${latest.report_date ?? '?'}`,
    latest.run_id ? `run_id: ${latest.run_id}` : null,
    latest.repo_run_id ? `repo_run_id: ${latest.repo_run_id}` : null,
    durationMin ? `duration: ${durationMin} min` : null,
    latest.recovery?.retried?.length
      ? `auto-recovered: ${latest.recovery.retried.join(', ')}`
      : null,
    latest.recovery?.rerolled?.length
      ? `empty re-rolled: ${latest.recovery.rerolled.join(', ')}`
      : null,
    (() => {
      const notable = notableStages(latest.stages);
      return notable.length ? `degraded: ${notable.join('; ')}` : null;
    })(),
    latest.publish?.caught_up?.length
      ? `also published, after an earlier failed push: ${latest.publish.caught_up.join(', ')}`
      : null,
    latest.publish?.missing_days?.length
      ? `missing reports (last ${DEFAULT_LOOKBACK_DAYS} days): ${latest.publish.missing_days.join(', ')}`
      : null,
    authWarning(latest.auth),
    'report: https://bolin8017.github.io/ai-daily-report/',
  ]
    .filter((l) => l != null)
    .join('\n');
}

export function renderAuthWarning(latest) {
  return [
    `[ai-daily-report production] ACTION REQUIRED: ${authWarning(latest.auth)}`,
    `report_date: ${latest.report_date ?? '?'} (this run succeeded)`,
    'only a person can renew it; every run after the deadline fails until',
    'someone does, and a missed day cannot be regenerated later.',
  ].join('\n');
}

export function renderRunning(latest, elapsedMin) {
  return [
    `[ai-daily-report production] still running after ${elapsedMin} minutes`,
    `run_id: ${latest.run_id ?? '?'}`,
    `log: ${latest.log_file ?? '?'}`,
    '--- latest stage status ---',
    renderStages(latest.stages),
  ].join('\n');
}

export function renderOrphan(latest) {
  return [
    '[ai-daily-report production] orphaned run — process ended without writing a final state',
    `run_id: ${latest.run_id ?? '?'}`,
    `pid: ${latest.pid ?? '?'}`,
    `log: ${latest.log_file ?? '?'}`,
    '--- last known stage status ---',
    renderStages(latest.stages),
  ].join('\n');
}

// A daily run that never started leaves no state of its own to report on, so
// staleness is measured against the last run that DID happen. 25h is one daily
// cadence plus an hour, which absorbs a late dispatch and a long run without
// firing. Schedule-agnostic on purpose: the cron hour has already moved once
// (08:30 → 07:00 on 2026-09-09) and a threshold that encodes it would have
// silently stopped matching.
export const STALE_AFTER_MS = 25 * 60 * 60 * 1000;

export function renderStale(latest, elapsedHours) {
  return [
    '[ai-daily-report production] no run has started in ' +
      `${elapsedHours}h — a scheduled day was missed`,
    `last run: ${latest.started_at ?? '?'} (${latest.status ?? '?'})`,
    'The starter aborts before writing any state when it cannot reach GitHub,',
    'so check the wrapper log first — it is the only trace such a failure leaves:',
    `  tail -30 ${latest.state_dir ?? '<state-dir>'}/launch.log`,
    'Recover the same day (staging inputs are gone by tomorrow):',
    recoveryCommand(latest),
  ].join('\n');
}

// ---- pure: run.sh invocation (unit-tested) --------------------------------

/**
 * Build the run.sh argv + extra env for cmdRun. Extracted so the
 * full / skip-push / recover-from branching is unit-testable without spawning.
 *
 * - default → `--full`: re-runs Stage 1 collect, then the sequencer resumes.
 *   Re-collect rewrites metadata.json (the freshness anchor), so every
 *   downstream output is invalidated and recomputed — the correct behaviour
 *   when the source data is refetched.
 * - recoverFrom → `--recover-from <stage>`: drives the sequencer `--from
 *   <stage>` and NEVER touches collect, so metadata.json keeps its mtime and
 *   already-finished upstream stages stay satisfied and are reused. This is the
 *   cheap path for re-running a deterministic tail (e.g. merge) after a fix,
 *   without re-spending the LLM stages. The publish tail still runs.
 *
 * run.sh's `--recover-from` reads SKIP_PUSH from the environment
 * (publish_unless_skip), not a positional flag, so a no-push rehearsal must
 * pass it via env rather than as `--skip-push`.
 *
 * @param {{recoverFrom?: string|null, skipPush?: boolean}} [opts]
 * @returns {{args: string[], env: Record<string,string>}}
 */
export function buildRunArgs({ recoverFrom = null, skipPush = false } = {}) {
  if (recoverFrom) {
    return {
      args: ['scripts/run.sh', '--recover-from', recoverFrom],
      env: skipPush ? { SKIP_PUSH: '1' } : {},
    };
  }
  return { args: ['scripts/run.sh', skipPush ? '--skip-push' : '--full'], env: {} };
}

// ---- IO helpers -----------------------------------------------------------

function atomicWriteJson(file, obj) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`);
  renameSync(tmp, file);
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// Is a pid still alive? Signal 0 probes without delivering a signal. ESRCH =
// gone (orphan); EPERM = exists but owned by another user (alive). An unknown
// pid is treated as alive so we never falsely declare an orphan.
function isProcessAlive(pid) {
  if (!Number.isInteger(pid)) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function isProductionRunProcess(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('production-run.js');
  } catch {
    return false;
  }
}

/**
 * The run that `latest.json` says is still going, or null.
 *
 * The cron wrapper's flock on start.lock is held by the wrapper, which then
 * execs node, so node cannot take that lock itself. A manual
 * `run --recover-from …` therefore checks the recorded state instead: a
 * `running` record whose pid is alive and is not this process is an active run.
 * On the normal cron path latest.json still holds the PREVIOUS run's final
 * state (`succeeded`/`failed`), so this is a no-op there; an orphaned
 * `running` record (dead pid) does not block either.
 *
 * @param {object|null|undefined} latest
 * @param {number} selfPid
 * @returns {{pid: number, run_id: string|null}|null}
 */
export function activeRun(latest, selfPid = process.pid) {
  if (latest?.status !== 'running') return null;
  if (!Number.isInteger(latest.pid) || latest.pid === selfPid) return null;
  if (!isProcessAlive(latest.pid)) return null;
  // A live pid is not proof: after a reboot or crash mid-run the orphaned
  // record's pid can be reused by an unrelated process, and refusing on that
  // would block every later cron run while the monitor reports "still
  // running". Only a process that is itself a production run counts; when the
  // command line cannot be read, fail open (the wrapper's flock still covers
  // the cron path).
  if (!isProductionRunProcess(latest.pid)) return null;
  return { pid: latest.pid, run_id: latest.run_id ?? null };
}

function isoNow() {
  return new Date().toISOString();
}

// Run a command, returning its exit code. stdout/stderr go to the open log fd so
// the sequencer's JSON lines land in the run log for later parsing.
function runToLog(cmd, args, logFd, extraEnv = {}) {
  const res = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, ...extraEnv },
  });
  return res.status ?? 1;
}

// Fetch origin/data and return the branch's full file listing, or null when
// the listing itself failed (dr-2: an empty string here is indistinguishable
// from an empty branch and made the gap scan report the whole window
// missing). One listing serves both the today's-report check and the
// missing-day gap scan.
function remoteDataListing(logFd) {
  runToLog('git', ['fetch', 'origin', 'data', '--quiet'], logFd);
  const res = spawnSync('git', ['ls-tree', '--name-only', '-r', 'origin/data'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  if (res.status !== 0) return null;
  return res.stdout ?? '';
}

/**
 * The gap scan for a run that failed before the publish tail (which is where a
 * successful run does it). Without this every failed run recorded
 * `missing_days: null`, so the eighth failure notice in a row could not say it
 * was the eighth. Today is never in the result: scanReportGaps stops at
 * yesterday, and today is the day a same-day recovery can still produce.
 *
 * Fail-soft by construction: this runs while the run is already failing, quite
 * possibly because the network is down, so a listing that cannot be produced —
 * or throws — yields null and the original failure is reported untouched.
 *
 * @param {object} opts
 * @param {string} opts.today YYYY-MM-DD (report timezone)
 * @param {() => string|null} opts.listFn returns the origin/data listing
 * @returns {string[]|null} missing days ascending, or null when unknown
 */
export function failedRunMissingDays({ today, listFn }) {
  try {
    return scanReportGaps({ listing: listFn(), today }).missingDays;
  } catch {
    return null;
  }
}

/**
 * POST a repository_dispatch to trigger the Pages build.
 *
 * The Authorization header goes into a 0600 file inside a 0700 temp dir and
 * reaches curl as `-H @file`, never as an argv element: /proc/<pid>/cmdline is
 * world-readable for the life of each call. #139 applied exactly this to
 * archive-month.sh and hydrate-archive.sh; the dispatch, added separately,
 * was the last site still passing the token on argv.
 *
 * Returns { rc, httpCode } so the retry loop can tell a permanent 4xx (bad
 * token / bad repo — retrying cannot help) from the transient 5xx it targets
 * (dr-3: `-f` alone collapses both into rc=22). spawnFn is injectable for tests.
 */
export function curlDispatch(token, logFd, { spawnFn = spawnSync } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ai-daily-dispatch-'));
  const headerFile = path.join(dir, 'auth-header');
  try {
    writeFileSync(headerFile, `Authorization: Bearer ${token}\n`, { mode: 0o600 });
    const res = spawnFn(
      'curl',
      [
        '-sS',
        '-o',
        '/dev/null',
        '-w',
        '%{http_code}',
        '-X',
        'POST',
        '-H',
        `@${headerFile}`,
        '-H',
        'Accept: application/vnd.github+json',
        '-H',
        'X-GitHub-Api-Version: 2022-11-28',
        `https://api.github.com/repos/${REPO_SLUG}/dispatches`,
        '-d',
        '{"event_type":"data-committed"}',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', logFd] },
    );
    const httpCode = Number.parseInt(res.stdout ?? '', 10) || null;
    const ok = res.status === 0 && httpCode !== null && httpCode < 400;
    // 22 mirrors curl's own `-f` exit code for HTTP >= 400, keeping rc semantics
    // stable for the run state and notices.
    const rc = ok ? 0 : res.status || 22;
    return { rc, httpCode };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Synchronous sleep — cmdRun is deliberately synchronous end to end.
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Dispatch the Pages build with a bounded retry. A single unretried curl let a
 * routine GitHub API 503 mark the whole 2026-07-20 run failed and leave the
 * published report undeployed for a day (ops-3, 2026-07-21 review). curlFn /
 * sleepFn are injectable for tests only.
 *
 * @returns {number} 0 on success, else the last curl rc
 */
export function dispatchPages(token, logFd, opts = {}) {
  const { attempts = 3, delayMs = 30_000, curlFn = curlDispatch, sleepFn = sleepSync } = opts;
  if (!token) {
    writeToFd(logFd, '[production] ERROR: GITHUB_TOKEN missing; cannot dispatch Pages deploy\n');
    return 1;
  }
  let rc = 1;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const out = curlFn(token, logFd);
    const { rc: curlRc, httpCode } = typeof out === 'number' ? { rc: out, httpCode: null } : out;
    rc = curlRc;
    if (rc === 0) return 0;
    writeToFd(
      logFd,
      `[production] Pages dispatch attempt ${attempt}/${attempts} failed (rc=${rc}${httpCode ? `, http=${httpCode}` : ''})\n`,
    );
    if (httpCode !== null && httpCode >= 400 && httpCode < 500) {
      writeToFd(logFd, `[production] Pages dispatch got ${httpCode} — not retryable, giving up\n`);
      return rc;
    }
    if (attempt < attempts) sleepFn(delayMs);
  }
  return rc;
}

function writeToFd(fd, text) {
  try {
    writeFileSync(fd, text);
  } catch {
    // best-effort logging
  }
}

// ---- commands -------------------------------------------------------------

function cmdRun({ stateDir, skipPush, recoverFrom }) {
  const active = activeRun(readJson(path.join(stateDir, 'latest.json')));
  if (active) {
    process.stderr.write(
      `[production] another run is active (pid ${active.pid}, run_id ${active.run_id}) — not starting\n`,
    );
    return 3;
  }
  const runId = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const tz = process.env.REPORT_TIMEZONE ?? 'Asia/Taipei';
  const date = new Date().toLocaleDateString('sv-SE', { timeZone: tz });
  const logsDir = path.join(stateDir, 'logs');
  const runsDir = path.join(stateDir, 'runs');
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });
  const logFile = path.join(logsDir, `${runId}.log`);
  const logFd = openSync(logFile, 'a');

  const startedAt = isoNow();
  const startMs = Date.now();
  const { args: runArgs, env: runEnv } = buildRunArgs({ recoverFrom, skipPush });
  const extraEnv = { REPORT_TIMEZONE: tz, ...runEnv };
  const mode = recoverFrom ? `recover-from:${recoverFrom}` : skipPush ? 'skip-push' : 'full';

  // Mark running before the long step so monitor can report a stuck run.
  const base = {
    schema_version: STATE_SCHEMA_VERSION,
    run_id: runId,
    repo_run_id: null,
    status: 'running',
    report_date: date,
    started_at: startedAt,
    ended_at: null,
    duration_ms: null,
    pid: process.pid,
    log_file: logFile,
    skip_push: Boolean(skipPush),
    // What a recovery command needs to be pasteable (see recoveryCommand).
    state_dir: path.resolve(stateDir),
    stages: {},
    recovery: { attempted: [], retried: [], rerolled: [] },
    publish: {
      attempted: false,
      report_present_remote: null,
      dispatch_rc: null,
      missing_days: null,
      caught_up: [],
    },
    rc: { run: null, validate: null, remote: null, dispatch: null, final: null },
    auth: authHealth(),
  };
  atomicWriteJson(path.join(stateDir, 'latest.json'), base);

  writeToFd(
    logFd,
    `[production:${runId}] start ${startedAt} (mode=${mode} skip_push=${Boolean(skipPush)})\n`,
  );
  const unpublishedFile = path.join(REPO_ROOT, UNPUBLISHED_PATH);
  const owed = unpublishedDays(unpublishedFile);
  const runRc = runToLog('bash', runArgs, logFd, extraEnv);
  writeToFd(logFd, `[production:${runId}] run.sh rc=${runRc}\n`);

  // Parse what the sequencer emitted for observability.
  const summary = summarizeStages(parseStageResults(readFileSync(logFile, 'utf8')));
  base.stages = summary.byStage;
  // Say what Stage 1 brought back, once it is known to have finished in this run
  // or to have been reused by it (see collectHealth). This only labels the stage
  // entry: the run verdict comes from the rc chain below, not from stage status.
  const collect = summary.byStage.collect ?? {
    cost_usd: 0,
    tokens: 0,
    status: 'failed',
    error: 'the run ended before collect finished',
  };
  base.stages.collect =
    collect.status === 'failed'
      ? collect
      : { ...collect, ...collectHealth(path.join(REPO_ROOT, 'data', 'staging'), date) };
  base.recovery.attempted = summary.attempted;
  base.recovery.retried = summary.retried;
  base.recovery.rerolled = summary.rerolled;
  base.repo_run_id = summary.runId;
  base.rc.run = runRc;

  base.publish.attempted = !skipPush && (runRc === 0 || base.stages.publish?.status === 'failed');

  let validateRc = null;
  let remoteRc = null;
  let dispatchRc = null;
  if (runRc === 0 && !skipPush) {
    validateRc = runToLog('npm', ['run', 'validate:report'], logFd);
    base.rc.validate = validateRc;

    const listing = remoteDataListing(logFd);
    const present = (listing ?? '')
      .split('\n')
      .some((l) => l.trim() === `data/reports/${date}.json`);
    base.publish.report_present_remote = present;
    remoteRc = present ? 0 : 1;
    base.rc.remote = remoteRc;
    if (!present) {
      writeToFd(
        logFd,
        `[production:${runId}] ERROR: origin/data missing data/reports/${date}.json\n`,
      );
    }

    // Gap scan (ops-2): surface recent calendar days with no published report
    // — a missed cron day produces no run and no failure notice of its own,
    // so this run's notice is where the hole becomes visible. Informational
    // only; never fails the run.
    const gaps = scanReportGaps({ listing, today: date });
    base.publish.missing_days = gaps.missingDays;
    if (gaps.skipped) {
      writeToFd(logFd, `[production:${runId}] gap scan skipped: origin/data listing unavailable\n`);
    } else if (gaps.missingDays.length) {
      writeToFd(
        logFd,
        `[production:${runId}] WARNING: missing reports (last ${DEFAULT_LOOKBACK_DAYS} days): ${gaps.missingDays.join(', ')}\n`,
      );
    }

    // Days an earlier run could not push and this one did.
    const remoteDates = parseReportDates(listing);
    const stillOwed = unpublishedDays(unpublishedFile);
    base.publish.caught_up = owed.filter(
      (d) => d !== date && remoteDates.includes(d) && !stillOwed.includes(d),
    );

    dispatchRc = dispatchPages(process.env.GITHUB_TOKEN, logFd);
    base.publish.dispatch_rc = dispatchRc;
    base.rc.dispatch = dispatchRc;
  } else if (runRc === 0 && skipPush) {
    // rehearsal: validate the local report only, no publish
    validateRc = runToLog('npm', ['run', 'validate:report'], logFd);
    base.rc.validate = validateRc;
  } else {
    // The pipeline itself failed: no publish tail, but still count the days
    // already lost so the failure notice can lead with them.
    base.publish.missing_days = failedRunMissingDays({
      today: date,
      listFn: () => remoteDataListing(logFd),
    });
    writeToFd(
      logFd,
      `[production:${runId}] gap scan (failed run): ${
        base.publish.missing_days ? `${base.publish.missing_days.length} missing` : 'unavailable'
      }\n`,
    );
  }

  const finalRc =
    runRc !== 0
      ? runRc
      : validateRc
        ? validateRc
        : remoteRc
          ? remoteRc
          : dispatchRc
            ? dispatchRc
            : 0;
  base.rc.final = finalRc;
  base.status = finalRc === 0 ? 'succeeded' : 'failed';
  base.ended_at = isoNow();
  base.duration_ms = Date.now() - startMs;

  closeSync(logFd);
  atomicWriteJson(path.join(runsDir, `${runId}.json`), base);
  atomicWriteJson(path.join(stateDir, 'latest.json'), base);
  return finalRc;
}

function cmdStatus({ stateDir, json }) {
  const latest = readJson(path.join(stateDir, 'latest.json'));
  if (!latest) {
    process.stderr.write('[production] no latest.json found\n');
    return 1;
  }
  if (json) {
    process.stdout.write(`${JSON.stringify(latest, null, 2)}\n`);
  } else {
    process.stdout.write(
      `${latest.status} run_id=${latest.run_id} date=${latest.report_date} final_rc=${latest.rc?.final}\n`,
    );
  }
  return 0;
}

// Delivery happens outside this process — the monitor writes to stdout and the
// Hermes cron job sends it on — so nothing here can observe whether a notice
// actually landed. Writing the marker regardless means a notice emitted while
// the network is down is suppressed forever.
//
// That is not hypothetical, and it is worst for the notice that needs it most:
// on 2026-09-11 the 7-hour DNS outage that caused the missed run (01:16-08:13)
// was still up at ~08:03 when the staleness alert would have fired, and the
// Telegram send would have failed with the same EAI_AGAIN that killed the run.
// So gate the marker on the delivery path being usable at all, and let the next
// 15-minute tick try again when it is not. The notice still prints; only the
// "already told them" record waits for a network that could carry it.
const DELIVERY_PROBE_HOST = 'api.telegram.org';
const DELIVERY_PROBE_MS = 2000;

export async function deliveryPathUp(host = DELIVERY_PROBE_HOST) {
  try {
    await Promise.race([
      dnsLookup(host),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('probe timeout')), DELIVERY_PROBE_MS),
      ),
    ]);
    return true;
  } catch {
    return false;
  }
}

// `probe` is injected by tests: the marker's whole point is that it is NOT
// written when delivery cannot happen, and that is unobservable otherwise.
export async function cmdMonitor({ stateDir, probe = deliveryPathUp }) {
  const latest = readJson(path.join(stateDir, 'latest.json'));
  if (!latest) return 0; // nothing to report
  const noticesDir = path.join(stateDir, 'notices');
  const markerFor = (m) => path.join(noticesDir, `${latest.run_id}-${m}`);
  const tz = process.env.REPORT_TIMEZONE ?? 'Asia/Taipei';
  const staleMarker = `stale-${new Date().toLocaleDateString('sv-SE', { timeZone: tz })}`;
  const nowMs = Date.now();
  const authFailed = authFailedMarker(latest, nowMs);
  const authWarn = authWarnMarker(latest, nowMs);
  const delivered = {
    '30m': existsSync(markerFor('30m')),
    '60m': existsSync(markerFor('60m')),
    failed: existsSync(markerFor('failed')),
    orphan: existsSync(markerFor('orphan')),
    success: existsSync(markerFor('success')),
    [staleMarker]: existsSync(markerFor(staleMarker)),
    [authFailed]: existsSync(markerFor(authFailed)),
    [authWarn]: existsSync(markerFor(authWarn)),
  };
  const notice = decideNotice(latest, {
    nowMs,
    delivered,
    pidAlive: isProcessAlive(latest.pid),
  });
  if (!notice) return 0;
  process.stdout.write(`${notice.text}\n`);
  if (await probe()) {
    mkdirSync(noticesDir, { recursive: true });
    writeFileSync(markerFor(notice.marker), '');
  }
  return 0;
}

// ---- CLI ------------------------------------------------------------------

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { command };
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '--state-dir') opts.stateDir = rest[++i];
    // No longer used. The cron wrapper, outside this repo, still passes it.
    else if (a === '--wiki-root') i += 1;
    else if (a === '--recover-from') {
      opts.recoverFrom = rest[++i];
      // Left undefined it would mean a plain run: a full, paid one.
      if (opts.recoverFrom === undefined) {
        process.stderr.write('[production] --recover-from needs a stage\n');
        process.exit(2);
      }
    } else if (a === '--skip-push') opts.skipPush = true;
    else if (a === '--json') opts.json = true;
    else {
      process.stderr.write(`[production] unknown argument: ${a}\n`);
      process.exit(2);
    }
  }
  return opts;
}

const isMain = (() => {
  try {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1] ?? '');
  } catch {
    return false;
  }
})();

if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.stateDir) {
    process.stderr.write('[production] --state-dir is required\n');
    process.exit(2);
  }
  // Fail fast on an operator typo: a bad --recover-from stage would otherwise
  // surface only as a failed run buried in the log (and a monitor alert).
  if (opts.recoverFrom != null && !allStageIds().includes(opts.recoverFrom)) {
    process.stderr.write(
      `[production] unknown --recover-from stage: ${opts.recoverFrom}\n` +
        `  valid stages: ${allStageIds().join(', ')}\n`,
    );
    process.exit(2);
  }
  let rc = 0;
  if (opts.command === 'run') rc = cmdRun(opts);
  else if (opts.command === 'status') rc = cmdStatus(opts);
  else if (opts.command === 'monitor') rc = await cmdMonitor(opts);
  else {
    process.stderr.write(
      `[production] unknown command: ${opts.command ?? '(none)'} (run|status|monitor)\n`,
    );
    rc = 2;
  }
  process.exit(rc);
}
