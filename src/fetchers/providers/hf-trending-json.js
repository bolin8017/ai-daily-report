import { filterSeenItems } from '../../lib/seen-items.js';
import { defineProvider } from './_registry.js';

const HF_API = 'https://huggingface.co/api/models';

// Staging caps (applied by collect.js via capHfTrending). Constants, not env
// knobs: the global list keeps its historical 15; the image/video task lists
// share one small budget so the staged file stays the same size class.
export const HF_GLOBAL_CAP = 15;
export const HF_TASK_CAP = 10;

// Task trending lists queried next to the global one. Measured 2026-11-28:
// text-to-image, text-to-video and image-to-video each added 29-30 of their
// top 30 models not in the global top 20 (overlap with it 1, 0, 1; with each
// other 0), so each earns its own query.
const TASK_LISTS = ['text-to-image', 'text-to-video', 'image-to-video'];
const TASK_LIMIT = 30;

async function fetchList(list, limit) {
  const tag = list === 'global' ? '' : `&pipeline_tag=${list}`;
  const url = `${HF_API}?sort=trendingScore&direction=-1&limit=${limit}${tag}`;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'ai-daily-report/1.0', Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return { list, error: `HTTP ${res.status}` };
    const data = await res.json();
    if (!Array.isArray(data)) return { list, error: 'unexpected shape' };
    return { list, data };
  } catch (err) {
    return { list, error: err.message };
  }
}

export async function hfTrendingJsonProvider(cfg, _ctx) {
  const lists = [
    { list: 'global', limit: cfg.limit ?? 20 },
    ...TASK_LISTS.map((list) => ({ list, limit: TASK_LIMIT })),
  ];
  const results = await Promise.all(lists.map((l) => fetchList(l.list, l.limit)));
  const failed = results.filter((r) => r.error).map((r) => ({ list: r.list, error: r.error }));
  const byId = new Map();
  for (const r of results) {
    for (const raw of r.data ?? []) {
      const prev = byId.get(raw.id);
      if (prev) {
        prev.lists.push(r.list);
        continue;
      }
      byId.set(raw.id, {
        id: raw.id,
        url: `https://huggingface.co/${raw.id}`,
        downloads: raw.downloads ?? null,
        likes: raw.likes ?? null,
        last_modified: raw.lastModified ?? null,
        tags: Array.isArray(raw.tags) ? raw.tags : [],
        pipeline_tag: raw.pipeline_tag ?? null,
        lists: [r.list],
      });
    }
  }
  if (failed.length === results.length) {
    return { ok: false, items: [], error: failed[0].error };
  }
  return {
    ok: true,
    items: [...byId.values()],
    meta: { queried_lists: lists.map((l) => l.list), failed_lists: failed },
  };
}

/**
 * Staging cap: up to HF_GLOBAL_CAP items from the global list, then up to
 * HF_TASK_CAP items that are only in task lists, taken round-robin across the
 * lists (rank 1 of each before rank 2 of any) so one busy list cannot crowd out
 * the others. Items keep their provider order within a list.
 */
export function capHfTrending(items) {
  const global = items.filter((i) => i.lists?.includes('global') ?? true).slice(0, HF_GLOBAL_CAP);
  const queues = new Map();
  for (const i of items) {
    if (i.lists?.includes('global') ?? true) continue;
    const key = i.lists[0];
    if (!queues.has(key)) queues.set(key, []);
    queues.get(key).push(i);
  }
  const task = [];
  const qs = [...queues.values()];
  for (let rank = 0; task.length < HF_TASK_CAP && qs.some((q) => rank < q.length); rank++) {
    for (const q of qs) if (rank < q.length && task.length < HF_TASK_CAP) task.push(q[rank]);
  }
  return [...global, ...task];
}

/**
 * The hf_trending staging bucket: models shown on an earlier day go first, then
 * the cap, so that their slots reach models the reader has not seen. Stage 2
 * applies the same filter again, which is then a no-op.
 * @param {{ok: boolean, items: object[]}|undefined} bucket
 * @param {Record<string,string>} ledger seen-items ledger
 * @param {string} date YYYY-MM-DD the report date
 */
export function stageHfTrending(bucket, ledger, date) {
  if (!bucket) return { ok: false, items: [] };
  const { data } = filterSeenItems(bucket, ledger, date);
  return { ...data, items: capHfTrending(data.items ?? []) };
}

defineProvider('hf-trending-json', hfTrendingJsonProvider);
