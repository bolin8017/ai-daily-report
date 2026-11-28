import RSSParser from 'rss-parser';
import { arxivKeywordGroups, loadInterests } from '../../lib/interests.js';
import { defineProvider } from './_registry.js';

const parser = new RSSParser({
  timeout: 20_000,
  headers: { 'User-Agent': 'ai-daily-report/1.0' },
  // rss-parser drops Atom <category term="…"/> unless asked for it; without
  // this every staged paper had `categories: []`.
  customFields: { item: [['category', 'categories', { keepArray: true }]] },
});

// Parse an export-API Atom body the way the provider's own fetch does.
export const parseArxivXml = (xml) => parser.parseString(xml);
const ABSTRACT_MAX_CHARS = 400;
// Keyword-query papers staged per day, shared equally between the domains
// (4 domains x 8) unless interests.yaml gives a domain its own `quota`. HF
// Daily Papers are merged in later by collect, outside it.
export const STAGED_TOTAL = 32;
// A domain stages only papers submitted within this many days of the newest
// paper fetched. Without it a thin domain filled its share by reaching back:
// on 2026-11-28 the storage query matched 78 papers in 14 days and staged 8
// "newest" ones regardless of age. Nothing downstream bounds a paper's age
// (arxiv.json skips condense), so the window lives here.
export const RECENCY_DAYS = 3;
// Papers fetched per domain. Twice the staged total: a domain can be handed
// every slot (the others empty or failed) while up to a full total of its
// newest papers were already counted against earlier domains.
const FETCH_DEPTH = STAGED_TOTAL * 2;
// The default categories; a domain can name its own in interests.yaml
// (`arxiv_domains.<domain>.categories`).
// cs.CV added 2026-11-28: on 2026-11-24, 44 of the 74 cs.CV papers matching
// the diffusion keywords were not cross-listed into the other four.
export const ARXIV_CATEGORIES = ['cs.AI', 'cs.CL', 'cs.LG', 'cs.IR', 'cs.CV'];
// Longest search_query sent in one request. Measured 2026-11-28: the export
// API answers 400 "Request Line is too large (4098 > 4094)" — a 4,081-char
// URL passed, a 4,117-char one failed. 2,000 leaves half of that spare; a
// longer keyword list is split across requests rather than truncated.
export const MAX_QUERY_CHARS = 2000;
const API_BASE = 'https://export.arxiv.org/api/query';
// "In cases where the API needs to be called multiple times in a row, we
// encourage you to play nice and incorporate a 3 second delay in your code."
// https://info.arxiv.org/help/api/user-manual.html
const REQUEST_GAP_MS = 3_000;
const RETRIES = 2;
const RETRY_BASE_DELAY_MS = 3_000;

// arXiv's export API throttles bursts with HTTP 429 (and occasionally 503). It
// asks for ~1 request / 3s, so a transient throttle should be retried with
// exponential backoff rather than failing the whole source on a single 429 —
// the 2026-06-07 run lost arxiv-cs-ai entirely to a one-off 429.
const RETRYABLE_STATUS_RE = /\b(429|503)\b/;

async function fetchFeedWithRetry(fetchFeed, url, { retries, baseDelayMs, sleep }) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetchFeed(url);
    } catch (err) {
      if (attempt >= retries || !RETRYABLE_STATUS_RE.test(err?.message ?? '')) throw err;
      await sleep(baseDelayMs * 2 ** attempt);
    }
  }
}

// One arxiv-API search_query (URL-encoded) from keywords:
//   (abs:"kw1" OR abs:kw2 OR ...) AND (cat:cs.AI OR cat:cs.CL OR ...)
// Phrases are quoted (%22) and the grouping parentheses escaped (%28 %29), as
// the API manual's query-construction appendix prescribes. A hyphenated word
// is a phrase too: unquoted, the hyphen does not bind its parts (measured
// 2026-11-29 over 14 days: abs:out-of-core 24 papers, abs:"out-of-core" 1).
function buildQuery(keywords, cats) {
  const enc = (kw) => {
    const term = /[\s-]/.test(kw) ? `"${kw}"` : kw;
    return `abs:${encodeURIComponent(term).replace(/%20/g, '+')}`;
  };
  const kwClause = `%28${keywords.map(enc).join('+OR+')}%29`;
  const catClause = `%28${cats.map((c) => `cat:${c}`).join('+OR+')}%29`;
  return `${kwClause}+AND+${catClause}`;
}

// The search_query strings that together carry every keyword: one when it fits
// MAX_QUERY_CHARS, otherwise the list is halved until each part fits. No
// keyword is ever dropped. Returns [] when there are no keywords.
export function buildArxivSearchQueries(keywords, opts = {}) {
  const cats = opts.categories ?? ARXIV_CATEGORIES;
  const kws = (keywords ?? []).filter(Boolean);
  if (kws.length === 0) return [];
  const query = buildQuery(kws, cats);
  if (query.length <= MAX_QUERY_CHARS || kws.length === 1) return [query];
  const mid = Math.ceil(kws.length / 2);
  return [
    ...buildArxivSearchQueries(kws.slice(0, mid), opts),
    ...buildArxivSearchQueries(kws.slice(mid), opts),
  ];
}

function parseEntry(entry) {
  const url = entry.link ?? (typeof entry.id === 'string' ? entry.id : (entry.id?.[''] ?? null));
  const paper_id = url?.match(/abs\/([^v]+)/)?.[1] ?? null;
  let authors = [];
  if (Array.isArray(entry.authors)) authors = entry.authors.map((a) => a.name ?? a);
  else if (entry.author) {
    const a = entry.author;
    authors = Array.isArray(a) ? a.map((x) => x.name ?? x) : [a.name ?? a];
  } else if (entry['dc:creator']) authors = String(entry['dc:creator']).split(/,\s*/);
  let cats = [];
  if (Array.isArray(entry.categories)) {
    cats = entry.categories.flatMap((c) => {
      const term = typeof c === 'string' ? c : (c?.$?.term ?? c?._);
      return term ? [term] : [];
    });
  }
  const abstract = (entry.summary ?? entry.contentSnippet ?? entry.content ?? '').trim();
  return {
    paper_id,
    url: url ?? 'https://arxiv.org/',
    title: (entry.title ?? '').trim().replace(/\s+/g, ' '),
    abstract:
      abstract.length > ABSTRACT_MAX_CHARS
        ? `${abstract.slice(0, ABSTRACT_MAX_CHARS)}...`
        : abstract,
    authors,
    categories: cats,
    published: entry.isoDate ?? entry.published ?? entry.pubDate ?? null,
  };
}

export function parseArxivEntries(parsed) {
  return (parsed.items ?? []).map(parseEntry);
}

// Identity of a paper across the domain queries: the arXiv id, else the url.
const paperKey = (p) => p.paper_id ?? p.url;

// "Errors are returned as Atom feeds with a single entry representing the
// error" (API manual 3.4), its id under arxiv.org/api/errors. Without this
// check that entry would be staged as a paper.
function throwOnErrorFeed(parsed) {
  const bad = (parsed.items ?? []).find((e) =>
    /arxiv\.org\/api\/errors/.test(`${e.id ?? ''} ${e.link ?? ''}`),
  );
  if (bad) throw new Error(`arxiv api error: ${(bad.summary ?? bad.title ?? 'unknown').trim()}`);
}

/**
 * Pick the staged papers from the per-domain result lists.
 *
 * Each domain first takes its equal share (`floor(total / domains)`) of its
 * newest papers, in the order given. Slots a thin or failed domain leaves are
 * then handed out one at a time, cycling the domains in that same order. A
 * domain with a `quota` takes at most that many, in both passes: what it gives
 * up is spare for the others, and it never pads the total itself. A
 * paper in several lists is kept once, by the first domain that takes it; its
 * `domains` names every list it appeared in. That is the lists as fetched
 * (the newest FETCH_DEPTH of each domain), so for a busy domain, whose list
 * spans only a few hours, a missing name does not prove the paper would not
 * match that domain's keywords.
 *
 * @param {{domain: string, items: object[], quota?: number}[]} groups - newest-first lists, in precedence order
 * @param {number} total - papers to stage across all domains
 * @returns {object[]} staged papers, grouped by domain in the given order
 */
export function allocateByDomain(groups, total) {
  const matched = new Map();
  for (const g of groups) {
    for (const p of g.items) {
      const k = paperKey(p);
      if (!matched.has(k)) matched.set(k, []);
      if (!matched.get(k).includes(g.domain)) matched.get(k).push(g.domain);
    }
  }
  const taken = new Set();
  const staged = groups.map(() => []);
  const cursor = groups.map(() => 0);
  const takeNext = (gi) => {
    const { domain, items } = groups[gi];
    while (cursor[gi] < items.length) {
      const p = items[cursor[gi]++];
      const k = paperKey(p);
      if (taken.has(k)) continue;
      taken.add(k);
      staged[gi].push({ ...p, domain, domains: matched.get(k) });
      return true;
    }
    return false;
  };

  const share = groups.length > 0 ? Math.floor(total / groups.length) : 0;
  const full = (gi) => staged[gi].length >= (groups[gi].quota ?? Number.POSITIVE_INFINITY);
  for (let gi = 0; gi < groups.length; gi++) {
    const first = groups[gi].quota ?? share;
    for (let n = 0; n < first && taken.size < total; n++) if (!takeNext(gi)) break;
  }
  for (let progressed = true; progressed && taken.size < total; ) {
    progressed = false;
    for (let gi = 0; gi < groups.length && taken.size < total; gi++) {
      if (!full(gi) && takeNext(gi)) progressed = true;
    }
  }
  return staged.flat();
}

/**
 * Drop the papers submitted more than `days` before the newest paper in any
 * list. The window is counted from that paper, not from the clock: arXiv
 * announces nothing over a weekend or holiday, so on 2026-11-28 the newest
 * paper of every domain was three days old. A paper whose date cannot be read
 * is kept.
 *
 * @param {{domain: string, items: object[]}[]} groups
 * @param {number} [days]
 * @returns {{domain: string, items: object[]}[]} the groups, other fields untouched
 */
export function dropStale(groups, days = RECENCY_DAYS) {
  const time = (p) => Date.parse(p.published ?? '');
  const times = groups.flatMap((g) => g.items.map(time)).filter(Number.isFinite);
  if (times.length === 0) return groups;
  const cutoff = Math.max(...times) - days * 86_400_000;
  return groups.map((g) => ({
    ...g,
    items: g.items.filter((p) => !(time(p) < cutoff)),
  }));
}

const byNewest = (a, b) => String(b.published ?? '').localeCompare(String(a.published ?? ''));

export async function arxivRssProvider(cfg = {}, ctx = {}) {
  let groups = cfg.groups;
  if (!groups) {
    try {
      groups = arxivKeywordGroups(await loadInterests());
    } catch (err) {
      return { ok: false, items: [], error: `interests load failed: ${err.message}` };
    }
  }
  // One request per domain (more only if a domain's keywords outgrow one URL).
  const requests = groups.flatMap((g) =>
    buildArxivSearchQueries(g.keywords, {
      categories: g.categories ?? cfg.categories,
    }).map((query) => ({
      domain: g.domain,
      query,
    })),
  );
  if (requests.length === 0) {
    return { ok: false, items: [], error: 'no arxiv keywords (all interests off?)' };
  }

  const fetchFeed = ctx._fetchFeed ?? ((u) => parser.parseURL(u));
  const sleep = ctx._sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const lists = new Map(groups.map((g) => [g.domain, []]));
  const errors = new Map();
  for (let i = 0; i < requests.length; i++) {
    const { domain, query } = requests[i];
    if (i > 0) await sleep(REQUEST_GAP_MS);
    // A domain is all-or-nothing: half its keywords would pass for the whole.
    if (errors.has(domain)) continue;
    const url = `${API_BASE}?search_query=${query}&start=0&max_results=${FETCH_DEPTH}&sortBy=submittedDate&sortOrder=descending`;
    try {
      const parsed = await fetchFeedWithRetry(fetchFeed, url, {
        retries: cfg.retries ?? RETRIES,
        baseDelayMs: cfg.retryDelayMs ?? RETRY_BASE_DELAY_MS,
        sleep,
      });
      throwOnErrorFeed(parsed);
      lists.get(domain).push(...parseArxivEntries(parsed));
    } catch (err) {
      errors.set(domain, err.message);
      lists.set(domain, []);
    }
  }

  const failed = [...errors].map(([domain, error]) => ({ domain, error }));
  if (failed.length === groups.length) {
    return {
      ok: false,
      items: [],
      error: `all ${failed.length} arxiv domain queries failed: ${failed
        .map((f) => `${f.domain}: ${f.error}`)
        .join('; ')}`,
    };
  }

  // A split domain's parts arrive as separate newest-first lists: dedupe and
  // re-sort them into one before cutting to the fetch depth.
  const fetched = groups.map(({ domain, quota }) => {
    const seen = new Set();
    const items = lists
      .get(domain)
      .filter((p) => !seen.has(paperKey(p)) && seen.add(paperKey(p)))
      .sort(byNewest)
      .slice(0, FETCH_DEPTH);
    return { domain, items, quota };
  });
  // Stale matches go before the slots are shared out, so a thin domain's
  // unused share is redistributed rather than filled with old papers.
  const recent = dropStale(fetched);
  const items = allocateByDomain(recent, STAGED_TOTAL);
  return {
    ok: items.length > 0,
    items,
    // run-chain forwards only `meta`, so this is what reaches collect's results.
    meta: {
      domains: Object.fromEntries(
        fetched.map((g, gi) => [
          g.domain,
          {
            fetched: g.items.length,
            recent: recent[gi].items.length,
            staged: items.filter((p) => p.domain === g.domain).length,
          },
        ]),
      ),
      failed_domains: failed,
    },
  };
}

defineProvider('arxiv-rss', arxivRssProvider);
