// Regression tests for the ops-1 finding (2026-07-21 operational reliability
// review): a curator writing malformed JSON (unescaped inner quotes,
// truncation) must be repairable deterministically instead of aborting the
// day. The 2026-07-08 → 07-12 production streak failed with
// "Expected ',' or '}' after property value" every day, twice a day.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseWithRepair, validateOutputFile } from '../src/curators/validate-output.js';

const VALID_PULSE = {
  hn: [{ id: 'pulse.hn.0:hn-1', title: 'a story' }],
  lobsters: [],
  chinese_community: [],
  ai_bloggers: [],
};

function tmpFile(content) {
  const dir = mkdtempSync(join(tmpdir(), 'validate-output-'));
  const file = join(dir, 'pulse.json');
  writeFileSync(file, content);
  return file;
}

describe('parseWithRepair', () => {
  it('passes valid JSON through unrepaired', () => {
    const { data, repaired } = parseWithRepair(JSON.stringify(VALID_PULSE));
    expect(repaired).toBe(false);
    expect(data.hn[0].title).toBe('a story');
  });

  it('repairs an unescaped inner quote (the production failure class)', () => {
    const malformed =
      '{"hn": [{"id": "pulse.hn.0:hn-1", "title": "he said "no way" and left"}], "lobsters": [], "chinese_community": [], "ai_bloggers": []}';
    const { data, repaired } = parseWithRepair(malformed);
    expect(repaired).toBe(true);
    expect(data.hn[0].title).toContain('no way');
  });

  it('repairs truncated JSON', () => {
    const truncated = '{"hn": [{"id": "pulse.hn.0:hn-1", "title": "a story"';
    const { data, repaired } = parseWithRepair(truncated);
    expect(repaired).toBe(true);
    expect(data.hn[0].title).toBe('a story');
  });

  it('rethrows the original parse error when repair is impossible', () => {
    expect(() => parseWithRepair('')).toThrow(SyntaxError);
  });
});

describe('validateOutputFile', () => {
  it('reads null as absent instead of paying for a repair call', async () => {
    const file = tmpFile(
      JSON.stringify({
        vendor: [],
        models: [],
        aidaptiv: [],
        benchmarks: [
          { id: 'tech.benchmarks.0', title: 'GAIA: a new #1', url: null, benchmark_changes: null },
        ],
      }),
    );
    expect(await validateOutputFile('tech', file)).toMatchObject({ items: 1 });
    expect(JSON.parse(readFileSync(file, 'utf8')).benchmarks[0]).not.toHaveProperty('url');
  });

  it('validates, normalizes, and reports items for a valid file', async () => {
    const file = tmpFile(JSON.stringify(VALID_PULSE));
    const result = await validateOutputFile('pulse', file);
    expect(result).toEqual({ items: 1, repaired: false, blank: 0 });
    const written = JSON.parse(readFileSync(file, 'utf8'));
    expect(written.hn[0].audience).toBe('general'); // schema default applied
  });

  it('repairs a malformed file in place before validating', async () => {
    const file = tmpFile(
      '{"hn": [{"id": "pulse.hn.0:hn-1", "title": "he said "hi" ok"}], "lobsters": [], "chinese_community": [], "ai_bloggers": []}',
    );
    const result = await validateOutputFile('pulse', file);
    expect(result.repaired).toBe(true);
    expect(() => JSON.parse(readFileSync(file, 'utf8'))).not.toThrow();
  });

  it('throws a schema error for shape-invalid output', async () => {
    const file = tmpFile(JSON.stringify({ hn: [] })); // missing required groups
    await expect(validateOutputFile('pulse', file)).rejects.toThrow(
      /Curated output validation failed/,
    );
  });

  // The market file of 2026-12-15, verbatim: counted as one item, it skipped
  // the empty-curation re-roll and was published as a blank card.
  it('counts a file holding only a blank placeholder as empty', async () => {
    const file = tmpFile(
      JSON.stringify({
        ma: [
          {
            id: 'ma.0:stratechery-placeholder',
            audience: 'general',
            url: '',
            title: '',
            takeaway: '',
            amount: null,
            companies: [],
          },
        ],
        funding: [],
        taiwan: [],
      }),
    );
    expect(await validateOutputFile('market', file)).toMatchObject({ items: 0, blank: 1 });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ ma: [], funding: [], taiwan: [] });
  });

  it('drops only the blank items, by name in discoveries', async () => {
    const file = tmpFile(
      JSON.stringify({
        rising: [
          { id: 'rising.0:a/b', name: 'a/b' },
          { id: 'rising.1:', name: ' ' },
        ],
        dev_watch: [],
      }),
    );
    expect(await validateOutputFile('discoveries', file)).toMatchObject({ items: 1, blank: 1 });
    expect(JSON.parse(readFileSync(file, 'utf8')).rising.map((r) => r.name)).toEqual(['a/b']);
  });

  // 327 of 1,233 items in the December 2026 reports had `vendor.0:…` or
  // `ma.ma.0:…` for a prefix (review 2026-12-22, rpt-23).
  it('writes the id prefix itself: section, group and final position', async () => {
    const file = tmpFile(
      JSON.stringify({
        hn: [
          { id: 'hn.0:hn-1', title: 'a' },
          { id: 'hn.1:', title: ' ' },
          { id: 'pulse.pulse.7:lwn-the x:y', title: 'b' },
          { id: 'c-story', title: 'c' },
        ],
        lobsters: [{ id: 'pulse.lobsters.0:lobsters-abc', title: 'd' }],
        chinese_community: [],
        ai_bloggers: [],
      }),
    );
    await validateOutputFile('pulse', file);
    const ids = () => {
      const { hn, lobsters } = JSON.parse(readFileSync(file, 'utf8'));
      return [...hn, ...lobsters].map((it) => it.id);
    };
    const expected = [
      'pulse.hn.0:hn-1',
      'pulse.hn.1:lwn-the-x:y',
      'pulse.hn.2:c-story',
      'pulse.lobsters.0:lobsters-abc',
    ];
    expect(ids()).toEqual(expected);
    await validateOutputFile('pulse', file); // a resumed run validates again
    expect(ids()).toEqual(expected);
  });

  it('rejects unknown sections', async () => {
    const file = tmpFile('{}');
    await expect(validateOutputFile('nope', file)).rejects.toThrow(/unknown section/);
  });
});

describe('CLI', () => {
  const cli = join(process.cwd(), 'src/curators/validate-output.js');

  it('exits 0 and logs items on valid input', () => {
    const file = tmpFile(JSON.stringify(VALID_PULSE));
    const out = execFileSync(process.execPath, [cli, 'pulse', file], { encoding: 'utf8' });
    expect(out).toContain('validated, items=1');
  });

  it('says how many blank items it dropped (curate.sh quarantines on it)', () => {
    const file = tmpFile(
      JSON.stringify({ ...VALID_PULSE, lobsters: [{ id: 'lobsters.0:x', title: '' }] }),
    );
    const out = execFileSync(process.execPath, [cli, 'pulse', file], { encoding: 'utf8' });
    expect(out).toContain('items=1 (dropped 1 blank item(s))');
  });

  it('exits 2 on unrepairable-invalid input', () => {
    const file = tmpFile(JSON.stringify({ hn: [] }));
    expect(() =>
      execFileSync(process.execPath, [cli, 'pulse', file], { encoding: 'utf8', stdio: 'pipe' }),
    ).toThrow(/status 2|command failed/i);
  });
});
