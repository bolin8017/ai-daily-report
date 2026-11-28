// col-6: an event-driven board that returns ok with zero items forever is
// indistinguishable from one whose upstream stopped updating. Parsers that can
// read the upstream's own freshness date cheaply report it alongside the
// ranking; the wrapper passes it through and collect turns stale ones into one
// bounded degraded note. col-7: leaderboards.ok is derived, not asserted.

import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/fetchers/providers/leaderboards-parsers/_base.js', async (orig) => ({
  ...(await orig()),
  loadPrevSnapshot: vi.fn(),
}));
vi.mock('../src/fetchers/providers/leaderboards-parsers/bfcl.js', () => ({ fetchBfcl: vi.fn() }));

import {
  LEADERBOARD_STALE_DAYS,
  leaderboardStalenessNote,
  mapResultsToLegacyShape,
} from '../src/collect.js';
import { leaderboardHtmlProvider } from '../src/fetchers/providers/leaderboard-html.js';
import * as base from '../src/fetchers/providers/leaderboards-parsers/_base.js';
import { fetchBfcl } from '../src/fetchers/providers/leaderboards-parsers/bfcl.js';
import { parseEpoch } from '../src/fetchers/providers/leaderboards-parsers/epoch.js';
import { livebenchTableDate } from '../src/fetchers/providers/leaderboards-parsers/livebench.js';
import { rankLmarena } from '../src/fetchers/providers/leaderboards-parsers/lmarena.js';
import { parseSwebenchLive } from '../src/fetchers/providers/leaderboards-parsers/swebench-live.js';

const { withUpstreamDate } = base;

beforeEach(() => vi.clearAllMocks());

describe('withUpstreamDate', () => {
  it('attaches the date without changing what the ranking looks like', () => {
    const ranking = withUpstreamDate([{ model_id: 'A', rank: 1, score: 1 }], '2026-06-25');
    expect(ranking.upstream_date).toBe('2026-06-25');
    // Non-enumerable: existing consumers (toEqual, JSON staging, spread) see a
    // plain ranking array.
    expect(Object.keys(ranking)).toEqual(['0']);
    expect(JSON.stringify(ranking)).toBe('[{"model_id":"A","rank":1,"score":1}]');
    expect(Array.isArray(ranking)).toBe(true);
  });

  it('truncates a timestamp to its date and ignores anything that is not one', () => {
    expect(withUpstreamDate([], '2026-11-20T08:00:00Z').upstream_date).toBe('2026-11-20');
    for (const bad of [undefined, null, '', 'last tuesday', 20261120]) {
      expect(withUpstreamDate([], bad).upstream_date).toBeUndefined();
    }
  });
});

describe('parser upstream dates', () => {
  it('livebench: the date in the newest table filename', () => {
    expect(livebenchTableDate('table_2026_06_25.csv')).toBe('2026-06-25');
  });

  it('lmarena: the newest leaderboard_publish_date of the overall category', () => {
    const out = rankLmarena([
      {
        model_name: 'A',
        rating: 1500,
        rank: 1,
        category: 'overall',
        leaderboard_publish_date: '2026-11-22',
      },
      {
        model_name: 'B',
        rating: 1400,
        rank: 2,
        category: 'overall',
        leaderboard_publish_date: '2026-11-15',
      },
      {
        model_name: 'C',
        rating: 1600,
        rank: 1,
        category: 'coding',
        leaderboard_publish_date: '2026-11-27',
      },
    ]);
    expect(out.upstream_date).toBe('2026-11-22');
    expect(out).toHaveLength(2);
  });

  it('lmarena: no date column, no date (and the ranking is unaffected)', () => {
    const out = rankLmarena([{ model_name: 'A', rating: 1500, rank: 1, category: 'overall' }]);
    expect(out.upstream_date).toBeUndefined();
    expect(out).toEqual([{ model_id: 'A', rank: 1, score: 1500 }]);
  });

  it('epoch: the newest `date` among that benchmark’s rows', () => {
    const csv = [
      'model_id,benchmark_id,performance,benchmark,model,Model,date',
      'm1,b1,0.5,GPQA diamond,ModelA,ModelA,2024-06-20',
      'm2,b1,0.8,GPQA diamond,ModelB,ModelB,2026-11-20',
      'm3,b2,0.6,Other,ModelC,ModelC,2026-11-27',
    ].join('\n');
    expect(parseEpoch(csv, 'GPQA diamond').upstream_date).toBe('2026-11-20');
    expect(parseEpoch(csv, 'Other').upstream_date).toBe('2026-11-27');
    expect(parseEpoch(csv, 'NoSuchBench').upstream_date).toBeUndefined();
  });

  // Fixture rows cut from reports-0605.jsonl on 2026-11-28: lite runs to
  // 2026-10-08 and is the set that gets ranked; a rust row is newer still.
  it('swebench-live: the newest date of the set it ranks, not of the whole file', () => {
    const live = readFileSync('tests/fixtures/leaderboards/swebench-live-2026-11.jsonl', 'utf8');
    expect(parseSwebenchLive(live).upstream_date).toBe('2026-10-08');
  });

  it('swebench-live: undated rows report no date', () => {
    const out = parseSwebenchLive('{"name":"X","set":"lite","total":10,"resolved":5}');
    expect(out.upstream_date).toBeUndefined();
    expect(out).toHaveLength(1);
  });
});

describe('leaderboardHtmlProvider meta.upstream_date', () => {
  const ranking = [{ model_id: 'A', rank: 1, score: 90 }];

  it('passes the parser’s date through, changed board or not', async () => {
    fetchBfcl.mockResolvedValue(withUpstreamDate([...ranking], '2026-06-25'));
    base.loadPrevSnapshot.mockResolvedValue(ranking);
    const quiet = await leaderboardHtmlProvider({ parser: 'bfcl' });
    expect(quiet.items).toEqual([]);
    expect(quiet.meta.upstream_date).toBe('2026-06-25');

    base.loadPrevSnapshot.mockResolvedValue(null);
    const loud = await leaderboardHtmlProvider({ parser: 'bfcl' });
    expect(loud.items).toHaveLength(1);
    expect(loud.meta.upstream_date).toBe('2026-06-25');
  });

  it('omits it for a parser that reports none', async () => {
    fetchBfcl.mockResolvedValue([...ranking]);
    base.loadPrevSnapshot.mockResolvedValue(ranking);
    const r = await leaderboardHtmlProvider({ parser: 'bfcl' });
    expect(r.meta).not.toHaveProperty('upstream_date');
  });
});

describe('leaderboardStalenessNote', () => {
  const sources = [
    { id: 'leaderboard-livebench', itemType: 'leaderboard-entry' },
    { id: 'leaderboard-swebench-live', itemType: 'leaderboard-entry' },
    { id: 'leaderboard-lmarena', itemType: 'leaderboard-entry' },
    { id: 'leaderboard-bfcl', itemType: 'leaderboard-entry' },
    { id: 'hn', itemType: 'hn-story' },
  ];
  const board = (upstream_date) => ({ ok: true, items: [], meta: { upstream_date } });
  const TODAY = '2026-11-28';

  it('uses one fixed 60-day threshold', () => {
    expect(LEADERBOARD_STALE_DAYS).toBe(60);
  });

  it('names stale boards with their age, oldest first, over the boards that gave a date', () => {
    const note = leaderboardStalenessNote(
      {
        'leaderboard-livebench': board('2026-06-25'),
        'leaderboard-swebench-live': board('2026-09-01'),
        'leaderboard-lmarena': board('2026-11-22'),
        // no upstream date: not assessed, not counted
        'leaderboard-bfcl': { ok: true, items: [], meta: {} },
        // not a leaderboard: ignored even with a date
        hn: board('2020-01-01'),
      },
      sources,
      TODAY,
    );
    expect(note).toBe('leaderboards (2/3 stale: livebench 156d, swebench-live 88d)');
  });

  it('is stale only past the threshold, not at it', () => {
    const at = { 'leaderboard-livebench': board('2026-09-29') }; // exactly 60 days
    const past = { 'leaderboard-livebench': board('2026-09-28') }; // 61 days
    expect(leaderboardStalenessNote(at, sources, TODAY)).toBeNull();
    expect(leaderboardStalenessNote(past, sources, TODAY)).toBe(
      'leaderboards (1/1 stale: livebench 61d)',
    );
  });

  it('returns null when nothing is stale or nothing reported a date', () => {
    expect(
      leaderboardStalenessNote({ 'leaderboard-lmarena': board('2026-11-22') }, sources, TODAY),
    ).toBeNull();
    expect(leaderboardStalenessNote({}, sources, TODAY)).toBeNull();
  });

  it('does not assess a board whose chain failed', () => {
    const results = {
      'leaderboard-livebench': { ok: false, items: [], meta: { upstream_date: '2026-06-25' } },
    };
    expect(leaderboardStalenessNote(results, sources, TODAY)).toBeNull();
  });

  it('stays bounded: first 5 named, then +N more', () => {
    const many = Array.from({ length: 7 }, (_, i) => ({
      id: `leaderboard-b${i}`,
      itemType: 'leaderboard-entry',
    }));
    const results = Object.fromEntries(many.map((s) => [s.id, board('2026-01-01')]));
    const note = leaderboardStalenessNote(results, many, TODAY);
    expect(note).toMatch(/^leaderboards \(7\/7 stale: /);
    expect(note).toMatch(/b4 331d, \+2 more\)$/);
  });
});

// col-7
describe('mapResultsToLegacyShape leaderboards.ok', () => {
  const sources = [
    { id: 'leaderboard-bfcl', itemType: 'leaderboard-entry' },
    { id: 'leaderboard-gaia', itemType: 'leaderboard-entry' },
  ];

  it('is false when every board chain failed', () => {
    const out = mapResultsToLegacyShape(
      {
        'leaderboard-bfcl': { ok: false, items: [] },
        'leaderboard-gaia': { ok: false, items: [] },
      },
      sources,
    );
    expect(out.leaderboards).toEqual({ ok: false, items: [] });
    expect(mapResultsToLegacyShape({}, sources).leaderboards.ok).toBe(false);
  });

  // Event-driven: an unchanged board is ok with zero items, so ok cannot be
  // derived from the item count the way feeds.ok is.
  it('is true when at least one board chain returned ok, even with no items', () => {
    const out = mapResultsToLegacyShape(
      {
        'leaderboard-bfcl': { ok: true, items: [] },
        'leaderboard-gaia': { ok: false, items: [] },
      },
      sources,
    );
    expect(out.leaderboards).toEqual({ ok: true, items: [] });
  });
});
