import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../src/fetchers/providers/leaderboards-parsers/_base.js', async (orig) => ({
  ...(await orig()),
  loadPrevSnapshot: vi.fn(),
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
});

// col-5: the provider only reads the ledger (the last PUBLISHED baseline) and
// hands today's ranking back for staging. Nothing it does advances the
// baseline, so a run that never publishes — or a same-day re-run after one —
// sees the same change again.
it('re-emits the same change on a second run: collect does not advance the baseline', async () => {
  base.loadPrevSnapshot.mockResolvedValue([
    { model_id: 'B', rank: 1, score: 95 },
    { model_id: 'A', rank: 2, score: 80 },
  ]);
  const first = await leaderboardHtmlProvider({ parser: 'bfcl' });
  const second = await leaderboardHtmlProvider({ parser: 'bfcl' });
  expect(first.items).toHaveLength(1);
  expect(second.items[0].rank_changes).toEqual(first.items[0].rank_changes);
  expect(Object.keys(base)).not.toContain('saveSnapshot');
});

it('hands the fresh ranking back for staging instead of writing the ledger', async () => {
  base.loadPrevSnapshot.mockResolvedValue(null);
  const r = await leaderboardHtmlProvider({ parser: 'bfcl' });
  expect(r.meta.snapshot).toEqual({
    key: 'bfcl',
    ranking: [
      { model_id: 'A', rank: 1, score: 90 },
      { model_id: 'B', rank: 2, score: 80 },
    ],
  });
});

it('emits NO item when nothing changed (still stages the ranking)', async () => {
  base.loadPrevSnapshot.mockResolvedValue([
    { model_id: 'A', rank: 1, score: 90 },
    { model_id: 'B', rank: 2, score: 80 },
  ]);
  const r = await leaderboardHtmlProvider({ parser: 'bfcl' });
  expect(r.items).toHaveLength(0);
  expect(r.meta.snapshot.key).toBe('bfcl');
});

it('emits an item on cold start (no prev snapshot)', async () => {
  base.loadPrevSnapshot.mockResolvedValue(null);
  const r = await leaderboardHtmlProvider({ parser: 'bfcl' });
  expect(r.items).toHaveLength(1);
});

it('keys snapshots by cfg.bench for multi-board parsers (epoch)', async () => {
  base.loadPrevSnapshot.mockResolvedValue(null);
  const a = await leaderboardHtmlProvider({
    parser: 'epoch',
    bench: 'epoch-gpqa',
    benchmark: 'GPQA diamond',
  });
  const b = await leaderboardHtmlProvider({
    parser: 'epoch',
    bench: 'epoch-other',
    benchmark: 'Other',
  });
  expect(a.meta.snapshot.key).toBe('epoch-gpqa');
  expect(b.meta.snapshot.key).toBe('epoch-other');
});

// cfg.snapshot re-bases a board whose upstream (or ranked subset) was replaced:
// the old ledger entry is not comparable, and the first ranking under the new
// key is a baseline, not news.
it('reads and stages cfg.snapshot, and stays silent on its cold start', async () => {
  base.loadPrevSnapshot.mockResolvedValue(null);
  const r = await leaderboardHtmlProvider({ parser: 'bfcl', snapshot: 'bfcl-v2' });
  expect(base.loadPrevSnapshot).toHaveBeenCalledWith('bfcl-v2');
  expect(r.meta.snapshot.key).toBe('bfcl-v2');
  expect(r.ok).toBe(true);
  expect(r.items).toEqual([]);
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
it('reports a skipped board as ok with no items and nothing staged', async () => {
  fetchArtificialAnalysis.mockResolvedValue({ skipped: 'AA_API_KEY not set' });
  const r = await leaderboardHtmlProvider({ parser: 'artificial-analysis' });
  expect(r).toEqual({ ok: true, items: [], meta: { skipped: 'AA_API_KEY not set' } });
  expect(base.loadPrevSnapshot).not.toHaveBeenCalled();
});

it('surfaces the fetcher error (e.g. the HTTP status) as the failure cause', async () => {
  fetchArtificialAnalysis.mockRejectedValue(new Error('artificial-analysis: HTTP 410 Gone'));
  const r = await leaderboardHtmlProvider({ parser: 'artificial-analysis' });
  expect(r).toMatchObject({ ok: false, error: 'artificial-analysis: HTTP 410 Gone' });
  expect(r.meta).toBeUndefined();
});
