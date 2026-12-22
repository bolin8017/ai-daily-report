import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  activeRun,
  authHealth,
  buildRunArgs,
  cmdMonitor,
  collectHealth,
  curlDispatch,
  decideNotice,
  deliveryPathUp,
  dispatchPages,
  failedRunMissingDays,
  parseArgs,
  renderFailure,
  renderOrphan,
  renderStale,
  renderSuccess,
} from '../src/ops/production-run.js';

const START = '2026-06-05T07:00:00.000Z';
const startMs = Date.parse(START);
const min = (n) => startMs + n * 60_000;

function running(extra = {}) {
  return {
    status: 'running',
    run_id: '20260605070000',
    started_at: START,
    log_file: '/x.log',
    stages: {},
    ...extra,
  };
}

describe('cmdMonitor — the marker waits for a network that can carry the notice', () => {
  // Delivery happens outside this process, so writing the marker unconditionally
  // suppresses forever a notice that never left the machine. On 2026-09-11 the
  // DNS outage that caused the missed run ran 01:16-08:13 and the staleness
  // alert would have fired at ~08:03 — inside it.
  const stale = {
    status: 'succeeded',
    run_id: '20260910070000',
    started_at: '2026-09-09T23:00:17.000Z',
    duration_ms: 1000,
  };

  function stateDirWith(latest) {
    const d = mkdtempSync(join(tmpdir(), 'monitor-'));
    writeFileSync(join(d, 'latest.json'), JSON.stringify(latest));
    return d;
  }

  it('does not record the notice when the delivery path is down', async () => {
    const d = stateDirWith(stale);
    await cmdMonitor({ stateDir: d, probe: async () => false });
    expect(existsSync(join(d, 'notices'))).toBe(false);
    rmSync(d, { recursive: true, force: true });
  });

  it('records it once the delivery path is back, so the retry stops', async () => {
    const d = stateDirWith(stale);
    await cmdMonitor({ stateDir: d, probe: async () => false });
    await cmdMonitor({ stateDir: d, probe: async () => true });
    const markers = readdirSync(join(d, 'notices'));
    expect(markers.filter((m) => m.includes('stale'))).toHaveLength(1);
    rmSync(d, { recursive: true, force: true });
  });

  it('treats an unresolvable host as an unusable delivery path', async () => {
    // .invalid is reserved by RFC 2606 and never resolves.
    expect(await deliveryPathUp('nothing.invalid')).toBe(false);
  });
});

describe('decideNotice — missed day', () => {
  // 2026-09-11: a DNS blip killed the starter's `git pull` before any state was
  // written. latest.json still held 09-10's succeeded run with its success
  // notice delivered, so the monitor stayed silent every 15 minutes all day
  // while no report existed. These lock the detector that closes that hole.
  const lastRun = {
    status: 'succeeded',
    run_id: '20260910070000',
    report_date: '2026-09-10',
    started_at: '2026-09-09T23:00:17.000Z', // 2026-09-10 07:00 Asia/Taipei
    duration_ms: 2_981_000,
  };
  // 2026-09-11 08:15 Asia/Taipei. Not 08:00: the previous run started at
  // 07:00:17, so 25h elapses at 08:00:17 and the monitor's next 15-minute tick
  // is the first one that sees it. This is the real firing time, ~1h after the
  // missed slot and well after a transient network fault would have cleared.
  const nextMorning = Date.parse('2026-09-11T00:15:00.000Z');

  it('reports the missed day even though the last run succeeded and was announced', () => {
    const n = decideNotice(lastRun, {
      nowMs: nextMorning,
      delivered: { success: true },
    });
    expect(n).toEqual({
      marker: 'stale-2026-09-11',
      text: expect.stringContaining('a scheduled day was missed'),
    });
    // The wrapper log is the only trace this failure mode leaves.
    expect(n.text).toMatch(/launch\.log/);
  });

  it('reminds once per day, not once per monitor tick', () => {
    const delivered = { success: true, 'stale-2026-09-11': true };
    expect(decideNotice(lastRun, { nowMs: nextMorning, delivered })).toBeNull();
    // Still down the following morning: a new day, so a new reminder.
    const dayAfter = Date.parse('2026-09-12T00:00:00.000Z');
    expect(decideNotice(lastRun, { nowMs: dayAfter, delivered })).toEqual({
      marker: 'stale-2026-09-12',
      text: expect.stringContaining('a scheduled day was missed'),
    });
  });

  it('stays quiet on a normal day, and on a slow run that is still inside the window', () => {
    // 24h later: the next run is due but not yet overdue.
    const onTime = Date.parse('2026-09-10T23:00:17.000Z');
    expect(decideNotice(lastRun, { nowMs: onTime, delivered: { success: true } })).toBeNull();
    // 24h50m — the 2026-09-10 run itself took 50 minutes. Must not fire.
    const slowRun = Date.parse('2026-09-10T23:50:17.000Z');
    expect(decideNotice(lastRun, { nowMs: slowRun, delivered: { success: true } })).toBeNull();
  });

  it('does not mistake a long-running current run for a missed day', () => {
    const inFlight = { status: 'running', run_id: 'r', started_at: '2026-09-11T00:00:00.000Z' };
    const n = decideNotice(inFlight, {
      nowMs: Date.parse('2026-09-11T01:00:00.000Z'),
      delivered: {},
      pidAlive: true,
    });
    expect(n.marker).toBe('60m');
  });

  it('renders the same-day recovery command, which tomorrow cannot run', () => {
    expect(renderStale(lastRun, 25)).toMatch(/production-run\.js run --state-dir/);
  });

  // Without --env-file the report is pushed and the Pages build never starts:
  // the runner loads no .env (review 2026-12-22, ops-13).
  it('renders it ready to paste, with the paths the last run recorded', () => {
    const text = renderStale({ ...lastRun, state_dir: '/s/cron' }, 25);
    expect(text).toContain('tail -30 /s/cron/launch.log');
    expect(text.split('\n').at(-1)).toBe(
      '  node --env-file=.env src/ops/production-run.js run --state-dir /s/cron',
    );
  });
});

describe('decideNotice', () => {
  it('prints a success notice once, then suppresses it', () => {
    const succeeded = {
      status: 'succeeded',
      run_id: 'r',
      repo_run_id: 'repo1',
      report_date: '2026-06-05',
      started_at: START,
      duration_ms: 1_500_000,
    };
    const first = decideNotice(succeeded, { nowMs: min(90), delivered: {} });
    expect(first).toEqual({
      marker: 'success',
      text: expect.stringContaining('completed successfully'),
    });
    expect(first.text).toMatch(/report: https:\/\/bolin8017\.github\.io\/ai-daily-report\//);
    expect(decideNotice(succeeded, { nowMs: min(90), delivered: { success: true } })).toBeNull();
  });

  it('prints a failure notice once, then suppresses it', () => {
    const failed = {
      status: 'failed',
      run_id: 'r',
      report_date: '2026-06-05',
      rc: { final: 2 },
      stages: {},
    };
    const first = decideNotice(failed, { nowMs: min(20), delivered: {} });
    expect(first).toEqual({ marker: 'failed', text: expect.stringContaining('FAILED') });
    expect(decideNotice(failed, { nowMs: min(20), delivered: { failed: true } })).toBeNull();
  });

  it('is silent while a run is under 30 minutes', () => {
    expect(decideNotice(running(), { nowMs: min(29), delivered: {} })).toBeNull();
  });

  it('emits the 30m notice once past 30 minutes', () => {
    const n = decideNotice(running(), { nowMs: min(31), delivered: {} });
    expect(n.marker).toBe('30m');
    expect(n.text).toMatch(/still running after 31 minutes/);
    // already delivered → silent
    expect(decideNotice(running(), { nowMs: min(31), delivered: { '30m': true } })).toBeNull();
  });

  it('emits the 60m notice (priority over 30m) once past an hour', () => {
    const n = decideNotice(running(), { nowMs: min(61), delivered: { '30m': true } });
    expect(n.marker).toBe('60m');
    expect(
      decideNotice(running(), { nowMs: min(61), delivered: { '30m': true, '60m': true } }),
    ).toBeNull();
  });

  it('returns null for missing state or unparseable start time', () => {
    expect(decideNotice(null, { nowMs: min(90) })).toBeNull();
    expect(decideNotice(running({ started_at: 'not-a-date' }), { nowMs: min(90) })).toBeNull();
  });

  it('reports an orphan once when the runner pid is dead mid-run', () => {
    const n = decideNotice(running(), { nowMs: min(10), delivered: {}, pidAlive: false });
    expect(n.marker).toBe('orphan');
    expect(n.text).toMatch(/orphaned run/);
    // already delivered → silent
    expect(
      decideNotice(running(), { nowMs: min(10), delivered: { orphan: true }, pidAlive: false }),
    ).toBeNull();
  });

  it('orphan takes priority over the long-running notice', () => {
    // 90 min elapsed but the process is dead → orphan, not a 30m/60m notice
    const n = decideNotice(running(), { nowMs: min(90), delivered: {}, pidAlive: false });
    expect(n.marker).toBe('orphan');
  });

  it('a live long-running process still gets the time notice, not an orphan', () => {
    const n = decideNotice(running(), { nowMs: min(61), delivered: {}, pidAlive: true });
    expect(n.marker).toBe('60m');
  });
});

describe('renderOrphan', () => {
  it('names the run, pid, and last known stages', () => {
    const text = renderOrphan({
      run_id: 'r1',
      pid: 4242,
      log_file: '/x.log',
      stages: { synthesize: { status: 'ok' }, merge: { status: 'blocked' } },
    });
    expect(text).toMatch(/orphaned run/);
    expect(text).toMatch(/pid: 4242/);
    expect(text).toMatch(/✗ merge: blocked/);
  });
});

describe('renderFailure', () => {
  it('includes rc breakdown, recovery note, and a stage summary', () => {
    const text = renderFailure({
      run_id: 'r1',
      repo_run_id: 'repo1',
      report_date: '2026-06-05',
      rc: { final: 1, run: 1, validate: 0, remote: 0, dispatch: 0 },
      recovery: { retried: ['curate.market'] },
      log_file: '/var/log/x.log',
      stages: { 'curate.market': { status: 'failed', error: 'boom' }, collect: { status: 'ok' } },
    });
    expect(text).toMatch(/final_rc: 1 \(run=1, validate=0, remote=0, dispatch=0\)/);
    expect(text).toMatch(/auto-recovered: curate\.market/);
    expect(text).toMatch(/✗ curate\.market: failed — boom/);
    expect(text).toMatch(/· collect: ok/);
  });

  it('shows the single retry was spent when it was attempted but failed (529 shape)', () => {
    const text = renderFailure({
      run_id: 'r1',
      report_date: '2026-06-22',
      rc: { final: 1, run: 1 },
      recovery: { attempted: ['synthesize'], retried: [] },
      log_file: '/var/log/x.log',
      stages: { synthesize: { status: 'failed' }, merge: { status: 'blocked' } },
    });
    expect(text).toMatch(/retry attempted \(failed\): synthesize/);
    expect(text).not.toMatch(/auto-recovered:/);
  });

  // 2026-11-30: nine stages marked ok, no failed step and no command (ops-9).
  it('says that only the push failed, and how to finish it', () => {
    const text = renderFailure({
      run_id: 'r1',
      report_date: '2026-11-30',
      rc: { final: 1, run: 1 },
      state_dir: '/s/cron',
      log_file: '/var/log/x.log',
      stages: {
        merge: { status: 'ok' },
        publish: { status: 'failed', error: 'Could not resolve host: github.com' },
      },
    });
    expect(text).toMatch(/✗ publish: failed — Could not resolve host/);
    expect(text).toMatch(/only the push to the data branch failed/);
    expect(text).toMatch(/--state-dir \/s\/cron \\\n {4}--recover-from publish/);
  });

  it('flags a dispatch-only failure as published-but-undeployed (07-20 shape)', () => {
    const text = renderFailure({
      run_id: 'r1',
      report_date: '2026-07-20',
      rc: { final: 22, run: 0, validate: 0, remote: 0, dispatch: 22 },
      log_file: '/var/log/x.log',
      stages: {},
    });
    expect(text).toMatch(/report published .* Pages dispatch failed/);
    expect(text).toMatch(/gh workflow run deploy\.yml/);
  });

  it('does not show the undeployed hint when the pipeline itself failed', () => {
    const text = renderFailure({
      run_id: 'r1',
      report_date: '2026-06-30',
      rc: { final: 1, run: 1, dispatch: null },
      log_file: '/var/log/x.log',
      stages: {},
    });
    expect(text).not.toMatch(/published/);
  });
});

// sec-1 (2026-08-07 review): #139 moved GITHUB_TOKEN off curl's argv in
// archive-month.sh and hydrate-archive.sh — "world-readable in
// /proc/<pid>/cmdline during each call" — but the Pages dispatch, added
// separately, kept passing `-H "Authorization: Bearer <token>"` as an argv
// element. This was the last remaining site of a pattern the repo had already
// decided against.
describe('curlDispatch token hygiene', () => {
  const TOKEN = 'ghp-do-not-leak-me';
  const noLog = -1;

  function capture(status = 0, stdout = '204') {
    const seen = { argv: null, headerFile: null, headerContent: null, headerMode: null };
    const spawnFn = (cmd, args) => {
      seen.argv = [cmd, ...args];
      const ref = args.find((a) => typeof a === 'string' && a.startsWith('@'));
      if (ref) {
        seen.headerFile = ref.slice(1);
        seen.headerContent = readFileSync(seen.headerFile, 'utf8');
        seen.headerMode = statSync(seen.headerFile).mode & 0o777;
      }
      return { status, stdout };
    };
    return { seen, spawnFn };
  }

  it('keeps the token off curl argv and passes it via a 0600 header file', () => {
    const { seen, spawnFn } = capture();
    expect(curlDispatch(TOKEN, noLog, { spawnFn })).toEqual({ rc: 0, httpCode: 204 });
    expect(seen.argv.join(' ')).not.toContain(TOKEN);
    expect(seen.headerContent).toContain(TOKEN);
    expect(seen.headerMode).toBe(0o600);
  });

  it('removes the header file once the call returns, success or failure', () => {
    const ok = capture();
    curlDispatch(TOKEN, noLog, { spawnFn: ok.spawnFn });
    expect(existsSync(ok.seen.headerFile)).toBe(false);

    const bad = capture(0, '503');
    const out = curlDispatch(TOKEN, noLog, { spawnFn: bad.spawnFn });
    expect(out).toEqual({ rc: 22, httpCode: 503 });
    expect(existsSync(bad.seen.headerFile)).toBe(false);
  });
});

describe('dispatchPages retry', () => {
  const noLog = -1;

  it('retries on transient failure and succeeds (the 07-20 GitHub 503 case)', () => {
    const curlFn = vi.fn().mockReturnValueOnce(22).mockReturnValueOnce(22).mockReturnValueOnce(0);
    const sleepFn = vi.fn();
    const rc = dispatchPages('tok', noLog, { curlFn, sleepFn });
    expect(rc).toBe(0);
    expect(curlFn).toHaveBeenCalledTimes(3);
    expect(sleepFn).toHaveBeenCalledTimes(2);
  });

  it('returns the last rc after exhausting attempts', () => {
    const curlFn = vi.fn().mockReturnValue(22);
    const rc = dispatchPages('tok', noLog, { curlFn, sleepFn: vi.fn(), attempts: 3 });
    expect(rc).toBe(22);
    expect(curlFn).toHaveBeenCalledTimes(3);
  });

  it('does not sleep or retry after a first-attempt success', () => {
    const curlFn = vi.fn().mockReturnValue(0);
    const sleepFn = vi.fn();
    expect(dispatchPages('tok', noLog, { curlFn, sleepFn })).toBe(0);
    expect(curlFn).toHaveBeenCalledTimes(1);
    expect(sleepFn).not.toHaveBeenCalled();
  });

  it('stops after the first attempt on a 4xx http code (bad token / bad repo)', () => {
    const curlFn = vi.fn().mockReturnValue({ rc: 22, httpCode: 404 });
    const sleepFn = vi.fn();
    const rc = dispatchPages('tok', noLog, { curlFn, sleepFn, attempts: 3 });
    expect(rc).toBe(22);
    expect(curlFn).toHaveBeenCalledTimes(1);
    expect(sleepFn).not.toHaveBeenCalled();
  });

  it('keeps retrying on a 5xx http code', () => {
    const curlFn = vi
      .fn()
      .mockReturnValueOnce({ rc: 22, httpCode: 503 })
      .mockReturnValueOnce({ rc: 0, httpCode: 204 });
    const sleepFn = vi.fn();
    expect(dispatchPages('tok', noLog, { curlFn, sleepFn, attempts: 3 })).toBe(0);
    expect(curlFn).toHaveBeenCalledTimes(2);
    expect(sleepFn).toHaveBeenCalledTimes(1);
  });

  it('fails immediately without a token', () => {
    const curlFn = vi.fn();
    expect(dispatchPages(undefined, noLog, { curlFn })).toBe(1);
    expect(curlFn).not.toHaveBeenCalled();
  });
});

describe('renderSuccess', () => {
  it('names a report of an earlier day that went out with this run', () => {
    const latest = { report_date: '2026-12-01', publish: { caught_up: ['2026-11-30'] } };
    expect(renderSuccess(latest)).toMatch(/also published.*2026-11-30/);
    expect(renderSuccess({ report_date: '2026-12-01' })).not.toMatch(/also published/);
  });

  it('includes date, run ids, duration, recovery note, and report URL', () => {
    const text = renderSuccess({
      run_id: 'r1',
      repo_run_id: 'repo1',
      report_date: '2026-06-05',
      duration_ms: 1_520_000,
      recovery: { retried: ['curate.market'] },
    });
    expect(text).toMatch(/completed successfully/);
    expect(text).toMatch(/report_date: 2026-06-05/);
    expect(text).toMatch(/run_id: r1/);
    expect(text).toMatch(/repo_run_id: repo1/);
    expect(text).toMatch(/duration: 25 min/);
    expect(text).toMatch(/auto-recovered: curate\.market/);
    expect(text).toMatch(/report: https:\/\/bolin8017\.github\.io\/ai-daily-report\//);
  });

  it('surfaces missing report days when the gap check found holes', () => {
    const text = renderSuccess({
      run_id: 'r1',
      report_date: '2026-07-07',
      publish: { missing_days: ['2026-07-02', '2026-07-03'] },
    });
    expect(text).toMatch(/missing reports \(last \d+ days\): 2026-07-02, 2026-07-03/);
  });

  it('surfaces an empty re-roll so the trend stays visible (dr-6)', () => {
    const text = renderSuccess({
      run_id: 'r1',
      report_date: '2026-07-22',
      recovery: { rerolled: ['curate.market'] },
    });
    expect(text).toMatch(/empty re-rolled: curate\.market/);
  });

  it('omits the missing-days line when there are no gaps', () => {
    const text = renderSuccess({
      run_id: 'r1',
      report_date: '2026-07-07',
      publish: { missing_days: [] },
    });
    expect(text).not.toMatch(/missing reports/);
  });

  // ops-1 (2026-08-07 review): renderFailure ends with a stage summary but
  // renderSuccess rendered none, so the one stage that can degrade without
  // failing the run — faithfulness, the only `optional` stage — shipped an
  // un-audited editorial under an unqualified "completed successfully".
  it('names a degraded stage instead of announcing an unqualified success', () => {
    const text = renderSuccess({
      run_id: 'r1',
      report_date: '2026-08-07',
      stages: {
        'curate.market': { status: 'ok' },
        faithfulness: { status: 'degraded', error: 'judge apply failed' },
        merge: { status: 'ok' },
      },
    });
    expect(text).toMatch(/faithfulness: degraded/);
    expect(text).toMatch(/judge apply failed/);
  });

  it('names a collect degraded by a dead feed source', () => {
    const text = renderSuccess({
      run_id: 'r1',
      report_date: '2026-08-07',
      stages: { collect: { status: 'degraded', error: 'degraded sources: miniflux-feeds' } },
    });
    expect(text).toMatch(/collect: degraded — degraded sources: miniflux-feeds/);
  });

  it('says nothing about stages when every one is ok or skipped', () => {
    const text = renderSuccess({
      run_id: 'r1',
      report_date: '2026-08-07',
      stages: {
        collect: { status: 'ok' },
        merge: { status: 'ok' },
        context: { status: 'skipped' },
      },
    });
    expect(text).not.toMatch(/degraded/);
  });
});

// ops-2 (2026-08-07 review): run.sh runs Stage 1 itself, so by the time the
// sequencer looks, collect is already satisfied and emits `skipped` — the state
// entry was {status:'skipped', cost 0, tokens 0} in 63 of 63 recorded runs,
// whatever collect actually did. A Miniflux outage drops the entire native-RSS
// feed half and left no trace in the state or the notice.
describe('collectHealth', () => {
  let dir;
  let day;
  const write = (meta) => {
    day = meta.date;
    dir = mkdtempSync(join(tmpdir(), 'collect-health-'));
    writeFileSync(join(dir, 'metadata.json'), JSON.stringify(meta));
    return dir;
  };
  const cleanup = () => dir && rmSync(dir, { recursive: true, force: true });

  it('reports ok when every source produced items and nothing degraded', () => {
    const d = write({
      date: '2026-08-07',
      sources: { feeds: { ok: true, count: 4563 }, trending: { ok: true, count: 25 } },
      degraded: [],
    });
    expect(collectHealth(d, day)).toEqual({ status: 'ok', error: null });
    cleanup();
  });

  it('reports degraded when collect recorded a degraded source (miniflux outage)', () => {
    const d = write({
      date: '2026-08-07',
      sources: { feeds: { ok: true, count: 120 } },
      degraded: ['miniflux-feeds'],
    });
    expect(collectHealth(d, day)).toEqual({
      status: 'degraded',
      error: 'degraded sources: miniflux-feeds',
    });
    cleanup();
  });

  it('reports degraded when a source came back empty', () => {
    const d = write({
      date: '2026-08-07',
      sources: { feeds: { ok: false, count: 0 }, trending: { ok: true, count: 25 } },
      degraded: [],
    });
    expect(collectHealth(d, day).status).toBe('degraded');
    expect(collectHealth(d, day).error).toMatch(/feeds=empty/);
    cleanup();
  });

  // 2026-09-10..28: feeds Miniflux stopped polling shrank the pull 4,620 -> 25
  // entries while feeds stayed ok:true. The feed-health note is what names them.
  it('names unhealthy Miniflux feeds even while the feeds bucket is ok', () => {
    const d = write({
      date: '2026-09-29',
      sources: { feeds: { ok: true, count: 25 } },
      degraded: ['miniflux-feeds (2/49 unhealthy: oschina erroring, lwn stalled)'],
    });
    expect(collectHealth(d, day)).toEqual({
      status: 'degraded',
      error: 'degraded sources: miniflux-feeds (2/49 unhealthy: oschina erroring, lwn stalled)',
    });
    cleanup();
  });

  // An empty bucket and the chain that emptied it are two measurements of one
  // failure, in two different namespaces (bucket `arxiv` vs source id
  // `arxiv-cs-ai`). Listing both read as two independent problems:
  //   degraded sources: arxiv=empty, arxiv-cs-ai
  it('attributes a degraded chain to the bucket it emptied instead of listing both', () => {
    const d = write({
      date: '2026-08-30',
      sources: { feeds: { ok: true, count: 4024 }, arxiv: { ok: false, count: 0 } },
      degraded: ['arxiv-cs-ai'],
      source_chains: { feeds: ['hackernews', 'lobsters'], arxiv: ['arxiv-cs-ai'] },
    });
    expect(collectHealth(d, day)).toEqual({
      status: 'degraded',
      error: 'degraded sources: arxiv=empty (arxiv-cs-ai)',
    });
    cleanup();
  });

  it('still names a degraded chain whose bucket is not empty', () => {
    const d = write({
      date: '2026-08-25',
      sources: { feeds: { ok: true, count: 3800 } },
      degraded: ['lobsters'],
      source_chains: { feeds: ['hackernews', 'lobsters'] },
    });
    expect(collectHealth(d, day).error).toBe('degraded sources: lobsters');
    cleanup();
  });

  it('still names an empty bucket that no degraded chain explains', () => {
    const d = write({
      date: '2026-08-30',
      sources: { arxiv: { ok: false, count: 0 } },
      degraded: [],
      source_chains: { arxiv: ['arxiv-cs-ai'] },
    });
    expect(collectHealth(d, day).error).toBe('degraded sources: arxiv=empty');
    cleanup();
  });

  it('lists both separately when the metadata predates the chain attribution', () => {
    const d = write({
      date: '2026-08-30',
      sources: { arxiv: { ok: false, count: 0 } },
      degraded: ['arxiv-cs-ai'],
    });
    expect(collectHealth(d, day).error).toBe('degraded sources: arxiv=empty, arxiv-cs-ai');
    cleanup();
  });

  // ops-5: collect.js dying before it writes metadata left yesterday's file in
  // place, and the notice then showed yesterday's `collect: ok` as today's.
  it("reports failed when the metadata is another day's", () => {
    const d = write({
      date: '2026-08-06',
      sources: { feeds: { ok: true, count: 9 } },
      degraded: [],
    });
    expect(collectHealth(d, '2026-08-07')).toEqual({
      status: 'failed',
      error: 'collect wrote no metadata for 2026-08-07 (found 2026-08-06)',
    });
    cleanup();
  });

  it('reports failed when the staging metadata is missing', () => {
    expect(collectHealth(join(tmpdir(), 'definitely-not-a-staging-dir'), '2026-08-07')).toEqual({
      status: 'failed',
      error: 'collect wrote no metadata for 2026-08-07 (found none)',
    });
  });
});

// ops-8: the flock lives only in the cron wrapper, so a manual
// `production-run.js run --recover-from ...` could overlap the scheduled run.
describe('cmdRun active-run guard', () => {
  const cli = join(import.meta.dirname, '..', 'src', 'ops', 'production-run.js');

  it('refuses to start while latest.json says running with a live production-run pid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prod-lock-'));
    // A stand-in for the other run: a live process whose command line names
    // production-run.js (the trailing argument is only there to be seen).
    const other = spawn('node', ['-e', 'setTimeout(() => {}, 60000)', 'production-run.js'], {
      stdio: 'ignore',
    });
    const latest = JSON.stringify({
      status: 'running',
      pid: other.pid,
      run_id: '20261128070000',
    });
    writeFileSync(join(dir, 'latest.json'), latest);

    const r = spawnSync('node', [cli, 'run', '--state-dir', dir, '--recover-from', 'merge'], {
      encoding: 'utf8',
    });

    expect(r.status).toBe(3);
    expect(r.stderr).toContain(
      `another run is active (pid ${other.pid}, run_id 20261128070000) — not starting`,
    );
    other.kill();
    expect(readFileSync(join(dir, 'latest.json'), 'utf8')).toBe(latest);
    expect(existsSync(join(dir, 'logs'))).toBe(false);
    expect(existsSync(join(dir, 'runs'))).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not refuse on a finished or orphaned previous state', () => {
    expect(activeRun({ status: 'succeeded', pid: process.pid, run_id: 'a' }, 1)).toBeNull();
    expect(activeRun({ status: 'running', pid: 2 ** 22 + 12345, run_id: 'b' }, 1)).toBeNull();
    expect(activeRun(null, 1)).toBeNull();
  });

  it('does not refuse when the recorded pid now belongs to an unrelated process', () => {
    // pid reuse after a reboot or crash: alive, but not a production run.
    expect(activeRun({ status: 'running', pid: process.pid, run_id: 'd' }, 1)).toBeNull();
  });

  it('does not refuse on its own pid', () => {
    expect(activeRun({ status: 'running', pid: 4242, run_id: 'c' }, 4242)).toBeNull();
  });
});

describe('buildRunArgs', () => {
  it('defaults to a full run (re-collect + sequencer) that publishes', () => {
    expect(buildRunArgs()).toEqual({ args: ['scripts/run.sh', '--full'], env: {} });
  });

  it('uses --skip-push for a full-run rehearsal', () => {
    expect(buildRunArgs({ skipPush: true })).toEqual({
      args: ['scripts/run.sh', '--skip-push'],
      env: {},
    });
  });

  it('resumes from a stage without re-running collect, still publishing', () => {
    // --recover-from drives the sequencer --from <stage>; it never touches Stage 1
    // collect, so metadata.json (the freshness anchor) keeps its mtime and the
    // already-finished upstream stages stay satisfied and get reused.
    expect(buildRunArgs({ recoverFrom: 'merge' })).toEqual({
      args: ['scripts/run.sh', '--recover-from', 'merge'],
      env: {},
    });
  });

  it('passes SKIP_PUSH via env for a recover-from rehearsal', () => {
    // run.sh --recover-from honours SKIP_PUSH from the environment (publish_unless_skip),
    // not a positional flag — so a no-push rehearsal must set it in env.
    expect(buildRunArgs({ recoverFrom: 'merge', skipPush: true })).toEqual({
      args: ['scripts/run.sh', '--recover-from', 'merge'],
      env: { SKIP_PUSH: '1' },
    });
  });
});

describe('parseArgs', () => {
  // The cron wrapper lives outside this repo and still passes the flag. An
  // unknown argument exits 2 before any state is written, so rejecting it would
  // cost the day's report.
  it('accepts --wiki-root from the cron wrapper and ignores it', () => {
    const opts = parseArgs(['run', '--state-dir', '/s', '--wiki-root', '/w', '--skip-push']);
    expect(opts).toEqual({ command: 'run', stateDir: '/s', skipPush: true });
  });

  it('parses run with --recover-from <stage>', () => {
    expect(parseArgs(['run', '--state-dir', '/s', '--recover-from', 'merge'])).toMatchObject({
      command: 'run',
      stateDir: '/s',
      recoverFrom: 'merge',
    });
  });

  it('leaves recoverFrom undefined for a plain run', () => {
    expect(parseArgs(['run', '--state-dir', '/s']).recoverFrom).toBeUndefined();
  });
});

// ops-3 (2026-09-28): two outages 30 days apart — 08-26 and 09-26 — were the
// same failure. `claude -p` stops authenticating ~30 days after each
// interactive /login, because the OAuth refresh token rotates without its
// expiry moving forward. Nothing in the run state named the deadline, so the
// only signal was four curators dying at once, three mornings in a row.
describe('authHealth', () => {
  let dir;
  const write = (oauth) => {
    dir = mkdtempSync(join(tmpdir(), 'auth-health-'));
    const f = join(dir, '.credentials.json');
    writeFileSync(f, JSON.stringify({ claudeAiOauth: oauth }));
    return f;
  };
  const cleanup = () => dir && rmSync(dir, { recursive: true, force: true });
  const now = Date.parse('2026-09-28T14:20:00.000Z');
  const days = (n) => now + n * 86_400_000;

  it('reports the refresh-token deadline and days left', () => {
    const f = write({ refreshTokenExpiresAt: days(30) });
    expect(authHealth(f, now, {})).toEqual({
      source: 'login',
      refresh_expires_at: new Date(days(30)).toISOString(),
      days_left: 30,
    });
    cleanup();
  });

  it('floors days left so a deadline later today is not reported as tomorrow', () => {
    const f = write({ refreshTokenExpiresAt: now + 3 * 3_600_000 });
    expect(authHealth(f, now, {}).days_left).toBe(0);
    cleanup();
  });

  it('reports a passed deadline as negative rather than clamping to zero', () => {
    const f = write({ refreshTokenExpiresAt: days(-2) });
    expect(authHealth(f, now, {}).days_left).toBe(-2);
    cleanup();
  });

  it('returns null when the credential file is absent or shapeless', () => {
    expect(authHealth(join(tmpdir(), 'no-such-credentials.json'), now, {})).toBeNull();
    const f = write({});
    expect(authHealth(f, now, {})).toBeNull();
    cleanup();
  });

  // The CLI prefers the token over the stored login, so the login's deadline
  // says nothing about the next run once a token is set.
  it('reports the token deadline instead of the login when a setup-token is set', () => {
    const f = write({ refreshTokenExpiresAt: days(2) });
    const env = {
      CLAUDE_CODE_OAUTH_TOKEN: 'x',
      CLAUDE_CODE_OAUTH_TOKEN_EXPIRES: '2027-09-28',
    };
    expect(authHealth(f, now, env)).toEqual({
      source: 'token',
      refresh_expires_at: '2027-09-28T00:00:00.000Z',
      days_left: 364,
    });
    expect(authHealth(f, now, { ...env, CLAUDE_CODE_OAUTH_TOKEN: '' }).source).toBe('login');
    cleanup();
  });

  it('reports a token without a readable date as unknown, not as healthy', () => {
    const f = write({ refreshTokenExpiresAt: days(30) });
    for (const date of [undefined, '', 'next year', '2027/09/28']) {
      expect(
        authHealth(f, now, {
          CLAUDE_CODE_OAUTH_TOKEN: 'x',
          CLAUDE_CODE_OAUTH_TOKEN_EXPIRES: date,
        }),
      ).toEqual({ source: 'token', refresh_expires_at: null, days_left: null });
    }
    cleanup();
  });
});

describe('auth deadline in notices', () => {
  const ok = (auth) => ({
    report_date: '2026-10-24',
    duration_ms: 19 * 60_000,
    stages: {},
    auth: auth,
  });

  it('warns in a success notice once the deadline is within a week', () => {
    const text = renderSuccess(
      ok({ refresh_expires_at: '2026-10-28T14:20:00.000Z', days_left: 4 }),
    );
    expect(text).toMatch(/claude login expires in 4 days \(2026-10-28\)/);
    expect(text).toMatch(/\/login/);
  });

  it('stays quiet while the deadline is far off', () => {
    const text = renderSuccess(
      ok({ refresh_expires_at: '2026-10-28T14:20:00.000Z', days_left: 29 }),
    );
    expect(text).not.toMatch(/login/);
  });

  it('names /login as the remedy when a stage died on expired auth', () => {
    const text = renderFailure({
      run_id: 'r1',
      report_date: '2026-09-28',
      rc: { final: 1, run: 1 },
      log_file: '/var/log/x.log',
      stages: {
        'curate.discoveries': {
          status: 'failed',
          error: 'Failed to authenticate: OAuth session expired and could not be refreshed',
        },
        merge: { status: 'blocked', error: 'required dep curate.discoveries is failed' },
      },
    });
    expect(text).toMatch(/expired claude login/);
    expect(text).toMatch(/\/login on the host/);
    expect(text).toMatch(/--recover-from curate\.discoveries/);
  });

  it('adds no login remedy to an unrelated failure', () => {
    const text = renderFailure({
      run_id: 'r1',
      report_date: '2026-09-28',
      rc: { final: 1, run: 1 },
      log_file: '/var/log/x.log',
      stages: { synthesize: { status: 'failed', error: 'API error 529 overloaded' } },
    });
    expect(text).not.toMatch(/login/);
  });
});

// 2026-11-21 → 11-28: eight failed runs in a row on an expired login. Each day
// produced one notice headed `FAILED`, at ~07:46, structurally identical to the
// day before's, and then 23 hours of silence.
describe('expired login — the failure notice', () => {
  const AUTH_ERROR = 'Failed to authenticate: OAuth session expired and could not be refreshed';
  const BARE_HEADLINE =
    '[ai-daily-report production] ACTION REQUIRED: claude login expired — run /login on the host';
  const authFailed = (extra = {}) => ({
    status: 'failed',
    run_id: '20261124230000',
    report_date: '2026-11-25',
    started_at: '2026-11-24T23:00:00.000Z', // 2026-11-25 07:00 Asia/Taipei
    rc: { final: 1, run: 1 },
    log_file: '/var/log/x.log',
    state_dir: '/srv/state/cron-production',
    wiki_root: '/srv/wiki',
    stages: {
      'curate.discoveries': { status: 'failed', error: AUTH_ERROR },
      'curate.pulse': { status: 'failed', error: AUTH_ERROR },
      synthesize: { status: 'blocked', error: 'required dep curate.discoveries is failed' },
    },
    ...extra,
  });
  const plainFailed = () =>
    authFailed({ stages: { synthesize: { status: 'failed', error: 'API error 529' } } });
  const headline = (text) => text.split('\n')[0];
  const at = (taipeiTime) => Date.parse(`2026-11-25T${taipeiTime}:00+08:00`);

  it('leads with the action instead of FAILED', () => {
    expect(headline(renderFailure(authFailed()))).toBe(BARE_HEADLINE);
  });

  it('counts the run of days already lost, up to yesterday', () => {
    const text = renderFailure(
      authFailed({
        publish: {
          // 11-15 is an older, unrelated hole: not part of the streak.
          missing_days: ['2026-11-15', '2026-11-21', '2026-11-22', '2026-11-23', '2026-11-24'],
        },
      }),
    );
    expect(headline(text)).toBe(`${BARE_HEADLINE} (day 5, 4 reports lost)`);
  });

  it('claims no count when the gap scan is unknown or yesterday has a report', () => {
    expect(headline(renderFailure(authFailed({ publish: { missing_days: null } })))).toBe(
      BARE_HEADLINE,
    );
    expect(headline(renderFailure(authFailed({ publish: { missing_days: ['2026-11-15'] } })))).toBe(
      BARE_HEADLINE,
    );
  });

  it('prints a remedy command that can be pasted, with the real state dir', () => {
    const text = renderFailure(authFailed());
    expect(text).toContain('--state-dir /srv/state/cron-production');
    expect(text).not.toMatch(/<state-dir>|--wiki-root/);
  });

  // The error is what `claude -p` printed for a rejected token on 2026-12-20.
  it('names setup-token, not /login, when the rejected credential was a token', () => {
    const text = renderFailure(
      authFailed({
        auth: { source: 'token', refresh_expires_at: '2026-11-25T00:00:00.000Z', days_left: 0 },
        stages: {
          'curate.discoveries': {
            status: 'failed',
            error: 'Failed to authenticate. API Error: 401 OAuth access token is invalid.',
          },
        },
      }),
    );
    expect(headline(text)).toMatch(
      /ACTION REQUIRED: claude token expired — run `claude setup-token` and update CLAUDE_CODE_OAUTH_TOKEN /,
    );
    expect(text).toContain('node --env-file=.env src/ops/production-run.js run');
    expect(text).not.toMatch(/login/);
  });

  it('keeps an ordinary failure headed FAILED', () => {
    expect(headline(renderFailure(plainFailed()))).toBe('[ai-daily-report production] FAILED');
  });

  it('repeats every 4 hours through the day while the same day can still be recovered', () => {
    const first = decideNotice(authFailed(), { nowMs: at('07:15'), delivered: {} });
    expect(first.marker).toBe('failed-auth-2026-11-25-04');
    expect(headline(first.text)).toBe(BARE_HEADLINE);
    // Same bucket: already told.
    const told = { [first.marker]: true };
    expect(decideNotice(authFailed(), { nowMs: at('07:45'), delivered: told })).toBeNull();
    // Next bucket: say it again.
    expect(decideNotice(authFailed(), { nowMs: at('08:00'), delivered: told }).marker).toBe(
      'failed-auth-2026-11-25-08',
    );
    expect(decideNotice(authFailed(), { nowMs: at('20:15'), delivered: told }).marker).toBe(
      'failed-auth-2026-11-25-20',
    );
  });

  it('falls back to a single notice once the report day is over', () => {
    const nextDay = Date.parse('2026-11-26T00:15:00+08:00');
    expect(decideNotice(authFailed(), { nowMs: nextDay, delivered: {} }).marker).toBe('failed');
    expect(decideNotice(authFailed(), { nowMs: nextDay, delivered: { failed: true } })).toBeNull();
  });

  it('leaves an ordinary failure at one notice a day', () => {
    expect(decideNotice(plainFailed(), { nowMs: at('07:45'), delivered: {} }).marker).toBe(
      'failed',
    );
    expect(
      decideNotice(plainFailed(), { nowMs: at('12:00'), delivered: { failed: true } }),
    ).toBeNull();
  });

  it('cmdMonitor records the bucket marker, so a tick inside the bucket stays quiet', async () => {
    const d = mkdtempSync(join(tmpdir(), 'monitor-'));
    // Started now, so the run is neither stale nor on a past report day.
    const tz = process.env.REPORT_TIMEZONE ?? 'Asia/Taipei';
    const latest = authFailed({
      started_at: new Date().toISOString(),
      report_date: new Date().toLocaleDateString('sv-SE', { timeZone: tz }),
    });
    writeFileSync(join(d, 'latest.json'), JSON.stringify(latest));
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await cmdMonitor({ stateDir: d, probe: async () => true });
      await cmdMonitor({ stateDir: d, probe: async () => true });
      // One notice per marker: two ticks print once, unless they happened to
      // straddle a 4-hour boundary.
      const markers = readdirSync(join(d, 'notices'));
      expect(markers.length).toBeGreaterThan(0);
      expect(markers.every((m) => m.startsWith('20261124230000-failed-auth-'))).toBe(true);
      expect(out.mock.calls).toHaveLength(markers.length);
    } finally {
      out.mockRestore();
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('failedRunMissingDays — the gap scan a failed run gets too', () => {
  const listing = (dates) => dates.map((d) => `data/reports/${d}.json`).join('\n');

  it('reports the days with no report, never today itself', () => {
    const present = [];
    for (let d = 11; d <= 22; d++) present.push(`2026-11-${d}`);
    const missing = failedRunMissingDays({
      today: '2026-11-25',
      listFn: () => listing(present),
    });
    // Today has no report either, but the same-day recovery can still make one.
    expect(missing).toEqual(['2026-11-23', '2026-11-24']);
  });

  it('returns null, not a full window, when the listing could not be produced', () => {
    expect(failedRunMissingDays({ today: '2026-11-25', listFn: () => null })).toBeNull();
  });

  it('never throws: a git or network error must not mask the original failure', () => {
    const listFn = () => {
      throw new Error('getaddrinfo EAI_AGAIN github.com');
    };
    expect(failedRunMissingDays({ today: '2026-11-25', listFn })).toBeNull();
  });
});

// Run states for 2026-11-13 → 11-20 recorded days_left 7 → 0, and each day the
// warning was one line near the bottom of a message headed "completed
// successfully".
describe('expiring login — a notice of its own', () => {
  const succeeded = (days_left, extra = {}) => ({
    status: 'succeeded',
    run_id: '20261119230000',
    report_date: '2026-11-20',
    started_at: '2026-11-19T23:00:00.000Z',
    duration_ms: 19 * 60_000,
    stages: {},
    auth: { refresh_expires_at: '2026-11-21T06:00:00.000Z', days_left },
    ...extra,
  });
  const nowMs = Date.parse('2026-11-20T07:45:00+08:00');

  it('follows the success notice with a standalone warning headed by the action', () => {
    expect(decideNotice(succeeded(1), { nowMs, delivered: {} }).marker).toBe('success');
    const n = decideNotice(succeeded(1), { nowMs, delivered: { success: true } });
    expect(n.marker).toBe('auth-2026-11-20');
    expect(n.text.split('\n')[0]).toMatch(
      /^\[ai-daily-report production\] ACTION REQUIRED: claude login expires in 1 days \(2026-11-21\) — run \/login on the host/,
    );
  });

  it('says it once per day', () => {
    const delivered = { success: true, 'auth-2026-11-20': true };
    expect(decideNotice(succeeded(1), { nowMs, delivered })).toBeNull();
  });

  it('starts at 7 days left and stays quiet before that', () => {
    const delivered = { success: true };
    expect(decideNotice(succeeded(7), { nowMs, delivered }).marker).toBe('auth-2026-11-20');
    expect(decideNotice(succeeded(8), { nowMs, delivered })).toBeNull();
    expect(decideNotice(succeeded(8, { auth: null }), { nowMs, delivered })).toBeNull();
  });

  it('names setup-token, not /login, when the run used a token', () => {
    const delivered = { success: true };
    const auth = { source: 'token', refresh_expires_at: '2026-11-21T00:00:00.000Z', days_left: 1 };
    const { text } = decideNotice(succeeded(1, { auth }), { nowMs, delivered });
    expect(text).toMatch(
      /claude token expires in 1 days \(2026-11-21\) — run `claude setup-token`/,
    );
    expect(text).not.toMatch(/login/);
    const far = succeeded(1, { auth: { ...auth, days_left: 300 } });
    expect(decideNotice(far, { nowMs, delivered })).toBeNull();
  });

  it('asks for the date when a token has none', () => {
    const auth = { source: 'token', refresh_expires_at: null, days_left: null };
    const n = decideNotice(succeeded(1, { auth }), { nowMs, delivered: { success: true } });
    expect(n.text).toMatch(/ACTION REQUIRED: CLAUDE_CODE_OAUTH_TOKEN_EXPIRES in \.env is missing/);
  });

  it('keeps the line inside the success notice as well', () => {
    expect(renderSuccess(succeeded(1))).toMatch(/claude login expires in 1 days \(2026-11-21\)/);
  });

  it('cmdMonitor delivers it on the tick after the success notice, then goes quiet', async () => {
    const d = mkdtempSync(join(tmpdir(), 'monitor-'));
    const latest = succeeded(1, { started_at: new Date().toISOString() });
    writeFileSync(join(d, 'latest.json'), JSON.stringify(latest));
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      for (let tick = 0; tick < 3; tick++) {
        await cmdMonitor({ stateDir: d, probe: async () => true });
      }
      expect(readdirSync(join(d, 'notices')).sort()).toEqual([
        '20261119230000-auth-2026-11-20',
        '20261119230000-success',
      ]);
      expect(out.mock.calls.map((c) => String(c[0]).split('\n')[0])).toEqual([
        '[ai-daily-report production] completed successfully',
        expect.stringMatching(/ACTION REQUIRED: claude login expires in 1 days/),
      ]);
    } finally {
      out.mockRestore();
      rmSync(d, { recursive: true, force: true });
    }
  });
});
