// Shell-level integration tests for scripts/merge-report.sh. The real script
// runs in a tmp sandbox that symlinks src/ and themes/ back to the repo, so the
// merge is real while data/reports/ and the seen-repos ledger stay throwaway.
// `dirname "$0"` does not resolve symlinks, so the script's own `cd ..` lands
// in the sandbox and every cwd-relative path it writes follows.
//
// Pins the 2026-08-08 outage: an apostrophe in a log string closed the shell
// quote wrapping the `node -e '...'` body, so Stage 4 died on a bash syntax
// error after collect/curate/synthesize had already spent a full run. The
// branch that carried the apostrophe (seen-repos ledger unreadable) had never
// executed in production, and merge-report.sh was the one pipeline script with
// no test that runs it — curate.sh, check-faithfulness.sh, archive-month.sh and
// hydrate-archive.sh all had one.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const DATE = '2026-01-15';

// Minimal inputs that compose into a valid report — same shape as merge.test.js's
// fixtures. The discoveries pick is what gives appendSeen something to record.
const EDITORIAL = {
  schema_version: '2.1-editorial',
  date: DATE,
  theme: 'ai-builder',
  lead: { html: '<p>lead</p>' },
  signals: {
    focus: [
      {
        id: 'sig.focus.0',
        title: 's',
        body: 'b',
        audience: 'general',
        source_links: ['discoveries.rising.0:foo/bar'],
      },
    ],
    predictions: [],
  },
};

const CURATED = {
  discoveries: {
    rising: [
      { id: 'discoveries.rising.0:foo/bar', name: 'foo/bar', relevance: 'd', audience: 'general' },
    ],
    dev_watch: [],
  },
  pulse: {
    hn: [{ id: 'pulse.hn.0:hn-1', title: 't', audience: 'general', url: 'https://a.dev/post/' }],
  },
  market: { ma: [] },
  tech: {
    vendor: [],
    benchmarks: [
      {
        id: 'tech.benchmarks.0:gaia-x',
        title: 'b',
        audience: 'general',
        url: 'https://b.dev/board',
      },
    ],
  },
};

let sb;

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-sh-'));
  fs.mkdirSync(path.join(root, 'scripts'));
  // Resolved relative to cwd by the script and by merge.js's theme loader.
  for (const dir of ['src', 'themes']) {
    fs.symlinkSync(path.join(REPO_ROOT, dir), path.join(root, dir));
  }
  fs.symlinkSync(
    path.join(REPO_ROOT, 'scripts', 'merge-report.sh'),
    path.join(root, 'scripts', 'merge-report.sh'),
  );
  const staging = path.join(root, 'data', 'staging');
  fs.mkdirSync(path.join(staging, 'curated'), { recursive: true });
  fs.writeFileSync(path.join(staging, 'editorial.json'), JSON.stringify(EDITORIAL));
  for (const [sec, body] of Object.entries(CURATED)) {
    fs.writeFileSync(path.join(staging, 'curated', `${sec}.json`), JSON.stringify(body));
  }
  return {
    root,
    staging,
    ledger: path.join(root, 'data', 'seen-repos.json'),
    itemsLedger: path.join(root, 'data', 'seen-items.json'),
    predictions: path.join(root, 'data', 'predictions.json'),
    predictionsNext: path.join(staging, 'predictions.next.json'),
  };
}

function runMerge(env = {}) {
  return spawnSync('bash', [path.join(sb.root, 'scripts', 'merge-report.sh'), DATE], {
    cwd: sb.root,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function readReport() {
  return JSON.parse(fs.readFileSync(path.join(sb.root, 'data', 'reports', `${DATE}.json`), 'utf8'));
}

const cause = () =>
  fs.readFileSync(path.join(sb.staging, 'curated', '.logs', 'merge.err.txt'), 'utf8');

beforeEach(() => {
  sb = makeSandbox();
});
afterEach(() => {
  fs.rmSync(sb.root, { recursive: true, force: true });
});

describe('merge-report.sh', () => {
  it('composes a valid report and records the day picks in the ledger', () => {
    fs.writeFileSync(sb.ledger, '[]');
    const r = runMerge();
    expect(r.stderr).not.toMatch(/syntax error/);
    expect(r.status).toBe(0);

    const report = readReport();
    expect(report.schema_version).toBe(2.1);
    expect(report.date).toBe(DATE);
    expect(report.discoveries.rising).toHaveLength(1);

    expect(r.stdout).toMatch(/seen-repos \+1/);
    expect(JSON.parse(fs.readFileSync(sb.ledger, 'utf8'))).toEqual([
      { repo: 'foo/bar', first_shown: DATE, stars_at_show: 0 },
    ]);
  });

  it('says so when the editorial carries another date, and uses the run date', () => {
    const file = path.join(sb.root, 'data', 'staging', 'editorial.json');
    fs.writeFileSync(file, JSON.stringify({ ...EDITORIAL, date: '2026-01-14' }));
    const r = runMerge();
    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/editorial is dated 2026-01-14, report is for 2026-01-15/);
    expect(readReport().date).toBe(DATE);
  });

  // The branch that carried the apostrophe. #169 made appendSeen refuse to write
  // when the prior ledger cannot be read (an unreadable local file with no
  // readable data branch, e.g. a fresh host), and the report must still be
  // written — losing a day of dedup entries is the cheap side, losing the report
  // is not. The sandbox is not a git repo, so the data-branch read fails too.
  it('still writes the report when the seen-repos ledger is unreadable', () => {
    fs.writeFileSync(sb.ledger, 'not json');
    const r = runMerge();
    expect(r.stderr).not.toMatch(/syntax error/);
    expect(r.status).toBe(0);

    expect(readReport().discoveries.rising).toHaveLength(1);
    expect(r.stderr).toMatch(/seen-repos ledger NOT updated/);
    // Refused rather than reset: the unreadable file is left exactly as found.
    expect(fs.readFileSync(sb.ledger, 'utf8')).toBe('not json');
  });

  // rpt-1: the url ledger for pulse / market / tech. Its sandbox states mirror
  // the seen-repos ones — the sandbox is not a git repo, so with no local file
  // the data branch is unknowable and the write must be refused.
  it('records the shown urls (benchmarks exempt) and is idempotent on re-merge', () => {
    fs.writeFileSync(sb.ledger, '[]');
    fs.writeFileSync(sb.itemsLedger, '{"https://old.dev/x":"2026-01-10"}');
    const r = runMerge();
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/seen-items \+1 \(total 2\)/);
    const after = fs.readFileSync(sb.itemsLedger, 'utf8');
    expect(JSON.parse(after)).toEqual({
      'https://a.dev/post': DATE,
      'https://old.dev/x': '2026-01-10',
    });

    const again = runMerge();
    expect(again.status).toBe(0);
    expect(again.stdout).toMatch(/seen-items \+0 \(total 2\)/);
    expect(fs.readFileSync(sb.itemsLedger, 'utf8')).toBe(after);
  });

  it('still writes the report when the seen-items ledger state is unknowable', () => {
    fs.writeFileSync(sb.ledger, '[]');
    const r = runMerge();
    expect(r.stderr).not.toMatch(/syntax error/);
    expect(r.status).toBe(0);
    expect(readReport().pulse.hn).toHaveLength(1);
    expect(r.stderr).toMatch(/seen-items ledger NOT updated/);
    expect(fs.existsSync(sb.itemsLedger)).toBe(false);
  });

  // The prediction ledger: verdicts on due predictions are applied, an invented
  // id is dropped (not fatal), today's predictions are appended — all staged
  // under staging/ while the published ledger stays byte-identical, so a
  // rehearsal cannot advance it. run.sh promotes the staged file at publish.
  it('stages the prediction ledger and writes resolved items + scoreboard into the report', () => {
    fs.writeFileSync(sb.ledger, '[]');
    const entry = (id, resolution_date) => ({
      id: `2025-12-01:${id}`,
      issued: '2025-12-01',
      source_report: '2025-12-01',
      text: `text ${id}`,
      resolution_date,
      status: 'pending',
      resolved_on: null,
      note: null,
      unclear_on: [],
    });
    const published = JSON.stringify({
      updated: '2026-01-14',
      predictions: [entry('pred-due', '2026-01-10'), entry('pred-later', '2026-06-01')],
    });
    fs.writeFileSync(sb.predictions, published);
    const editorial = structuredClone(EDITORIAL);
    editorial.signals.predictions = [
      { id: 'pred-new', text: 'new one', resolution_date: '2026-04-01', status: 'pending' },
    ];
    editorial.signals.prediction_updates = [
      { id: '2025-12-01:pred-due', status: 'miss', note: '到期日前沒有發布。' },
      { id: 'pred-invented', status: 'hit', note: 'x' },
    ];
    fs.writeFileSync(path.join(sb.staging, 'editorial.json'), JSON.stringify(editorial));

    const r = runMerge();
    expect(r.stderr).not.toMatch(/syntax error/);
    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/dropped prediction_update for an id not due today: pred-invented/);
    expect(r.stdout).toMatch(
      /predictions \(local\) \+1 new, 1 resolved, 0 expired unjudged \(total 3: hit 0 \/ miss 1 \/ unclear 0 \/ expired 0 \/ pending 2\)/,
    );

    const { signals } = readReport();
    expect(signals.prediction_updates).toHaveLength(1);
    expect(signals.prediction_updates[0]).toMatchObject({
      id: '2025-12-01:pred-due',
      text: 'text pred-due',
      status: 'miss',
      note: '到期日前沒有發布。',
      resolved_on: DATE,
    });
    expect(signals.prediction_scoreboard).toEqual({
      hit: 0,
      miss: 1,
      unclear: 0,
      expired: 0,
      pending: 2,
    });

    expect(fs.readFileSync(sb.predictions, 'utf8')).toBe(published);
    const staged = fs.readFileSync(sb.predictionsNext, 'utf8');
    expect(JSON.parse(staged).predictions.map((e) => [e.id, e.status])).toEqual([
      ['2025-12-01:pred-due', 'miss'],
      ['2025-12-01:pred-later', 'pending'],
      [`${DATE}:pred-new`, 'pending'],
    ]);

    const report = fs.readFileSync(path.join(sb.root, 'data', 'reports', `${DATE}.json`), 'utf8');
    expect(runMerge().status).toBe(0);
    expect(fs.readFileSync(sb.predictionsNext, 'utf8')).toBe(staged);
    const strip = (s) => s.replace(/"generated_at": "[^"]+"/, '');
    expect(
      strip(fs.readFileSync(path.join(sb.root, 'data', 'reports', `${DATE}.json`), 'utf8')),
    ).toBe(strip(report));
  });

  // The sandbox is not a git repo: with no local ledger the data branch is
  // unknowable, so nothing is staged and the report carries no prediction score.
  it('still writes the report when the prediction ledger state is unknowable', () => {
    fs.writeFileSync(sb.ledger, '[]');
    const r = runMerge();
    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/prediction ledger NOT updated/);
    expect(readReport().signals).not.toHaveProperty('prediction_scoreboard');
    expect(fs.existsSync(sb.predictionsNext)).toBe(false);
  });

  it('exits 1 when the editorial input is missing', () => {
    fs.rmSync(path.join(sb.staging, 'editorial.json'));
    const r = runMerge();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/editorial input missing/);
    expect(cause()).toMatch(/editorial input missing/);
  });

  // The notice said only `exit 4` (ops-17).
  it('leaves the reason for a rejected report where the notice reads it', () => {
    const { html, ...lead } = EDITORIAL.lead;
    fs.writeFileSync(
      path.join(sb.staging, 'editorial.json'),
      JSON.stringify({ ...EDITORIAL, lead }),
    );
    const r = runMerge();
    expect(r.status).not.toBe(0);
    expect(cause()).toMatch(/lead\.html/);
  });

  // The script's own contract (see its header): shell-derived values cross into
  // the JS body via process.env, never interpolated into the program text, so a
  // quote in one of them cannot break out of a JS string literal. The failure is
  // expected here — the theme does not exist — but it must be a clean failure,
  // not a bash parse error.
  it('survives a quote in a shell-derived value', () => {
    fs.writeFileSync(sb.ledger, '[]');
    const r = runMerge({ ACTIVE_THEME: "ai'builder" });
    expect(r.stderr).not.toMatch(/syntax error|unexpected token/);
    expect(r.status).not.toBe(0);
  });
});
