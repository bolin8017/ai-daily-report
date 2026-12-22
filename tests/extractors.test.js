import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { Extractors } from '../src/fetchers/providers/_extractors/index.js';

async function fixture(name) {
  return readFile(`tests/fixtures/extractors/${name}.md`, 'utf8');
}

describe('markdown extractors', () => {
  it('hn-story extracts HN front page stories', async () => {
    const md = await fixture('hn-story');
    const items = Extractors['hn-story'](md);
    expect(items.length).toBeGreaterThan(5);
    expect(items[0]).toHaveProperty('hn_id');
    expect(items[0]).toHaveProperty('title');
    expect(items[0]).toHaveProperty('url');
    expect(items[0].hn_id).toMatch(/^\d+$/);
  });

  it('rss-post extracts blog homepage entries', async () => {
    const md = await fixture('rss-post');
    const items = Extractors['rss-post'](md, {
      sourceUrl: 'https://simonwillison.net/',
      sourceName: 'simon',
    });
    expect(items.length).toBeGreaterThan(2);
    expect(items[0].source).toBe('simon');
  });

  // Captured 2026-12-22: the redesigned anthropic.com/news lists posts as table
  // rows, which the extractor read as 0 items on both cloud tiers.
  it.each(['jina', 'firecrawl'])('rss-post reads list-row headings (%s)', async (tier) => {
    const md = await fixture(`rss-post-anthropic-${tier}`);
    const items = Extractors['rss-post'](md, {
      sourceUrl: 'https://www.anthropic.com/news',
      sourceName: 'anthropic-news',
    });
    // Firecrawl keeps the page's non-breaking spaces ("Opus\u00a05.6").
    expect(items.map((i) => i.title.replace(/\s/g, ' '))).toEqual([
      'Piloting a speed limit on AI self-improvement',
      'Updating Claude’s constitution',
      'Introducing Claude Opus 5.6 and Claude Sonnet 5.6',
      'Expanding our safeguards on AI research',
    ]);
    expect(items[2].url).toBe('https://www.anthropic.com/claude-opus-5-6-and-sonnet-5-6');
  });

  it('repo-card extracts trending repos', async () => {
    const md = await fixture('repo-card');
    const items = Extractors['repo-card'](md);
    expect(items.length).toBeGreaterThan(3);
    expect(items[0].full_name).toMatch(/^[^/]+\/[^/]+$/);
  });

  it('hf-model extracts trending models', async () => {
    const md = await fixture('hf-model');
    const items = Extractors['hf-model'](md);
    expect(items.length).toBeGreaterThan(3);
    expect(items[0].id).toBeTruthy();
  });

  it('arxiv-paper extracts paper list', async () => {
    const md = await fixture('arxiv-paper');
    const items = Extractors['arxiv-paper'](md);
    expect(items.length).toBeGreaterThan(3);
  });

  it('mops-disclosure + leaderboard-entry are null (no jina path)', () => {
    expect(Extractors['mops-disclosure']).toBeNull();
    expect(Extractors['leaderboard-entry']).toBeNull();
  });
});
