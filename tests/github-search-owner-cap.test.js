import { describe, expect, it } from 'vitest';
import {
  capPerOwner,
  MAX_PER_OWNER,
  searchTopic,
  TOPIC_LIMIT,
} from '../src/fetchers/providers/github-search-api.js';

function raw(fullName, stars) {
  return {
    full_name: fullName,
    owner: { login: fullName.split('/')[0] },
    html_url: `https://github.com/${fullName}`,
    description: '',
    language: null,
    stargazers_count: stars,
    forks_count: 0,
    open_issues_count: 0,
    created_at: '2026-11-10T00:00:00Z',
    pushed_at: '2026-11-27T00:00:00Z',
    default_branch: 'main',
    license: null,
    fork: false,
  };
}

// The shape measured on 2026-11-28 for `text-to-image`: one account holds 13
// of the top 25 slots, and the repos it pushed out sit just below the cut.
function floodedPage() {
  const page = [];
  let stars = 5000;
  for (let i = 0; i < 13; i++) {
    page.push(raw(`flooder/seo-${i}`, stars--));
    page.push(raw(`owner${i}/real-${i}`, stars--));
  }
  for (let i = 13; i < 40; i++) page.push(raw(`owner${i}/real-${i}`, stars--));
  return page;
}

// Honest fake: slices to the per_page the caller asked for, so a provider that
// still requests only TOPIC_LIMIT results cannot refill the slots the cap frees.
function fakeOctokit(page) {
  const calls = { search: [], readme: [] };
  return {
    calls,
    rest: {
      search: {
        repos: async (params) => {
          calls.search.push(params);
          return { data: { items: page.slice(0, params.per_page ?? 30) } };
        },
      },
      repos: {
        getReadme: async ({ owner, repo }) => {
          calls.readme.push(`${owner}/${repo}`);
          return { data: 'readme' };
        },
      },
    },
  };
}

function ownerCounts(items) {
  const by = {};
  for (const it of items) {
    const owner = it.full_name.split('/')[0];
    by[owner] = (by[owner] ?? 0) + 1;
  }
  return by;
}

describe('capPerOwner', () => {
  it('keeps at most perOwner results per owner, preserving rank order', () => {
    const page = [raw('a/1', 9), raw('a/2', 8), raw('a/3', 7), raw('b/1', 6), raw('a/4', 5)];
    const { kept, capped } = capPerOwner(page, { perOwner: 2, limit: 10 });
    expect(kept.map((r) => r.full_name)).toEqual(['a/1', 'a/2', 'b/1']);
    expect(capped).toBe(2);
  });

  it('treats owner logins case-insensitively', () => {
    const page = [raw('Acme/1', 9), raw('acme/2', 8), raw('ACME/3', 7)];
    expect(capPerOwner(page, { perOwner: 2, limit: 10 }).kept).toHaveLength(2);
  });

  it('stops at the limit and counts only the removals that freed a slot', () => {
    const page = [raw('a/1', 9), raw('a/2', 8), raw('a/3', 7), raw('b/1', 6), raw('a/4', 5)];
    const { kept, capped } = capPerOwner(page, { perOwner: 2, limit: 3 });
    expect(kept.map((r) => r.full_name)).toEqual(['a/1', 'a/2', 'b/1']);
    expect(capped).toBe(1); // a/4 ranks below the cut; it never held a slot
  });
});

describe('searchTopic owner cap', () => {
  it('one owner cannot hold more than MAX_PER_OWNER slots of a topic page', async () => {
    const octokit = fakeOctokit(floodedPage());
    const res = await searchTopic(octokit, 'text-to-image', '2026-10-29');
    const counts = ownerCounts(res.items);
    expect(counts.flooder).toBe(MAX_PER_OWNER);
    expect(Math.max(...Object.values(counts))).toBeLessThanOrEqual(MAX_PER_OWNER);
  });

  it('refills the freed slots from further down the ranking', async () => {
    const octokit = fakeOctokit(floodedPage());
    const res = await searchTopic(octokit, 'text-to-image', '2026-10-29');
    expect(res.items).toHaveLength(TOPIC_LIMIT);
    // Before the cap, the top 25 held real-0..real-11 (12 repos). The 11 freed
    // slots go to the next 11 by rank: real-12..real-22.
    const names = res.items.map((it) => it.full_name);
    expect(names).toContain('owner22/real-22');
    expect(names).not.toContain('owner23/real-23');
    expect(res.owner_capped).toBe(11);
    // Still star-ranked.
    const stars = res.items.map((it) => it.stars);
    expect(stars).toEqual([...stars].sort((a, b) => b - a));
  });

  it('costs one search call and enriches only the kept repos', async () => {
    const octokit = fakeOctokit(floodedPage());
    const res = await searchTopic(octokit, 'text-to-image', '2026-10-29');
    expect(octokit.calls.search).toHaveLength(1);
    expect(octokit.calls.readme).toHaveLength(TOPIC_LIMIT);
    expect(new Set(octokit.calls.readme)).toEqual(new Set(res.items.map((it) => it.full_name)));
  });

  it('reports zero removals for a page no owner dominates', async () => {
    const page = Array.from({ length: 30 }, (_, i) => raw(`o${i}/r`, 1000 - i));
    const res = await searchTopic(fakeOctokit(page), 'llm', '2026-10-29');
    expect(res.items).toHaveLength(TOPIC_LIMIT);
    expect(res.owner_capped).toBe(0);
  });

  it('returns null when the search call fails', async () => {
    const octokit = {
      rest: {
        search: {
          repos: async () => {
            throw new Error('boom');
          },
        },
      },
    };
    expect(await searchTopic(octokit, 'llm', '2026-10-29')).toBeNull();
  });
});
