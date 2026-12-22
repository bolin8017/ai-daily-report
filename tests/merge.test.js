// Unit tests for src/lib/merge.js — mechanical assembly of editorial +
// curated section JSON into the final v2.1 report.

import { describe, expect, it } from 'vitest';
import { BENCH_LEADERBOARD_URL } from '../src/lib/leaderboard-urls.js';
import {
  buildDiscoveriesSection,
  composeReport,
  dedupeAcrossSections,
  extractIdSpace,
  idPrefix,
  stripDanglingSourceLinks,
} from '../src/lib/merge.js';

// Minimal valid fixtures matching the live shape (just enough fields to pass
// section schemas).
function fixtureEditorial(overrides = {}) {
  return {
    schema_version: '2.1-editorial',
    date: '2026-05-24',
    theme: 'ai-builder',
    lead: { html: '<p>lead</p>' },
    signals: {
      focus: [
        {
          id: 'sig.focus.0',
          title: 's',
          body: 'b',
          audience: 'general',
          source_links: ['discoveries.rising.0:foo/bar'],
        },
      ],
      predictions: [],
    },
    ...overrides,
  };
}

function fixtureCurated() {
  return {
    discoveries: {
      rising: [
        {
          id: 'discoveries.rising.0:foo/bar',
          name: 'foo/bar',
          relevance: 'd',
          audience: 'general',
        },
      ],
      dev_watch: [],
    },
    pulse: {
      hn: [
        {
          id: 'pulse.hn.0:hn-1',
          title: 't',
          audience: 'general',
        },
      ],
    },
    market: { ma: [] },
    tech: { vendor: [] },
  };
}

describe('extractIdSpace', () => {
  it('collects ids across all curated sections + sub-groups', () => {
    const curated = fixtureCurated();
    const ids = extractIdSpace(curated);
    expect(ids.has('discoveries.rising.0:foo/bar')).toBe(true);
    expect(ids.has('pulse.hn.0:hn-1')).toBe(true);
    expect(ids.size).toBe(2);
  });
});

describe('stripDanglingSourceLinks', () => {
  it('returns the editorial unchanged with no drops when all links resolve', () => {
    const editorial = fixtureEditorial();
    const idSpace = extractIdSpace(fixtureCurated());
    const { editorial: out, dropped } = stripDanglingSourceLinks(editorial, idSpace);
    expect(dropped).toEqual([]);
    expect(out.signals.focus[0].source_links).toEqual(['discoveries.rising.0:foo/bar']);
  });

  // Review finding merge-1: a prefix-resolved link kept verbatim renders as
  // href="#discoveries.rising.0" while the curated DOM id is the full
  // "discoveries.rising.0:foo/bar" — the frontend resolves anchors by exact
  // getElementById, so the citation link is silently dead. Resolving by
  // prefix must therefore rewrite the link to the canonical curated id.
  it('rewrites a prefix-resolved link to the full curated id', () => {
    const editorial = fixtureEditorial({
      signals: {
        focus: [
          {
            id: 'sig.focus.0',
            title: 's',
            body: 'b',
            audience: 'general',
            source_links: ['discoveries.rising.0', 'pulse.hn.0:stale-slug'],
          },
        ],
        predictions: [],
      },
    });
    const idSpace = extractIdSpace(fixtureCurated());
    const { editorial: out, dropped, rewritten } = stripDanglingSourceLinks(editorial, idSpace);
    expect(dropped).toEqual([]);
    expect(rewritten).toBe(2);
    expect(out.signals.focus[0].source_links).toEqual([
      'discoveries.rising.0:foo/bar',
      'pulse.hn.0:hn-1',
    ]);
  });

  it('removes only the unresolvable ids and reports their paths, keeping resolvable ones', () => {
    const editorial = fixtureEditorial({
      signals: {
        focus: [
          {
            id: 'sig.focus.0',
            title: 's',
            body: 'b',
            audience: 'general',
            source_links: ['discoveries.rising.0', 'discoveries.rising.9', 'ghost.id'],
          },
        ],
        predictions: [],
      },
    });
    const idSpace = extractIdSpace(fixtureCurated());
    const { editorial: out, dropped } = stripDanglingSourceLinks(editorial, idSpace);
    expect(out.signals.focus[0].source_links).toEqual(['discoveries.rising.0:foo/bar']);
    expect(dropped).toHaveLength(2);
    expect(dropped.join('\n')).toMatch(/discoveries\.rising\.9/);
    expect(dropped.join('\n')).toMatch(/ghost\.id/);
  });

  it('does not mutate the input editorial', () => {
    const editorial = fixtureEditorial({
      signals: {
        focus: [{ id: 'sig.focus.0', title: 's', audience: 'general', source_links: ['ghost.id'] }],
        predictions: [],
      },
    });
    const snapshot = JSON.stringify(editorial);
    stripDanglingSourceLinks(editorial, extractIdSpace(fixtureCurated()));
    expect(JSON.stringify(editorial)).toBe(snapshot);
  });

  it('strips dangling links inside an optional sleeper signal', () => {
    const editorial = fixtureEditorial({
      signals: {
        focus: [],
        predictions: [],
        sleeper: {
          id: 'sig.sleeper',
          title: 's',
          audience: 'general',
          source_links: ['ghost.id', 'pulse.hn.0:hn-1'],
        },
      },
    });
    const { editorial: out, dropped } = stripDanglingSourceLinks(
      editorial,
      extractIdSpace(fixtureCurated()),
    );
    expect(out.signals.sleeper.source_links).toEqual(['pulse.hn.0:hn-1']);
    expect(dropped).toHaveLength(1);
  });
});

describe('composeReport', () => {
  // The file is named by the run's day and the site finds a report by both
  // (review 2026-12-22, rpt-20).
  it('dates the report by the run, not by what the model typed', async () => {
    const args = { editorial: fixtureEditorial(), curated: fixtureCurated() };
    expect((await composeReport({ ...args, date: '2026-05-25' })).date).toBe('2026-05-25');
  });

  it('merges editorial + curated into a valid 2.1 report', async () => {
    const report = await composeReport({
      editorial: fixtureEditorial(),
      curated: fixtureCurated(),
      themeName: 'ai-builder',
    });
    expect(report.schema_version).toBe(2.1);
    expect(report.date).toBe('2026-05-24');
    expect(report.lead.html).toBe('<p>lead</p>');
    expect(report.signals.focus).toHaveLength(1);
    expect(report.discoveries.rising[0].id).toBe('discoveries.rising.0:foo/bar');
    expect(report.pulse.hn[0].id).toBe('pulse.hn.0:hn-1');
  });

  // Path Y: a dangling source_link no longer aborts the report. The dead
  // reference is dropped, the citing item still renders, and the run continues.
  it('drops a dangling source_link and still composes the report', async () => {
    const report = await composeReport({
      editorial: fixtureEditorial({
        signals: {
          focus: [
            {
              id: 'sig.focus.0',
              title: 's',
              body: 'b',
              audience: 'general',
              // one real id + one ghost — the ghost is dropped, the real one kept
              source_links: ['discoveries.rising.0:foo/bar', 'ghost.id'],
            },
          ],
          predictions: [],
        },
      }),
      curated: fixtureCurated(),
      themeName: 'ai-builder',
    });
    expect(report.schema_version).toBe(2.1);
    expect(report.signals.focus[0].source_links).toEqual(['discoveries.rising.0:foo/bar']);
  });

  // The 2026-05-28 run aborted here: every source_link was a bare prefix
  // missing its :slug, so the merge reported 44 dangling references and the
  // pipeline produced no report. Composing must now succeed — and the kept
  // links must be the canonical curated ids, not the bare prefixes, or every
  // rendered citation anchor is dead (review finding merge-1).
  it('composes when source_links use the bare prefix (no :slug)', async () => {
    const report = await composeReport({
      editorial: fixtureEditorial({
        signals: {
          focus: [
            {
              id: 'sig.focus.0',
              title: 's',
              body: 'b',
              audience: 'general',
              source_links: ['discoveries.rising.0', 'pulse.hn.0'],
            },
          ],
          predictions: [],
        },
      }),
      curated: fixtureCurated(),
      themeName: 'ai-builder',
    });
    expect(report.schema_version).toBe(2.1);
    expect(report.signals.focus[0].source_links).toEqual([
      'discoveries.rising.0:foo/bar',
      'pulse.hn.0:hn-1',
    ]);
  });

  it('preserves editorial signals under the same name in the merged report', async () => {
    const editorial = fixtureEditorial();
    const report = await composeReport({
      editorial,
      curated: fixtureCurated(),
      themeName: 'ai-builder',
    });
    expect(report.signals).toEqual(editorial.signals);
    // Soft guarantee: composeReport has no hard block on ideation — it relies on
    // the synthesizer no longer emitting it (Task 8). A stray ideation key in
    // editorial.json would still pass through. The fixture omits it, so it's undefined here.
    expect(report.ideation).toBeUndefined();
  });

  it('attaches a provided meta block to the composed report', async () => {
    const report = await composeReport({
      editorial: fixtureEditorial(),
      curated: fixtureCurated(),
      themeName: 'ai-builder',
      meta: {
        model: 'claude-sonnet-4-6',
        total_cost_usd: 0.42,
        stages: { synthesize: { num_turns: 9 } },
      },
    });
    expect(report.meta.total_cost_usd).toBeCloseTo(0.42);
    expect(report.meta.stages.synthesize.num_turns).toBe(9);
  });

  it('always attaches meta.confidence, even when no usage meta is provided', async () => {
    const report = await composeReport({
      editorial: fixtureEditorial(),
      curated: fixtureCurated(),
      themeName: 'ai-builder',
    });
    expect(report.meta).toBeDefined();
    expect(report.meta.confidence).toBeDefined();
    // The fixture has one focus signal citing a real curated id → fully cited.
    expect(report.meta.confidence.cited_signals).toBe('1/1');
    // No usage meta was supplied, so cost/stages stay absent.
    expect(report.meta.total_cost_usd).toBeUndefined();
    expect(report.meta.stages).toBeUndefined();
  });

  it('attaches confidence alongside a provided usage meta block', async () => {
    const report = await composeReport({
      editorial: fixtureEditorial(),
      curated: fixtureCurated(),
      themeName: 'ai-builder',
      meta: { model: 'claude-sonnet-4-6', total_cost_usd: 0.42 },
    });
    expect(report.meta.total_cost_usd).toBeCloseTo(0.42);
    expect(['reliable', 'moderate', 'thin', null]).toContain(report.meta.confidence.band);
    expect(report.meta.confidence.unique_domains).toBeTypeOf('number');
  });

  it('always attaches meta.lint, and flows a slug leak through to a finding', async () => {
    const editorial = fixtureEditorial({
      signals: {
        focus: [
          {
            id: 'sig.focus.0',
            title: 's',
            body: '見 arc-anthropic-vertical-integration 的脈絡',
            audience: 'general',
            source_links: ['discoveries.rising.0:foo/bar'],
          },
        ],
        predictions: [],
      },
    });
    const report = await composeReport({
      editorial,
      curated: fixtureCurated(),
      themeName: 'ai-builder',
    });
    expect(report.meta.lint).toBeDefined();
    expect(report.meta.lint.findings.some((f) => f.check === 'slug_leak')).toBe(true);
    expect(report.meta.lint.counts.slug_leak).toBeGreaterThanOrEqual(1);
  });

  it('attaches meta.lint with no findings for clean editorial', async () => {
    const report = await composeReport({
      editorial: fixtureEditorial(),
      curated: fixtureCurated(),
      themeName: 'ai-builder',
    });
    expect(report.meta.lint.findings).toEqual([]);
  });

  it('composes the discoveries section, re-attaching funnel signals from staging', async () => {
    const curated = fixtureCurated();
    curated.discoveries = {
      rising: [
        {
          id: 'discoveries.rising.0:o/fast',
          name: 'o/fast',
          url: 'https://github.com/o/fast',
          novelty_strength: 2,
          audience: 'both',
        },
      ],
      dev_watch: [],
    };
    const report = await composeReport({
      editorial: fixtureEditorial({ signals: { focus: [], predictions: [] } }),
      curated,
      themeName: 'ai-builder',
      discoveriesStaging: {
        candidates: [{ full_name: 'o/fast', excellence_score: 0.8, velocity_per_day: 25 }],
        watchlist: [],
      },
    });
    expect(report.discoveries.rising[0].id).toBe('discoveries.rising.0:o/fast');
    // staging signals are re-attached deterministically (not trusted from curator)
    expect(report.discoveries.rising[0].excellence_score).toBe(0.8);
    expect(report.discoveries.rising[0].velocity_per_day).toBe(25);
  });
});

// Benchmark leaderboard items carry only rankings; the curator was asked to
// supply a "link to leaderboard" with no source and hallucinated a fabricated
// (often 404) url every day. merge deterministically replaces it with the
// canonical leaderboard url, and strips the url from a ghost benchmark that has
// no backing leaderboard (e.g. an MTEB item invented from a stale prompt).
describe('dedupeAcrossSections', () => {
  const pulseItem = (i, url) => ({
    id: `pulse.chinese_community.${i}:technews-tw-0000000${i}`,
    title: 't',
    url,
    audience: 'general',
  });
  const marketItem = (i, url) => ({
    id: `market.taiwan.${i}:technews-tw-1111111${i}`,
    title: 't',
    url,
    audience: 'general',
  });

  it('drops the pulse.chinese_community copy of a url also in market.taiwan', () => {
    const curated = {
      pulse: {
        chinese_community: [
          pulseItem(0, 'https://technews.tw/a/?utm_source=x'),
          pulseItem(1, 'https://technews.tw/b'),
        ],
      },
      market: { taiwan: [marketItem(0, 'https://TECHNEWS.tw/a')] },
    };
    const { curated: out, dropped } = dedupeAcrossSections(curated);
    expect(out.pulse.chinese_community.map((i) => i.url)).toEqual(['https://technews.tw/b']);
    expect(out.market.taiwan).toHaveLength(1);
    expect(dropped).toEqual([
      expect.stringContaining('pulse.chinese_community.0:technews-tw-00000000'),
    ]);
    // input untouched
    expect(curated.pulse.chinese_community).toHaveLength(2);
  });

  // 34 same-day copies in the 75 reports up to 2026-12-22; the check knew
  // only the market.taiwan pair (review 2026-12-22, rpt-16).
  it.each(['ma', 'funding', 'taiwan'])('drops a pulse copy of an article in market.%s', (group) => {
    const url = 'https://technews.tw/2026/12/16/conventional-dram-prices-surpass-hbm/';
    const { curated: out, dropped } = dedupeAcrossSections({
      pulse: { chinese_community: [pulseItem(0, url)] },
      market: { [group]: [marketItem(0, url)] },
    });
    expect(out.pulse.chinese_community).toEqual([]);
    expect(out.market[group]).toHaveLength(1);
    expect(dropped).toHaveLength(1);
  });

  it('keeps one copy of an article the market curator filed twice', () => {
    const url = 'https://techorange.com/2026/11/09/softbank-abb/';
    const { curated: out } = dedupeAcrossSections({
      market: { ma: [marketItem(0, url), marketItem(1, url)], funding: [marketItem(2, url)] },
    });
    expect(out.market).toEqual({ ma: [marketItem(0, url)], funding: [] });
  });

  it('keeps two filings of one company, which share its page on MOPS', () => {
    const url = 'https://mops.twse.com.tw/mops/?companyId=3711#/web/t146sb05';
    const curated = { market: { taiwan: [marketItem(0, url), marketItem(1, url)] } };
    expect(dedupeAcrossSections(curated).curated.market.taiwan).toHaveLength(2);
  });

  // An HN card is about the discussion, not only the article.
  it('leaves an HN story alone when its article is also in another section', () => {
    const url = 'https://openai.com/index/x';
    const curated = {
      pulse: { hn: [pulseItem(0, url)] },
      market: { funding: [marketItem(0, url)] },
    };
    expect(dedupeAcrossSections(curated).dropped).toEqual([]);
  });

  it('is a no-op when sections are absent or urls differ', () => {
    expect(dedupeAcrossSections({}).dropped).toEqual([]);
    const curated = {
      pulse: { chinese_community: [pulseItem(0, 'https://a.example/1')] },
      market: { taiwan: [marketItem(0, 'https://a.example/2')] },
    };
    expect(dedupeAcrossSections(curated).dropped).toEqual([]);
  });
});

describe('composeReport cross-section dedup', () => {
  it('keeps market.taiwan, drops the pulse duplicate, and drops a signal link to it', async () => {
    const curated = fixtureCurated();
    curated.pulse.chinese_community = [
      {
        id: 'pulse.chinese_community.0:ithome-aaaaaaaa',
        title: 't',
        url: 'https://www.ithome.com.tw/news/1',
        audience: 'general',
      },
    ];
    curated.market.taiwan = [
      {
        id: 'market.taiwan.0:ithome-bbbbbbbb',
        title: 't',
        url: 'https://www.ithome.com.tw/news/1/',
        audience: 'general',
      },
    ];
    const report = await composeReport({
      editorial: fixtureEditorial({
        signals: {
          focus: [
            {
              id: 'sig.focus.0',
              title: 's',
              body: 'b',
              audience: 'general',
              source_links: [
                'pulse.chinese_community.0:ithome-aaaaaaaa',
                'market.taiwan.0:ithome-bbbbbbbb',
              ],
            },
          ],
          predictions: [],
        },
      }),
      curated,
      themeName: 'ai-builder',
    });
    expect(report.pulse.chinese_community).toEqual([]);
    expect(report.market.taiwan).toHaveLength(1);
    expect(report.signals.focus[0].source_links).toEqual(['market.taiwan.0:ithome-bbbbbbbb']);
  });
});

describe('composeReport benchmark URL cure', () => {
  function curatedWithBenchmarks(benchmarks) {
    return {
      discoveries: { rising: [], dev_watch: [] },
      pulse: { hn: [] },
      market: { ma: [] },
      tech: { vendor: [], benchmarks },
    };
  }
  const emptyEditorial = fixtureEditorial({ signals: { focus: [], predictions: [] } });

  it('replaces fabricated benchmark urls with the canonical leaderboard url', async () => {
    const report = await composeReport({
      editorial: emptyEditorial,
      curated: curatedWithBenchmarks([
        {
          id: 'tech.benchmarks.0:bfcl',
          title: 'BFCL: function-calling parity across vendors',
          url: 'https://huggingface.co/spaces/anybodys/BFCL', // fabricated
          audience: 'work',
        },
      ]),
      themeName: 'ai-builder',
    });
    expect(report.tech.benchmarks[0].url).toBe(BENCH_LEADERBOARD_URL.bfcl);
  });

  it('strips the url from a ghost benchmark with no backing leaderboard', async () => {
    const report = await composeReport({
      editorial: emptyEditorial,
      curated: curatedWithBenchmarks([
        {
          id: 'tech.benchmarks.0:mteb',
          title: 'MTEB Leaderboard: Claude models dominate embedding tasks',
          url: 'https://huggingface.co/spaces/mteb/leaderboard',
          audience: 'work',
        },
      ]),
      themeName: 'ai-builder',
    });
    expect(report.tech.benchmarks[0].url).toBeUndefined();
  });

  it('strips the url from a removed bench no longer in the registry (swebench / ocrbench / aider)', async () => {
    const report = await composeReport({
      editorial: emptyEditorial,
      curated: curatedWithBenchmarks([
        {
          id: 'tech.benchmarks.0:swebench',
          title: 'SWE-Bench Verified: some model #1',
          url: 'https://www.swebench.com/',
          audience: 'work',
        },
        {
          id: 'tech.benchmarks.1:ocrbench',
          title: 'OCRBench: Nemotron Nano VL 8B leads',
          url: 'https://github.com/Yuliang-Liu/Multimodal-OCR',
          audience: 'work',
        },
        {
          id: 'tech.benchmarks.2:aider',
          title: 'Aider polyglot: model tops code editing',
          url: 'https://aider.chat/docs/leaderboards/',
          audience: 'work',
        },
      ]),
      themeName: 'ai-builder',
    });
    // Removed boards are not in BENCH_LEADERBOARD_URL → benchOf returns null → URL stripped
    expect(report.tech.benchmarks[0].url).toBeUndefined();
    expect(report.tech.benchmarks[1].url).toBeUndefined();
    expect(report.tech.benchmarks[2].url).toBeUndefined();
  });

  it('does not mutate the caller-supplied curated benchmarks', async () => {
    const curated = curatedWithBenchmarks([
      {
        id: 'tech.benchmarks.0:bfcl',
        title: 'BFCL: leader',
        url: 'https://github.com/fake/bfcl',
        audience: 'work',
      },
    ]);
    await composeReport({ editorial: emptyEditorial, curated, themeName: 'ai-builder' });
    expect(curated.tech.benchmarks[0].url).toBe('https://github.com/fake/bfcl');
  });
});

describe('composeReport — predictions', () => {
  const pred = (id) => ({ id, text: `t ${id}`, resolution_date: '2026-09-01', status: 'pending' });
  const editorialWith = (signals) => {
    const ed = fixtureEditorial();
    return { ...ed, signals: { ...ed.signals, ...signals } };
  };

  it('puts the ledger result in signals and never the raw verdicts', async () => {
    const resolved = [
      {
        id: '2026-03-01:pred-a',
        issued: '2026-03-01',
        source_report: '2026-03-01',
        text: 'A ships',
        resolution_date: '2026-05-01',
        status: 'hit',
        resolved_on: '2026-05-24',
        note: 'shipped',
        unclear_on: [],
      },
    ];
    const scoreboard = { hit: 1, miss: 0, unclear: 0, expired: 2, pending: 4 };
    const report = await composeReport({
      editorial: editorialWith({
        prediction_updates: [
          { id: '2026-03-01:pred-a', status: 'hit', note: 'shipped' },
          { id: 'pred-invented', status: 'miss', note: 'x' },
        ],
      }),
      curated: fixtureCurated(),
      predictionDay: { resolved, scoreboard },
    });
    expect(report.signals.prediction_updates).toEqual(resolved);
    expect(report.signals.prediction_scoreboard).toEqual(scoreboard);
  });

  it('omits both keys when the ledger was unavailable', async () => {
    const report = await composeReport({
      editorial: editorialWith({
        prediction_updates: [{ id: '2026-03-01:pred-a', status: 'hit', note: 'shipped' }],
      }),
      curated: fixtureCurated(),
    });
    expect(report.signals).not.toHaveProperty('prediction_updates');
    expect(report.signals).not.toHaveProperty('prediction_scoreboard');
  });

  it('omits prediction_updates when nothing was resolved, keeps the scoreboard', async () => {
    const scoreboard = { hit: 0, miss: 0, unclear: 0, pending: 2 };
    const report = await composeReport({
      editorial: fixtureEditorial(),
      curated: fixtureCurated(),
      predictionDay: { resolved: [], scoreboard },
    });
    expect(report.signals).not.toHaveProperty('prediction_updates');
    expect(report.signals.prediction_scoreboard).toEqual(scoreboard);
  });

  it('caps new predictions at 3 a day', async () => {
    const report = await composeReport({
      editorial: editorialWith({ predictions: ['a', 'b', 'c', 'd', 'e'].map(pred) }),
      curated: fixtureCurated(),
    });
    expect(report.signals.predictions.map((p) => p.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('buildDiscoveriesSection', () => {
  const staging = {
    candidates: [
      { full_name: 'o/fast', excellence_score: 0.9, velocity_per_day: 30, eng_score: 5 },
      { full_name: 'o/mid', excellence_score: 0.4, velocity_per_day: 8, eng_score: 3 },
    ],
    watchlist: [{ full_name: 'o/new', stars: 200, stars_today: 50, repo_age_days: 2 }],
  };
  it('ranks by 0.5 novelty + 0.5 excellence, attaching scores from staging', () => {
    const out = buildDiscoveriesSection(
      {
        rising: [
          { name: 'o/mid', url: 'https://github.com/o/mid', novelty_strength: 3 },
          { name: 'o/fast', url: 'https://github.com/o/fast', novelty_strength: 1 },
        ],
        dev_watch: [],
      },
      staging,
    );
    // o/mid: 0.5*(3/3) + 0.5*0.4 = 0.5 + 0.2 = 0.7
    // o/fast: 0.5*(1/3) + 0.5*0.9 = 0.167 + 0.45 = 0.617
    // descending: o/mid first
    expect(out.rising.map((r) => r.name)).toEqual(['o/mid', 'o/fast']);
    expect(out.rising[0].excellence_score).toBe(0.4);
    expect(out.rising[1].excellence_score).toBe(0.9);
  });
  it('marks cold-start items provisional and still ranks them', () => {
    const out = buildDiscoveriesSection(
      {
        rising: [{ name: 'o/new', url: 'https://github.com/o/new', novelty_strength: 2 }],
        dev_watch: [],
      },
      staging,
    );
    expect(out.rising[0].provisional).toBe(true);
    expect(out.rising[0].excellence_score == null).toBe(true);
  });
  it('applies the soft ceiling at 30', () => {
    const rising = Array.from({ length: 35 }, (_, i) => ({
      name: `o/r${i}`,
      url: `https://github.com/o/r${i}`,
      novelty_strength: 1,
    }));
    const out = buildDiscoveriesSection(
      { rising, dev_watch: [] },
      { candidates: [], watchlist: [] },
    );
    expect(out.rising).toHaveLength(30);
  });
  it('tolerates null staging (all provisional)', () => {
    const out = buildDiscoveriesSection(
      { rising: [{ name: 'o/x', url: 'https://github.com/o/x' }], dev_watch: [] },
      null,
    );
    expect(out.rising[0].provisional).toBe(true);
  });
  it('does not mutate the input rising items (no-staging-match path)', () => {
    // When no staging entry matches, attachSignals returns the same object
    // reference. buildDiscoveriesSection must not set `provisional` on that
    // shared object — it must work on a fresh copy instead.
    const item = { name: 'o/unknown', url: 'https://github.com/o/unknown', novelty_strength: 1 };
    const input = { rising: [item], dev_watch: [] };
    const snapshot = JSON.stringify(item);
    buildDiscoveriesSection(input, { candidates: [], watchlist: [] });
    expect(JSON.stringify(item)).toBe(snapshot);
  });
});

describe('idPrefix', () => {
  it('drops the :slug suffix, leaving the unique group.subgroup.index prefix', () => {
    expect(idPrefix('shipped.trending.0:vllm-project/vllm')).toBe('shipped.trending.0');
    expect(idPrefix('signals.focus.1')).toBe('signals.focus.1'); // no colon → unchanged
  });
});
