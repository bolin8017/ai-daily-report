import { shareTiedRanks } from '../../lib/leaderboard-snapshots.js';
import { BENCH_LEADERBOARD_URL } from '../../lib/leaderboard-urls.js';
import { defineProvider } from './_registry.js';
import { diffSnapshots, loadPrevSnapshot } from './leaderboards-parsers/_base.js';
import { fetchArtificialAnalysis } from './leaderboards-parsers/artificial-analysis.js';
import { fetchBfcl } from './leaderboards-parsers/bfcl.js';
import { fetchEpoch } from './leaderboards-parsers/epoch.js';
import { fetchGaia } from './leaderboards-parsers/gaia.js';
import { fetchLmarena } from './leaderboards-parsers/lmarena.js';
import { fetchSwebenchLive } from './leaderboards-parsers/swebench-live.js';
import { fetchTau2 } from './leaderboards-parsers/tau2.js';

// mteb + pinchbench dropped 2026-05-25: MTEB no longer publishes a precomputed
// ranking (the leaderboard is computed client-side by the mteb package), and
// pinchbench exposes no stable API (data only lives in its Next.js RSC stream).
// Both would require exactly the fragile scraping this provider moved away from.
// ocrbench + aider + swebench dropped 2026-06-15: unreliable / low signal;
// replaced incrementally by the leaderboard-redesign branch.
const FETCHERS = {
  'artificial-analysis': fetchArtificialAnalysis,
  bfcl: fetchBfcl,
  epoch: (cfg) => fetchEpoch(cfg.benchmark),
  lmarena: fetchLmarena,
  'swebench-live': fetchSwebenchLive,
  tau2: fetchTau2,
  gaia: fetchGaia,
};

export async function leaderboardHtmlProvider(cfg, _ctx) {
  const fetcher = FETCHERS[cfg.parser];
  if (!fetcher) {
    return { ok: false, items: [], error: `unknown leaderboard parser: ${cfg.parser}` };
  }
  // cfg.bench lets multiple boards share the same parser (e.g. epoch) while
  // keeping distinct snapshot keys and output bench fields. Single-board parsers
  // omit cfg.bench and fall back to cfg.parser — fully backward compatible.
  const benchKey = cfg.bench ?? cfg.parser;
  // cfg.snapshot re-bases a board whose upstream or ranked subset was replaced
  // (different model ids, a different population): the ledger entry under the
  // old key is not comparable, so the board reads and stages a new key while
  // keeping its bench name and url. Its first ranking under that key is a
  // baseline, not news — the board has been seen before — so it emits nothing.
  const snapshotKey = cfg.snapshot ?? benchKey;
  try {
    const fetched = await fetcher(cfg);
    // A board that was never attempted (optional API key absent) is not a
    // failure: ok keeps it out of metadata.degraded, and no snapshot is touched.
    if (fetched?.skipped) {
      return { ok: true, items: [], meta: { skipped: fetched.skipped } };
    }
    if (!fetched || fetched.length === 0) {
      return { ok: false, items: [], error: 'no rankings parsed' };
    }
    const ranking = shareTiedRanks(fetched);
    // The ledger is the ranking as of the last PUBLISHED report, and this
    // provider never writes it: the fresh ranking travels back in meta.snapshot,
    // collect stages it, and the publish step promotes it. Advancing it here
    // let every run that failed after collect consume that day's rank changes.
    const prev = await loadPrevSnapshot(snapshotKey);
    const meta = { snapshot: { key: snapshotKey, ranking } };
    // The upstream's own freshness date, where the parser could read one (see
    // withUpstreamDate): collect flags a board whose upstream stopped updating,
    // which "ok, no rank change" alone cannot tell from a quiet day.
    if (fetched.upstream_date) meta.upstream_date = fetched.upstream_date;
    if (cfg.snapshot && !prev?.length) {
      return { ok: true, items: [], meta };
    }
    const d = diffSnapshots(prev, ranking);

    // Event-driven: a board with no new top-5 entrant and no rank movement is a
    // non-event (e.g. BFCL frozen since 2026-04) — do not hand the curator a
    // "maintains leadership" item to write. Cold-start (prev===null) yields a
    // full new_top_5, so a board still surfaces the first time we ever see it.
    const changed = (d.new_top_5?.length ?? 0) > 0 || (d.rank_changes?.length ?? 0) > 0;
    if (!changed) {
      return { ok: true, items: [], meta };
    }
    return {
      ok: true,
      meta,
      items: [
        {
          bench: benchKey,
          // Canonical leaderboard link, stamped from the single source of truth
          // so the curator never has to (and never should) invent one.
          url: BENCH_LEADERBOARD_URL[benchKey],
          fetched_at: new Date().toISOString(),
          ...d,
        },
      ],
    };
  } catch (err) {
    return { ok: false, items: [], error: err.message };
  }
}

defineProvider('leaderboard-html', leaderboardHtmlProvider);
