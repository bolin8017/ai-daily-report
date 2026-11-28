import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchArtificialAnalysis,
  parseAa,
} from '../src/fetchers/providers/leaderboards-parsers/artificial-analysis.js';

describe('parseAa', () => {
  const json = JSON.parse(readFileSync('tests/fixtures/leaderboards/aa.json', 'utf8'));
  it('ranks models by intelligence index desc, dropping null-index models', () => {
    const out = parseAa(json);
    expect(out[0]).toMatchObject({ rank: 1 });
    expect(out[0].model_id).toContain('Claude Fable 5');
    expect(out[0].score).toBe(64.9);
    expect(out[0].score).toBeGreaterThanOrEqual(out[1].score);
    // the null-index model (GPT-5.5 Pro) is filtered out → 5 of 6 rows remain
    expect(out.find((e) => e.model_id.includes('GPT-5.5 Pro'))).toBeUndefined();
    expect(out).toHaveLength(5);
  });
  it('returns [] for a payload with no data', () => {
    expect(parseAa({ data: [] })).toEqual([]);
    expect(parseAa({})).toEqual([]);
  });
});

// Fixtures are rows cut from the live /language/models/free response of
// 2026-11-28, re-paginated to 3 rows per page.
describe('fetchArtificialAnalysis', () => {
  const page = (n) =>
    JSON.parse(readFileSync(`tests/fixtures/leaderboards/aa-free-page${n}.json`, 'utf8'));
  const ok = (body) => ({ ok: true, status: 200, json: async () => body });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('walks every page before ranking (the leader can sit on a later page)', async () => {
    vi.stubEnv('AA_API_KEY', 'test-key');
    const fetchMock = vi.fn(async (url) => ok(page(new URL(url).searchParams.get('page'))));
    vi.stubGlobal('fetch', fetchMock);

    const out = await fetchArtificialAnalysis();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain('/api/v2/language/models/free?page=1');
    expect(fetchMock.mock.calls[0][1].headers['x-api-key']).toBe('test-key');
    // 6 rows over 2 pages, 2 with a null index → 4 ranked; #1 comes from page 2.
    expect(out.map((e) => e.model_id)).toEqual([
      'Gemini 4 Carbon (High)',
      'Gemini 4 Neon (High)',
      'Claude Opus 5.5 (Max, Default Fallback)',
      'Gemini 4 Carbon (Medium)',
    ]);
    expect(out[0]).toMatchObject({ rank: 1, score: 60.1 });
  });

  it('throws with the HTTP status instead of returning an empty ranking', async () => {
    vi.stubEnv('AA_API_KEY', 'test-key');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 410, statusText: 'Gone' }),
    );
    await expect(fetchArtificialAnalysis()).rejects.toThrow(/HTTP 410/);
  });

  it('throws when a later page fails, never ranking a partial list', async () => {
    vi.stubEnv('AA_API_KEY', 'test-key');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url) =>
        url.endsWith('page=1') ? ok(page(1)) : { ok: false, status: 429, statusText: '' },
      ),
    );
    await expect(fetchArtificialAnalysis()).rejects.toThrow(/HTTP 429.*page 2/);
  });

  it('reports a distinct skip, without fetching, when AA_API_KEY is absent', async () => {
    vi.stubEnv('AA_API_KEY', '');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await fetchArtificialAnalysis()).toEqual({ skipped: 'AA_API_KEY not set' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
