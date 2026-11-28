import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../src/fetchers/providers/leaderboards-parsers/_base.js', async (orig) => ({
  ...(await orig()),
  loadPrevSnapshot: vi.fn(),
  saveSnapshot: vi.fn(),
}));
vi.mock('../src/fetchers/providers/leaderboards-parsers/bfcl.js', () => ({
  fetchBfcl: () =>
    Promise.resolve([
      { model_id: 'A', rank: 1, score: 90 },
      { model_id: 'B', rank: 2, score: 80 },
    ]),
}));
vi.mock('../src/fetchers/providers/leaderboards-parsers/epoch.js', () => ({
  fetchEpoch: () => Promise.resolve([{ model_id: 'M', rank: 1, score: 0.9 }]),
}));

vi.mock('../src/fetchers/providers/leaderboards-parsers/artificial-analysis.js', () => ({
  fetchArtificialAnalysis: vi.fn(),
}));

import { leaderboardHtmlProvider } from '../src/fetchers/providers/leaderboard-html.js';
import * as base from '../src/fetchers/providers/leaderboards-parsers/_base.js';
import { fetchArtificialAnalysis } from '../src/fetchers/providers/leaderboards-parsers/artificial-analysis.js';

beforeEach(() => vi.clearAllMocks());

it('emits an item on a real rank change', async () => {
  base.loadPrevSnapshot.mockResolvedValue([
    { model_id: 'B', rank: 1, score: 95 },
    { model_id: 'A', rank: 2, score: 80 },
  ]);
  const r = await leaderboardHtmlProvider({ parser: 'bfcl' });
  expect(r.items).toHaveLength(1);
  expect(base.saveSnapshot).toHaveBeenCalled();
});

it('emits NO item when nothing changed (still persists)', async () => {
  base.loadPrevSnapshot.mockResolvedValue([
    { model_id: 'A', rank: 1, score: 90 },
    { model_id: 'B', rank: 2, score: 80 },
  ]);
  const r = await leaderboardHtmlProvider({ parser: 'bfcl' });
  expect(r.items).toHaveLength(0);
  expect(base.saveSnapshot).toHaveBeenCalled();
});

it('emits an item on cold start (no prev snapshot)', async () => {
  base.loadPrevSnapshot.mockResolvedValue(null);
  const r = await leaderboardHtmlProvider({ parser: 'bfcl' });
  expect(r.items).toHaveLength(1);
});

it('keys snapshots by cfg.bench for multi-board parsers (epoch)', async () => {
  base.loadPrevSnapshot.mockResolvedValue(null);
  await leaderboardHtmlProvider({
    parser: 'epoch',
    bench: 'epoch-gpqa',
    benchmark: 'GPQA diamond',
  });
  await leaderboardHtmlProvider({ parser: 'epoch', bench: 'epoch-other', benchmark: 'Other' });
  const keys = base.saveSnapshot.mock.calls.map((c) => c[0]);
  expect(keys).toContain('epoch-gpqa');
  expect(keys).toContain('epoch-other');
});

// cfg.snapshot re-bases a board whose upstream (or ranked subset) was replaced:
// the old ledger entry is not comparable, and the first ranking under the new
// key is a baseline, not news.
it('reads and writes cfg.snapshot, and stays silent on its cold start', async () => {
  base.loadPrevSnapshot.mockResolvedValue(null);
  const r = await leaderboardHtmlProvider({ parser: 'bfcl', snapshot: 'bfcl-v2' });
  expect(base.loadPrevSnapshot).toHaveBeenCalledWith('bfcl-v2');
  expect(base.saveSnapshot.mock.calls[0][0]).toBe('bfcl-v2');
  expect(r).toEqual({ ok: true, items: [] });
});

it('diffs a re-based board normally once its baseline exists, under the bench name', async () => {
  base.loadPrevSnapshot.mockResolvedValue([
    { model_id: 'B', rank: 1, score: 95 },
    { model_id: 'A', rank: 2, score: 80 },
  ]);
  const r = await leaderboardHtmlProvider({ parser: 'bfcl', snapshot: 'bfcl-v2' });
  expect(r.items).toHaveLength(1);
  expect(r.items[0].bench).toBe('bfcl');
  expect(r.items[0].url).toBe('https://gorilla.cs.berkeley.edu/leaderboard.html');
});

// A board that cannot run for want of an optional key is not a failure: ok:true
// keeps it out of metadata.degraded (run-all lists only !ok chains there).
it('reports a skipped board as ok with no items and no snapshot write', async () => {
  fetchArtificialAnalysis.mockResolvedValue({ skipped: 'AA_API_KEY not set' });
  const r = await leaderboardHtmlProvider({ parser: 'artificial-analysis' });
  expect(r).toEqual({ ok: true, items: [], meta: { skipped: 'AA_API_KEY not set' } });
  expect(base.loadPrevSnapshot).not.toHaveBeenCalled();
  expect(base.saveSnapshot).not.toHaveBeenCalled();
});

it('surfaces the fetcher error (e.g. the HTTP status) as the failure cause', async () => {
  fetchArtificialAnalysis.mockRejectedValue(new Error('artificial-analysis: HTTP 410 Gone'));
  const r = await leaderboardHtmlProvider({ parser: 'artificial-analysis' });
  expect(r).toMatchObject({ ok: false, error: 'artificial-analysis: HTTP 410 Gone' });
  expect(base.saveSnapshot).not.toHaveBeenCalled();
});
