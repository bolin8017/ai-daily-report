import { getReadmeExcerpt, makeOctokit } from '../../lib/github.js';
import { githubTopicsForDate, loadInterests } from '../../lib/interests.js';
import { defineProvider } from './_registry.js';

const LOG_PREFIX = 'github-search';
const MIN_STARS = 40;
const CREATED_WINDOW_DAYS = 30;
const README_BATCH_SIZE = 5;

export async function resolveSearchTopics(dateString, theme) {
  const reg = await loadInterests(theme);
  return githubTopicsForDate(reg, dateString);
}

function todayInTz() {
  const tz = process.env.REPORT_TIMEZONE ?? 'Asia/Taipei';
  return new Date().toLocaleDateString('sv-SE', { timeZone: tz });
}

function createdSinceISO() {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - CREATED_WINDOW_DAYS);
  return d.toISOString().slice(0, 10);
}

// GitHub's search API returns at most 100 results per page (`per_page` max
// 100), so one call can see 4x deeper than the 25 we keep. That depth is what
// lets the owner cap below refill the slots it frees without a second call.
// https://docs.github.com/en/rest/search/search#search-repositories
const SEARCH_PAGE_SIZE = 100;
// Results kept per topic after the owner cap.
export const TOPIC_LIMIT = 25;
// One account may hold at most this many slots of a topic's kept results.
// Measured 2026-11-28: a single owner's reseller repos held 13 of 25 slots for
// `text-to-image` (9-10 for three other image/video topics); they all die at
// the funnel's gates, so the slots were lost before the funnel ever ran. The
// cap lives here, not in the funnel, because the loss is in pool composition.
export const MAX_PER_OWNER = 2;

function ownerOf(r) {
  return (r.owner?.login ?? (r.full_name || '').split('/')[0]).toLowerCase();
}

// Walk the ranked page top-down, keeping at most `perOwner` per owner until
// `limit` are kept. `capped` counts the results skipped on the way, i.e. the
// slots the cap freed; over-quota results ranked below the cut are not counted
// because they never held a slot.
export function capPerOwner(rawItems, { perOwner, limit }) {
  const kept = [];
  const perOwnerCount = new Map();
  let capped = 0;
  for (const r of rawItems) {
    if (kept.length >= limit) break;
    const owner = ownerOf(r);
    const n = perOwnerCount.get(owner) ?? 0;
    if (n >= perOwner) {
      capped++;
      continue;
    }
    perOwnerCount.set(owner, n + 1);
    kept.push(r);
  }
  return { kept, capped };
}

// One search call per topic. Returns `{ items, owner_capped }`, or null when
// the search itself fails.
export async function searchTopic(octokit, topic, since) {
  const q = `topic:${topic} stars:>${MIN_STARS} created:>${since}`;
  try {
    const { data } = await octokit.rest.search.repos({
      q,
      sort: 'stars',
      order: 'desc',
      per_page: SEARCH_PAGE_SIZE,
    });

    // Cap before enriching: the README fetch is one GitHub-core call per repo,
    // so it must run on the kept repos only, never on the whole 100-result page.
    const { kept: rawItems, capped } = capPerOwner(data.items || [], {
      perOwner: MAX_PER_OWNER,
      limit: TOPIC_LIMIT,
    });
    if (capped > 0) {
      console.error(
        `[${LOG_PREFIX}] topic="${topic}" owner cap removed ${capped} result(s) (max ${MAX_PER_OWNER}/owner), kept ${rawItems.length}`,
      );
    }
    const items = [];

    for (let i = 0; i < rawItems.length; i += README_BATCH_SIZE) {
      const batch = rawItems.slice(i, i + README_BATCH_SIZE);
      const enriched = await Promise.all(
        batch.map(async (r) => {
          const [owner, name] = (r.full_name || '').split('/');
          const readmeExcerpt =
            owner && name ? await getReadmeExcerpt(octokit, owner, name, LOG_PREFIX) : '';
          return {
            source: 'github-search',
            topic,
            full_name: r.full_name || '',
            url: r.html_url || '',
            description: r.description || '',
            language: r.language,
            stars: r.stargazers_count || 0,
            forks: r.forks_count || 0,
            open_issues: r.open_issues_count || 0,
            created_at: r.created_at || '',
            pushed_at: r.pushed_at || '',
            readme_excerpt: readmeExcerpt,
            default_branch: r.default_branch || null,
            license: r.license?.spdx_id ?? null,
            fork: r.fork ?? false,
          };
        }),
      );
      items.push(...enriched);
    }

    return { items, owner_capped: capped };
  } catch (err) {
    console.error(`[${LOG_PREFIX}] topic="${topic}" failed: ${err.message}`);
    return null;
  }
}

export async function githubSearchApiProvider(_cfg, _ctx) {
  const topics = await resolveSearchTopics(todayInTz());
  if (topics.length === 0) {
    return { ok: true, items: [] };
  }
  const octokit = makeOctokit();
  const since = createdSinceISO();
  const allItems = [];
  let topicsOk = 0;
  let topicsTotal = 0;
  const failedTopics = [];
  // Per-topic removals by the owner cap (topics with none are omitted).
  const ownerCapped = {};
  let ownerCappedTotal = 0;

  for (const topic of topics) {
    if (!topic) continue;
    topicsTotal++;
    const res = await searchTopic(octokit, topic, since);
    if (res !== null) {
      topicsOk++;
      allItems.push(...res.items);
      if (res.owner_capped > 0) {
        ownerCapped[topic] = res.owner_capped;
        ownerCappedTotal += res.owner_capped;
      }
    } else {
      failedTopics.push(topic);
    }
  }
  console.error(
    `[${LOG_PREFIX}] owner cap: ${ownerCappedTotal} result(s) removed across ${Object.keys(ownerCapped).length}/${topicsTotal} topics`,
  );
  const okThreshold = Math.max(1, Math.ceil(topicsTotal / 2));
  return {
    ok: topicsOk >= okThreshold,
    items: allItems,
    // run-chain forwards only `meta`, so this is what reaches collect's results.
    meta: {
      owner_capped: ownerCapped,
      owner_capped_total: ownerCappedTotal,
      topics_total: topicsTotal,
      failed_topics: failedTopics,
    },
  };
}

defineProvider('github-search-api', githubSearchApiProvider);
