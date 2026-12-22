#!/usr/bin/env node
// Stage 1: Data collection pipeline.
//
// Fetches all sources in parallel, condenses each to ≤8500 tokens,
// builds the feeds snapshot for 11ty, and writes everything to
// data/staging/ for Stage 2 (agent analysis).
//
// Pure Node.js — no LLM dependency.

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
// Side-effect imports — populate the provider registry for runAll
import './fetchers/providers/arxiv-rss.js';
import './fetchers/providers/firecrawl.js';
import './fetchers/providers/github-developers-api.js';
import './fetchers/providers/github-developers-html.js';
import './fetchers/providers/github-search-api.js';
import './fetchers/providers/github-trending-html.js';
import { stageHfTrending } from './fetchers/providers/hf-trending-json.js';
import './fetchers/providers/hn-firebase.js';
import './fetchers/providers/jina-reader.js';
import './fetchers/providers/leaderboard-html.js';
import './fetchers/providers/lobsters-json.js';
import './fetchers/providers/mops-twse-openapi.js';
import './fetchers/providers/native-json.js';
import './fetchers/providers/native-rss.js';
import './fetchers/providers/rsshub.js';

import {
  feedHealthNote,
  fetchMinifluxEntries,
  fetchMinifluxFeedHealth,
} from './fetchers/miniflux.js';
import { runAll } from './fetchers/run-all.js';
import { buildDiscoveries } from './lib/build-discoveries.js';
import { condenseAll } from './lib/condense.js';
import { ACTIVE_THEME } from './lib/config.js';
import { buildFeedRepoItems, extractRepoMentions } from './lib/feed-github-repos.js';
import { loadFeedList } from './lib/feeds-opml.js';
import {
  getContributors,
  getReadmeExcerpt,
  getRecentCommits,
  getRepoTree,
  makeOctokit,
} from './lib/github.js';
import { filterHeadlines, headlineFilterNote } from './lib/headline-filter.js';
import { headlineTerms, loadInterests } from './lib/interests.js';
import { DEFAULT_STAGED_PATH as LEADERBOARD_STAGED_PATH } from './lib/leaderboard-snapshots.js';
import { minifluxConfigured } from './lib/miniflux-client.js';
import { fetchPackageDownloads } from './lib/registry-downloads.js';
import { tagItemScope } from './lib/scope.js';
import {
  buildSectionFeedSlices,
  buildShippedSlice,
  FEED_SECTIONS,
} from './lib/section-condense.js';
import { loadSectionMap } from './lib/section-map.js';
import { loadSeenItems } from './lib/seen-items.js';
import { loadSeenSet } from './lib/seen-repos.js';
import { buildSnapshot } from './lib/snapshot.js';
import { buildSourceDateMap, computeAges } from './lib/source-dates.js';
import { resolveEffectiveSources } from './lib/sources.js';
import { loadStarHistory, recordSnapshot as recordStarSnapshot } from './lib/star-history.js';
import { getCachedTheme } from './lib/theme.js';
import { DiscoveriesStagingSchema } from './schemas/discoveries.js';
import { StagingMetadataSchema } from './schemas/staging.js';

// Feed-type sources are exactly the RSS/Atom + Hacker News chains; everything
// else (github-*, hf-trending, mops, arxiv, leaderboard-*) is a structured
// fetcher mapped to its own bucket below. Derive the set from the resolved
// source registry by itemType rather than maintaining a parallel hardcoded
// list — a hardcoded list silently dropped every theme-overlay feed (phison-blog,
// sk-hynix-news) and any newly-added source that wasn't also added here.
const FEED_ITEM_TYPES = new Set(['rss-post', 'hn-story']);

// Map per-source chain results into the legacy `{feeds, trending, search,
// developers, leaderboards, mops, hf_trending, arxiv}` shape so downstream
// condense / snapshot / scope logic keeps working without per-source rewrite.
// Exported for tests; the isMain guard below keeps the import side-effect-free.
// The one chain behind each structured bucket. Shared by the bucket assembly
// below and by bucketSourceIds, so the mapping has a single definition.
const SINGLE_CHAIN_BUCKETS = {
  trending: 'github-trending',
  search: 'github-search-topics',
  developers: 'github-developers',
  hf_trending: 'hf-trending',
  mops: 'mops-disclosure',
};

// The `arxiv` bucket is two chains: the keyword-query arXiv API and HuggingFace
// Daily Papers (both itemType `arxiv-paper`). hf-daily-papers used to be in
// neither this map nor FEED_ITEM_TYPES, so its ~20 papers/day were fetched and
// then dropped before staging.
const ARXIV_CHAIN = 'arxiv-cs-ai';
const HF_PAPERS_CHAIN = 'hf-daily-papers';
// HF-only papers kept per day (those not already in the keyword-query results).
// Bounds the bucket at <=32 + 15, the same size class as hf_trending's cap.
export const HF_PAPERS_CAP = 15;

const feedIdsOf = (sources) =>
  sources.filter((s) => FEED_ITEM_TYPES.has(s.itemType)).map((s) => s.id);
const leaderboardIdsOf = (sources) =>
  sources.filter((s) => s.itemType === 'leaderboard-entry').map((s) => s.id);

/**
 * Which registry source ids feed each legacy bucket.
 *
 * Written to metadata as `source_chains`. Without it the production notice
 * names one failure twice in two namespaces — the empty bucket (`arxiv`) and
 * the chain that emptied it (`arxiv-cs-ai`) — reading as two problems.
 *
 * @param {object[]} sources - resolved effective sources
 * @returns {Record<string, string[]>}
 */
export function bucketSourceIds(sources) {
  return {
    feeds: feedIdsOf(sources),
    ...Object.fromEntries(Object.entries(SINGLE_CHAIN_BUCKETS).map(([b, id]) => [b, [id]])),
    arxiv: [ARXIV_CHAIN, HF_PAPERS_CHAIN],
    leaderboards: leaderboardIdsOf(sources),
  };
}

// Identity of a paper across the two chains: the arXiv id, else the url.
const paperKey = (p) => p.paper_id ?? p.url;

/**
 * Merge the keyword-query arXiv results with HF Daily Papers into one bucket.
 * Every item carries `source` (its chain id, which is what the tech curator
 * names). A paper in both keeps the arXiv record (it has the abstract and
 * categories) and gains `hf_daily_papers: true`, since HF's editors picked it.
 * HF-only papers are capped at HF_PAPERS_CAP. ok is true when either chain
 * delivered items.
 */
function mergePaperBuckets(results) {
  const arxiv = results[ARXIV_CHAIN] ?? { ok: false, items: [] };
  const hf = results[HF_PAPERS_CHAIN] ?? { ok: false, items: [] };
  const items = (arxiv.items ?? []).map((p) => ({ ...p, source: ARXIV_CHAIN }));
  const byKey = new Map();
  for (const p of items) {
    byKey.set(paperKey(p), p);
    byKey.set(p.url, p);
  }
  let hfOnly = 0;
  for (const p of hf.items ?? []) {
    const seen = byKey.get(paperKey(p)) ?? byKey.get(p.url);
    if (seen) {
      seen.hf_daily_papers = true;
    } else if (hfOnly < HF_PAPERS_CAP) {
      const item = { ...p, source: HF_PAPERS_CHAIN, hf_daily_papers: true };
      items.push(item);
      byKey.set(paperKey(item), item);
      byKey.set(item.url, item);
      hfOnly++;
    }
  }
  return { ...arxiv, ok: items.length > 0, items };
}

export function mapResultsToLegacyShape(results, sources) {
  const feedIds = new Set(feedIdsOf(sources));
  const out = {};
  const feedItems = Object.entries(results)
    .filter(([id]) => feedIds.has(id))
    .flatMap(([, r]) => r.items ?? []);
  // ok must be derived, not asserted: a hardcoded true survived into
  // metadata.sources.feeds → report.meta.source_health, rendering the feed
  // half green on a day it collected nothing (the Miniflux merge later
  // re-derives ok, but only when Miniflux is configured).
  out.feeds = { ok: feedItems.length > 0, items: feedItems };
  for (const [bucket, id] of Object.entries(SINGLE_CHAIN_BUCKETS)) {
    out[bucket] = results[id] ?? { ok: false, items: [] };
  }
  out.arxiv = mergePaperBuckets(results);
  // ok is derived from the chains, not from the item count: the boards are
  // event-driven, so an unchanged board is ok with zero items. A hardcoded true
  // reported {ok: true, count: 0} with every board down.
  const okBoards = leaderboardIdsOf(sources)
    .map((id) => results[id])
    .filter((r) => r?.ok);
  out.leaderboards = {
    ok: okBoards.length > 0,
    items: okBoards.flatMap((r) => r.items ?? []),
  };
  return out;
}

// A board whose upstream's own date is older than this is flagged as stale.
export const LEADERBOARD_STALE_DAYS = 60;
const STALE_NOTE_MAX = 5;

/**
 * One bounded `metadata.degraded` note naming the boards whose upstream
 * stopped updating, e.g. `leaderboards (2/4 stale: swebench-live 156d, bfcl 70d)`.
 * The denominator is the boards that reported an upstream date this run —
 * boards whose parser has no cheap date, and boards that failed, are not
 * assessed and not counted. Returns null when nothing is stale.
 *
 * @param {Record<string, object>} results - runAll results by source id
 * @param {object[]} sources - resolved effective sources
 * @param {string} today - YYYY-MM-DD
 * @returns {string|null}
 */
export function leaderboardStalenessNote(results, sources, today) {
  const dated = leaderboardIdsOf(sources)
    .filter((id) => results[id]?.ok && results[id].meta?.upstream_date)
    .map((id) => ({
      name: id.replace(/^leaderboard-/, ''),
      days: Math.round((Date.parse(today) - Date.parse(results[id].meta.upstream_date)) / 864e5),
    }));
  const stale = dated
    .filter((b) => b.days > LEADERBOARD_STALE_DAYS)
    .sort((a, b) => b.days - a.days);
  if (stale.length === 0) return null;
  const named = stale.slice(0, STALE_NOTE_MAX).map((b) => `${b.name} ${b.days}d`);
  const more = stale.length - named.length;
  if (more > 0) named.push(`+${more} more`);
  return `leaderboards (${stale.length}/${dated.length} stale: ${named.join(', ')})`;
}

/**
 * One `metadata.degraded` note naming the arXiv domain queries that failed
 * while the others still staged papers, e.g.
 * `arxiv-cs-ai (1/4 domain queries failed: storage)`. Null when none failed —
 * and when the whole chain failed, which runAll already reports by chain id.
 *
 * @param {Record<string, object>} results - runAll results by source id
 * @returns {string|null}
 */
export function arxivDomainNote(results) {
  const meta = results[ARXIV_CHAIN]?.ok ? results[ARXIV_CHAIN].meta : null;
  const failed = meta?.failed_domains ?? [];
  if (failed.length === 0) return null;
  const total = Object.keys(meta.domains ?? {}).length;
  return `${ARXIV_CHAIN} (${failed.length}/${total} domain queries failed: ${failed
    .map((f) => f.domain)
    .join(', ')})`;
}

/**
 * One `metadata.degraded` note naming the HF trending lists whose query failed
 * while the others still staged, e.g.
 * `hf-trending (1/4 lists failed: text-to-video)`. Null when none failed, and
 * when the whole chain failed (runAll already reports that by chain id).
 *
 * @param {Record<string, object>} results - runAll results by source id
 * @returns {string|null}
 */
export function hfListNote(results) {
  const r = results['hf-trending'];
  const failed = r?.ok ? (r.meta?.failed_lists ?? []) : [];
  if (failed.length === 0) return null;
  const total = r.meta?.queried_lists?.length ?? failed.length;
  return `hf-trending (${failed.length}/${total} lists failed: ${failed
    .map((f) => f.list)
    .join(', ')})`;
}

const NOTE_NAMES_MAX = 5;
const boundedNames = (names) =>
  [
    ...names.slice(0, NOTE_NAMES_MAX),
    ...(names.length > NOTE_NAMES_MAX ? [`+${names.length - NOTE_NAMES_MAX} more`] : []),
  ].join(', ');

/**
 * One note naming the MOPS listing venue that could not be read while the other
 * was. Without it a day without TPEx looks like a day without TPEx filings.
 *
 * @param {Record<string, object>} results - runAll results by source id
 * @returns {string|null}
 */
export function mopsVenueNote(results) {
  const r = results['mops-disclosure'];
  const failed = r?.ok ? (r.meta?.failed_venues ?? []) : [];
  if (failed.length === 0) return null;
  return `mops-disclosure (${failed.length}/2 venues failed: ${boundedNames(failed)})`;
}

/**
 * One note naming the GitHub topics whose search failed; the provider stays ok
 * as long as half of them answered.
 *
 * @param {Record<string, object>} results - runAll results by source id
 * @returns {string|null}
 */
export function searchTopicNote(results) {
  const r = results['github-search-topics'];
  const failed = r?.ok ? (r.meta?.failed_topics ?? []) : [];
  if (failed.length === 0) return null;
  return `github-search-topics (${failed.length}/${r.meta.topics_total} topic searches failed: ${boundedNames(failed)})`;
}

/**
 * One note naming the sources that a later provider of their chain served. They
 * are ok, but one step closer to being lost: anthropic-news ran on its second
 * provider for weeks before that one failed too on 2026-12-22.
 *
 * @param {Record<string, object>} results - runAll results by source id
 * @param {object[]} sources - resolved effective sources
 * @returns {string|null}
 */
export function fallbackNote(results, sources) {
  const names = sources
    .filter((s) => results[s.id]?.ok && results[s.id].tier_used > 0)
    .map((s) => `${s.id} via ${s.chain[results[s.id].tier_used].provider}`);
  return names.length > 0 ? `backup-provider (${boundedNames(names)})` : null;
}

/**
 * Today's rankings, keyed like the ledger (`data/leaderboard-snapshots.json`),
 * for the publish step to promote. Only boards whose chain returned a ranking
 * appear: a failed or skipped board stages nothing and keeps its ledger entry.
 *
 * @param {Record<string, object>} results - runAll results by source id
 * @param {object[]} sources - resolved effective sources
 * @returns {Record<string, object[]>}
 */
export function stagedLeaderboardSnapshots(results, sources) {
  const out = {};
  for (const id of leaderboardIdsOf(sources)) {
    const snap = results[id]?.ok ? results[id].meta?.snapshot : null;
    if (snap?.key && Array.isArray(snap.ranking)) out[snap.key] = snap.ranking;
  }
  return out;
}

/**
 * Run the headline pre-filter with the active theme's vocabulary.
 *
 * Fail-soft: if the vocabulary cannot be loaded the items pass through
 * unfiltered and `error` says why. A broken interests.yaml must cost a larger
 * prompt, not the three feeds.
 *
 * @param {object[]} items - raw feed items
 * @param {object[]} sources - resolved effective sources
 * @param {() => Promise<string[]>} [loadTerms] - injectable for tests
 * @returns {Promise<{items: object[], stats: object, error?: string}>}
 */
export async function applyHeadlineFilter(
  items,
  sources,
  loadTerms = async () => headlineTerms(await loadInterests()),
) {
  const sourceIds = sources.filter((s) => s.headlineFilter).map((s) => s.id);
  if (sourceIds.length === 0) return { items, stats: {} };
  try {
    return filterHeadlines(items, { sourceIds, terms: await loadTerms() });
  } catch (err) {
    return { items, stats: {}, error: err.message };
  }
}

const TZ = process.env.REPORT_TIMEZONE ?? 'Asia/Taipei';
const ERROR_LOG = 'data/staging/curated/.logs/collect.err.txt';
const SKIP_PUSH = process.env.SKIP_PUSH === '1' || process.argv.includes('--skip-push');

const RUN_ID = randomUUID();
const PIPELINE_VERSION = pipelineVersion();

function todayIn(tz) {
  return new Date().toLocaleDateString('sv-SE', { timeZone: tz });
}

// execFileSync (args array, no shell) instead of execSync (shell string).
// No user input flows here, but defense-in-depth is cheap.
function pipelineVersion() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'unknown';
  }
}

function banner(msg) {
  console.error(`\n[collect ${RUN_ID.slice(0, 8)}] ${new Date().toISOString()} — ${msg}`);
}

async function main() {
  const date = todayIn(TZ);
  banner(`start ${date} (${TZ}) run_id=${RUN_ID} version=${PIPELINE_VERSION}`);

  // Phase 1 — fetch all sources through their provider chains in parallel.
  // Each source has its own ordered chain (e.g. RSSHub → HN Firebase → Jina →
  // Firecrawl for HN), so one tool failure doesn't lose the content.
  banner('fetching sources');
  // Miniflux owns the native-RSS feeds listed in feeds.opml; the chain fetches
  // everything else (HN/Lobsters, RSSHub-only dev-to/anthropic, slow sk-hynix,
  // and all structured sources). If Miniflux isn't configured (e.g. local dev
  // without the stack), fall back to chain-fetching everything so the pipeline
  // still runs.
  const minifluxOn = minifluxConfigured();
  const minifluxIds = minifluxOn ? new Set(loadFeedList().map((f) => f.id)) : new Set();
  const allSources = await resolveEffectiveSources();
  const sources = allSources.filter((s) => !minifluxIds.has(s.id));
  const { results, degraded } = await runAll(sources, {
    date,
    minHealthy: Math.ceil(sources.length / 3),
  });
  const raw = mapResultsToLegacyShape(results, sources);
  if (degraded.length) raw._degraded = degraded;
  // A board that is ok with no rank change looks the same whether its upstream
  // is quiet or has stopped updating; the upstream's own date tells them apart.
  const staleNote = leaderboardStalenessNote(results, sources, date);
  if (staleNote) {
    banner(`leaderboard staleness: ${staleNote}`);
    raw._degraded ??= [];
    raw._degraded.push(staleNote);
  }
  // A failed arXiv domain query leaves the chain ok (the other domains still
  // stage), so it has to be named here or it leaves no trace.
  const hfNote = hfListNote(results);
  if (hfNote) {
    banner(`hf-trending: ${hfNote}`);
    raw._degraded ??= [];
    raw._degraded.push(hfNote);
  }
  const arxivNote = arxivDomainNote(results);
  if (arxivNote) {
    banner(`arxiv: ${arxivNote}`);
    raw._degraded ??= [];
    raw._degraded.push(arxivNote);
  }
  for (const note of [
    mopsVenueNote(results),
    searchTopicNote(results),
    fallbackNote(results, sources),
  ]) {
    if (!note) continue;
    banner(note);
    raw._degraded ??= [];
    raw._degraded.push(note);
  }

  // Pull the native-RSS feed half from Miniflux and merge into the feeds bucket.
  // No chain fallback for these by design (graceful degrade): if Miniflux is down
  // the feed half is thinner that day, but HN/Lobsters/shipped/structured still
  // produce a report (runAll's minHealthy already tolerates degraded sources).
  if (minifluxOn) {
    const mf = await fetchMinifluxEntries();
    if (mf.ok) {
      raw.feeds.items = [...mf.items, ...(raw.feeds.items ?? [])];
      raw.feeds.ok = raw.feeds.items.length > 0;
      banner(`miniflux: +${mf.items.length} native-RSS feed items`);
      // A successful pull says nothing about feeds Miniflux quietly stopped
      // polling, so check them separately. Only on a successful pull: a failed
      // one is already degraded and would just fail this check too.
      const fh = await fetchMinifluxFeedHealth({ knownSources: minifluxIds });
      raw._feedHealth = fh;
      const note = fh.ok ? feedHealthNote(fh) : `miniflux-feed-health (check failed: ${fh.error})`;
      if (note) {
        banner(`miniflux feed health: ${note}`);
        raw._degraded ??= [];
        raw._degraded.push(note);
      }
    } else {
      banner(`miniflux feed pull FAILED (feed half degraded): ${mf.error}`);
      raw._degraded ??= [];
      raw._degraded.push('miniflux-feeds');
    }
  }

  // Phase 2 — build feeds snapshot (committed to data/feeds-snapshot.json for 11ty)
  banner('building snapshot');
  buildSnapshot(raw.feeds);

  // Phase 2a2 — harvest GitHub repos the feeds already surfaced (HN, Lobsters,
  // blogs) as a fourth funnel intake. Topic search and HN's front page barely
  // overlap, so without this the funnel never sees what people are reading
  // about. Fail-soft: a failure here just leaves the pool at its old three
  // sources. Costs ≤2 GitHub-core calls per harvested repo.
  banner('harvesting feed-mentioned repos');
  let feedRepoItems = [];
  try {
    const { mentions, dropped } = extractRepoMentions(raw.feeds.items ?? []);
    if (dropped > 0) {
      banner(`feed-repos: cap dropped ${dropped} mention(s) beyond the limit`);
    }
    const octokit = makeOctokit();
    feedRepoItems = await buildFeedRepoItems({
      mentions,
      fetchRepo: async (fullName) => {
        const [owner, name] = fullName.split('/');
        const { data } = await octokit.rest.repos.get({ owner, repo: name });
        return data;
      },
      fetchReadme: (fullName) => {
        const [owner, name] = fullName.split('/');
        return getReadmeExcerpt(octokit, owner, name, 'feed-repos');
      },
    });
    banner(`feed-repos: ${feedRepoItems.length}/${mentions.length} mentions resolved`);
  } catch (err) {
    banner(`feed-repos: harvest FAILED (funnel falls back to 3 sources): ${err.message}`);
  }

  // Phase 2b — append today's star/fork snapshot for every collected GitHub
  // repo to data/star-history.json (velocity backbone; committed by Stage 4).
  // Zero extra API: the numbers are already in the fetched payloads.
  banner('recording star snapshot');
  const githubItems = [
    ...(raw.trending.items ?? []),
    ...(raw.search.items ?? []),
    ...(raw.developers.items ?? []),
    ...feedRepoItems,
  ];
  const starSnap = recordStarSnapshot(githubItems, date);
  banner(
    starSnap.skipped
      ? 'star-history: SKIPPED — prior ledger unreadable, nothing overwritten'
      : `star-history: recorded ${starSnap.recorded} repos (${starSnap.repos} tracked)`,
  );

  // Phase 2c — run the excellence funnel over today's GitHub candidates and
  // write data/staging/feeds-discoveries.json (observable; not yet rendered —
  // Phase 3 consumes it). Tree fetches hit only velocity-gate survivors.
  banner('building discoveries candidate pool');
  try {
    const octokit = makeOctokit();
    const fetchTree = (item) => {
      const [owner, name] = (item.full_name ?? '').split('/');
      return owner && name
        ? getRepoTree(octokit, owner, name, item.default_branch, 'discoveries')
        : Promise.resolve([]);
    };
    // Behavioral-signal closures (Phase 4) — only the top survivors hit these,
    // so the extra ~2 GitHub-core calls/repo stay well inside the daily budget.
    // npm downloads is public HTTP (no GitHub quota), keyed on the repo name as
    // the package guess; all three are fail-soft.
    const fetchCommits = (item) => {
      const [owner, name] = (item.full_name ?? '').split('/');
      return owner && name
        ? getRecentCommits(octokit, owner, name, 30, 'discoveries')
        : Promise.resolve([]);
    };
    const fetchContributors = (item) => {
      const [owner, name] = (item.full_name ?? '').split('/');
      return owner && name
        ? getContributors(octokit, owner, name, 'discoveries')
        : Promise.resolve([]);
    };
    const fetchDownloads = (item) => {
      const [, name] = (item.full_name ?? '').split('/');
      return fetchPackageDownloads(name);
    };
    const discoveries = await buildDiscoveries({
      items: githubItems,
      history: loadStarHistory(),
      feedItems: raw.feeds.items ?? [],
      // shownBefore: a completed day's full re-run must not treat today's own
      // ledger entries as seen, or the regenerated 新發現 comes out empty.
      seen: loadSeenSet(undefined, { shownBefore: date }),
      todayISO: date,
      fetchTree,
      fetchCommits,
      fetchContributors,
      fetchDownloads,
    });
    discoveries.generated_at = new Date().toISOString();
    DiscoveriesStagingSchema.parse(discoveries);
    mkdirSync('data/staging', { recursive: true });
    writeFileSync(
      'data/staging/feeds-discoveries.json',
      `${JSON.stringify(discoveries, null, 2)}\n`,
    );
    banner(
      `discoveries: ${discoveries.stats.survivors} candidates, ${discoveries.stats.watchlisted} watchlisted, ${discoveries.stats.rejected} rejected (pool ${discoveries.stats.pool})`,
    );
  } catch (err) {
    // Non-fatal: discoveries is an observability artifact in P2, not yet a
    // report input. A funnel failure must not abort an otherwise-good collect.
    banner(`discoveries funnel FAILED (non-fatal in P2): ${err.message}`);
  }

  // Phase 3 — tag scope on RAW items BEFORE condense.
  // Items from global sources get ["global"]; items also matching the theme's
  // phison_overlay (specific source ids or GitHub topics) get
  // ["global", "<theme-name>"]. Tagging here (rather than post-condense) lets
  // condense reserve quota for theme-tagged items so low-star overlay signals
  // (e.g. niche github topics like kv-cache) aren't crowded out by popular
  // global items.
  // Only tag the 4 "core" fetchers — new IA-redesign fetchers (leaderboards,
  // mops, hf_trending, arxiv) bypass condense entirely (written raw to staging).
  const theme = await getCachedTheme(ACTIVE_THEME);
  for (const fetcherKey of ['feeds', 'trending', 'search', 'developers']) {
    if (raw[fetcherKey] && Array.isArray(raw[fetcherKey].items)) {
      raw[fetcherKey].items = raw[fetcherKey].items.map((item) => tagItemScope(item, theme));
    }
  }

  // Phase 4 — condense per-source for prompt-size control (scope-aware)
  banner('condensing');
  const condensed = condenseAll(raw);
  if (condensed.over_budget.length > 0) {
    // Not fatal: this bucket feeds no prompt (see condenseAll). Worth saying so
    // the day it starts mattering again.
    banner(`condense over budget (no prompt reads these): ${condensed.over_budget.join(', ')}`);
  }

  // Phase 4b — section-aware feed slices (sole feed staging after Plan 5 cutover).
  // Built from RAW feed items, which still carry published/score/_scope.
  // Sources with `headlineFilter: true` (high-volume general news desks) keep
  // only items whose title names something the theme follows. Applied here, on
  // the merged feed items, so it covers the Miniflux pull and the chain-fetch
  // fallback alike; the snapshot, source-dates and the discoveries funnel above
  // still see every item. A source filtered down to zero is quiet, not degraded.
  const sectionMap = await loadSectionMap();
  const headline = await applyHeadlineFilter(raw.feeds.items ?? [], allSources);
  if (headline.error) {
    banner(`headline filter SKIPPED (feeds pass unfiltered): ${headline.error}`);
  } else if (Object.keys(headline.stats).length) {
    banner(`headline filter: ${headlineFilterNote(headline.stats)}`);
  }
  const sectionSlices = buildSectionFeedSlices(headline.items, {
    sectionMap,
    date,
    delivered: new Set(Object.keys(headline.stats)),
  });
  const shippedSlice = buildShippedSlice(condensed);

  // Phase 5 — write staging files for Stage 2 (agent analysis)
  banner('writing staging data');
  mkdirSync('data/staging', { recursive: true });

  // source-dates → source-ages (today − published) is derived here in Stage 1 so the
  // synthesize stage no longer has to; computeAges is pure (see lib/source-dates.js).
  const sourceDates = buildSourceDateMap({ feeds: raw.feeds, arxiv: raw.arxiv });

  // New IA-redesign fetchers are written raw (no condense step) since their
  // payloads are small + structured (leaderboards: 5 snapshots; mops: tracked
  // tickers only; hf_trending: 15 global + 10 image/video-list items; arxiv: ≤32 keyword-query papers by domain + ≤15 HF-only).
  const files = {
    'data/staging/leaderboards.json': raw.leaderboards ?? { ok: false, items: [] },
    // Today's rankings, staged for run.sh's publish tail to promote into
    // data/leaderboard-snapshots.json. Written every run (even empty) so a
    // previous run's rankings are never what gets promoted.
    [LEADERBOARD_STAGED_PATH]: stagedLeaderboardSnapshots(results, sources),
    'data/staging/mops.json': raw.mops ?? { ok: false, items: [] },
    'data/staging/hf_trending.json': stageHfTrending(
      raw.hf_trending,
      loadSeenItems(date).ledger,
      date,
    ),
    'data/staging/arxiv.json': raw.arxiv ?? { ok: false, items: [] },
    // Section slices are the sole feed staging (Plan 5 cutover — unified.json
    // and the per-GitHub condensed files are no longer written).
    'data/staging/feeds-pulse.json': sectionSlices.pulse,
    'data/staging/feeds-market.json': sectionSlices.market,
    'data/staging/feeds-tech.json': sectionSlices.tech,
    'data/staging/feeds-shipped.json': shippedSlice,
    // url→published map for the Stage 3.5 faithfulness guard. Built from raw
    // FEED items (GitHub excluded — repo dates ≠ "appeared today"). Captured
    // here because condense drops date fields before the curator/guard see them.
    'data/staging/source-dates.json': sourceDates,
    'data/staging/source-ages.json': computeAges(sourceDates, date),
    'data/staging/metadata.json': {
      date,
      run_id: RUN_ID,
      pipeline_version: PIPELINE_VERSION,
      collected_at: new Date().toISOString(),
      timezone: TZ,
      sources: {
        feeds: { ok: raw.feeds.ok, count: raw.feeds.items?.length ?? 0 },
        trending: { ok: raw.trending.ok, count: raw.trending.items?.length ?? 0 },
        search: { ok: raw.search.ok, count: raw.search.items?.length ?? 0 },
        developers: { ok: raw.developers.ok, count: raw.developers.items?.length ?? 0 },
        leaderboards: {
          ok: raw.leaderboards?.ok ?? false,
          count: raw.leaderboards?.items?.length ?? 0,
        },
        mops: { ok: raw.mops?.ok ?? false, count: raw.mops?.items?.length ?? 0 },
        hf_trending: {
          ok: raw.hf_trending?.ok ?? false,
          count: raw.hf_trending?.items?.length ?? 0,
        },
        arxiv: { ok: raw.arxiv?.ok ?? false, count: raw.arxiv?.items?.length ?? 0 },
      },
      // Per-section feed item counts — observability for the section-slice
      // engine. A sibling of `sources` (NOT a member): every `sources` entry is
      // a {ok,count} health record, and Stage 4 copies that whole object into
      // report meta.source_health, which the report schema types as a uniform
      // {ok,count} map. Keeping this section→count breakdown out of `sources`
      // preserves that invariant.
      feeds_sections: {
        ...Object.fromEntries(FEED_SECTIONS.map((s) => [s, sectionSlices[s].items.length])),
        shipped:
          shippedSlice.trending.length +
          shippedSlice.search.length +
          shippedSlice.developers.length,
      },
      // Which chains feed each bucket. Another sibling of `sources` for the
      // same invariant reason as feeds_sections. Lets the production notice
      // report a degraded chain against the bucket it emptied, instead of
      // naming one failure twice across the two namespaces.
      source_chains: bucketSourceIds(sources),
      // Per-feed Miniflux health (sibling of `sources`, same invariant): the
      // unhealthy feeds behind a `miniflux-feeds (… unhealthy …)` degraded note.
      ...(raw._feedHealth ? { miniflux_feed_health: raw._feedHealth } : {}),
      // Per-source yield of the headline pre-filter (sibling of `sources`,
      // same invariant): how many items each opted-in source delivered, kept
      // and dropped. Bounded by the number of opted-in sources.
      ...(Object.keys(headline.stats).length ? { headline_filter: headline.stats } : {}),
      degraded: raw._degraded ?? [],
    },
  };

  // Validate metadata against schema before writing (contract with Stage 2)
  StagingMetadataSchema.parse(files['data/staging/metadata.json']);

  for (const [path, data] of Object.entries(files)) {
    writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
    console.error(`  ✓ ${path}`);
  }

  // Phase 6 — staging + feeds-snapshot are ephemeral collect outputs.
  // The data branch stays trimmed to public artifacts: reports plus the
  // feeds snapshot that 11ty needs. Stage 4 / run.sh commits those once
  // synthesis succeeds.
  if (SKIP_PUSH) {
    banner('SKIP_PUSH — stopping before exit');
    return;
  }
  banner('staging data is volume-only — nothing to commit at collect stage');
}

// Same CLI-detection idiom as src/lib/snapshot.js: run the pipeline only when
// invoked as `node src/collect.js`, so tests can import the pure helpers.
const isMain = (() => {
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1] ?? '');
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch((err) => {
    // Format ZodError issues for readable log output
    const issues = err.issues?.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    const cause = issues
      ? ['schema validation failed:', ...issues].join('\n')
      : (err.message ?? String(err));
    console.error(`[collect] FATAL: ${issues ? cause : (err.stack ?? cause)}`);
    // For the run state and the notice (src/pipeline/stage-error.js).
    mkdirSync(dirname(ERROR_LOG), { recursive: true });
    writeFileSync(ERROR_LOG, cause);
    process.exit(1);
  });
}
