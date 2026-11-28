// The legacy /api/v2/data/llms/models endpoint answers HTTP 410 since
// 2026-11-04. This is its documented free-tier replacement
// (https://artificialanalysis.ai/data-api/migrate-v2-data): same row shape, but
// paginated — 200 rows a page, 4 pages on 2026-11-28.
const AA_URL = 'https://artificialanalysis.ai/api/v2/language/models/free';
// Runaway guard only. The free tier allows 100 requests per window
// (x-ratelimit-limit), so a pagination loop must not be able to spend it all.
const MAX_PAGES = 20;

// Pure: parse the API JSON response → [{ model_id, score, rank }] sorted by score desc,
// with null-index models filtered out.
export function parseAa(json) {
  const rows = json?.data ?? [];
  return rows
    .map((m) => ({
      model_id: m.name,
      score: m.evaluations?.artificial_analysis_intelligence_index,
    }))
    .filter((e) => e.model_id && Number.isFinite(e.score))
    .sort((a, b) => b.score - a.score)
    .map((e, i) => ({ ...e, rank: i + 1 }));
}

// KEY-GATED: without AA_API_KEY this returns { skipped } — a board that was
// never attempted, which the provider reports as ok rather than as a failure.
// Anything that goes wrong once a key is present throws, so the run records the
// real cause (an HTTP status) instead of an empty ranking.
export async function fetchArtificialAnalysis() {
  const key = process.env.AA_API_KEY;
  if (!key) return { skipped: 'AA_API_KEY not set' };

  // Rows arrive in no ranking order (the leader was on page 2 on 2026-11-28),
  // so every page is needed before ranking; one failed page fails the board.
  const data = [];
  for (let page = 1; ; page++) {
    if (page > MAX_PAGES) throw new Error(`artificial-analysis: more than ${MAX_PAGES} pages`);
    // _base.fetchJson omitted: AA requires a custom x-api-key header it doesn't support
    const resp = await fetch(`${AA_URL}?page=${page}`, {
      headers: { 'x-api-key': key },
      signal: AbortSignal.timeout(20000),
    });
    if (!resp.ok) {
      throw new Error(
        `artificial-analysis: HTTP ${resp.status} ${resp.statusText ?? ''} (page ${page})`,
      );
    }
    const json = await resp.json();
    data.push(...(json?.data ?? []));
    if (!json?.pagination?.has_more) break;
  }
  return parseAa({ data });
}
