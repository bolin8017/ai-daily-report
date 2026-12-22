// Parse + validate a curator's written output file, with a deterministic
// JSON-repair fallback (jsonrepair) for the malformed-JSON failure class —
// unescaped inner quotes, truncation — that Haiku curators produce on ~1/4 of
// runs and that a blind identical retry cannot fix (ops-1, 2026-07-21
// operational reliability review). Dual-mode: importable + CLI
// (`node src/curators/validate-output.js <section> <file>`), called by
// scripts/curate.sh in place of its former inline `node -e` validation.

import { realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { jsonrepair } from 'jsonrepair';
import { ACTIVE_THEME } from '../lib/config.js';
import { dropNulls } from '../lib/drop-nulls.js';
import * as discoveries from './discoveries.js';
import { groundSection } from './ground-items.js';
import * as market from './market.js';
import * as pulse from './pulse.js';
import * as tech from './tech.js';

const SECTIONS = { discoveries, market, pulse, tech };

/**
 * JSON.parse with a jsonrepair fallback. Rethrows the original parse error
 * (the actionable position message) when repair doesn't help.
 *
 * @param {string} text
 * @returns {{data: unknown, repaired: boolean}}
 */
export function parseWithRepair(text) {
  try {
    return { data: JSON.parse(text), repaired: false };
  } catch (parseErr) {
    try {
      return { data: JSON.parse(jsonrepair(text)), repaired: true };
    } catch {
      throw parseErr;
    }
  }
}

/**
 * Drop items with no title (discoveries: name). A model with nothing to say
 * sometimes fills a group with an all-empty placeholder; it satisfies the
 * schema and, counted as an item, hides an empty curation from the re-roll in
 * src/pipeline/run.js (2026-12-15: the market tab published one blank card).
 *
 * @param {Record<string, object[]>} curated
 * @returns {{curated: Record<string, object[]>, blank: number}}
 */
export function dropBlankItems(curated) {
  let blank = 0;
  const kept = {};
  for (const [group, items] of Object.entries(curated)) {
    kept[group] = items.filter((item) => (item.title ?? item.name ?? '').trim() !== '');
    blank += items.length - kept[group].length;
  }
  return { curated: kept, blank };
}

/**
 * Give every item its `<section>.<group>.<index>` prefix, which the signals'
 * source_links resolve by. The model is told the format and still leaves out or
 * repeats a part of it for one item in four; its slug, the readable half, stays.
 *
 * @param {string} section
 * @param {Record<string, object[]>} curated
 * @returns {Record<string, object[]>}
 */
export function assignIds(section, curated) {
  const slugOf = (id) =>
    id
      .slice(id.indexOf(':') + 1)
      .trim()
      .replace(/\s+/g, '-');
  return Object.fromEntries(
    Object.entries(curated).map(([group, items]) => [
      group,
      items.map((item, i) => ({ ...item, id: `${section}.${group}.${i}:${slugOf(item.id)}` })),
    ]),
  );
}

/**
 * Parse (repairing if needed), read null as absent, validate against the
 * section's schema, drop blank items, take each item's url and source from its
 * staging record, assign the ids, and write the normalized JSON back in place.
 *
 * @param {string} section 'discoveries' | 'pulse' | 'market' | 'tech'
 * @param {string} filePath `<staging>/curated/<section>.json`
 * @returns {Promise<{items: number, repaired: boolean, blank: number}>}
 */
export async function validateOutputFile(section, filePath) {
  const mod = SECTIONS[section];
  if (!mod) throw new Error(`unknown section: ${section}`);
  const raw = await readFile(filePath, 'utf8');
  const { data, repaired } = parseWithRepair(raw);
  // All four paid curator repairs of December 2026 were one `url: null`.
  dropNulls(data);
  const { curated, blank } = dropBlankItems(mod.validate(data));
  const grounded = await groundSection(section, curated, {
    stagingDir: join(dirname(filePath), '..'),
    theme: ACTIVE_THEME,
  });
  for (const line of grounded.fixed) {
    console.error(`[curate.sh] ${section}: url corrected from staging: ${line}`);
  }
  for (const line of grounded.unknown) {
    console.error(`[curate.sh] ${section}: WARN url and title in no staging record: ${line}`);
  }
  await writeFile(filePath, JSON.stringify(assignIds(section, grounded.curated), null, 2));
  return { items: Object.values(curated).flat().length, repaired, blank };
}

async function runStandalone() {
  const [section, filePath] = process.argv.slice(2);
  if (!section || !filePath) {
    console.error('usage: node src/curators/validate-output.js <section> <file>');
    process.exit(2);
  }
  try {
    const { items, repaired, blank } = await validateOutputFile(section, filePath);
    let note = repaired ? ' (repaired malformed JSON)' : '';
    if (blank > 0) note += ` (dropped ${blank} blank item(s))`;
    console.log(`[curate.sh] ${section} validated, items=${items}${note}`);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
}

const isMain = (() => {
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1] ?? '');
  } catch {
    return false;
  }
})();
if (isMain) runStandalone();
