import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  ARXIV_CATEGORIES,
  allocateByDomain,
  arxivRssProvider,
  buildArxivSearchQueries,
  dropStale,
  MAX_QUERY_CHARS,
  parseArxivEntries,
  parseArxivXml,
  RECENCY_DAYS,
  STAGED_TOTAL,
} from '../src/fetchers/providers/arxiv-rss.js';
import { arxivKeywordGroups, loadInterests } from '../src/lib/interests.js';
import { ARXIV_DOMAINS } from '../src/schemas/interests.js';

const abs = (q) => (q.match(/abs:/g) || []).length;

describe('buildArxivSearchQueries', () => {
  it('ORs quoted keywords across abstract and ANDs the categories, cs.CV included', () => {
    const [q, ...rest] = buildArxivSearchQueries(['kv cache', 'retrieval']);
    expect(rest).toEqual([]);
    expect(q).toBe(
      '%28abs:%22kv+cache%22+OR+abs:retrieval%29+AND+' +
        '%28cat:cs.AI+OR+cat:cs.CL+OR+cat:cs.LG+OR+cat:cs.IR+OR+cat:cs.CV%29',
    );
    expect(ARXIV_CATEGORIES).toContain('cs.CV');
  });

  it('sends every keyword: 80 keywords stay 80, in one query when they fit', () => {
    const many = Array.from({ length: 80 }, (_, i) => `kw${i}`);
    const queries = buildArxivSearchQueries(many);
    expect(queries).toHaveLength(1);
    expect(abs(queries[0])).toBe(80);
  });

  it('splits a query over the length limit instead of dropping keywords', () => {
    const many = Array.from({ length: 400 }, (_, i) => `keyword number ${i}`);
    const queries = buildArxivSearchQueries(many);
    expect(queries.length).toBeGreaterThan(1);
    for (const q of queries) expect(q.length).toBeLessThanOrEqual(MAX_QUERY_CHARS);
    expect(queries.reduce((n, q) => n + abs(q), 0)).toBe(400);
    // Each keyword lands in exactly one of the split queries.
    for (const i of [0, 199, 200, 399]) {
      const hits = queries.filter((q) => q.includes(`%22keyword+number+${i}%22`));
      expect(hits).toHaveLength(1);
    }
  });

  // Measured 2026-11-29 (14 days, 10 categories): unquoted abs:out-of-core
  // matched 24 papers, the quoted phrase 1; flash-based 23 vs 2;
  // memory-constrained 42 vs 4. Unquoted, the hyphen does not bind the words.
  it('quotes a hyphenated keyword so it is searched as a phrase', () => {
    const [q] = buildArxivSearchQueries(['out-of-core', 'CXL'], { categories: ['cs.AR'] });
    expect(q).toBe('%28abs:%22out-of-core%22+OR+abs:CXL%29+AND+%28cat:cs.AR%29');
  });

  it('returns no query for an empty keyword list', () => {
    expect(buildArxivSearchQueries([])).toEqual([]);
  });

  it('fits each shipped domain in one request with no keyword left out', async () => {
    const groups = arxivKeywordGroups(await loadInterests('ai-builder'));
    for (const g of groups) {
      const queries = buildArxivSearchQueries(g.keywords);
      expect(queries).toHaveLength(1);
      expect(abs(queries[0])).toBe(g.keywords.length);
    }
  });
});

describe('parseArxivEntries', () => {
  it('maps Atom entries to the arxiv item shape and truncates the abstract', () => {
    const parsed = {
      items: [
        {
          title: '  A  Title ',
          summary: 'x'.repeat(500),
          link: 'https://arxiv.org/abs/2406.00001',
          authors: [{ name: 'Jane Doe' }],
          categories: ['cs.LG'],
          isoDate: '2026-06-05T00:00:00Z',
        },
      ],
    };
    const items = parseArxivEntries(parsed);
    expect(items[0].paper_id).toBe('2406.00001');
    expect(items[0].title).toBe('A Title');
    expect(items[0].abstract.length).toBeLessThanOrEqual(403);
    expect(items[0].abstract.endsWith('...')).toBe(true);
    expect(items[0].url).toBe('https://arxiv.org/abs/2406.00001');
    expect(items[0].published).toBe('2026-06-05T00:00:00Z');
    expect(items[0].authors).toEqual(['Jane Doe']);
  });
});

// `n` papers newest-first, ids `<prefix><i>`.
const papers = (prefix, n) =>
  Array.from({ length: n }, (_, i) => ({ paper_id: `${prefix}${i}`, url: `u/${prefix}${i}` }));
const ids = (items, domain) => items.filter((p) => p.domain === domain).map((p) => p.paper_id);

describe('parseArxivXml + parseArxivEntries on a real response', () => {
  it('reads the id, date and the Atom category terms', async () => {
    const [first] = parseArxivEntries(await parseFixture('generation'));
    expect(first.paper_id).toBe('2611.34944');
    expect(first.url).toBe('https://arxiv.org/abs/2611.34944v1');
    expect(first.categories).toEqual(['cs.CV']);
    expect(first.published).toMatch(/^2026-11-25T/);
  });
});

describe('allocateByDomain', () => {
  it('gives each domain an equal quota of its newest papers', () => {
    const items = allocateByDomain(
      [
        { domain: 'generation', items: papers('g', 10) },
        { domain: 'efficiency', items: papers('e', 10) },
        { domain: 'agents', items: papers('a', 10) },
        { domain: 'storage', items: papers('s', 10) },
      ],
      8,
    );
    expect(items.map((p) => p.paper_id)).toEqual(['g0', 'g1', 'e0', 'e1', 'a0', 'a1', 's0', 's1']);
    expect(items.every((p) => p.domains.length === 1 && p.domains[0] === p.domain)).toBe(true);
  });

  it("hands a thin domain's unused quota to the others, one each in domain order", () => {
    const items = allocateByDomain(
      [
        { domain: 'generation', items: papers('g', 10) },
        { domain: 'efficiency', items: papers('e', 10) },
        { domain: 'agents', items: papers('a', 10) },
        { domain: 'storage', items: papers('s', 1) },
      ],
      12,
    );
    expect(items).toHaveLength(12);
    // quota 3 each; storage has 1, so 2 spare: one to generation, one to efficiency.
    expect(ids(items, 'generation')).toEqual(['g0', 'g1', 'g2', 'g3']);
    expect(ids(items, 'efficiency')).toEqual(['e0', 'e1', 'e2', 'e3']);
    expect(ids(items, 'agents')).toEqual(['a0', 'a1', 'a2']);
    expect(ids(items, 'storage')).toEqual(['s0']);
  });

  it('stages fewer than the total when every domain runs dry, never padding', () => {
    const items = allocateByDomain(
      [
        { domain: 'generation', items: papers('g', 3) },
        { domain: 'efficiency', items: [] },
      ],
      8,
    );
    expect(items.map((p) => p.paper_id)).toEqual(['g0', 'g1', 'g2']);
  });

  it('keeps a multi-domain paper once, counted against the first domain, listing all', () => {
    const shared = { paper_id: 'x', url: 'u/x' };
    const items = allocateByDomain(
      [
        { domain: 'generation', items: [shared, ...papers('g', 5)] },
        { domain: 'efficiency', items: [shared, ...papers('e', 5)] },
        { domain: 'agents', items: papers('a', 5) },
        { domain: 'storage', items: [...papers('s', 1), shared] },
      ],
      8,
    );
    const x = items.filter((p) => p.paper_id === 'x');
    expect(x).toHaveLength(1);
    expect(x[0].domain).toBe('generation');
    expect(x[0].domains).toEqual(['generation', 'efficiency', 'storage']);
    // efficiency does not lose a slot to the duplicate: it takes its next two.
    expect(ids(items, 'efficiency')).toEqual(['e0', 'e1']);
    expect(items).toHaveLength(8);
  });

  it('lets a later domain keep a shared paper the earlier domain did not reach', () => {
    const shared = { paper_id: 'x', url: 'u/x' };
    const items = allocateByDomain(
      [
        { domain: 'generation', items: [...papers('g', 5), shared] }, // rank 6, past the quota
        { domain: 'efficiency', items: [shared, ...papers('e', 5)] },
      ],
      4,
    );
    const x = items.find((p) => p.paper_id === 'x');
    expect(x.domain).toBe('efficiency');
    expect(x.domains).toEqual(['generation', 'efficiency']);
    expect(ids(items, 'generation')).toEqual(['g0', 'g1']);
  });
});

describe('allocateByDomain with a per-domain quota', () => {
  const groups = (storage) => [
    { domain: 'generation', items: papers('g', 10) },
    { domain: 'efficiency', items: papers('e', 10) },
    { domain: 'agents', items: papers('a', 10) },
    { domain: 'storage', items: papers('s', 10), ...storage },
  ];

  it('caps the domain at its quota and hands the slots it gives up to the others', () => {
    const items = allocateByDomain(groups({ quota: 1 }), 12);
    expect(items).toHaveLength(12);
    // 3 each by default; storage is capped at 1, its 2 spare go in domain order.
    expect(ids(items, 'generation')).toEqual(['g0', 'g1', 'g2', 'g3']);
    expect(ids(items, 'efficiency')).toEqual(['e0', 'e1', 'e2', 'e3']);
    expect(ids(items, 'agents')).toEqual(['a0', 'a1', 'a2']);
    expect(ids(items, 'storage')).toEqual(['s0']);
  });

  it('never lets a capped domain pad the total when the others run dry', () => {
    const items = allocateByDomain(
      [
        { domain: 'generation', items: papers('g', 2) },
        { domain: 'storage', items: papers('s', 10), quota: 3 },
      ],
      12,
    );
    expect(ids(items, 'generation')).toEqual(['g0', 'g1']);
    expect(ids(items, 'storage')).toEqual(['s0', 's1', 's2']);
  });

  it('leaves the other domains their default share and their turn at spare slots', () => {
    const items = allocateByDomain(
      [
        { domain: 'generation', items: papers('g', 1) },
        { domain: 'efficiency', items: papers('e', 10) },
        { domain: 'agents', items: papers('a', 10) },
        { domain: 'storage', items: papers('s', 10), quota: 2 },
      ],
      12,
    );
    // default share 3; generation has 1 (2 spare), storage gives up 1: 3 spare.
    expect(ids(items, 'efficiency')).toEqual(['e0', 'e1', 'e2', 'e3', 'e4']);
    expect(ids(items, 'agents')).toEqual(['a0', 'a1', 'a2', 'a3']);
    expect(ids(items, 'storage')).toEqual(['s0', 's1']);
  });

  it('stops at the total even when the quotas add up to more', () => {
    const items = allocateByDomain(
      [
        { domain: 'generation', items: papers('g', 10), quota: 6 },
        { domain: 'storage', items: papers('s', 10), quota: 6 },
      ],
      8,
    );
    expect(items).toHaveLength(8);
    expect(ids(items, 'storage')).toEqual(['s0', 's1']);
  });
});

describe('dropStale', () => {
  const at = (id, published) => ({ paper_id: id, url: `u/${id}`, published });

  it('drops papers older than the window, counted back from the newest paper fetched', () => {
    const out = dropStale(
      [
        { domain: 'agents', items: [at('a0', '2026-11-25T18:59:58Z')] },
        {
          domain: 'storage',
          quota: 3,
          items: [
            at('s0', '2026-11-24T10:00:00Z'),
            at('s1', '2026-11-22T19:00:00Z'), // 2 d 23 h 59 m 58 s before a0: kept
            at('s2', '2026-11-22T18:59:00Z'), // just over 3 days: dropped
            at('s3', '2026-11-16T00:00:00Z'),
          ],
        },
      ],
      3,
    );
    expect(out.map((g) => g.items.map((p) => p.paper_id))).toEqual([['a0'], ['s0', 's1']]);
    expect(out[1].quota).toBe(3);
  });

  // arXiv announces nothing over a weekend or holiday: on 2026-11-28 the
  // newest paper of every domain was from 2026-11-25. A window counted from the
  // clock would have emptied all four domains.
  it('is anchored on the newest paper, not on the clock', () => {
    const out = dropStale(
      [
        {
          domain: 'agents',
          items: [at('a0', '2020-01-05T00:00:00Z'), at('a1', '2020-01-01T00:00:00Z')],
        },
      ],
      3,
    );
    expect(out[0].items.map((p) => p.paper_id)).toEqual(['a0']);
  });

  it('keeps a paper whose date cannot be read, and everything when no date can', () => {
    const undated = [{ domain: 'agents', items: [at('a0', null), at('a1', 'not a date')] }];
    expect(dropStale(undated, 3)).toEqual(undated);
    const mixed = dropStale(
      [{ domain: 'agents', items: [at('a0', '2026-11-25T00:00:00Z'), at('a1', null)] }],
      3,
    );
    expect(mixed[0].items).toHaveLength(2);
  });

  it('uses a 3-day window by default', () => {
    expect(RECENCY_DAYS).toBe(3);
  });
});

// Real export.arxiv.org responses, cut to a few entries per domain (captured
// 2026-11-28 with the then-shipped keyword groups, max_results=64). `error.xml`
// is the body of an HTTP 500 the API returned for max_results=0. `storage.xml`
// was re-captured 2026-11-29 with the re-cut storage keywords and categories:
// three papers of 2026-11-23/24 and one of 2026-11-19, which is more than
// RECENCY_DAYS older than the newest paper in the other fixtures (2026-11-25).
const fixtureXml = (name) => readFileSync(`tests/fixtures/arxiv/${name}.xml`, 'utf8');
const parseFixture = (name) => parseArxivXml(fixtureXml(name));
const noSleep = async () => {};

// A fetchFeed that serves a fixture per domain, keyed by a keyword unique to
// that domain's query.
const MARKERS = {
  generation: 'abs:%22latent+diffusion%22',
  efficiency: 'abs:quantization',
  agents: 'abs:%22model+context+protocol%22',
  storage: 'abs:CXL',
};
const domainOfUrl = (url) => ARXIV_DOMAINS.find((d) => url.includes(MARKERS[d]));
const fixtureFetch = (overrides = {}) =>
  vi.fn(async (url) => {
    const domain = domainOfUrl(url);
    if (overrides[domain]) return overrides[domain](url);
    return parseFixture(domain);
  });

describe('arxivRssProvider (one query per domain)', () => {
  it('sends one request per domain with every keyword, spaced 3 s apart', async () => {
    const groups = arxivKeywordGroups(await loadInterests('ai-builder'));
    const fetchFeed = fixtureFetch();
    const sleep = vi.fn(noSleep);
    const res = await arxivRssProvider({}, { _fetchFeed: fetchFeed, _sleep: sleep });

    expect(res.ok).toBe(true);
    const urls = fetchFeed.mock.calls.map(([u]) => u);
    expect(urls.map(domainOfUrl)).toEqual(ARXIV_DOMAINS);
    expect(urls.map(abs)).toEqual(groups.map((g) => g.keywords.length));
    for (const u of urls) {
      expect(u).toContain('export.arxiv.org/api/query?search_query=');
      expect(u).toContain('cat:cs.CV');
      expect(u).toContain('sortBy=submittedDate&sortOrder=descending');
    }
    // A pause between requests, none before the first or after the last.
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([3000, 3000, 3000]);
  });

  it('stages real papers with their domain; a paper in two fixtures is kept once', async () => {
    const res = await arxivRssProvider({}, { _fetchFeed: fixtureFetch(), _sleep: noSleep });
    const idsStaged = res.items.map((p) => p.paper_id);
    expect(new Set(idsStaged).size).toBe(idsStaged.length);
    expect(res.items.length).toBeLessThanOrEqual(STAGED_TOTAL);
    for (const p of res.items) {
      expect(ARXIV_DOMAINS).toContain(p.domain);
      expect(p.domains).toContain(p.domain);
      expect(p.title.length).toBeGreaterThan(0);
      expect(p.url).toMatch(/^https?:\/\/arxiv\.org\/abs\//);
    }
    // Every domain's fixture contributes.
    expect(new Set(res.items.map((p) => p.domain))).toEqual(new Set(ARXIV_DOMAINS));
    const multi = res.items.filter((p) => p.domains.length > 1);
    expect(multi.length).toBeGreaterThan(0);
    for (const p of multi) expect(p.domain).toBe(p.domains[0]);
    for (const d of ARXIV_DOMAINS) {
      expect(res.meta.domains[d].staged).toBe(res.items.filter((p) => p.domain === d).length);
      expect(res.meta.domains[d].fetched).toBeGreaterThan(0);
    }
    expect(res.meta.failed_domains).toEqual([]);
  });

  it("searches a domain's own categories from interests.yaml, the default ones elsewhere", async () => {
    const fetchFeed = fixtureFetch();
    await arxivRssProvider({}, { _fetchFeed: fetchFeed, _sleep: noSleep });
    const cats = (url) => url.match(/cat:[A-Za-z.-]+/g).map((c) => c.slice(4));
    for (const [url] of fetchFeed.mock.calls) {
      if (domainOfUrl(url) === 'storage') {
        expect(cats(url)).toEqual([...ARXIV_CATEGORIES, 'cs.AR', 'cs.DC', 'cs.OS', 'cs.PF']);
      } else {
        expect(cats(url)).toEqual(ARXIV_CATEGORIES);
      }
    }
  });

  it('stages a paper only reachable through a storage-only category', async () => {
    const res = await arxivRssProvider({}, { _fetchFeed: fixtureFetch(), _sleep: noSleep });
    // KuroANN (cs.OS, cs.DB): in none of the default categories.
    const p = res.items.find((x) => x.paper_id === '2611.32908');
    expect(p.domain).toBe('storage');
    expect(p.categories.some((c) => ARXIV_CATEGORIES.includes(c))).toBe(false);
  });

  it('does not fill a thin domain with stale papers; the slot goes to the others', async () => {
    // No quota on storage here, so only the recency window can hold it back.
    const groups = arxivKeywordGroups(await loadInterests('ai-builder')).map(
      ({ quota, ...g }) => g,
    );
    const res = await arxivRssProvider({ groups }, { _fetchFeed: fixtureFetch(), _sleep: noSleep });
    const storage = res.items.filter((p) => p.domain === 'storage');
    expect(storage.map((p) => p.paper_id)).toEqual(['2611.32954', '2611.32908', '2611.29948']);
    // FlashX (2026-11-19) was fetched and is on topic, but it is six days old.
    expect(res.items.some((p) => p.paper_id === '2611.25580')).toBe(false);
    expect(res.meta.domains.storage).toEqual({ fetched: 4, recent: 3, staged: 3 });
    // Every recent paper of the other fixtures is staged: nothing was held back
    // to make room for the stale one.
    for (const d of ['generation', 'efficiency', 'agents']) {
      expect(res.meta.domains[d].recent).toBe(res.meta.domains[d].fetched);
    }
  });

  it('applies the storage quota from interests.yaml', async () => {
    const thick = await parseFixture('storage');
    // The three recent storage papers, repeated under new ids: 9 recent in all.
    const recent = thick.items.slice(0, 3);
    const more = [7, 8].flatMap((n) =>
      recent.map((e) => ({
        ...e,
        id: e.id.replace('/abs/2611.', `/abs/261${n}.`),
        link: (e.link ?? e.id).replace('/abs/2611.', `/abs/261${n}.`),
      })),
    );
    const fetchFeed = fixtureFetch({
      storage: async () => ({ ...thick, items: [...recent, ...more] }),
    });
    const res = await arxivRssProvider({}, { _fetchFeed: fetchFeed, _sleep: noSleep });
    expect(res.meta.domains.storage).toEqual({ fetched: 9, recent: 9, staged: 3 });
  });

  it('stages cs.CV-only diffusion papers', async () => {
    const res = await arxivRssProvider({}, { _fetchFeed: fixtureFetch(), _sleep: noSleep });
    const cvOnly = res.items.filter(
      (p) =>
        p.domain === 'generation' &&
        p.categories.includes('cs.CV') &&
        !p.categories.some((c) => ['cs.AI', 'cs.CL', 'cs.LG', 'cs.IR'].includes(c)),
    );
    expect(cvOnly.length).toBeGreaterThan(0);
  });

  it('keeps the other domains when one request fails, and names the failed one', async () => {
    const fetchFeed = fixtureFetch({
      storage: async () => {
        throw new Error('Status code 500');
      },
    });
    const res = await arxivRssProvider({}, { _fetchFeed: fetchFeed, _sleep: noSleep });
    expect(res.ok).toBe(true);
    expect(new Set(res.items.map((p) => p.domain))).toEqual(
      new Set(['generation', 'efficiency', 'agents']),
    );
    expect(res.meta.failed_domains).toEqual([{ domain: 'storage', error: 'Status code 500' }]);
    expect(res.meta.domains.storage).toEqual({ fetched: 0, recent: 0, staged: 0 });
  });

  it('treats an arXiv error feed (one "Error" entry) as that domain failing', async () => {
    const fetchFeed = fixtureFetch({ efficiency: async () => parseFixture('error') });
    const res = await arxivRssProvider({}, { _fetchFeed: fetchFeed, _sleep: noSleep });
    expect(res.ok).toBe(true);
    expect(res.items.some((p) => p.url.includes('api/errors'))).toBe(false);
    expect(res.meta.failed_domains.map((f) => f.domain)).toEqual(['efficiency']);
    expect(res.meta.failed_domains[0].error).toMatch(/arxiv api error/i);
  });

  it('retries a throttled request before giving the domain up', async () => {
    let n = 0;
    const fetchFeed = fixtureFetch({
      generation: async () => {
        if (n++ === 0) throw new Error('Status code 429');
        return parseFixture('generation');
      },
    });
    const res = await arxivRssProvider({}, { _fetchFeed: fetchFeed, _sleep: noSleep });
    expect(res.meta.failed_domains).toEqual([]);
    expect(res.items.some((p) => p.domain === 'generation')).toBe(true);
  });

  it('is ok:false, naming every domain, when all requests fail', async () => {
    const fetchFeed = vi.fn(async () => {
      throw new Error('Status code 500');
    });
    const res = await arxivRssProvider({}, { _fetchFeed: fetchFeed, _sleep: noSleep });
    expect(res.ok).toBe(false);
    expect(res.items).toEqual([]);
    for (const d of ARXIV_DOMAINS) expect(res.error).toContain(d);
  });

  it('degrades to ok:false items:[] when there are no keywords', async () => {
    const res = await arxivRssProvider({ groups: [] }, {});
    expect(res.ok).toBe(false);
    expect(res.items).toEqual([]);
    expect(typeof res.error).toBe('string');
  });
});
