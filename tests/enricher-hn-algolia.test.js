import { afterEach, describe, expect, it, vi } from 'vitest';
import { enrichHNAlgolia } from '../src/fetchers/enrichers/hn-algolia.js';

// The shape hn.algolia.com/api/v1/items/<id> returns (captured 2026-12-22, cut
// down): replies are nested under `children`, and there is no total anywhere.
const comment = (id, children = []) => ({
  id,
  type: 'comment',
  author: `user${id}`,
  text: `<p>comment ${id}</p>`,
  points: null,
  children,
});
const STORY = {
  id: 100,
  type: 'story',
  title: 'Story',
  points: 321,
  children: [comment(1, [comment(2, [comment(3)]), comment(4)]), comment(5)],
};

const stubFetch = (impl) => vi.stubGlobal('fetch', vi.fn(impl));
const story = (extra = {}) => ({ source: 'hackernews', hn_id: '100', title: 'Story', ...extra });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('enrichHNAlgolia', () => {
  it('keeps the comment total the provider delivered', async () => {
    stubFetch(async () => ({ ok: true, json: async () => STORY }));
    const [item] = await enrichHNAlgolia([story({ num_comments: 6 })]);
    expect(item.num_comments).toBe(6);
  });

  it('counts replies at every depth when the provider delivered no total', async () => {
    stubFetch(async () => ({ ok: true, json: async () => STORY }));
    const [item] = await enrichHNAlgolia([story()]);
    expect(item.num_comments).toBe(5);
  });

  it('takes the score and the top comments from Algolia', async () => {
    stubFetch(async () => ({ ok: true, json: async () => STORY }));
    const [item] = await enrichHNAlgolia([story({ score: 1 })]);
    expect(item.score).toBe(321);
    expect(item.comments.map((c) => c.by)).toEqual(['user1', 'user5']);
    expect(item.comments[0].text).toBe('comment 1');
  });

  it('leaves the item alone when the lookup fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    stubFetch(async () => ({ ok: false, status: 503 }));
    const before = story({ num_comments: 6, score: 7 });
    const [item] = await enrichHNAlgolia([{ ...before }]);
    expect(item).toEqual(before);
  });
});
