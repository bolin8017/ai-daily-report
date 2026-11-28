import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { rankLmarena } from '../src/fetchers/providers/leaderboards-parsers/lmarena.js';

// Rows decoded from the official dataset's text/latest parquet on 2026-11-28
// (leaderboard_publish_date 2026-11-22): 4 `overall` + 2 `coding`, shuffled.
describe('rankLmarena', () => {
  const rows = JSON.parse(readFileSync('tests/fixtures/leaderboards/lmarena-hf-rows.json', 'utf8'));

  it('keeps only the overall category, ordered by the published rank', () => {
    const out = rankLmarena(rows);
    expect(out.map((e) => [e.rank, e.model_id])).toEqual([
      [1, 'Gemini 4 Carbon (High)'],
      [2, 'Gemini 4 Argon (High)'],
      [3, 'Gemini 4 Neon (High)'],
      [4, 'Claude Opus 5.5 (High)'],
    ]);
    expect(out[0].score).toBeCloseTo(1538.87, 1);
    expect(Object.keys(out[0]).sort()).toEqual(['model_id', 'rank', 'score']);
  });

  it('drops rows with no model name or a null rank', () => {
    const out = rankLmarena([
      { model_name: '', rating: 1500, rank: 1, category: 'overall' },
      { model_name: 'NoRank', rating: 1500, rank: null, category: 'overall' },
      { model_name: 'Kept', rating: 1400, rank: 2, category: 'overall' },
    ]);
    expect(out).toEqual([{ model_id: 'Kept', rank: 2, score: 1400 }]);
  });

  it('returns [] when no row is in the overall category', () => {
    expect(rankLmarena([{ model_name: 'X', rating: 1, rank: 1, category: 'coding' }])).toEqual([]);
    expect(rankLmarena([])).toEqual([]);
  });
});
