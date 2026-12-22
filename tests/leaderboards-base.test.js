import { describe, expect, it } from 'vitest';
import { diffSnapshots } from '../src/fetchers/providers/leaderboards-parsers/_base.js';

describe('diffSnapshots', () => {
  const prev = [
    { model_id: 'a', rank: 1, score: 90 },
    { model_id: 'b', rank: 2, score: 88 },
    { model_id: 'c', rank: 3, score: 85 },
    { model_id: 'd', rank: 4, score: 80 },
    { model_id: 'e', rank: 5, score: 78 },
  ];

  it('treats first-ever snapshot (prev=null) as all-new', () => {
    const d = diffSnapshots(null, prev);
    expect(d.new_top_5).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(d.rank_changes).toEqual([]);
  });

  it('detects new top-5 entry', () => {
    const curr = [
      { model_id: 'f', rank: 1, score: 92 },
      { model_id: 'a', rank: 2, score: 90 },
      { model_id: 'b', rank: 3, score: 88 },
      { model_id: 'c', rank: 4, score: 85 },
      { model_id: 'd', rank: 5, score: 80 },
    ];
    const d = diffSnapshots(prev, curr);
    expect(d.new_top_5).toContain('f');
  });

  it('detects rank changes', () => {
    const curr = [
      { model_id: 'a', rank: 1, score: 91 },
      { model_id: 'c', rank: 2, score: 89 },
      { model_id: 'b', rank: 3, score: 88 },
      { model_id: 'd', rank: 4, score: 80 },
      { model_id: 'e', rank: 5, score: 78 },
    ];
    const d = diffSnapshots(prev, curr);
    expect(d.rank_changes.some((s) => s.includes('c'))).toBe(true);
  });

  it('no changes returns empty arrays', () => {
    const d = diffSnapshots(prev, prev);
    expect(d.new_top_5).toEqual([]);
    expect(d.rank_changes).toEqual([]);
  });
});

// Rank used to be the row's position after sorting, so tied models were ordered
// by the upstream's row order. On 2026-12-03 Artificial Analysis began rounding
// and the report announced a riser and a top-5 entrant that were neither
// (review 2026-12-22, col-18).
describe('diffSnapshots with tied scores', () => {
  const board = (...rows) => rows.map(([model_id, score], i) => ({ model_id, score, rank: i + 1 }));

  it('reports nothing when models that were apart become tied', () => {
    const prev = board(
      ['lead', 64],
      ['a', 62.4],
      ['b', 62.2],
      ['c', 62.1],
      ['d', 61.9],
      ['e', 61.6],
    );
    const curr = board(['lead', 64], ['e', 62], ['d', 62], ['a', 62], ['c', 62], ['b', 62]);
    expect(diffSnapshots(prev, curr)).toEqual({
      new_top_5: [],
      rank_changes: [],
      top_5_today: ['lead', 'e', 'd', 'a', 'c', 'b'],
    });
  });

  it('reports nothing when only the order inside a tie changes', () => {
    const prev = board(['a', 90], ['b', 90], ['c', 80]);
    const curr = board(['b', 90], ['a', 90], ['c', 80]);
    expect(diffSnapshots(prev, curr).rank_changes).toEqual([]);
  });

  it('gives a move the shared rank, once the model has left its old tie behind', () => {
    const prev = board(['a', 90], ['b', 80], ['c', 80], ['d', 70]);
    const curr = board(['a', 90], ['d', 85], ['b', 80], ['c', 80]);
    // b and c go from "2nd to 3rd" to "3rd to 4th": the ranges overlap.
    expect(diffSnapshots(prev, curr).rank_changes).toEqual(['d: #4 → #2 ↑']);
  });

  it('still reports a new model that enters the top 5 in a tie', () => {
    const prev = board(['a', 90], ['b', 80]);
    const curr = board(['a', 90], ['b', 80], ['new', 80]);
    expect(diffSnapshots(prev, curr).new_top_5).toEqual(['new']);
  });
});

describe('diffSnapshots with duplicate model_id', () => {
  const dup = [
    { model_id: 'a', rank: 1, score: 90 },
    { model_id: 'b', rank: 2, score: 88 },
    { model_id: 'dup', rank: 3, score: 85 },
    { model_id: 'd', rank: 4, score: 80 },
    { model_id: 'e', rank: 5, score: 78 },
    { model_id: 'f', rank: 6, score: 70 },
    { model_id: 'g', rank: 7, score: 69 },
    { model_id: 'h', rank: 8, score: 68 },
    { model_id: 'i', rank: 9, score: 67 },
    { model_id: 'j', rank: 10, score: 66 },
    { model_id: 'dup', rank: 11, score: 60 },
  ];

  it('reports nothing when identical data contains a duplicate id', () => {
    const d = diffSnapshots(dup, dup);
    expect(d.rank_changes).toEqual([]);
    expect(d.new_top_5).toEqual([]);
  });

  it('does not double-count a duplicate id in the current ranking', () => {
    const curr = [
      { model_id: 'a', rank: 1, score: 90 },
      { model_id: 'a', rank: 2, score: 89 },
      { model_id: 'b', rank: 3, score: 88 },
    ];
    const prevRows = [
      { model_id: 'a', rank: 1, score: 90 },
      { model_id: 'b', rank: 2, score: 88 },
    ];
    const d = diffSnapshots(prevRows, curr);
    expect(d.top_5_today).toEqual(['a', 'b']);
    expect(d.rank_changes).toEqual(['b: #2 → #3 ↓']);
  });
});
