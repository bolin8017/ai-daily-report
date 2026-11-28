// Guards the drift #224 fixed by hand: curators see each staging item's
// registry id in `source`, so every source the section map routes into a
// section's feed file must be named verbatim in that section's curator prompt.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadSectionMap } from '../src/lib/section-map.js';

const promptPath = (s) =>
  new URL(`../themes/ai-builder/sections/${s}/curator.md`, import.meta.url).pathname;

describe('curator prompts name every routed source id', () => {
  for (const section of ['pulse', 'market', 'tech']) {
    it(`${section}/curator.md lists each source routed to ${section}`, async () => {
      const map = await loadSectionMap();
      const prompt = readFileSync(promptPath(section), 'utf8');
      // mops-disclosure is read from mops.json, named as such in the prompt.
      const ids = map.sourcesForSection(section).filter((id) => id !== 'mops-disclosure');
      const missing = ids.filter((id) => !prompt.includes(`\`${id}\``));
      expect(missing).toEqual([]);
    });
  }
});

describe('phison-blog has a single home', () => {
  it('routes to tech only, not market', async () => {
    const map = await loadSectionMap();
    expect(map.sectionsForSource('phison-blog')).toEqual(['tech']);
    expect(map.sourcesForSection('market')).not.toContain('phison-blog');
    expect(map.sourcesForSection('tech')).toContain('phison-blog');
  });
});
