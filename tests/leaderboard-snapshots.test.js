// tests/leaderboard-snapshots.test.js
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getPrev,
  loadSnapshots,
  promoteSnapshots,
  rollbackSnapshots,
} from '../src/lib/leaderboard-snapshots.js';

const A = [{ model_id: 'A', rank: 1, score: 90 }];
const B = [{ model_id: 'B', rank: 1, score: 95 }];
const X = [{ model_id: 'X', rank: 1, score: 1 }];
const json = (v) => `${JSON.stringify(v, null, 2)}\n`;

describe('leaderboard-snapshots', () => {
  let dir, ledgerPath, stagedPath, backupPath, paths;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lb-'));
    ledgerPath = join(dir, 'snap.json');
    stagedPath = join(dir, 'staging', 'next.json');
    backupPath = join(dir, 'staging', 'prev.json');
    mkdirSync(join(dir, 'staging'));
    paths = { ledgerPath, stagedPath, backupPath };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('returns null for an unknown bench (cold start)', () => {
    expect(getPrev('bfcl', ledgerPath)).toBeNull();
  });

  it('reads a board back from the ledger', () => {
    writeFileSync(ledgerPath, json({ bfcl: A }));
    expect(getPrev('bfcl', ledgerPath)).toEqual(A);
  });

  // After a publish the ledger holds today's ranking, so a second run of the day
  // compared today with itself and lost the section (review 2026-12-22, col-20).
  describe('a second run on the day of a publish', () => {
    const DAY = '2026-12-22';
    const promote = (staged, date) => {
      writeFileSync(stagedPath, json(staged));
      return promoteSnapshots({ ...paths, date });
    };

    it('still compares with the ranking of the report before', () => {
      writeFileSync(ledgerPath, json({ bfcl: A, gaia: X }));
      promote({ bfcl: B, gaia: X }, DAY);
      expect(getPrev('bfcl', ledgerPath, DAY)).toEqual(A);
      expect(getPrev('gaia', ledgerPath, DAY)).toEqual(X);
      expect(getPrev('bfcl', ledgerPath, '2026-12-23')).toEqual(B);
    });

    it('keeps that ranking when the second run publishes too', () => {
      writeFileSync(ledgerPath, json({ bfcl: A, gaia: X }));
      promote({ bfcl: B, gaia: X }, DAY);
      promote({ bfcl: X, gaia: B }, DAY);
      expect(getPrev('bfcl', ledgerPath, DAY)).toEqual(A);
      expect(getPrev('gaia', ledgerPath, DAY)).toEqual(X);
      expect(getPrev('bfcl', ledgerPath, '2026-12-23')).toEqual(X);
    });

    it('treats a board first published that day as new again', () => {
      promote({ bfcl: B }, DAY);
      expect(getPrev('bfcl', ledgerPath, DAY)).toBeNull();
      expect(getPrev('bfcl', ledgerPath, '2026-12-23')).toEqual(B);
    });

    it("forgets the earlier ranking at the next day's publish", () => {
      writeFileSync(ledgerPath, json({ bfcl: A }));
      promote({ bfcl: B }, DAY);
      promote({ bfcl: X }, '2026-12-23');
      expect(getPrev('bfcl', ledgerPath, '2026-12-23')).toEqual(B);
      expect(readFileSync(ledgerPath, 'utf8')).not.toContain(DAY);
    });
  });

  it('returns {} for a corrupt file (and does not throw)', () => {
    writeFileSync(ledgerPath, '{ not valid json');
    expect(loadSnapshots(ledgerPath)).toEqual({});
  });

  // col-5: the ledger is the baseline as of the last PUBLISHED report. Collect
  // only stages today's rankings; the publish step promotes them.
  describe('promoteSnapshots', () => {
    it('merges staged boards into the ledger, per board', () => {
      writeFileSync(ledgerPath, json({ bfcl: A, lmarena: X }));
      writeFileSync(stagedPath, json({ bfcl: B }));
      const r = promoteSnapshots(paths);
      expect(r.promoted).toEqual(['bfcl']);
      expect(loadSnapshots(ledgerPath)).toEqual({ bfcl: B, lmarena: X });
    });

    // A board whose fetch failed (or was skipped) stages nothing, and must keep
    // the baseline it had: dropping it would re-emit a cold-start item later.
    it('preserves the ledger entry of a board that staged nothing', () => {
      writeFileSync(ledgerPath, json({ bfcl: A, gaia: X }));
      writeFileSync(stagedPath, json({}));
      expect(promoteSnapshots(paths).promoted).toEqual([]);
      expect(loadSnapshots(ledgerPath)).toEqual({ bfcl: A, gaia: X });
    });

    it('ignores a staged entry that is not a non-empty ranking', () => {
      writeFileSync(ledgerPath, json({ bfcl: A }));
      writeFileSync(stagedPath, json({ bfcl: [], gaia: 'nope', tau2: X }));
      expect(promoteSnapshots(paths).promoted).toEqual(['tau2']);
      expect(loadSnapshots(ledgerPath)).toEqual({ bfcl: A, tau2: X });
    });

    it('creates the ledger on a cold start', () => {
      writeFileSync(stagedPath, json({ bfcl: A }));
      promoteSnapshots(paths);
      expect(loadSnapshots(ledgerPath)).toEqual({ bfcl: A });
    });

    it('is idempotent: promoting the same staging twice changes nothing', () => {
      writeFileSync(ledgerPath, json({ bfcl: A, lmarena: X }));
      writeFileSync(stagedPath, json({ bfcl: B }));
      promoteSnapshots(paths);
      const once = readFileSync(ledgerPath, 'utf8');
      expect(promoteSnapshots(paths).promoted).toEqual(['bfcl']);
      expect(readFileSync(ledgerPath, 'utf8')).toBe(once);
    });

    it('leaves no temp file behind (atomic write)', () => {
      writeFileSync(stagedPath, json({ bfcl: A }));
      promoteSnapshots(paths);
      expect(existsSync(`${ledgerPath}.tmp`)).toBe(false);
    });

    it('is a no-op when nothing was staged', () => {
      writeFileSync(ledgerPath, json({ bfcl: A }));
      const r = promoteSnapshots(paths);
      expect(r).toMatchObject({ promoted: [], skipped: expect.stringMatching(/no staged/) });
      expect(loadSnapshots(ledgerPath)).toEqual({ bfcl: A });
    });

    it('is a no-op when the staged file is unreadable', () => {
      writeFileSync(ledgerPath, json({ bfcl: A }));
      writeFileSync(stagedPath, '{ not valid json');
      expect(promoteSnapshots(paths).skipped).toMatch(/staged .*unreadable/);
      expect(loadSnapshots(ledgerPath)).toEqual({ bfcl: A });
    });

    // Review finding collect-2/collect-6: a load-modify-write over a corrupt
    // file must not rebuild the ledger from empty — that wipes every other
    // board's baseline and every board then re-emits a spurious cold-start item.
    it('refuses to overwrite an unreadable ledger (other benches survive)', () => {
      writeFileSync(ledgerPath, '{ not valid json');
      writeFileSync(stagedPath, json({ bfcl: A }));
      expect(promoteSnapshots(paths).skipped).toMatch(/ledger unreadable/);
      expect(readFileSync(ledgerPath, 'utf8')).toBe('{ not valid json');
    });
  });

  // The publish can still fail after promotion (push rejected, network). The
  // baseline must then go back to the last published state, or the next run
  // diffs against rankings no reader ever saw.
  describe('rollbackSnapshots', () => {
    it('restores the pre-promotion ledger byte for byte', () => {
      const before = json({ bfcl: A, lmarena: X });
      writeFileSync(ledgerPath, before);
      writeFileSync(stagedPath, json({ bfcl: B }));
      promoteSnapshots(paths);
      expect(rollbackSnapshots(paths)).toEqual({ restored: true });
      expect(readFileSync(ledgerPath, 'utf8')).toBe(before);
    });

    it('removes a ledger that did not exist before the promotion', () => {
      writeFileSync(stagedPath, json({ bfcl: A }));
      promoteSnapshots(paths);
      rollbackSnapshots(paths);
      expect(existsSync(ledgerPath)).toBe(false);
    });

    it('is a no-op without a preceding promotion, and after one rollback', () => {
      writeFileSync(ledgerPath, json({ bfcl: A }));
      expect(rollbackSnapshots(paths)).toEqual({ restored: false });
      writeFileSync(stagedPath, json({ bfcl: B }));
      promoteSnapshots(paths);
      rollbackSnapshots(paths);
      expect(rollbackSnapshots(paths)).toEqual({ restored: false });
      expect(loadSnapshots(ledgerPath)).toEqual({ bfcl: A });
    });

    // Yesterday's backup must never be what a failed publish restores today.
    it('does not restore a stale backup when the promotion itself was skipped', () => {
      writeFileSync(ledgerPath, json({ bfcl: A }));
      writeFileSync(stagedPath, json({ bfcl: B }));
      promoteSnapshots(paths); // day N, published: ledger = B
      rmSync(stagedPath); // day N+1: nothing staged
      promoteSnapshots(paths);
      expect(rollbackSnapshots(paths)).toEqual({ restored: false });
      expect(loadSnapshots(ledgerPath)).toEqual({ bfcl: B });
    });
  });

  // run.sh drives promotion through the CLI with the default cwd-relative
  // paths, so run the real thing in a throwaway cwd.
  describe('CLI', () => {
    const MODULE = resolve(import.meta.dirname, '..', 'src', 'lib', 'leaderboard-snapshots.js');
    const cli = (...args) => spawnSync('node', [MODULE, ...args], { cwd: dir, encoding: 'utf8' });

    it('promote then rollback round-trips the default paths', () => {
      mkdirSync(join(dir, 'data', 'staging'), { recursive: true });
      const ledger = join(dir, 'data', 'leaderboard-snapshots.json');
      const before = json({ bfcl: A, lmarena: X });
      writeFileSync(ledger, before);
      writeFileSync(
        join(dir, 'data', 'staging', 'leaderboard-snapshots.next.json'),
        json({ bfcl: B }),
      );
      const p = cli('promote', '2026-12-22');
      expect(p.status).toBe(0);
      expect(p.stderr).toMatch(/promoted 1 board\(s\): bfcl/);
      expect(JSON.parse(readFileSync(ledger, 'utf8'))).toEqual({
        bfcl: B,
        lmarena: X,
        _previous: { date: '2026-12-22', rankings: { bfcl: A } },
      });
      expect(cli('rollback').status).toBe(0);
      expect(readFileSync(ledger, 'utf8')).toBe(before);
    });

    it('exits 0 with nothing staged, and non-zero on an unknown command or no date', () => {
      expect(cli('promote', '2026-12-22').status).toBe(0);
      expect(cli('nope').status).not.toBe(0);
      expect(cli('promote').status).not.toBe(0);
    });
  });
});
