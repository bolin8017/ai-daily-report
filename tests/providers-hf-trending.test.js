import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  capHfTrending,
  HF_GLOBAL_CAP,
  HF_TASK_CAP,
  hfTrendingJsonProvider,
  stageHfTrending,
} from '../src/fetchers/providers/hf-trending-json.js';

const model = (id) => ({ id, downloads: 1, likes: 2, tags: [], pipeline_tag: 'x' });

// Route each HF api url to a fixture by its pipeline_tag query param.
function stubFetch(byTag) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url) => {
      const tag = new URL(url).searchParams.get('pipeline_tag') ?? 'global';
      const v = byTag[tag];
      if (v instanceof Error) throw v;
      if (typeof v === 'number') return { ok: false, status: v };
      return { ok: true, json: async () => v };
    }),
  );
}

describe('hf-trending-json provider', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('merges the global and task lists, deduplicated by id, with list tags', async () => {
    stubFetch({
      global: [model('a/one'), model('b/two')],
      'text-to-image': [model('b/two'), model('c/three')],
      'text-to-video': [model('d/four')],
      'image-to-video': [model('e/five')],
    });
    const res = await hfTrendingJsonProvider({}, {});
    expect(res.ok).toBe(true);
    const byId = Object.fromEntries(res.items.map((i) => [i.id, i.lists]));
    expect(Object.keys(byId)).toHaveLength(5);
    expect(byId['a/one']).toEqual(['global']);
    expect(byId['b/two']).toEqual(['global', 'text-to-image']);
    expect(byId['c/three']).toEqual(['text-to-image']);
    expect(byId['d/four']).toEqual(['text-to-video']);
    expect(byId['e/five']).toEqual(['image-to-video']);
    expect(res.meta.failed_lists).toEqual([]);
    expect(res.meta.queried_lists).toHaveLength(4);
  });

  it('keeps staging the other lists when one sub-query fails, and names it', async () => {
    stubFetch({
      global: [model('a/one')],
      'text-to-image': [model('c/three')],
      'text-to-video': 503,
      'image-to-video': new Error('timeout'),
    });
    const res = await hfTrendingJsonProvider({}, {});
    expect(res.ok).toBe(true);
    expect(res.items.map((i) => i.id)).toEqual(['a/one', 'c/three']);
    expect(res.meta.failed_lists.map((f) => f.list)).toEqual(['text-to-video', 'image-to-video']);
  });

  it('fails the source only when every list failed', async () => {
    stubFetch({ global: 500, 'text-to-image': 500, 'text-to-video': 500, 'image-to-video': 500 });
    const res = await hfTrendingJsonProvider({}, {});
    expect(res.ok).toBe(false);
    expect(res.items).toEqual([]);
    expect(res.error).toMatch(/HTTP 500/);
  });
});

describe('stageHfTrending', () => {
  // Shown models used to hold their slots and were dropped only afterwards, in
  // Stage 2: 15 of 25 on 2026-12-22 (review 2026-12-22, col-19).
  it('gives the slots of models already shown to the next ones', () => {
    const items = Array.from({ length: 20 }, (_, i) => ({
      id: `m${i}`,
      url: `https://huggingface.co/o/m${i}`,
      lists: ['global'],
    }));
    const ledger = Object.fromEntries(items.slice(0, 4).map((m) => [m.url, '2026-12-20']));
    const out = stageHfTrending({ ok: true, items }, ledger, '2026-12-22');
    expect(out.ok).toBe(true);
    expect(out.items.map((m) => m.id)).toEqual(items.slice(4, 19).map((m) => m.id));
    // A same-day re-run still sees what the first run recorded for today.
    const today = Object.fromEntries(items.slice(0, 4).map((m) => [m.url, '2026-12-22']));
    expect(stageHfTrending({ ok: true, items }, today, '2026-12-22').items[0].id).toBe('m0');
  });

  it('passes a failed bucket through', () => {
    expect(stageHfTrending(undefined, {}, '2026-12-22')).toEqual({ ok: false, items: [] });
  });
});

describe('capHfTrending', () => {
  const g = (n) => ({ id: `g/${n}`, lists: ['global'] });
  const t = (list, n) => ({ id: `${list}/${n}`, lists: [list] });

  it('caps the global list and the task-only items separately', () => {
    const items = [
      ...Array.from({ length: 20 }, (_, i) => g(i)),
      ...Array.from({ length: 30 }, (_, i) => t('text-to-image', i)),
    ];
    const out = capHfTrending(items);
    expect(out.filter((i) => i.lists.includes('global'))).toHaveLength(HF_GLOBAL_CAP);
    expect(out.filter((i) => !i.lists.includes('global'))).toHaveLength(HF_TASK_CAP);
  });

  it('shares the task cap across lists round-robin so no list is starved', () => {
    const items = [
      ...Array.from({ length: 10 }, (_, i) => t('text-to-image', i)),
      ...Array.from({ length: 10 }, (_, i) => t('text-to-video', i)),
      ...Array.from({ length: 10 }, (_, i) => t('image-to-video', i)),
    ];
    const out = capHfTrending(items);
    expect(out).toHaveLength(HF_TASK_CAP);
    for (const list of ['text-to-image', 'text-to-video', 'image-to-video']) {
      expect(out.filter((i) => i.lists[0] === list).length).toBeGreaterThanOrEqual(3);
    }
  });

  it('keeps a global item that also sits in a task list under the global cap', () => {
    const both = { id: 'x/y', lists: ['global', 'text-to-image'] };
    expect(capHfTrending([both])).toEqual([both]);
  });
});
