// Debug: replay a captured data/staging into the section engine and print
// per-section item counts + token sizes.
// Usage: node scripts/sim-section-condense.mjs [staging-dir]
//
// The input is the union of the three feeds-<section>.json files. They are the
// engine's own output, so what it dropped that day cannot come back: a tighter
// window or ceiling shows its effect here, a looser one does not.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildSectionFeedSlices, FEED_SECTIONS } from '../src/lib/section-condense.js';
import { loadSectionMap } from '../src/lib/section-map.js';

const date = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
const stagingDir = process.argv[2] ?? 'data/staging';
const feed = [];
for (const s of FEED_SECTIONS) {
  const file = path.join(stagingDir, `feeds-${s}.json`);
  try {
    feed.push(...(JSON.parse(readFileSync(file, 'utf8')).items ?? []));
  } catch {
    console.error(`cannot read ${file} — run Stage 1 first`);
    process.exit(1);
  }
}
const map = await loadSectionMap();
const slices = buildSectionFeedSlices(feed, { sectionMap: map, date });
for (const s of FEED_SECTIONS) {
  const tok = Math.round(JSON.stringify(slices[s]).length / 1.7);
  console.error(
    `${s}: ${slices[s].items.length} items ~${tok} tok  degraded=[${slices[s].degraded.join(',')}]`,
  );
}
