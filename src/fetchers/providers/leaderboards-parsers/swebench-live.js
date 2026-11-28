import { fetchJson, fetchText, withUpstreamDate } from './_base.js';

const CONTENTS = 'https://api.github.com/repos/SWE-bench-Live/swe-bench-live.github.io/contents/';
const RAW = 'https://raw.githubusercontent.com/SWE-bench-Live/swe-bench-live.github.io/main';

export function parseSwebenchLive(jsonl, preferred = 'verified', fallback = 'lite') {
  const rows = jsonl
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const pick = (set) => rows.filter((r) => r.set === set && r.total > 0);
  // ISO dates compare as strings; a set whose rows carry no date reads as ''.
  const newest = (rs) =>
    rs.reduce((m, r) => (typeof r.date === 'string' && r.date > m ? r.date : m), '');
  // Rank whichever of the two sets is still receiving submissions: verified has
  // had 2 rows, both dated 2025-12-31, while lite ran to 2026-10-08 (measured
  // 2026-11-28). Only these two are candidates — the per-language sets (rust,
  // go, …) have other totals and are different boards. Ties and undated rows
  // keep the preferred set.
  const preferredRows = pick(preferred);
  const fallbackRows = pick(fallback);
  const chosen =
    preferredRows.length && newest(fallbackRows) <= newest(preferredRows)
      ? preferredRows
      : fallbackRows;
  // Older rows list the resolved instance ids instead of a count.
  const resolvedCount = (r) => (Array.isArray(r.resolved) ? r.resolved.length : r.resolved);
  return withUpstreamDate(
    chosen
      .map((r) => ({ model_id: r.name, score: (resolvedCount(r) / r.total) * 100 }))
      .filter((e) => e.model_id && Number.isFinite(e.score))
      .sort((a, b) => b.score - a.score)
      .map((e, i) => ({ ...e, rank: i + 1 })),
    newest(chosen),
  );
}

export async function fetchSwebenchLive() {
  const files = await fetchJson(CONTENTS);
  const report = (Array.isArray(files) ? files : [])
    .map((f) => f.name)
    .filter((n) => /^reports-.*\.jsonl$/.test(n))
    .sort()
    .pop();
  if (!report) throw new Error('swebench-live: no reports-*.jsonl found');
  return parseSwebenchLive(await fetchText(`${RAW}/${report}`));
}
