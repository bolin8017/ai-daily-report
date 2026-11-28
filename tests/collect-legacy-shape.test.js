// Review finding collect-1: mapResultsToLegacyShape hardcoded feeds.ok=true,
// and the count-based correction only runs on the Miniflux path — so with
// Miniflux unconfigured, a total feed-chain outage still reported
// {ok: true, count: 0} into metadata.sources.feeds → report.meta.source_health,
// rendering the feed half green on a day it collected nothing.

import { describe, expect, it } from 'vitest';
import {
  bucketSourceIds,
  HF_PAPERS_CAP,
  mapResultsToLegacyShape,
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
