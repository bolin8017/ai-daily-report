// Tests for src/pipeline/publish.js — which days get published, with what, and
// what a failed push leaves behind. The push itself (commit.js) is injected; it
// has its own integration tests against a real git remote.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { publish } from '../src/pipeline/publish.js';
import { unpublishedDays } from '../src/pipeline/unpublished.js';

const MON = '2026-11-30';
const TUE = '2026-12-01';

let root;
let prevCwd;
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// What collect and merge leave for a day: staging, its report, staged ledgers.
function mergedDay(date) {
  write('data/staging/metadata.json', { date });
  write(`data/reports/${date}.json`, { date });
  write('data/feeds-snapshot.json', { date });
  write('data/staging/predictions.next.json', { updated: date, predictions: [] });
  write('data/staging/leaderboard-snapshots.next.json', { board: [{ model_id: date, rank: 1 }] });
}

// Records each push, with the prediction ledger as the push would carry it.
function remote({ down = () => false } = {}) {
  const pushed = [];
  const commit = async ({ date, message, paths }) => {
    if (down(date)) throw new Error('fetch failed: Could not resolve host: github.com');
    const ledger = paths.includes('data/predictions.json') ? read('data/predictions.json') : null;
    pushed.push({ date, message, paths, ledger: ledger?.updated ?? null });
  };
  return { pushed, commit };
}
const valid = async () => null;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-'));
  prevCwd = process.cwd();
  process.chdir(root);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  process.chdir(prevCwd);
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('publish', () => {
  it('pushes the report with the snapshot and the ledgers, advanced to that day', async () => {
    mergedDay(MON);
    const { pushed, commit } = remote();
    expect(await publish({ commit, problemWith: valid })).toEqual([MON]);
    expect(pushed).toEqual([
      {
        date: MON,
        message: `report: ${MON} daily creative brief`,
        paths: [
          `data/reports/${MON}.json`,
          'data/feeds-snapshot.json',
          'data/leaderboard-snapshots.json',
          'data/predictions.json',
        ],
        ledger: MON,
      },
    ]);
    expect(unpublishedDays()).toEqual([]);
    expect(read('data/staging/published.json').date).toBe(MON);
  });

  // 2026-11-30: one DNS error lost a finished report (ops-9).
  it('keeps the day on record when the push fails, with the ledgers as they were', async () => {
    mergedDay(MON);
    const { commit } = remote({ down: () => true });
    await expect(publish({ commit, problemWith: valid })).rejects.toThrow(/Could not resolve host/);
    expect(unpublishedDays()).toEqual([MON]);
    expect(fs.existsSync('data/predictions.json')).toBe(false);
    expect(fs.existsSync('data/leaderboard-snapshots.json')).toBe(false);
    expect(fs.existsSync('data/staging/published.json')).toBe(false);
  });

  it('still publishes when a ledger cannot be advanced', async () => {
    mergedDay(MON);
    write('data/leaderboard-snapshots.json', { board: [] });
    fs.rmSync('data/staging/leaderboard-snapshots.next.json');
    fs.mkdirSync('data/staging/leaderboard-snapshots.next.json');
    const { pushed, commit } = remote();
    await publish({ commit, problemWith: valid });
    expect(pushed).toHaveLength(1);
  });

  it('fails when the day has no usable report', async () => {
    mergedDay(MON);
    const { pushed, commit } = remote();
    await expect(publish({ commit, problemWith: async () => 'lead: Required' })).rejects.toThrow(
      /2026-11-30.*lead: Required/,
    );
    fs.rmSync(`data/reports/${MON}.json`);
    await expect(publish({ commit })).rejects.toThrow(/2026-11-30/);
    expect(pushed).toEqual([]);
  });
});

describe('catching up on a day whose push failed', () => {
  const failMonday = async () => {
    mergedDay(MON);
    const { commit } = remote({ down: () => true });
    await publish({ commit, problemWith: valid }).catch(() => {});
  };

  it('publishes it in full while its staging is still there', async () => {
    await failMonday();
    const { pushed, commit } = remote();
    expect(await publish({ catchUp: true, commit, problemWith: valid })).toEqual([MON]);
    expect(pushed).toMatchObject([{ date: MON, ledger: MON }]);
    expect(unpublishedDays()).toEqual([]);
  });

  // The ledgers staged by then belong to Tuesday.
  it('publishes only the report once the next day has replaced the staging', async () => {
    await failMonday();
    mergedDay(TUE);
    const { pushed, commit } = remote();
    expect(await publish({ commit, problemWith: valid })).toEqual([MON, TUE]);
    expect(pushed[0].paths).toEqual([`data/reports/${MON}.json`]);
    expect(pushed[1]).toMatchObject({ date: TUE, ledger: TUE });
  });

  it('never lets the old day stop the new one', async () => {
    await failMonday();
    mergedDay(TUE);
    const { commit } = remote({ down: (date) => date === MON });
    expect(await publish({ commit, problemWith: valid })).toEqual([TUE]);
    expect(unpublishedDays()).toEqual([MON]);
  });

  // The schema may have moved on since; one such file fails the whole site build.
  it('gives up on a report that no longer validates', async () => {
    await failMonday();
    const { pushed, commit } = remote();
    expect(
      await publish({ catchUp: true, commit, problemWith: async () => 'signals: Required' }),
    ).toEqual([]);
    expect(pushed).toEqual([]);
    expect(unpublishedDays()).toEqual([]);
  });

  it('leaves the report of a rehearsal alone', async () => {
    write(`data/reports/${MON}.json`, { date: MON }); // --skip-push never reaches publish
    mergedDay(TUE);
    const { pushed, commit } = remote();
    expect(await publish({ catchUp: true, commit, problemWith: valid })).toEqual([]);
    expect(await publish({ commit, problemWith: valid })).toEqual([TUE]);
    expect(pushed).toHaveLength(1);
  });
});
