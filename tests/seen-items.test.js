// Unit tests for src/lib/seen-items.js — the cross-day "already shown" URL
// ledger for the pulse / market / tech tabs. Mirrors seen-repos.test.js: paths
// and the data-branch reader are injectable, so tests never touch the real
// data/seen-items.json and never invoke git.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  collectShownKeys,
  FILTERED_INPUTS,
  filterSeenItems,
  loadSeenItems,
  normalizeItemUrl,
  recordShown,
  SeenItemsSchema,
} from '../src/lib/seen-items.js';

let dir;
let ledgerPath;
let reportsDir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'seen-items-'));
  ledgerPath = join(dir, 'seen-items.json');
  reportsDir = join(dir, 'reports');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const absent = () => ({ status: 'absent' });
const unknowable = () => ({ status: 'error', detail: 'fatal: invalid object name' });
const opts = (extra = {}) => ({ ledgerPath, reportsDir, branchRead: absent, ...extra });
const readLedger = () => JSON.parse(readFileSync(ledgerPath, 'utf8'));

function writeReport(date, body) {
  mkdirSync(reportsDir, { recursive: true });
  writeFileSync(join(reportsDir, `${date}.json`), JSON.stringify({ date, ...body }));
}

describe('normalizeItemUrl', () => {
  it('lowercases the host, strips fragment, trailing slash and utm_* params', () => {
    expect(
      normalizeItemUrl('https://Example.COM/Post/A/?utm_source=rss&id=7&utm_medium=x#top'),
    ).toBe('https://example.com/Post/A?id=7');
    expect(normalizeItemUrl('https://example.com/')).toBe('https://example.com');
  });

  it('keeps the path case and non-tracking query params', () => {
    expect(normalizeItemUrl('https://mops.twse.com.tw/mops/web/t05st01?co_id=3711')).toBe(
      'https://mops.twse.com.tw/mops/web/t05st01?co_id=3711',
    );
    expect(normalizeItemUrl('https://huggingface.co/Lightricks/LTX-2.5')).toBe(
      'https://huggingface.co/Lightricks/LTX-2.5',
    );
  });

  it('returns null for anything that is not an http(s) url', () => {
    for (const v of [undefined, null, '', 'not a url', 'javascript:alert(1)', 42]) {
      expect(normalizeItemUrl(v)).toBeNull();
    }
  });
});

describe('one item under several addresses', () => {
  // review 2026-12-22, rpt-14: six papers came back the next day.
  it('knows an arXiv paper by its id', () => {
    for (const url of [
      'https://arxiv.org/abs/2612.29448',
      'https://arxiv.org/abs/2612.29448v2',
      'http://export.arxiv.org/pdf/2612.29448v1.pdf',
    ]) {
      expect(normalizeItemUrl(url)).toBe('https://arxiv.org/abs/2612.29448');
    }
    expect(normalizeItemUrl('https://arxiv.org/list/cs.AI')).toBe('https://arxiv.org/list/cs.AI');
  });

  it('applies that to entries the ledger already holds', () => {
    writeFileSync(
      ledgerPath,
      JSON.stringify({
        'https://arxiv.org/abs/2612.1': '2026-12-01',
        'https://arxiv.org/abs/2612.29448v1': '2026-12-20',
      }),
    );
    const { ledger } = loadSeenItems('2026-12-21', opts({ branchRead: unknowable }));
    expect(ledger['https://arxiv.org/abs/2612.29448']).toBe('2026-12-20');
  });

  // rpt-15: one SK hynix article ran on four consecutive days.
  it('drops an article shown before under another address of the same source', () => {
    const title = '[Tech Note] Powering real-time decisions';
    const ledger = { 'title:sk-hynix-news|technotepoweringrealtimedecisions': '2026-12-11' };
    const items = [
      { url: 'https://n.test/ep4-5/', source: 'sk-hynix-news', title },
      { url: 'https://n.test/ep4-5/', source: 'another-site', title },
    ];
    const r = filterSeenItems({ items }, ledger, '2026-12-12');
    expect(r.data.items.map((i) => i.source)).toEqual(['another-site']);
  });
});

describe('filterSeenItems', () => {
  const ledger = {
    'https://a.dev/old': '2026-11-01',
    'https://a.dev/today': '2026-11-10',
    'https://a.dev/expired': '2026-10-01',
  };
  const data = {
    ok: true,
    items: [
      { url: 'https://a.dev/old/#x', title: 'shown earlier' },
      { url: 'https://a.dev/today', title: 'shown today' },
      { url: 'https://a.dev/expired', title: 'shown 40 days ago' },
      { url: 'https://a.dev/new', title: 'never shown' },
      { title: 'no url' },
    ],
  };

  it('drops only items shown strictly before the report date, inside the window', () => {
    const r = filterSeenItems(data, ledger, '2026-11-10');
    expect(r.dropped).toBe(1);
    expect(r.data.items.map((i) => i.title)).toEqual([
      'shown today',
      'shown 40 days ago',
      'never shown',
      'no url',
    ]);
    expect(r.data.ok).toBe(true);
    expect(data.items).toHaveLength(5); // input not mutated
  });

  it('filters a today-dated entry from tomorrow on', () => {
    const r = filterSeenItems(data, ledger, '2026-11-11');
    expect(r.data.items.map((i) => i.title)).not.toContain('shown today');
  });

  it('passes through data without an items array', () => {
    for (const d of [null, [], { ok: false }, { items: 'x' }]) {
      expect(filterSeenItems(d, ledger, '2026-11-10')).toEqual({ data: d, dropped: 0 });
    }
  });

  it('lists the five per-item-url inputs and not the exempt ones', () => {
    expect([...FILTERED_INPUTS].sort()).toEqual([
      'arxiv.json',
      'feeds-market.json',
      'feeds-pulse.json',
      'feeds-tech.json',
      'hf_trending.json',
    ]);
  });
});

describe('collectShownKeys', () => {
  it('collects pulse / market / tech urls, minus benchmarks, MOPS and url-less items', () => {
    const report = {
      discoveries: { rising: [{ url: 'https://github.com/a/b' }] },
      signals: { focus: [{ url: 'https://sig.dev/x' }] },
      pulse: { hn: [{ url: 'https://a.dev/p?utm_campaign=z' }, { title: 'no url' }] },
      market: {
        taiwan: [
          { url: 'https://mops.twse.com.tw/mops/web/t05st01?co_id=3711' },
          { url: 'https://money.udn.com/money/story/5612/9906445' },
        ],
      },
      tech: {
        models: [{ url: 'https://huggingface.co/x/y' }],
        benchmarks: [{ url: 'https://epoch.ai/benchmarks/gpqa-diamond' }],
      },
    };
    expect(collectShownKeys(report)).toEqual([
      'https://a.dev/p',
      'https://money.udn.com/money/story/5612/9906445',
      'https://huggingface.co/x/y',
    ]);
    expect(collectShownKeys({})).toEqual([]);
  });

  it('also keys an item by its title within its source', () => {
    const item = {
      url: 'https://news.skhynix.com/en/tech-note-series-ep4/',
      source: 'sk-hynix-news',
      title: '[Tech Note] Powering real-time decisions',
    };
    expect(collectShownKeys({ tech: { aidaptiv: [item] } })).toEqual([
      'https://news.skhynix.com/en/tech-note-series-ep4',
      'title:sk-hynix-news|technotepoweringrealtimedecisions',
    ]);
    expect(
      collectShownKeys({ tech: { aidaptiv: [{ ...item, title: 'AI Weekly' }] } }),
    ).toHaveLength(1);
  });
});

describe('loadSeenItems', () => {
  it('reads the local ledger first', () => {
    writeFileSync(ledgerPath, JSON.stringify({ 'https://a.dev/x': '2026-11-01' }));
    expect(loadSeenItems('2026-11-10', opts({ branchRead: unknowable }))).toEqual({
      ledger: { 'https://a.dev/x': '2026-11-01' },
      provenance: 'local',
    });
  });

  it('falls back to the data branch', () => {
    const branchRead = () => ({ status: 'ok', raw: '{"https://a.dev/x":"2026-11-01"}' });
    expect(loadSeenItems('2026-11-10', opts({ branchRead })).provenance).toBe('branch');
  });

  it('is unavailable (empty, filters nothing) when prior state is unknowable', () => {
    expect(loadSeenItems('2026-11-10', opts({ branchRead: unknowable }))).toEqual({
      ledger: {},
      provenance: 'unavailable',
    });
    writeFileSync(ledgerPath, 'not json');
    expect(loadSeenItems('2026-11-10', opts()).provenance).toBe('unavailable');
  });

  it('seeds a cold start from the reports of the last 30 days', () => {
    writeReport('2026-10-01', { pulse: { hn: [{ url: 'https://a.dev/too-old' }] } });
    writeReport('2026-11-01', { pulse: { hn: [{ url: 'https://a.dev/x' }] } });
    writeReport('2026-11-05', {
      pulse: { hn: [{ url: 'https://a.dev/x/' }] },
      tech: { models: [{ url: 'https://hf.co/m' }], benchmarks: [{ url: 'https://b.dev' }] },
    });
    writeFileSync(join(reportsDir, '2026-11-06.json'), 'corrupt');
    writeFileSync(join(reportsDir, 'notes.json'), '{}');
    expect(loadSeenItems('2026-11-10', opts())).toEqual({
      ledger: { 'https://a.dev/x': '2026-11-05', 'https://hf.co/m': '2026-11-05' },
      provenance: 'seeded',
    });
  });

  it('seeds empty when there is no reports dir', () => {
    expect(loadSeenItems('2026-11-10', opts())).toEqual({ ledger: {}, provenance: 'seeded' });
  });
});

describe('recordShown', () => {
  const report = (urls) => ({ pulse: { hn: urls.map((url) => ({ url })) } });

  it('creates the ledger on a cold start and is idempotent on re-merge', () => {
    const r1 = recordShown(report(['https://a.dev/1', 'https://a.dev/2']), '2026-11-10', opts());
    expect(r1).toEqual({ added: 2, total: 2 });
    expect(readLedger()).toEqual({
      'https://a.dev/1': '2026-11-10',
      'https://a.dev/2': '2026-11-10',
    });
    expect(SeenItemsSchema.safeParse(readLedger()).success).toBe(true);

    const before = readFileSync(ledgerPath, 'utf8');
    const r2 = recordShown(report(['https://a.dev/1', 'https://a.dev/2']), '2026-11-10', opts());
    expect(r2).toEqual({ added: 0, total: 2 });
    expect(readFileSync(ledgerPath, 'utf8')).toBe(before); // untouched, byte for byte
  });

  it('moves last-shown forward, never backward, and prunes entries older than 30 days', () => {
    writeFileSync(
      ledgerPath,
      JSON.stringify({
        'https://a.dev/1': '2026-11-01',
        'https://a.dev/later': '2026-11-20',
        'https://a.dev/stale': '2026-10-10',
        'https://a.dev/edge': '2026-10-11',
      }),
    );
    const r = recordShown(
      report(['https://a.dev/1', 'https://a.dev/later']),
      '2026-11-10',
      opts({ branchRead: unknowable }),
    );
    expect(r).toEqual({ added: 0, total: 3 });
    expect(readLedger()).toEqual({
      'https://a.dev/1': '2026-11-10',
      'https://a.dev/edge': '2026-10-11', // exactly 30 days back: still inside
      'https://a.dev/later': '2026-11-20',
    });
  });

  it('persists the cold-start seed together with the day', () => {
    writeReport('2026-11-05', { tech: { models: [{ url: 'https://hf.co/m' }] } });
    const r = recordShown(report(['https://a.dev/1']), '2026-11-10', opts());
    expect(r).toEqual({ added: 1, total: 2 });
    expect(readLedger()).toEqual({
      'https://a.dev/1': '2026-11-10',
      'https://hf.co/m': '2026-11-05',
    });
  });

  it('rejects a non-YYYY-MM-DD date', () => {
    expect(() => recordShown(report([]), '2026-11-10T00:00:00Z', opts())).toThrow(/YYYY-MM-DD/);
  });

  // Same data-loss shape as seen-repos led-1 (2026-08-07 review, #169): Stage 4
  // commits this file every run, so a ledger rebuilt from an assumed-empty
  // prior state would replace the accrued history on the data branch.
  describe('with unreadable prior state', () => {
    it('refuses when no local file exists and the data branch is unknowable', () => {
      const r = recordShown(
        report(['https://a.dev/1']),
        '2026-11-10',
        opts({ branchRead: unknowable }),
      );
      expect(r).toEqual({ added: 0, total: 0, skipped: true });
      expect(existsSync(ledgerPath)).toBe(false);
    });

    it('refuses, and leaves the file as found, when the local ledger is corrupt', () => {
      writeFileSync(ledgerPath, 'not json');
      for (const branchRead of [absent, unknowable, () => ({ status: 'ok', raw: '[1' })]) {
        const r = recordShown(report(['https://a.dev/1']), '2026-11-10', opts({ branchRead }));
        expect(r.skipped).toBe(true);
        expect(readFileSync(ledgerPath, 'utf8')).toBe('not json');
      }
    });

    it('recovers from the data branch when the local ledger is corrupt', () => {
      writeFileSync(ledgerPath, 'not json');
      const branchRead = () => ({ status: 'ok', raw: '{"https://a.dev/0":"2026-11-09"}' });
      const r = recordShown(report(['https://a.dev/1']), '2026-11-10', opts({ branchRead }));
      expect(r).toEqual({ added: 1, total: 2 });
      expect(readLedger()['https://a.dev/0']).toBe('2026-11-09');
    });
  });
});
