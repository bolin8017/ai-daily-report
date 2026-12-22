// Unit tests for src/lib/theme.js — theme bundle loader.
// Run with: npx vitest run tests/theme.test.js

import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { listActiveSections, loadSection, loadTheme } from '../src/lib/theme.js';
import { CURATE_SECTIONS } from '../src/pipeline/stages.js';

describe('theme loader', () => {
  it('loadTheme("ai-builder") returns the manifest with expected keys', async () => {
    const theme = await loadTheme('ai-builder');
    expect(theme.name).toBe('ai-builder');
    expect(theme.persona.audience).toMatch(/AI engineers who build/);
    expect(theme.sections).toHaveLength(4);
  });

  it('loadTheme resolves prompt file paths relative to theme directory', async () => {
    const theme = await loadTheme('ai-builder');
    expect(theme.prompt_paths.synthesizer).toMatch(/themes\/ai-builder\/synthesizer\.md$/);
    expect(theme.prompt_paths.quality).toMatch(/themes\/ai-builder\/quality\.md$/);
  });

  it('loadTheme exposes the parsed sources.yaml as theme.sources', async () => {
    const theme = await loadTheme('ai-builder');
    expect(theme.sources.phison_overlay.sources).toHaveLength(5);
  });

  // The docs used to send readers to per-section partials and a ui-strings.yaml
  // that nothing rendered (review 2026-12-22, doc-8).
  it('ships only section files that something reads', async () => {
    for (const { paths } of await listActiveSections('ai-builder')) {
      const dir = path.dirname(paths.manifest);
      expect(readdirSync(dir).sort()).toEqual(['curator.md', 'manifest.yaml', 'schema.js']);
      expect(Object.values(paths).every((p) => existsSync(p))).toBe(true);
    }
  });

  // A section listed only in theme.yaml used to give no tab and no error.
  it('lists the same sections as the pipeline, each with a site template', async () => {
    const ids = (await listActiveSections('ai-builder')).map((s) => s.id);
    expect(ids).toEqual(CURATE_SECTIONS);
    for (const id of ids) {
      expect(existsSync(`site/_includes/v2/section-${id}.njk`)).toBe(true);
    }
  });

  it('listActiveSections returns sections in ascending order', async () => {
    const sections = await listActiveSections('ai-builder');
    expect(sections.map((s) => s.id)).toEqual(['discoveries', 'pulse', 'market', 'tech']);
  });

  it('loadSection("ai-builder", "discoveries") returns manifest + resolved paths', async () => {
    const section = await loadSection('ai-builder', 'discoveries');
    expect(section.id).toBe('discoveries');
    expect(section.tab_label).toBe('新發現');
    expect(section.audience_split).toBe(false);
    expect(section.groups).toHaveLength(2);
    expect(section.paths.curator_prompt).toMatch(
      /themes\/ai-builder\/sections\/discoveries\/curator\.md$/,
    );
    expect(section.paths.schema).toMatch(/themes\/ai-builder\/sections\/discoveries\/schema\.js$/);
  });

  it('loadSection throws when section id is not declared in theme', async () => {
    await expect(loadSection('ai-builder', 'nonexistent')).rejects.toThrow(/not declared in theme/);
  });

  it('loadTheme throws when theme directory does not exist', async () => {
    await expect(loadTheme('does-not-exist')).rejects.toThrow(/no such theme/);
  });
});
