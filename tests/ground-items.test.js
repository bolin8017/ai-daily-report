import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { groundItems } from '../src/curators/ground-items.js';
import { validateOutputFile } from '../src/curators/validate-output.js';

const COMMIT = 'https://github.com/o/r/commit/330efca7e04d645a3c8e0d48ca07';
const records = [
  {
    url: COMMIT,
    title: 'fix: honor per-token audio timesteps (#2473)',
    source: 'sdcpp-commits',
  },
  { url: 'https://arxiv.org/abs/2612.29448v1', title: 'RankGPO: Efficient', source: 'arxiv' },
  { url: 'https://huggingface.co/o/m', source: 'hf-trending' },
  { url: 'https://a.test/1', title: 'Security updates for Monday', source: 'lwn' },
  { url: 'https://a.test/2', title: 'Security updates for Monday', source: 'lwn' },
];
const ground = (item) => {
  const r = groundItems({ vendor: [{ id: 'tech.vendor.0', ...item }] }, records);
  return { ...r, item: r.curated.vendor[0] };
};

describe('groundItems', () => {
  it('replaces a mistyped url with the one of the record of that title', () => {
    const r = ground({
      title: 'Fix: honor per-token audio timesteps (#2473)',
      url: COMMIT.replace('8e0d', '8d0e'),
    });
    expect(r.item).toMatchObject({ url: COMMIT, source: 'sdcpp-commits' });
    expect(r.fixed).toHaveLength(1);
  });

  it('restores the exact url of a paper whose version was dropped', () => {
    const r = ground({ title: 'whatever', url: 'https://arxiv.org/abs/2612.29448' });
    expect(r.item).toMatchObject({ url: 'https://arxiv.org/abs/2612.29448v1', source: 'arxiv' });
  });

  it('adds the source of an item whose url is right, and calls nothing fixed', () => {
    const r = ground({ title: 'a model', url: 'https://huggingface.co/o/m' });
    expect(r.item.source).toBe('hf-trending');
    expect(r).toMatchObject({ fixed: [], unknown: [] });
  });

  it('does not guess between two records of one title, and reports the item', () => {
    const item = { title: 'Security updates for Monday', url: 'https://a.test/9' };
    const r = ground(item);
    expect(r.item).toMatchObject(item);
    expect(r.item).not.toHaveProperty('source');
    expect(r.unknown).toEqual(['tech.vendor.0 https://a.test/9']);
  });

  it('leaves leaderboard items alone', () => {
    const benchmarks = [{ id: 'b', title: 'GAIA: a new #1' }];
    expect(groundItems({ benchmarks }, records)).toEqual({
      curated: { benchmarks },
      fixed: [],
      unknown: [],
    });
  });
});

describe('validateOutputFile with staging records', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'ground-'));
    mkdirSync(path.join(dir, 'curated'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('writes the grounded items and logs what it changed', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    writeFileSync(path.join(dir, 'feeds-pulse.json'), JSON.stringify({ items: records }));
    const file = path.join(dir, 'curated', 'pulse.json');
    const story = {
      id: 'pulse.hn.0:hn-1',
      title: 'RankGPO: Efficient',
      url: 'https://arxiv.org/abs/9',
    };
    writeFileSync(
      file,
      JSON.stringify({ hn: [story], lobsters: [], chinese_community: [], ai_bloggers: [] }),
    );
    await validateOutputFile('pulse', file);
    expect(JSON.parse(readFileSync(file, 'utf8')).hn[0]).toMatchObject({
      url: 'https://arxiv.org/abs/2612.29448v1',
      source: 'arxiv',
    });
    expect(log.mock.calls.flat().join('\n')).toMatch(
      /pulse: url corrected from staging: pulse\.hn/,
    );
    log.mockRestore();
  });
});
