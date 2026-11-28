import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { arxivKeywordGroups, githubTopicsForDate, loadInterests } from '../src/lib/interests.js';
import { ARXIV_DOMAINS, InterestsSchema } from '../src/schemas/interests.js';

describe('InterestsSchema', () => {
  const ok = {
    rotation: { rotating_per_day: 3 },
    interests: {
      agent: {
        level: 'core',
        label: 'AI Agent',
        github: ['agent'],
        arxiv: ['LLM agent'],
      },
      kv: {
        level: 'rotating',
        label: 'KV',
        github: ['kv-cache'],
        arxiv: [],
      },
      vc: {
        level: 'off',
        label: 'VC',
        github: ['voice-cloning'],
        arxiv: [],
      },
      vend: { level: 'rotating', label: 'Vendors', note: 'source-backed' },
    },
  };

  it('accepts a valid registry', () => {
    expect(InterestsSchema.parse(ok).interests.agent.level).toBe('core');
  });

  it('rejects an invalid level', () => {
    const bad = structuredClone(ok);
    bad.interests.agent.level = 'sometimes';
    expect(() => InterestsSchema.parse(bad)).toThrow();
  });

  it('requires rotation.rotating_per_day (no schema default to drift from the yaml)', () => {
    const bad = structuredClone(ok);
    delete bad.rotation;
    expect(() => InterestsSchema.parse(bad)).toThrow();
    expect(() => InterestsSchema.parse({ ...ok, rotation: {} })).toThrow();
  });

  it('defaults domain to agents and rejects an unknown one', () => {
    expect(InterestsSchema.parse(ok).interests.kv.domain).toBe('agents');
    const withDomain = structuredClone(ok);
    withDomain.interests.kv.domain = 'storage';
    expect(InterestsSchema.parse(withDomain).interests.kv.domain).toBe('storage');
    withDomain.interests.kv.domain = 'hardware';
    expect(() => InterestsSchema.parse(withDomain)).toThrow();
  });

  it('arxiv_domains: optional per-domain categories and quota, validated', () => {
    expect(InterestsSchema.parse(ok).arxiv_domains).toEqual({});
    const withDomains = {
      ...ok,
      arxiv_domains: { storage: { categories: ['cs.LG', 'cs.AR'], quota: 3 } },
    };
    expect(InterestsSchema.parse(withDomains).arxiv_domains).toEqual({
      storage: { categories: ['cs.LG', 'cs.AR'], quota: 3 },
    });
    const bad = (domains) => () => InterestsSchema.parse({ ...ok, arxiv_domains: domains });
    expect(bad({ hardware: { quota: 3 } })).toThrow();
    expect(bad({ storage: { quota: 0 } })).toThrow();
    expect(bad({ storage: { quota: 2.5 } })).toThrow();
    expect(bad({ storage: { categories: [] } })).toThrow();
    expect(bad({ storage: { categories: ['cs.AR OR all:x'] } })).toThrow();
    expect(bad({ storage: { quotas: 3 } })).toThrow();
  });

  it('defaults github/arxiv to empty arrays', () => {
    const parsed = InterestsSchema.parse(ok);
    expect(parsed.interests.vend.github).toEqual([]);
    expect(parsed.interests.vend.arxiv).toEqual([]);
  });
});

const reg = {
  rotation: { rotating_per_day: 2 },
  interests: {
    agent: { level: 'core', label: 'A', github: ['agent', 'ai-agent'], arxiv: ['LLM agent'] },
    rag: { level: 'core', label: 'R', github: ['rag'], arxiv: ['retrieval'] },
    kv: { level: 'rotating', label: 'K', github: ['kv-cache'], arxiv: ['kv cache'] },
    moe: { level: 'rotating', label: 'M', github: ['moe-x'], arxiv: ['mixture of experts'] },
    vc: { level: 'off', label: 'V', github: ['voice-cloning'], arxiv: ['tts'] },
  },
};

// ≥3 rotating interests, rotating_per_day=1 — forces a real rotation decision
// (the `reg` fixture above has exactly 2 rotating-with-github, so it never
// actually exercises the picker).
const rotReg = {
  rotation: { rotating_per_day: 1 },
  interests: {
    core1: { level: 'core', label: 'C', github: ['core-term'], arxiv: [] },
    r1: { level: 'rotating', label: 'R1', github: ['rot-a'], arxiv: [] },
    r2: { level: 'rotating', label: 'R2', github: ['rot-b'], arxiv: [] },
    r3: { level: 'rotating', label: 'R3', github: ['rot-c'], arxiv: [] },
  },
};

describe('interests projections', () => {
  it('githubTopicsForDate: all core terms + N rotating, deduped, no off', () => {
    const t = githubTopicsForDate(reg, '2026-06-05');
    expect(t).toEqual(expect.arrayContaining(['agent', 'ai-agent', 'rag']));
    expect(t).not.toContain('voice-cloning');
    const rotatingTerms = t.filter((x) => x === 'kv-cache' || x === 'moe-x');
    expect(rotatingTerms.length).toBeGreaterThan(0);
    expect(new Set(t).size).toBe(t.length);
  });

  it('githubTopicsForDate is deterministic for a given date', () => {
    expect(githubTopicsForDate(reg, '2026-06-05')).toEqual(githubTopicsForDate(reg, '2026-06-05'));
  });

  it('githubTopicsForDate: always includes core, picks exactly rotating_per_day rotating', () => {
    const t = githubTopicsForDate(rotReg, '2026-06-05');
    expect(t).toContain('core-term');
    const picked = t.filter((x) => ['rot-a', 'rot-b', 'rot-c'].includes(x));
    expect(picked.length).toBe(1); // rotating_per_day = 1 out of 3
  });

  it('githubTopicsForDate: rotation actually varies across dates', () => {
    const seen = new Set();
    for (let d = 1; d <= 28; d++) {
      const ds = `2026-06-${String(d).padStart(2, '0')}`;
      for (const term of githubTopicsForDate(rotReg, ds)) {
        if (['rot-a', 'rot-b', 'rot-c'].includes(term)) seen.add(term);
      }
    }
    expect(seen.size).toBeGreaterThanOrEqual(2); // proves it rotates, not flaky
  });

  it('arxivKeywordGroups: groups non-off keywords by domain, in ARXIV_DOMAINS order', () => {
    const grouped = {
      rotation: { rotating_per_day: 1 },
      interests: {
        kv: {
          level: 'rotating',
          label: 'K',
          arxiv: ['kv cache', 'paged attention'],
          domain: 'storage',
        },
        agent: { level: 'core', label: 'A', arxiv: ['LLM agent', 'tool use'], domain: 'agents' },
        rag: { level: 'core', label: 'R', arxiv: ['retrieval', 'tool use'] }, // no domain → agents
        dit: { level: 'core', label: 'D', arxiv: ['diffusion'], domain: 'generation' },
        attn: { level: 'rotating', label: 'T', arxiv: ['paged attention'], domain: 'efficiency' },
        vc: { level: 'off', label: 'V', arxiv: ['tts'], domain: 'generation' },
        feeds: { level: 'rotating', label: 'F', note: 'source-backed', domain: 'storage' },
      },
    };
    expect(arxivKeywordGroups(InterestsSchema.parse(grouped))).toEqual([
      { domain: 'generation', keywords: ['diffusion'] },
      { domain: 'efficiency', keywords: ['paged attention'] },
      { domain: 'agents', keywords: ['LLM agent', 'tool use', 'retrieval'] },
      { domain: 'storage', keywords: ['kv cache', 'paged attention'] },
    ]);
  });

  it("arxivKeywordGroups: carries a domain's categories and quota, only where set", () => {
    const groups = arxivKeywordGroups(
      InterestsSchema.parse({
        rotation: { rotating_per_day: 1 },
        arxiv_domains: { storage: { categories: ['cs.LG', 'cs.AR'], quota: 3 } },
        interests: {
          agent: { level: 'core', label: 'A', arxiv: ['LLM agent'], domain: 'agents' },
          ssd: { level: 'rotating', label: 'S', arxiv: ['NAND flash'], domain: 'storage' },
        },
      }),
    );
    expect(groups).toEqual([
      { domain: 'agents', keywords: ['LLM agent'] },
      { domain: 'storage', keywords: ['NAND flash'], categories: ['cs.LG', 'cs.AR'], quota: 3 },
    ]);
  });

  it('arxivKeywordGroups: a domain with no keywords is left out', () => {
    const groups = arxivKeywordGroups(InterestsSchema.parse(reg));
    expect(groups.map((g) => g.domain)).toEqual(['agents']);
    expect(groups[0].keywords).not.toContain('tts');
  });

  it('loadInterests reads + validates the ai-builder registry', async () => {
    const reg2 = await loadInterests('ai-builder');
    expect(reg2.interests.agent.level).toBe('core');
  });
});

describe('arXiv domains in the shipped registry', () => {
  const raw = YAML.parse(readFileSync('themes/ai-builder/interests.yaml', 'utf8')).interests;

  it('every non-off interest with arxiv keywords declares its domain', () => {
    const missing = Object.entries(raw)
      .filter(([, e]) => e.level !== 'off' && (e.arxiv ?? []).length > 0 && !e.domain)
      .map(([id]) => id);
    expect(missing).toEqual([]);
  });

  it('all four domains carry keywords, and none is lost in the grouping', async () => {
    const groups = arxivKeywordGroups(await loadInterests('ai-builder'));
    expect(groups.map((g) => g.domain)).toEqual(ARXIV_DOMAINS);
    const union = new Set(
      Object.values(raw)
        .filter((e) => e.level !== 'off')
        .flatMap((e) => e.arxiv ?? []),
    );
    expect(new Set(groups.flatMap((g) => g.keywords))).toEqual(union);
  });

  it('routes the reader-critical keywords to their domain', async () => {
    const by = Object.fromEntries(
      arxivKeywordGroups(await loadInterests('ai-builder')).map((g) => [g.domain, g.keywords]),
    );
    expect(by.generation).toEqual(
      expect.arrayContaining(['diffusion transformer', 'video diffusion']),
    );
    expect(by.efficiency).toEqual(expect.arrayContaining(['quantization', 'LoRA', 'on-device']));
    expect(by.agents).toEqual(
      expect.arrayContaining(['LLM agent', 'RAG', 'model context protocol']),
    );
    expect(by.storage).toEqual(expect.arrayContaining(['CXL', 'HBM', 'kv cache offload']));
  });
});
