import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseSwebenchLive } from '../src/fetchers/providers/leaderboards-parsers/swebench-live.js';

describe('parseSwebenchLive', () => {
  const jsonl = readFileSync('tests/fixtures/leaderboards/swebench-live.jsonl', 'utf8');
  it('ranks the verified split by resolved %', () => {
    const out = parseSwebenchLive(jsonl);
    expect(out.length).toBeGreaterThan(0);
    expect(out[0].rank).toBe(1);
    expect(out[0].score).toBeGreaterThanOrEqual(out[1].score);
    expect(typeof out[0].model_id).toBe('string');
  });
  it('falls back to lite when verified is absent', () => {
    const liteOnly =
      '{"name":"X","set":"lite","total":10,"resolved":5}\n{"name":"Y","set":"lite","total":10,"resolved":8}';
    const out = parseSwebenchLive(liteOnly);
    expect(out[0].model_id).toBe('Y'); // 80% > 50%
  });
  it('returns [] for empty input', () => {
    expect(parseSwebenchLive('')).toEqual([]);
  });

  // Rows cut from reports-0605.jsonl on 2026-11-28: verified's 2 rows are both
  // dated 2025-12-31, lite runs to 2026-10-08, and a rust row is newer still.
  describe('set selection by newest submission', () => {
    const live = readFileSync('tests/fixtures/leaderboards/swebench-live-2026-11.jsonl', 'utf8');

    it('ranks lite when its newest row is more recent than verified’s', () => {
      const out = parseSwebenchLive(live);
      expect(out.map((e) => e.model_id)).toEqual([
        'TianxiCode + Deepseek-v4.1-Flash',
        'Slingshot-v3.4.0 + GPT-5.6-Sol',
        'agav-agent + GPT-5.5 (Medium)',
        'AiWork.Code + Claude-4.8-Opus (xhigh)',
      ]);
      expect(out[0]).toMatchObject({ rank: 1, score: 71 });
    });

    it('never picks a set outside the two candidates, however recent', () => {
      // The rust row (2026-10-20, 87/171) is the newest in the file; the
      // per-language sets have different totals and are not this board.
      const out = parseSwebenchLive(live);
      expect(out.some((e) => Math.abs(e.score - (87 / 171) * 100) < 1e-9)).toBe(false);
    });

    it('keeps verified when it is the more recent set, or on a tie', () => {
      const rows = [
        '{"name":"V","set":"verified","total":10,"resolved":5,"date":"2026-11-01"}',
        '{"name":"L","set":"lite","total":10,"resolved":9,"date":"2026-11-01"}',
      ].join('\n');
      expect(parseSwebenchLive(rows).map((e) => e.model_id)).toEqual(['V']);
    });

    it('keeps the verified-first behaviour when rows carry no date', () => {
      const rows = [
        '{"name":"V","set":"verified","total":10,"resolved":5}',
        '{"name":"L","set":"lite","total":10,"resolved":9}',
      ].join('\n');
      expect(parseSwebenchLive(rows).map((e) => e.model_id)).toEqual(['V']);
    });
  });

  // 15 of the 24 lite rows (the 2025 ones) list the resolved instance ids
  // instead of a count; dividing the array gave NaN and dropped the row.
  it('counts a resolved id list by its length', () => {
    const rows = [
      '{"name":"Ids","set":"lite","total":4,"resolved":["a","b","c"]}',
      '{"name":"Count","set":"lite","total":4,"resolved":2}',
    ].join('\n');
    expect(parseSwebenchLive(rows)).toEqual([
      { model_id: 'Ids', score: 75, rank: 1 },
      { model_id: 'Count', score: 50, rank: 2 },
    ]);
  });
});
