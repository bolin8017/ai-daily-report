import { describe, expect, it } from 'vitest';
import { resolveSearchTopics } from '../src/fetchers/providers/github-search-api.js';
import { githubTopicsForDate, loadInterests } from '../src/lib/interests.js';

describe('github-search topic resolution', () => {
  it('derives topics from the interest registry for a date', async () => {
    const topics = await resolveSearchTopics('2026-06-05', 'ai-builder');
    expect(Array.isArray(topics)).toBe(true);
    expect(topics.length).toBeGreaterThan(0);
    expect(topics.every((t) => typeof t === 'string' && t.length > 0)).toBe(true);
  });
});

describe('rotating_per_day is read from the registry, nowhere else', () => {
  const interests = {
    a: { level: 'core', github: ['agent'] },
    b: { level: 'rotating', github: ['r1'] },
    c: { level: 'rotating', github: ['r2'] },
    d: { level: 'rotating', github: ['r3'] },
    e: { level: 'rotating', github: ['r4'] },
    f: { level: 'rotating', github: ['r5'] },
  };
  it('picks reg.rotation.rotating_per_day rotating interests', () => {
    for (const n of [1, 3, 5]) {
      const reg = { rotation: { rotating_per_day: n }, interests };
      expect(githubTopicsForDate(reg, '2026-06-15')).toHaveLength(1 + n);
    }
  });
  it('the provider searches what interests.yaml says, with no override of its own', async () => {
    const reg = await loadInterests('ai-builder');
    expect(await resolveSearchTopics('2026-06-15', 'ai-builder')).toEqual(
      githubTopicsForDate(reg, '2026-06-15'),
    );
  });
});

// Owner re-level of 2026-11-28, by measured 新發現 yield over 70 days.
describe('shipped registry: search terms after the 2026-11-28 re-level', () => {
  // One full turn of the rotating ring from an arbitrary start date.
  const everyDay = async () => {
    const reg = await loadInterests('ai-builder');
    const t0 = Date.parse('2026-11-29T00:00:00Z');
    return Array.from({ length: 30 }, (_, i) =>
      githubTopicsForDate(reg, new Date(t0 + i * 86400000).toISOString().slice(0, 10)),
    );
  };

  it('searches the promoted and the new terms every day', async () => {
    const daily = [
      'local-llm',
      'gguf',
      'llama-cpp',
      'comfyui',
      'comfyui-nodes',
      'quantization',
      'image-editing',
      'ai-coding',
      'rocm',
      'sycl',
      'inference-optimization',
    ];
    for (const topics of await everyDay()) expect(topics).toEqual(expect.arrayContaining(daily));
  });

  it('never searches the seven zero-pick terms', async () => {
    const dropped = [
      'captcha-solver',
      'cloudflare-bypass',
      'stealth',
      'crawling',
      'scraping',
      'llm-eval',
      'vector-database',
    ];
    const searched = new Set((await everyDay()).flat());
    for (const term of dropped) expect(searched.has(term)).toBe(false);
  });

  it('rotates the secondary agent terms instead of searching them daily', async () => {
    const days = await everyDay();
    for (const term of ['code-generation', 'llm-memory', 'agent-memory', 'mcp', 'rag']) {
      const hits = days.filter((topics) => topics.includes(term)).length;
      expect(hits).toBeGreaterThan(0);
      expect(hits).toBeLessThan(days.length);
    }
  });

  it('keeps the arxiv keywords of every interest that lost github terms', async () => {
    const { interests } = await loadInterests('ai-builder');
    expect(interests['vector-database'].arxiv).toContain('vector search');
    expect(interests.evaluation.arxiv).toContain('evaluation');
    expect(interests['ai-coding'].arxiv).toContain('code generation');
    expect(interests['agent-memory'].arxiv).toContain('agent memory');
  });
});
