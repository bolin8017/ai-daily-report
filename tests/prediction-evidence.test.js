import { describe, expect, it } from 'vitest';
import { collectEvidence, commitTerms } from '../src/lib/prediction-evidence.js';
import { BOARDS, evidenceTargets, isCheckable } from '../src/lib/prediction-targets.js';
import registry from '../src/sources/registry.js';

const entry = (text, extra = {}) => ({
  id: '2026-11-29:p',
  issued: '2026-11-29',
  resolution_date: '2026-12-13',
  text,
  ...extra,
});
const missing = async () => {
  throw new Error('404');
};
const deps = (over) => ({
  github: missing,
  huggingFace: missing,
  starHistory: {},
  boards: {},
  stagedBoards: {},
  ...over,
});
const evidence = async (e, over) => (await collectEvidence([e], deps(over))).get(e.id);

// GitHub double: one repo, with the given releases / commits served in pages.
const github =
  ({ releases = [], commits = [], calls = [] }) =>
  async (route, params) => {
    calls.push({ route, params });
    if (route.endsWith('{repo}')) return { stargazers_count: 900 };
    const all = route.endsWith('/releases') ? releases : commits;
    return all.slice((params.page - 1) * params.per_page, params.page * params.per_page);
  };
const release = (tag_name, published_at, prerelease = false) => ({
  tag_name,
  published_at,
  prerelease,
});
const commit = (message, date) => ({ commit: { message, committer: { date } } });

describe('evidenceTargets', () => {
  it.each([
    ['LMCache 在 2026-12-13 前於 GitHub 發布 v0.5.9 正式版。', ['LMCache/LMCache'], []],
    ['V3sr/chonk.cpp 的 star 數會達到 500。', ['V3sr/chonk.cpp'], []],
    ['vLLM、SGLang 之一公告新 CVE。', ['vllm-project/vllm', 'sgl-project/sglang'], []],
    ['GPT-5.2 會登上 tau2-bench 第 1 名。', [], ['tau2']],
    ['Artificial Analysis 綜合指數第一名換人。', [], ['artificial-analysis']],
  ])('%s', (text, slugs, boards) => {
    const t = evidenceTargets(text);
    expect([...t.slugs].sort()).toEqual([...slugs].sort());
    expect(t.boards).toEqual(boards);
  });

  it('takes no target from abbreviation pairs, urls or longer names', () => {
    for (const text of [
      'CI/CD 與 AI/LLM 的規範。',
      '見 https://example.com/a/b 的公告。',
      'Cosmos-Predict 的後繼者。',
      '台積電公布月營收。',
      '補上 ROCm wheel。',
    ]) {
      expect(isCheckable(text)).toBe(false);
    }
  });

  it('names only leaderboards the registry records', () => {
    const recorded = JSON.stringify(registry);
    for (const key of Object.keys(BOARDS)) {
      expect(recorded).toMatch(new RegExp(`"(snapshot|parser|id)":"(leaderboard-)?${key}"`));
    }
  });
});

describe('commitTerms', () => {
  it('keeps what the commit would say, without the repo, dates and filler', () => {
    const text =
      'leejet/stable-diffusion.cpp 在 2026-12-21 前合併標題含 INT8 或 MiniMax 的 commit。';
    expect(commitTerms(text, ['leejet/stable-diffusion.cpp'])).toEqual(['int8', 'minimax']);
  });
});

describe('collectEvidence', () => {
  it('lists the releases of the window and the stars on the due date', async () => {
    const lines = await evidence(entry('LMCache 發布 v0.5.9 正式版。'), {
      github: github({
        releases: [
          release('v0.6.0rc2', '2026-12-16T16:48:16Z', true),
          release('v0.5.9', '2026-12-02T12:05:42Z'),
          release('v0.5.9rc3', '2026-12-01T05:17:35Z'),
          release('v0.5.8', '2026-11-22T17:35:16Z'),
          release('v0.5.7', '2026-11-10T00:00:00Z'),
        ],
      }),
      starHistory: {
        'lmcache/lmcache': {
          snapshots: [
            { date: '2026-12-13', stars: 880 },
            { date: '2026-12-14', stars: 890 },
          ],
        },
      },
    });
    expect(lines).toEqual([
      'GitHub LMCache/LMCache: 900 stars today; 880 on 2026-12-13',
      'GitHub LMCache/LMCache: releases published 2026-11-22..2026-12-13 (complete list): v0.5.9 (2026-12-02), v0.5.9rc3 (2026-12-01), v0.5.8 (2026-11-23, before the prediction was issued)',
    ]);
  });

  it('says none only together with whether the list is complete', async () => {
    const old = Array.from({ length: 300 }, (_, i) => release(`n${i}`, '2026-12-15T00:00:00Z'));
    const [, none] = await evidence(entry('vLLM 發布正式版。'), { github: github({}) });
    expect(none).toContain('(complete list): none');
    const [, cut] = await evidence(entry('vLLM 發布正式版。'), {
      github: github({ releases: old }),
    });
    expect(cut).toContain('INCOMPLETE');
  });

  it('matches commit titles of the window, only when the claim is about commits', async () => {
    const calls = [];
    const gh = github({
      calls,
      commits: [
        commit('feat: add CUDA INT8 attention (#2547)\n\nbody', '2026-12-07T18:26:52Z'),
        commit('docs: typo', '2026-12-06T00:00:00Z'),
      ],
    });
    const text = 'stable-diffusion.cpp 再合併至少一個標題含 INT8 的 commit。';
    const lines = await evidence(entry(text), { github: gh });
    expect(lines.at(-1)).toBe(
      'GitHub leejet/stable-diffusion.cpp: default-branch commits 2026-11-29..2026-12-13: 1 of 2 titles contain any of [int8]: "feat: add CUDA INT8 attention (#2547)" (2026-12-08)',
    );
    const query = calls.find((c) => c.route.endsWith('/commits')).params;
    expect([query.since, query.until]).toEqual([
      '2026-11-29T00:00:00+08:00',
      '2026-12-13T23:59:59+08:00',
    ]);

    calls.length = 0;
    await evidence(entry('stable-diffusion.cpp 的 star 數破萬。'), { github: gh });
    expect(calls.some((c) => c.route.endsWith('/commits'))).toBe(false);
  });

  it('reads a Hugging Face model and its most downloaded derivatives', async () => {
    const model = (id, downloads) => ({
      id,
      downloads,
      downloadsAllTime: downloads * 2,
      likes: 5,
      createdAt: '2026-12-03T02:45:46.000Z',
    });
    const lines = await evidence(entry('Qwen/Qwen4-35B-A3B 的下載數。'), {
      huggingFace: async (path) =>
        path.startsWith('models/Qwen/Qwen4-35B-A3B?')
          ? model('Qwen/Qwen4-35B-A3B', 10)
          : [model('unsloth/Qwen4-35B-A3B-GGUF', 900)],
    });
    expect(lines[0]).toBe(
      'Hugging Face today: Qwen/Qwen4-35B-A3B (20 downloads in total, 10 in the last 30 days, 5 likes, created 2026-12-03)',
    );
    expect(lines[1]).toContain('unsloth/Qwen4-35B-A3B-GGUF (1800 downloads in total');
  });

  // A line was cut at 2,500 characters after its header had been written, so it
  // could say "complete list" above half of one (review 2026-12-22, rpt-26).
  it('says how many entries it shows when they do not all fit in a line', async () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      release(
        `release-with-a-rather-long-tag-name-for-this-test-${i}`,
        '2026-12-02T00:00:00Z',
        true,
      ),
    );
    const line = (
      await evidence(entry('LMCache 發布 v0.5.9。'), { github: github({ releases: many }) })
    ).find((l) => l.includes('releases published'));
    expect(line.length).toBeLessThanOrEqual(2_500);
    const shown = line.match(/release-with[^,(]* \(2026-12-02, pre-release\)/g).length;
    expect(shown).toBeLessThan(40);
    expect(line).toContain(`newest ${shown} of 40 shown`);
    expect(line).not.toContain('complete list');

    const commits = Array.from({ length: 25 }, (_, i) =>
      commit(`rocm ${'x'.repeat(120)} ${i}`, '2026-12-02T00:00:00Z'),
    );
    const found = (
      await evidence(entry('LMCache 會合併 ROCm commit。'), { github: github({ commits }) })
    ).find((l) => l.includes('default-branch commits'));
    expect(found.length).toBeLessThanOrEqual(2_500);
    expect(found).toContain(`newest ${found.match(/"rocm/g).length} shown`);
    expect(found.endsWith(')')).toBe(true);
  });

  it('shows a leaderboard as last published and as of today', async () => {
    const row = (model_id, rank) => ({ model_id, rank, score: 90 - rank });
    const text = 'GPT-5.2 會登上 tau2-bench 第 1 名。';
    const boards = { tau2: [row('RAFT', 1), row('GPT-5.2', 2)] };
    expect(await evidence(entry(text), { boards, stagedBoards: boards })).toEqual([
      'leaderboard tau2, same in the last published report and today: #1 RAFT, #2 GPT-5.2',
    ]);
    expect(
      await evidence(entry(text), { boards, stagedBoards: { tau2: [row('GPT-5.2', 1)] } }),
    ).toEqual([
      'leaderboard tau2 as of the last published report: #1 RAFT, #2 GPT-5.2',
      'leaderboard tau2 today: #1 GPT-5.2',
    ]);
  });

  it('yields no evidence, and does not throw, when every lookup fails', async () => {
    expect(await evidence(entry('LMCache 發布 v0.5.9。'))).toEqual([]);
  });
});
