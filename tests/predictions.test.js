// Unit tests for src/lib/predictions.js — the prediction ledger: seeding,
// due selection, applying a day's verdicts, the provenance guard, and the
// stage → promote → rollback publish cycle. Paths and the branch reader are
// injected, so nothing here touches data/ or invokes git.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyDay,
  entriesFromSignals,
  loadPredictions,
  MAX_DUE_PER_DAY,
  MAX_NEW_PREDICTIONS,
  PredictionLedgerSchema,
  promotePredictions,
  rewindDay,
  rollbackPredictions,
  SEED_STALE_DAYS,
  SEED_STALE_NOTE,
  selectDue,
  stagePredictionDay,
  UNCLEAR_LIMIT,
} from '../src/lib/predictions.js';

const ABSENT = () => ({ status: 'absent' });
const pred = (id, resolution_date, extra = {}) => ({
  id,
  text: `text of ${id}`,
  resolution_date,
  status: 'pending',
  ...extra,
});
const entry = (issued, id, resolution_date, extra = {}) => ({
  ...entriesFromSignals({ predictions: [pred(id, resolution_date)] }, issued)[0],
  ...extra,
});

let dir;
let opts;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'predictions-'));
  fs.mkdirSync(path.join(dir, 'reports'));
  opts = {
    ledgerPath: path.join(dir, 'predictions.json'),
    reportsDir: path.join(dir, 'reports'),
    stagingDir: path.join(dir, 'staging'),
    branchRead: ABSENT,
  };
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const writeReport = (date, predictions) =>
  fs.writeFileSync(
    path.join(dir, 'reports', `${date}.json`),
    JSON.stringify({ date, signals: { focus: [], predictions } }),
  );
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const nextFile = () => path.join(dir, 'staging', 'predictions.next.json');

describe('entriesFromSignals', () => {
  it('derives a date-scoped id so the same slug on two days stays two entries', () => {
    const a = entriesFromSignals({ predictions: [pred('pred-x', '2026-03-01')] }, '2026-01-10');
    const b = entriesFromSignals({ predictions: [pred('pred-x', '2026-04-01')] }, '2026-01-11');
    expect(a[0]).toMatchObject({
      id: '2026-01-10:pred-x',
      issued: '2026-01-10',
      source_report: '2026-01-10',
      status: 'pending',
      resolved_on: null,
      note: null,
    });
    expect(b[0].id).toBe('2026-01-11:pred-x');
  });

  it('keeps rationale, skips id-less entries and a repeated id', () => {
    const out = entriesFromSignals(
      {
        predictions: [
          pred('a', '2026-03-01', { rationale: 'why' }),
          pred('a', '2026-05-01'),
          { text: 'no id', resolution_date: '2026-03-01' },
        ],
      },
      '2026-01-10',
    );
    expect(out).toHaveLength(1);
    expect(out[0].rationale).toBe('why');
    expect(out[0].resolution_date).toBe('2026-03-01');
  });
});

describe('selectDue', () => {
  it('offers only pending predictions whose date has arrived, oldest first, capped', () => {
    const entries = [
      entry('2026-01-01', 'late', '2026-02-20'),
      entry('2026-01-01', 'future', '2026-09-01'),
      entry('2026-01-01', 'done', '2026-02-01', { status: 'hit', resolved_on: '2026-02-02' }),
      entry('2026-01-01', 'today', '2026-03-01'),
      entry('2026-01-02', 'early', '2026-02-10'),
      entry('2026-01-01', 'not-a-date', 'Q3 2026'),
    ];
    expect(selectDue(entries, '2026-03-01').map((e) => e.id)).toEqual([
      '2026-01-02:early',
      '2026-01-01:late',
      '2026-01-01:today',
    ]);
    expect(selectDue(entries, '2026-03-01', 2)).toHaveLength(2);
  });

  it('caps at MAX_DUE_PER_DAY by default', () => {
    const entries = Array.from({ length: 12 }, (_, i) =>
      entry('2026-01-01', `p${i}`, '2026-02-01'),
    );
    expect(MAX_DUE_PER_DAY).toBe(8);
    expect(selectDue(entries, '2026-03-01')).toHaveLength(8);
  });

  it('sends a prediction answered unclear to the back of the backlog', () => {
    const entries = [
      entry('2026-01-01', 'asked', '2026-02-01', { unclear_on: ['2026-03-01'] }),
      entry('2026-01-01', 'waiting', '2026-02-15'),
    ];
    expect(selectDue(entries, '2026-03-02').map((e) => e.id)).toEqual([
      '2026-01-01:waiting',
      '2026-01-01:asked',
    ]);
  });
});

describe('applyDay', () => {
  const base = () => [
    entry('2026-01-01', 'a', '2026-02-01'),
    entry('2026-01-01', 'b', '2026-02-02'),
    entry('2026-01-01', 'far', '2026-12-31'),
  ];
  const signals = (updates, predictions = []) => ({ predictions, prediction_updates: updates });

  it('applies a valid verdict and appends the new predictions', () => {
    const before = base();
    const day = applyDay(
      before,
      signals(
        [{ id: '2026-01-01:a', status: 'hit', note: 'it shipped' }],
        [pred('new', '2026-06-01')],
      ),
      '2026-03-01',
    );
    const a = day.entries.find((e) => e.id === '2026-01-01:a');
    expect(a).toMatchObject({ status: 'hit', resolved_on: '2026-03-01', note: 'it shipped' });
    expect(day.resolved.map((e) => e.id)).toEqual(['2026-01-01:a']);
    expect(day.entries.at(-1).id).toBe('2026-03-01:new');
    expect(day.scoreboard).toEqual({ hit: 1, miss: 0, unclear: 0, pending: 3 });
    expect(day.dropped).toEqual([]);
    expect(before[0].status).toBe('pending'); // input not mutated
  });

  it('drops an unknown id, a not-yet-due id and a second verdict on the same id', () => {
    const day = applyDay(
      base(),
      signals([
        { id: 'pred-invented', status: 'hit', note: 'n' },
        { id: '2026-01-01:far', status: 'miss', note: 'n' },
        { id: '2026-01-01:b', status: 'miss', note: 'first' },
        { id: '2026-01-01:b', status: 'hit', note: 'second' },
      ]),
      '2026-03-01',
    );
    expect(day.dropped).toEqual(['pred-invented', '2026-01-01:far', '2026-01-01:b']);
    expect(day.entries.find((e) => e.id === '2026-01-01:b')).toMatchObject({
      status: 'miss',
      note: 'first',
    });
    expect(day.entries.find((e) => e.id === '2026-01-01:far').status).toBe('pending');
  });

  it('keeps an unclear prediction open, then closes it on the third unclear day', () => {
    expect(UNCLEAR_LIMIT).toBe(3);
    const unclear = signals([{ id: '2026-01-01:a', status: 'unclear', note: 'no data yet' }]);
    let entries = base();
    for (const date of ['2026-03-01', '2026-03-02']) {
      const day = applyDay(entries, unclear, date);
      expect(day.resolved).toEqual([]);
      entries = day.entries;
    }
    const a = entries.find((e) => e.id === '2026-01-01:a');
    expect(a).toMatchObject({ status: 'pending', resolved_on: null, note: null });
    expect(a.unclear_on).toEqual(['2026-03-01', '2026-03-02']);

    const last = applyDay(entries, unclear, '2026-03-03');
    expect(last.resolved).toHaveLength(1);
    expect(last.resolved[0]).toMatchObject({
      status: 'unclear',
      resolved_on: '2026-03-03',
      note: 'no data yet',
    });
    expect(last.scoreboard.unclear).toBe(1);
  });

  it('counts unclear answers per day, not per merge', () => {
    const unclear = signals([{ id: '2026-01-01:a', status: 'unclear', note: 'n' }]);
    let entries = base();
    for (let i = 0; i < 4; i++) entries = applyDay(entries, unclear, '2026-03-01').entries;
    expect(entries.find((e) => e.id === '2026-01-01:a').unclear_on).toEqual(['2026-03-01']);
  });

  it('is idempotent on a same-day re-merge and follows a changed editorial', () => {
    const s1 = signals(
      [{ id: '2026-01-01:a', status: 'hit', note: 'n' }],
      [pred('new', '2026-06-01')],
    );
    const once = applyDay(base(), s1, '2026-03-01');
    const twice = applyDay(once.entries, s1, '2026-03-01');
    expect(twice.entries).toEqual(once.entries);
    expect(twice.resolved).toEqual(once.resolved);

    // Re-synthesized the same day: the first editorial's effects are gone.
    const s2 = signals([{ id: '2026-01-01:b', status: 'miss', note: 'm' }], [pred('other', 'x')]);
    const redo = applyDay(once.entries, s2, '2026-03-01');
    expect(redo.entries).toEqual(applyDay(base(), s2, '2026-03-01').entries);
  });

  it('keeps at most MAX_NEW_PREDICTIONS new predictions', () => {
    const many = Array.from({ length: 6 }, (_, i) => pred(`n${i}`, '2026-06-01'));
    const day = applyDay([], signals([], many), '2026-03-01');
    expect(MAX_NEW_PREDICTIONS).toBe(3);
    expect(day.entries.map((e) => e.id)).toEqual([
      '2026-03-01:n0',
      '2026-03-01:n1',
      '2026-03-01:n2',
    ]);
  });
});

describe('rewindDay', () => {
  it('leaves other days alone', () => {
    const entries = [
      entry('2026-01-01', 'a', '2026-02-01', {
        status: 'hit',
        resolved_on: '2026-02-05',
        note: 'n',
      }),
      entry('2026-03-01', 'today', '2026-06-01'),
    ];
    expect(rewindDay(entries, '2026-03-01')).toEqual([entries[0]]);
  });
});

describe('loadPredictions', () => {
  it('seeds a cold start from the reports dated before the run', () => {
    writeReport('2026-01-10', [pred('a', '2026-02-01'), pred('b', '2026-03-01')]);
    writeReport('2026-01-11', [pred('a', '2026-04-01')]);
    writeReport('2026-01-12', [pred('today', '2026-04-01')]);
    fs.writeFileSync(path.join(dir, 'reports', '2026-01-09.json'), '{broken');
    const { ledger, provenance } = loadPredictions('2026-01-12', opts);
    expect(provenance).toBe('seeded');
    expect(ledger.updated).toBe('2026-01-11');
    expect(ledger.predictions.map((e) => e.id)).toEqual([
      '2026-01-10:a',
      '2026-01-10:b',
      '2026-01-11:a',
    ]);
    expect(() => PredictionLedgerSchema.parse(ledger)).not.toThrow();
  });

  // A prediction can only be judged from material near its resolution date.
  // One that fell due long before the ledger existed is closed at the seed
  // instead of being queued for three unclear rounds.
  it('closes predictions that fell due more than SEED_STALE_DAYS before the seed', () => {
    expect(SEED_STALE_DAYS).toBe(14);
    writeReport('2026-01-10', [
      pred('long-gone', '2026-02-01'),
      pred('day-15', '2026-02-14'), // 15 days before 2026-03-01
      pred('day-14', '2026-02-15'), // exactly 14 days: still judged
      pred('recent', '2026-02-27'),
      pred('future', '2026-06-01'),
      pred('undated', 'Q3 2026'),
    ]);
    const { ledger } = loadPredictions('2026-03-01', opts);
    const byId = Object.fromEntries(ledger.predictions.map((e) => [e.id.slice(11), e]));
    for (const id of ['long-gone', 'day-15']) {
      expect(byId[id]).toMatchObject({
        status: 'unclear',
        resolved_on: '2026-03-01',
        note: SEED_STALE_NOTE,
      });
    }
    for (const id of ['day-14', 'recent', 'future', 'undated']) {
      expect(byId[id]).toMatchObject({ status: 'pending', resolved_on: null, note: null });
    }
    expect(selectDue(ledger.predictions, '2026-03-01').map((e) => e.id)).toEqual([
      '2026-01-10:day-14',
      '2026-01-10:recent',
    ]);
  });

  it('prefers the local file, then the data branch', () => {
    const ledger = { updated: '2026-01-10', predictions: [entry('2026-01-10', 'a', '2026-02-01')] };
    const branchRead = () => ({ status: 'ok', raw: JSON.stringify(ledger) });
    expect(loadPredictions('2026-01-12', { ...opts, branchRead }).provenance).toBe('branch');
    fs.writeFileSync(opts.ledgerPath, JSON.stringify({ updated: null, predictions: [] }));
    const local = loadPredictions('2026-01-12', { ...opts, branchRead });
    expect(local.provenance).toBe('local');
    expect(local.ledger.predictions).toEqual([]);
  });

  it('is unavailable — never empty — when prior state cannot be read', () => {
    writeReport('2026-01-10', [pred('a', '2026-02-01')]);
    const failing = { ...opts, branchRead: () => ({ status: 'error', detail: 'no ref' }) };
    expect(loadPredictions('2026-01-12', failing).provenance).toBe('unavailable');
    const corrupt = { ...opts, branchRead: () => ({ status: 'ok', raw: 'not json' }) };
    expect(loadPredictions('2026-01-12', corrupt).provenance).toBe('unavailable');
    // A corrupt local file with no branch copy is not a cold start either.
    fs.writeFileSync(opts.ledgerPath, 'not json');
    expect(loadPredictions('2026-01-12', opts).provenance).toBe('unavailable');
  });
});

describe('stage → promote → rollback', () => {
  const signals = {
    predictions: [pred('new', '2026-06-01')],
    prediction_updates: [{ id: '2026-01-10:a', status: 'miss', note: 'did not happen' }],
  };

  it('stages the next ledger without touching the published one', () => {
    writeReport('2026-01-10', [pred('a', '2026-02-27')]);
    const day = stagePredictionDay(signals, '2026-03-01', opts);
    expect(day).toMatchObject({ added: 1, total: 2, provenance: 'seeded', dropped: [] });
    expect(day.resolved).toHaveLength(1);
    expect(fs.existsSync(opts.ledgerPath)).toBe(false);
    const staged = readJson(nextFile());
    expect(staged.updated).toBe('2026-03-01');
    expect(staged.predictions.map((e) => [e.id, e.status])).toEqual([
      ['2026-01-10:a', 'miss'],
      ['2026-03-01:new', 'pending'],
    ]);
  });

  it('counts seed-closed predictions in the score only, and keeps them closed on re-merge', () => {
    writeReport('2026-01-10', [pred('a', '2026-02-27'), pred('stale', '2026-01-20')]);
    const day = stagePredictionDay(signals, '2026-03-01', opts);
    // Only the verdict of the day is "resolved in this report".
    expect(day.resolved.map((e) => e.id)).toEqual(['2026-01-10:a']);
    expect(day.scoreboard).toEqual({ hit: 0, miss: 1, unclear: 1, pending: 1 });
    expect(day.dropped).toEqual([]);

    // Published, then merged again the same day from the local ledger: the
    // seed closure shares the day's resolved_on but is not the day's doing.
    promotePredictions('2026-03-01', opts);
    const again = stagePredictionDay(signals, '2026-03-01', opts);
    expect(again.provenance).toBe('local');
    expect(again.scoreboard).toEqual(day.scoreboard);
    expect(again.resolved.map((e) => e.id)).toEqual(['2026-01-10:a']);
    expect(fs.readFileSync(nextFile(), 'utf8')).toBe(fs.readFileSync(opts.ledgerPath, 'utf8'));
  });

  it('never bulk-closes once a ledger exists, however overdue an entry is', () => {
    const old = entry('2025-06-01', 'ancient', '2025-07-01');
    fs.writeFileSync(
      opts.ledgerPath,
      JSON.stringify({ updated: '2026-02-28', predictions: [old] }),
    );
    const day = stagePredictionDay({ predictions: [] }, '2026-03-01', opts);
    expect(day.scoreboard).toEqual({ hit: 0, miss: 0, unclear: 0, pending: 1 });
    expect(selectDue(readJson(nextFile()).predictions, '2026-03-02')).toHaveLength(1);
  });

  it('promotes the staged ledger, and a re-merge after publish stages the same bytes', () => {
    writeReport('2026-01-10', [pred('a', '2026-02-27')]);
    stagePredictionDay(signals, '2026-03-01', opts);
    expect(promotePredictions('2026-03-01', opts)).toEqual({ promoted: true });
    const published = fs.readFileSync(opts.ledgerPath, 'utf8');

    const again = stagePredictionDay(signals, '2026-03-01', opts);
    expect(again.provenance).toBe('local');
    expect(again.resolved).toHaveLength(1);
    expect(fs.readFileSync(nextFile(), 'utf8')).toBe(published);
    expect(promotePredictions('2026-03-01', opts)).toMatchObject({ promoted: false });
  });

  it('refuses to promote a ledger staged for another day', () => {
    writeReport('2026-01-10', [pred('a', '2026-02-27')]);
    stagePredictionDay(signals, '2026-03-01', opts); // a rehearsal, never published
    expect(promotePredictions('2026-03-02', opts).promoted).toBe(false);
    expect(fs.existsSync(opts.ledgerPath)).toBe(false);
  });

  it('rolls a promotion back to the previous content (or to no file)', () => {
    writeReport('2026-01-10', [pred('a', '2026-02-27')]);
    stagePredictionDay(signals, '2026-03-01', opts);
    promotePredictions('2026-03-01', opts);
    expect(rollbackPredictions(opts)).toEqual({ restored: true });
    expect(fs.existsSync(opts.ledgerPath)).toBe(false);
    expect(rollbackPredictions(opts)).toEqual({ restored: false });

    promotePredictions('2026-03-01', opts);
    const day1 = fs.readFileSync(opts.ledgerPath, 'utf8');
    stagePredictionDay({ predictions: [pred('later', '2026-07-01')] }, '2026-03-02', opts);
    promotePredictions('2026-03-02', opts);
    expect(fs.readFileSync(opts.ledgerPath, 'utf8')).not.toBe(day1);
    rollbackPredictions(opts);
    expect(fs.readFileSync(opts.ledgerPath, 'utf8')).toBe(day1);
  });

  it('stages nothing — and clears a stale staged file — when the ledger is unreadable', () => {
    fs.mkdirSync(path.join(dir, 'staging'));
    fs.writeFileSync(nextFile(), '{"stale":true}');
    fs.writeFileSync(opts.ledgerPath, 'not json');
    expect(stagePredictionDay(signals, '2026-03-01', opts)).toBeNull();
    expect(fs.existsSync(nextFile())).toBe(false);
    expect(fs.readFileSync(opts.ledgerPath, 'utf8')).toBe('not json');
  });

  it('leaves the ledger alone when re-merging a day older than it', () => {
    fs.writeFileSync(opts.ledgerPath, JSON.stringify({ updated: '2026-03-05', predictions: [] }));
    expect(stagePredictionDay(signals, '2026-03-01', opts)).toBeNull();
    expect(fs.existsSync(nextFile())).toBe(false);
  });
});
