// Review finding collect-1: mapResultsToLegacyShape hardcoded feeds.ok=true,
// and the count-based correction only runs on the Miniflux path — so with
// Miniflux unconfigured, a total feed-chain outage still reported
// {ok: true, count: 0} into metadata.sources.feeds → report.meta.source_health,
// rendering the feed half green on a day it collected nothing.

import { describe, expect, it } from 'vitest';
import {
  arxivDomainNote,
  bucketSourceIds,
  fallbackNote,
  HF_PAPERS_CAP,
  hfListNote,
  mapResultsToLegacyShape,
  mopsVenueNote,
  searchTopicNote,
  stagedLeaderboardSnapshots,
} from '../src/collect.js';

const sources = [
  { id: 'feed-a', itemType: 'rss-post' },
  { id: 'hn', itemType: 'hn-story' },
  { id: 'github-trending', itemType: 'repo' },
  { id: 'hf-daily-papers', itemType: 'arxiv-paper' },
];

describe('mapResultsToLegacyShape', () => {
  it('reports feeds.ok=false when every feed chain returned zero items', () => {
    const out = mapResultsToLegacyShape(
      {
        'feed-a': { ok: false, items: [] },
        hn: { ok: false, items: [] },
        'github-trending': { ok: true, items: [{ full_name: 'o/r' }] },
      },
      sources,
    );
    expect(out.feeds.ok).toBe(false);
    expect(out.feeds.items).toEqual([]);
    expect(out.trending.ok).toBe(true);
  });

  it('reports feeds.ok=true when any feed chain delivered items', () => {
    const out = mapResultsToLegacyShape(
      { 'feed-a': { ok: true, items: [{ title: 'x' }] } },
      sources,
    );
    expect(out.feeds.ok).toBe(true);
    expect(out.feeds.items).toHaveLength(1);
  });
});

// The bucket → source-id mapping is what lets the production notice report a
// degraded chain against the bucket it emptied, instead of naming the same
// failure twice in two namespaces (`arxiv=empty, arxiv-cs-ai`).
describe('bucketSourceIds', () => {
  it('names the single chain behind each structured bucket', () => {
    const map = bucketSourceIds(sources);
    expect(map.trending).toEqual(['github-trending']);
    expect(map.arxiv).toEqual(['arxiv-cs-ai', 'hf-daily-papers']);
    expect(map.search).toEqual(['github-search-topics']);
    expect(map.developers).toEqual(['github-developers']);
    expect(map.hf_trending).toEqual(['hf-trending']);
    expect(map.mops).toEqual(['mops-disclosure']);
  });

  it('derives the many-chain buckets from the source registry', () => {
    const map = bucketSourceIds([
      ...sources,
      { id: 'bfcl', itemType: 'leaderboard-entry' },
      { id: 'lmarena', itemType: 'leaderboard-entry' },
    ]);
    expect(map.feeds).toEqual(['feed-a', 'hn']);
    expect(map.leaderboards).toEqual(['bfcl', 'lmarena']);
  });

  it('covers every bucket mapResultsToLegacyShape produces', () => {
    const out = mapResultsToLegacyShape({}, sources);
    expect(Object.keys(bucketSourceIds(sources)).sort()).toEqual(Object.keys(out).sort());
  });
});

// col-5: collect stages today's rankings for the publish step to promote; it
// never writes the ledger itself.
describe('stagedLeaderboardSnapshots', () => {
  const boards = [
    { id: 'leaderboard-bfcl', itemType: 'leaderboard-entry' },
    { id: 'leaderboard-lmarena', itemType: 'leaderboard-entry' },
    { id: 'leaderboard-gaia', itemType: 'leaderboard-entry' },
    { id: 'leaderboard-aa', itemType: 'leaderboard-entry' },
    { id: 'hn', itemType: 'hn-story' },
  ];
  const ranking = [{ model_id: 'A', rank: 1, score: 1 }];

  it('keys each ok board by its snapshot key; failed and skipped boards stage nothing', () => {
    const staged = stagedLeaderboardSnapshots(
      {
        'leaderboard-bfcl': { ok: true, items: [], meta: { snapshot: { key: 'bfcl', ranking } } },
        'leaderboard-lmarena': {
          ok: true,
          items: [{ bench: 'lmarena' }],
          meta: { snapshot: { key: 'lmarena-hf', ranking } },
        },
        'leaderboard-gaia': { ok: false, items: [], tier_used: -1 },
        'leaderboard-aa': { ok: true, items: [], meta: { skipped: 'AA_API_KEY not set' } },
        hn: { ok: true, items: [], meta: { snapshot: { key: 'hn', ranking } } },
      },
      boards,
    );
    expect(staged).toEqual({ bfcl: ranking, 'lmarena-hf': ranking });
  });

  it('stages an empty object when every board failed', () => {
    expect(stagedLeaderboardSnapshots({}, boards)).toEqual({});
  });
});

// hf-daily-papers (itemType `arxiv-paper`) matched no bucket, so a healthy
// fetch of ~20 papers/day was dropped before staging and the tech curator's
// named input never existed. It now merges into the `arxiv` bucket.
describe('mapResultsToLegacyShape: hf-daily-papers', () => {
  const papersSources = [
    { id: 'arxiv-cs-ai', itemType: 'arxiv-paper' },
    { id: 'hf-daily-papers', itemType: 'arxiv-paper' },
  ];
  const arxivItem = (id, extra = {}) => ({
    paper_id: id,
    url: `https://arxiv.org/abs/${id}`,
    title: `paper ${id}`,
    abstract: 'abs',
    authors: [],
    categories: ['cs.CL'],
    published: '2026-11-27T00:00:00Z',
    ...extra,
  });

  it('keeps hf-daily-papers items in the arxiv bucket, tagged by source', () => {
    const out = mapResultsToLegacyShape(
      {
        'arxiv-cs-ai': { ok: true, items: [arxivItem('2611.00001')] },
        'hf-daily-papers': { ok: true, items: [arxivItem('2611.00002', { categories: [] })] },
      },
      papersSources,
    );
    expect(out.arxiv.ok).toBe(true);
    expect(out.arxiv.items.map((i) => [i.paper_id, i.source])).toEqual([
      ['2611.00001', 'arxiv-cs-ai'],
      ['2611.00002', 'hf-daily-papers'],
    ]);
  });

  it('dedups by arxiv id; the arxiv record wins and is marked hf-curated', () => {
    const out = mapResultsToLegacyShape(
      {
        'arxiv-cs-ai': { ok: true, items: [arxivItem('2611.00001')] },
        'hf-daily-papers': {
          ok: true,
          items: [arxivItem('2611.00001', { abstract: '' }), arxivItem('2611.00002')],
        },
      },
      papersSources,
    );
    expect(out.arxiv.items).toHaveLength(2);
    expect(out.arxiv.items[0]).toMatchObject({ source: 'arxiv-cs-ai', abstract: 'abs' });
    expect(out.arxiv.items[0].hf_daily_papers).toBe(true);
    expect(out.arxiv.items[1].source).toBe('hf-daily-papers');
  });

  it('dedups on url when paper_id is null', () => {
    const out = mapResultsToLegacyShape(
      {
        'arxiv-cs-ai': { ok: true, items: [arxivItem('2611.00001')] },
        'hf-daily-papers': {
          ok: true,
          items: [arxivItem(null, { url: 'https://arxiv.org/abs/2611.00001' })],
        },
      },
      papersSources,
    );
    expect(out.arxiv.items).toHaveLength(1);
  });

  it('caps hf-only papers so they cannot crowd out the keyword query', () => {
    const many = Array.from({ length: 22 }, (_, i) =>
      arxivItem(`2611.1${String(i).padStart(4, '0')}`),
    );
    const out = mapResultsToLegacyShape(
      { 'arxiv-cs-ai': { ok: false, items: [] }, 'hf-daily-papers': { ok: true, items: many } },
      papersSources,
    );
    expect(out.arxiv.ok).toBe(true);
    expect(out.arxiv.items).toHaveLength(HF_PAPERS_CAP);
  });

  it('stays ok=false only when both chains are empty, and names both chains', () => {
    const out = mapResultsToLegacyShape({}, papersSources);
    expect(out.arxiv).toEqual({ ok: false, items: [] });
    expect(bucketSourceIds(papersSources).arxiv).toEqual(['arxiv-cs-ai', 'hf-daily-papers']);
  });
});

describe('arxiv domain queries in the legacy shape', () => {
  const paper = (id, extra = {}) => ({
    paper_id: id,
    url: `https://arxiv.org/abs/${id}v1`,
    title: id,
    ...extra,
  });
  const meta = (failed) => ({
    domains: {
      generation: { fetched: 64, staged: 16 },
      efficiency: { fetched: 64, staged: 8 },
      agents: { fetched: 64, staged: 8 },
      storage: { fetched: 0, staged: 0 },
    },
    failed_domains: failed,
  });

  it('keeps domain / domains on keyword papers through the HF merge and its dedup', () => {
    const out = mapResultsToLegacyShape(
      {
        'arxiv-cs-ai': {
          ok: true,
          items: [
            paper('2611.00001', { domain: 'generation', domains: ['generation', 'efficiency'] }),
            paper('2611.00002', { domain: 'agents', domains: ['agents'] }),
          ],
          meta: meta([]),
        },
        'hf-daily-papers': {
          ok: true,
          items: [
            { paper_id: '2611.00001', url: 'https://arxiv.org/abs/2611.00001', title: 'dup' },
            { paper_id: '2611.00009', url: 'https://arxiv.org/abs/2611.00009', title: 'hf only' },
          ],
        },
      },
      sources,
    );
    expect(out.arxiv.items.map((p) => [p.paper_id, p.source, p.domain])).toEqual([
      ['2611.00001', 'arxiv-cs-ai', 'generation'],
      ['2611.00002', 'arxiv-cs-ai', 'agents'],
      ['2611.00009', 'hf-daily-papers', undefined],
    ]);
    expect(out.arxiv.items[0].domains).toEqual(['generation', 'efficiency']);
    expect(out.arxiv.items[0].hf_daily_papers).toBe(true);
  });

  it('names a failed domain query in a degraded note, in the bounded-note style', () => {
    const results = {
      'arxiv-cs-ai': {
        ok: true,
        items: [paper('2611.00001')],
        meta: meta([{ domain: 'storage', error: 'Status code 500' }]),
      },
    };
    expect(arxivDomainNote(results)).toBe('arxiv-cs-ai (1/4 domain queries failed: storage)');
  });

  it('adds no note when every domain query succeeded or the whole chain failed', () => {
    expect(arxivDomainNote({ 'arxiv-cs-ai': { ok: true, items: [], meta: meta([]) } })).toBeNull();
    expect(arxivDomainNote({ 'arxiv-cs-ai': { ok: false, items: [], tier_used: -1 } })).toBeNull();
    expect(arxivDomainNote({})).toBeNull();
  });
});

// Each of these ran as a plain `ok` before (review 2026-12-22, col-15 / col-16).
describe('notes for a fetch that succeeded only in part', () => {
  it('names the MOPS venue that is down', () => {
    const results = (failed_venues) => ({
      'mops-disclosure': { ok: true, items: [], meta: { failed_venues } },
    });
    expect(mopsVenueNote(results(['TPEx']))).toBe('mops-disclosure (1/2 venues failed: TPEx)');
    expect(mopsVenueNote(results([]))).toBeNull();
    expect(mopsVenueNote({ 'mops-disclosure': { ok: false, items: [] } })).toBeNull();
  });

  it('names the GitHub topics whose search failed, bounded', () => {
    const failed = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const results = (failed_topics) => ({
      'github-search-topics': { ok: true, items: [], meta: { topics_total: 31, failed_topics } },
    });
    expect(searchTopicNote(results(['cuda']))).toBe(
      'github-search-topics (1/31 topic searches failed: cuda)',
    );
    expect(searchTopicNote(results(failed))).toBe(
      'github-search-topics (7/31 topic searches failed: a, b, c, d, e, +2 more)',
    );
    expect(searchTopicNote(results([]))).toBeNull();
  });

  it('names the sources that ran on a backup provider', () => {
    const chain = (...providers) => providers.map((provider) => ({ provider }));
    const all = [
      { id: 'anthropic-news', chain: chain('rsshub', 'jina-reader') },
      { id: 'hackernews', chain: chain('rsshub', 'hn-firebase') },
      { id: 'lobsters', chain: chain('lobsters-json', 'jina-reader') },
    ];
    const on = (a, h, l) => ({
      'anthropic-news': { ok: true, tier_used: a },
      hackernews: { ok: true, tier_used: h },
      lobsters: { ok: l >= 0, tier_used: l },
    });
    expect(fallbackNote(on(1, 0, 0), all)).toBe('backup-provider (anthropic-news via jina-reader)');
    expect(fallbackNote(on(1, 1, -1), all)).toBe(
      'backup-provider (anthropic-news via jina-reader, hackernews via hn-firebase)',
    );
    expect(fallbackNote(on(0, 0, 0), all)).toBeNull();
  });
});

describe('hfListNote', () => {
  const lists = ['global', 'text-to-image', 'text-to-video', 'image-to-video'];
  it('names a failed HF list in the bounded-note style', () => {
    const results = {
      'hf-trending': {
        ok: true,
        items: [],
        meta: {
          queried_lists: lists,
          failed_lists: [{ list: 'text-to-video', error: 'HTTP 503' }],
        },
      },
    };
    expect(hfListNote(results)).toBe('hf-trending (1/4 lists failed: text-to-video)');
  });

  it('adds no note when no list failed or the whole chain failed', () => {
    expect(
      hfListNote({
        'hf-trending': { ok: true, items: [], meta: { queried_lists: lists, failed_lists: [] } },
      }),
    ).toBeNull();
    expect(hfListNote({ 'hf-trending': { ok: false, items: [] } })).toBeNull();
    expect(hfListNote({})).toBeNull();
  });
});
