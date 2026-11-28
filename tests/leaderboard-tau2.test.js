import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { aggregateTau2, fetchTau2 } from '../src/fetchers/providers/leaderboards-parsers/tau2.js';

describe('aggregateTau2', () => {
  it('ranks by mean pass_1 across domains', () => {
    const subs = [
      JSON.parse(readFileSync('tests/fixtures/leaderboards/tau2-sub-A.json', 'utf8')),
      JSON.parse(readFileSync('tests/fixtures/leaderboards/tau2-sub-B.json', 'utf8')),
    ];
    const out = aggregateTau2(subs);
    expect(out.length).toBe(2);
    expect(out[0].rank).toBe(1);
    expect(out[0].score).toBeGreaterThanOrEqual(out[1].score);
    expect(typeof out[0].model_id).toBe('string');
    expect(out[0].model_id).toBe('Claude Opus 4.5');
  });
  it('averages only finite pass_1 values, ignoring null domains', () => {
    const subs = [
      { model_name: 'X', results: { a: { pass_1: 80 }, b: { pass_1: null }, c: { pass_1: 40 } } },
    ];
    const out = aggregateTau2(subs);
    expect(out[0].score).toBe(60); // mean of 80 and 40, null ignored
  });
  it('drops a submission with no finite pass_1', () => {
    expect(aggregateTau2([{ model_name: 'Y', results: { a: { pass_1: null } } }])).toEqual([]);
  });
  it('returns [] for empty input', () => {
    expect(aggregateTau2([])).toEqual([]);
  });
  it('keeps one row per model_id with the best score', () => {
    const out = aggregateTau2([
      { model_name: 'GPT-5.2', results: { a: { pass_1: 50 } } },
      { model_name: 'Other', results: { a: { pass_1: 70 } } },
      { model_name: 'GPT-5.2', results: { a: { pass_1: 90 } } },
    ]);
    expect(out).toEqual([
      { model_id: 'GPT-5.2', score: 90, rank: 1 },
      { model_id: 'Other', score: 70, rank: 2 },
    ]);
  });
});

describe('fetchTau2 partial fetch', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('throws, stating how many submissions failed, when any fetch fails', async () => {
    const ok = (body) => ({ ok: true, json: async () => body });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url) => {
        if (url.endsWith('manifest.json')) return ok({ submissions: ['a', 'b', 'c'] });
        if (url.includes('/a/')) return ok({ model_name: 'A', results: { x: { pass_1: 1 } } });
        return { ok: false, status: 404 };
      }),
    );
    await expect(fetchTau2()).rejects.toThrow(/2\/3 submissions failed/);
  });
});
