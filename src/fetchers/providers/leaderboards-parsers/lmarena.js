import { asyncBufferFromUrl, parquetReadObjects } from 'hyparquet';
import { withUpstreamDate } from './_base.js';

// LMArena's own dataset. The third-party GitHub mirror read until 2026-11 stopped
// producing data on 2026-10-08 (its dated directories hold only an _index.json).
// One row per (model, category); `overall` is the headline text leaderboard.
const PARQUET =
  'https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset/resolve/main/text/latest-00000-of-00001.parquet';
const CATEGORY = 'overall';

// Pure: parquet rows → [{ model_id, rank, score }] for the overall category,
// sorted by the published rank.
export function rankLmarena(rows) {
  const overall = rows.filter((r) => r.category === CATEGORY && r.rank != null); // Number(null) === 0
  const ranking = overall
    .map((r) => ({ model_id: r.model_name, rank: Number(r.rank), score: Number(r.rating) }))
    .filter((e) => e.model_id && Number.isFinite(e.rank))
    .sort((a, b) => a.rank - b.rank);
  // leaderboard_publish_date is an ISO date string ("2026-11-22", measured
  // 2026-11-28), so the newest one compares as a string.
  const published = overall
    .map((r) => r.leaderboard_publish_date)
    .filter((d) => typeof d === 'string')
    .sort()
    .pop();
  return withUpstreamDate(ranking, published);
}

export async function fetchLmarena() {
  const file = await asyncBufferFromUrl({ url: PARQUET });
  const rows = await parquetReadObjects({
    file,
    columns: ['model_name', 'rating', 'rank', 'category', 'leaderboard_publish_date'],
  });
  return rankLmarena(rows);
}
