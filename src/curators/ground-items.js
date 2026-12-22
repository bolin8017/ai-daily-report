// Take an item's facts from the staging record it was picked from. A curator
// retypes the url, and gets it wrong now and then: the 2026-12-01 report links
// a commit hash with two characters swapped (404), and six arXiv papers came
// back the next day because the `v1` had been dropped (review 2026-12-22).

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeItemUrl, normalizeTitle } from '../lib/seen-items.js';
import { loadSection } from '../lib/theme.js';

// What a record's source is when the file does not say so itself.
const FILE_SOURCE = {
  'mops.json': 'mops',
  'hf_trending.json': 'hf-trending',
  'arxiv.json': 'arxiv',
};

async function readRecords(stagingDir, names) {
  const records = [];
  for (const name of names) {
    let data;
    try {
      data = JSON.parse(await readFile(join(stagingDir, name), 'utf8'));
    } catch {
      continue; // missing or unreadable: nothing to compare with
    }
    if (!Array.isArray(data?.items)) continue;
    for (const { url, title, source } of data.items) {
      if (normalizeItemUrl(url)) records.push({ url, title, source: source ?? FILE_SOURCE[name] });
    }
  }
  return records;
}

/** Records by key, with null where one key stands for different urls. */
function uniqueBy(records, key) {
  const out = new Map();
  for (const r of records) {
    const k = key(r);
    if (!k) continue;
    const other = out.get(k);
    const same = other === undefined || (other && other.url === r.url);
    out.set(k, same ? r : null);
  }
  return out;
}

/**
 * Set `url` and `source` of every curated item from its staging record, found
 * by url, else by title. An item with neither keeps what the model wrote and is
 * reported. Leaderboard items carry no record url (merge stamps theirs).
 *
 * @param {Record<string, object[]>} curated validated curator output
 * @param {{url: string, title?: string, source?: string}[]} records
 * @returns {{curated: Record<string, object[]>, fixed: string[], unknown: string[]}}
 */
export function groundItems(curated, records) {
  const byUrl = new Map();
  for (const r of records) {
    const key = normalizeItemUrl(r.url);
    if (!byUrl.has(key)) byUrl.set(key, r);
  }
  const byTitle = uniqueBy(records, (r) => normalizeTitle(r.title));
  const fixed = [];
  const unknown = [];
  const ground = (item) => {
    const record = byUrl.get(normalizeItemUrl(item.url)) ?? byTitle.get(normalizeTitle(item.title));
    if (!record) {
      unknown.push(`${item.id} ${item.url ?? '(no url)'}`);
      return item;
    }
    if (item.url !== record.url) fixed.push(`${item.id} ${item.url ?? '(no url)'} → ${record.url}`);
    return { ...item, url: record.url, ...(record.source ? { source: record.source } : {}) };
  };
  const out = {};
  for (const [group, items] of Object.entries(curated)) {
    out[group] = group === 'benchmarks' ? items : items.map(ground);
  }
  return { curated: out, fixed, unknown };
}

/**
 * groundItems with the records of the section's own staging inputs. 新發現 is
 * left alone: merge re-attaches its facts by repo.
 */
export async function groundSection(section, curated, { stagingDir, theme }) {
  if (section === 'discoveries') return { curated, fixed: [], unknown: [] };
  const { inputs } = await loadSection(theme, section);
  const records = await readRecords(stagingDir, [
    ...(inputs.required ?? []),
    ...(inputs.optional ?? []),
  ]);
  if (records.length === 0) return { curated, fixed: [], unknown: [] };
  return groundItems(curated, records);
}
