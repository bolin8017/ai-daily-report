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
