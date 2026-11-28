import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildCuratorPrompt,
  mergePrompts,
  stableId,
  validateCuratedOutput,
} from '../src/curators/_base.js';
import { getPrompt as discoveriesPrompt } from '../src/curators/discoveries.js';
import { ShippedCuratedSchema } from '../src/schemas/curated.js';

describe('stableId', () => {
  it('builds GitHub repo id', () => {
    expect(
      stableId({
        section: 'shipped',
        sub: 'trending',
        index: 0,
        type: 'github',
        owner: 'vllm-project',
        repo: 'vllm',
      }),
    ).toBe('shipped.trending.0:vllm-project/vllm');
  });

  it('builds HN id', () => {
    expect(
      stableId({
        section: 'pulse',
        sub: 'hn',
        index: 3,
        type: 'hn',
        hn_id: '39827361',
      }),
    ).toBe('pulse.hn.3:hn-39827361');
  });

  it('builds MOPS id', () => {
    expect(
      stableId({
        section: 'market',
        sub: 'taiwan',
        index: 1,
        type: 'mops',
        ticker: '8299',
        date: '20260522',
      }),
    ).toBe('market.taiwan.1:mops-8299-20260522');
  });

  it('builds RSS hash id deterministically', () => {
    const make = () =>
      stableId({
        section: 'pulse',
        sub: 'ai_bloggers',
        index: 0,
        type: 'rss',
        source: 'simonwillison',
        url: 'https://example.com/post',
      });
    const a = make();
    const b = make();
    expect(a).toBe(b);
    expect(a).toMatch(/^pulse\.ai_bloggers\.0:simonwillison-[0-9a-f]{8}$/);
  });

  it('builds leaderboard id', () => {
    expect(
      stableId({
        section: 'tech',
        sub: 'benchmarks',
        index: 0,
        type: 'leaderboard',
        bench: 'mteb',
        model_id: 'bge-large-en-v1.5',
      }),
    ).toBe('tech.benchmarks.0:mteb-bge-large-en-v1.5');
  });

  it('throws on unknown type', () => {
    expect(() => stableId({ section: 'x', sub: 'y', index: 0, type: 'mystery' })).toThrow();
  });
});

describe('validateCuratedOutput', () => {
  it('returns parsed object for valid input', () => {
    const valid = {
      trending: [{ id: 'shipped.trending.0:foo/bar', name: 'bar' }],
      topic_discovery: [],
      dev_watch_taiwan: [],
      dev_watch_global: [],
    };
    const parsed = validateCuratedOutput(ShippedCuratedSchema, valid);
    expect(parsed.trending).toHaveLength(1);
  });

  it('throws with descriptive message on invalid input', () => {
    expect(() => validateCuratedOutput(ShippedCuratedSchema, { trending: 'not-an-array' })).toThrow(
      /trending/,
    );
  });
});

describe('mergePrompts', () => {
  it('concatenates shared + section prompt', async () => {
    const merged = await mergePrompts('discoveries');
    expect(merged).toContain('Curator shared voice');
    expect(merged).toContain('Curator: Discoveries');
    expect(merged.length).toBeGreaterThan(1000);
  });
});

describe('buildCuratorPrompt (single-turn, inputs inlined)', () => {
  function withStaging(files, fn) {
    const dir = mkdtempSync(join(tmpdir(), 'curator-prompt-'));
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
    return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
  }

  it('inlines every manifest input, compacting pretty-printed JSON', () =>
    withStaging(
      {
        'feeds-market.json': JSON.stringify({ ok: true, items: [{ title: 'x' }] }, null, 2),
        'mops.json': JSON.stringify({ ok: true, items: [] }, null, 2),
      },
      async (dir) => {
        const p = await buildCuratorPrompt('market', { stagingDir: dir });
        expect(p).toContain('Curator shared voice');
        expect(p).toContain(
          '<file path="data/staging/feeds-market.json">\n{"ok":true,"items":[{"title":"x"}]}\n</file>',
        );
        expect(p).toContain(
          '<file path="data/staging/mops.json">\n{"ok":true,"items":[]}\n</file>',
        );
        // The reply is the output: the prompt names the target and forbids tools/prose.
        expect(p).toContain('`data/staging/curated/market.json`');
        expect(p).toMatch(/no tools/);
      },
    ));

  // rpt-1: urls a published report already showed are withheld from the curator.
  it('drops items shown on an earlier day from the per-item-url inputs only', () =>
    withStaging(
      {
        'metadata.json': JSON.stringify({ date: '2026-11-10' }),
        'feeds-market.json': JSON.stringify({
          ok: true,
          items: [
            { url: 'https://a.dev/earlier', title: 'earlier' },
            { url: 'https://a.dev/today', title: 'today' },
            { url: 'https://a.dev/new', title: 'new' },
          ],
        }),
        'mops.json': JSON.stringify({
          ok: true,
          items: [{ url: 'https://mops.twse.com.tw/mops/web/t05st01?co_id=3711' }],
        }),
      },
      async (dir) => {
        const seenLedger = {
          'https://a.dev/earlier': '2026-11-09',
          'https://a.dev/today': '2026-11-10',
          'https://mops.twse.com.tw/mops/web/t05st01?co_id=3711': '2026-11-09',
        };
        const p = await buildCuratorPrompt('market', { stagingDir: dir, seenLedger });
        expect(p).not.toContain('https://a.dev/earlier');
        expect(p).toContain('https://a.dev/today'); // same-day re-run keeps its own picks
        expect(p).toContain('https://a.dev/new');
        expect(p).toContain('co_id=3711'); // mops.json is exempt
      },
    ));

  it('tech: filters feeds / hf_trending / arxiv and leaves leaderboards alone', () =>
    withStaging(
      {
        'metadata.json': JSON.stringify({ date: '2026-11-10' }),
        'feeds-tech.json': JSON.stringify({ items: [{ url: 'https://v.dev/post' }] }),
        'hf_trending.json': JSON.stringify({ items: [{ url: 'https://huggingface.co/x/y' }] }),
        'arxiv.json': JSON.stringify({ items: [{ url: 'https://arxiv.org/abs/2611.1v1' }] }),
        'leaderboards.json': JSON.stringify({ items: [{ url: 'https://epoch.ai/board' }] }),
      },
      async (dir) => {
        const seenLedger = Object.fromEntries(
          [
            'https://v.dev/post',
            'https://huggingface.co/x/y',
            'https://arxiv.org/abs/2611.1v1',
            'https://epoch.ai/board',
          ].map((u) => [u, '2026-11-01']),
        );
        const p = await buildCuratorPrompt('tech', { stagingDir: dir, seenLedger });
        expect(p).toContain('<file path="data/staging/feeds-tech.json">\n{"items":[]}\n</file>');
        expect(p).toContain('<file path="data/staging/hf_trending.json">\n{"items":[]}\n</file>');
        expect(p).toContain('<file path="data/staging/arxiv.json">\n{"items":[]}\n</file>');
        expect(p).toContain('https://epoch.ai/board');
      },
    ));

  it('filters nothing when staging carries no report date', () =>
    withStaging(
      {
        'feeds-market.json': JSON.stringify({ items: [{ url: 'https://a.dev/earlier' }] }),
        'mops.json': '{}',
      },
      async (dir) => {
        const p = await buildCuratorPrompt('market', {
          stagingDir: dir,
          seenLedger: { 'https://a.dev/earlier': '2026-11-09' },
        });
        expect(p).toContain('https://a.dev/earlier');
      },
    ));

  it('marks a missing input instead of throwing', () =>
    withStaging({ 'feeds-market.json': '{}' }, async (dir) => {
      const p = await buildCuratorPrompt('market', { stagingDir: dir });
      expect(p).toContain('<file path="data/staging/mops.json" missing="true"></file>');
    }));

  it('passes unparseable input through as raw text', () =>
    withStaging({ 'feeds-market.json': '{not json', 'mops.json': '{}' }, async (dir) => {
      const p = await buildCuratorPrompt('market', { stagingDir: dir });
      expect(p).toContain('<file path="data/staging/feeds-market.json">\n{not json\n</file>');
    }));

  it('discoveries drops the diagnostic rejected[] pool but keeps candidates + watchlist', () =>
    withStaging(
      {
        'feeds-discoveries.json': JSON.stringify({
          candidates: [{ full_name: 'a/cand' }],
          watchlist: [{ full_name: 'b/watch' }],
          rejected: [{ full_name: 'c/rejected-repo' }],
          stats: { n: 1 },
        }),
      },
      async (dir) => {
        const p = await discoveriesPrompt({ stagingDir: dir });
        expect(p).toContain('a/cand');
        expect(p).toContain('b/watch');
        expect(p).toContain('"stats":{"n":1}');
        expect(p).not.toContain('c/rejected-repo');
      },
    ));
});
