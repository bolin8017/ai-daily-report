#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectEvidence } from '../../src/lib/prediction-evidence.js';
import { loadPredictions, rewindDay, selectDue } from '../../src/lib/predictions.js';

const DEFAULT_SECTIONS = ['discoveries', 'pulse', 'market', 'tech'];
const DEFAULT_MAX_ITEMS_PER_SECTION = 8;
const DEFAULT_MAX_CHARS = 60_000;

async function readText(file, fallback = '') {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback;
    throw error;
  }
}

async function readJson(file, fallback = null) {
  const text = await readText(file, null);
  if (text === null) return fallback;
  return JSON.parse(text);
}

function flattenCuratedSection(sectionId, doc) {
  const items = [];
  if (!doc || typeof doc !== 'object') return items;
  for (const [group, groupItems] of Object.entries(doc)) {
    if (!Array.isArray(groupItems)) continue;
    for (const item of groupItems) {
      if (!item || typeof item !== 'object') continue;
      items.push({ section: sectionId, group, item });
    }
  }
  return items;
}

function itemTitle(item) {
  return (
    item.name ?? item.title ?? item.repo ?? item.model ?? item.company ?? item.id ?? 'untitled'
  );
}

function oneLine(value, max = 220) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function curatedSnapshot(
  curatedItems,
  sourceAges,
  maxItemsPerSection = DEFAULT_MAX_ITEMS_PER_SECTION,
) {
  const bySection = new Map();
  for (const entry of curatedItems) {
    if (!bySection.has(entry.section)) bySection.set(entry.section, []);
    bySection.get(entry.section).push(entry);
  }

  const lines = ['## Curated evidence snapshot', ''];
  for (const section of DEFAULT_SECTIONS) {
    const entries = (bySection.get(section) ?? []).slice(0, maxItemsPerSection);
    lines.push(`### ${section}`);
    if (entries.length === 0) {
      lines.push('- none selected');
      lines.push('');
      continue;
    }
    for (const { group, item } of entries) {
      const id = item.id ?? `${section}.${group}`;
      const age = sourceAges?.[item.url];
      const ageText = Number.isFinite(age) ? `; age_days=${age}` : '';
      const title = oneLine(itemTitle(item), 120);
      const takeaway = oneLine(
        item.takeaway ?? item.desc ?? item.description ?? item.summary ?? '',
        260,
      );
      lines.push(`- \`${id}\` (${group}${ageText}) — ${title}${takeaway ? `: ${takeaway}` : ''}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

// Past predictions whose resolution date has arrived, from the repo-owned
// ledger (data/predictions.json) — the only part of it the synthesizer sees.
// Each is followed by what the evidence lookup found for it. Fail-soft: a
// ledger or lookup problem must never cost the day's report.
async function duePredictionLines(date, { evidence, ...opts }) {
  try {
    const { ledger, provenance } = loadPredictions(date, opts);
    if (provenance === 'unavailable') return ['- none (prediction ledger unavailable)'];
    const due = selectDue(rewindDay(ledger.predictions, date), date);
    if (due.length === 0) return ['- none due'];
    const found = await collectEvidence(due, evidence).catch((error) => {
      console.error(`[build-report-context] prediction evidence skipped: ${error.message}`);
      return new Map();
    });
    return due.flatMap((e) => [
      `- \`${e.id}\` (issued ${e.issued}; due ${e.resolution_date}) — ${oneLine(e.text, 600)}`,
      ...(found.get(e.id) ?? []).map((line) => `  - evidence: ${line}`),
    ]);
  } catch (error) {
    console.error(`[build-report-context] prediction ledger skipped: ${error.message}`);
    return ['- none (prediction ledger unavailable)'];
  }
}

async function resolveDate(date, stagingDir) {
  if (date) return date;
  const metadata = await readJson(path.join(stagingDir, 'metadata.json'), {});
  if (metadata.date) return metadata.date;
  throw new Error('date is required (pass --date or provide data/staging/metadata.json)');
}

export async function loadCurated({ stagingDir, sections = DEFAULT_SECTIONS }) {
  const curatedDir = path.join(stagingDir, 'curated');
  const docs = {};
  const items = [];
  for (const section of sections) {
    const doc = await readJson(path.join(curatedDir, `${section}.json`), {});
    docs[section] = doc;
    items.push(...flattenCuratedSection(section, doc));
  }
  return { docs, items };
}

export async function buildReportContext({
  date,
  stagingDir = 'data/staging',
  maxChars = DEFAULT_MAX_CHARS,
  predictions = {},
} = {}) {
  date = await resolveDate(date, stagingDir);

  const { items } = await loadCurated({ stagingDir });
  const sourceAges = await readJson(path.join(stagingDir, 'source-ages.json'), {});

  const parts = [
    `# Report Context for ${date}`,
    '',
    '## Selection policy',
    "This file is bounded context: a digest of today's curated evidence and the past predictions due for resolution.",
    '',
    curatedSnapshot(items, sourceAges),
    '## Predictions due for resolution',
    '',
    ...(await duePredictionLines(date, predictions)),
    '',
    '## Do-not-repeat warnings',
    '- Do not frame arXiv shared `published` timestamps as same-day research bursts.',
    '- Do not claim named sources confirmed production status unless their takeaway states it.',
    '- Do not echo the full prediction ledger into the public report.',
    '',
  ];

  const markdown = parts.join('\n');
  if (markdown.length <= maxChars) return markdown;
  return `${markdown.slice(0, maxChars)}\n\n<!-- truncated by build-report-context maxChars=${maxChars} -->\n`;
}

export async function writeReportContext({
  date,
  stagingDir = 'data/staging',
  predictions = {},
} = {}) {
  date = await resolveDate(date, stagingDir);
  const markdown = await buildReportContext({ date, stagingDir, predictions });
  const outputPath = path.join(stagingDir, 'report-context.md');
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, markdown, 'utf8');
  return { outputPath, bytes: Buffer.byteLength(markdown, 'utf8') };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--date') opts.date = argv[++i];
    else if (arg === '--staging-dir') opts.stagingDir = argv[++i];
    else if (arg === '--stdout') opts.stdout = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

function usage() {
  return `Usage: node scripts/hermes/build-report-context.mjs [--date YYYY-MM-DD] [--staging-dir data/staging] [--stdout]\n`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(usage());
    return;
  }
  if (opts.stdout) {
    process.stdout.write(await buildReportContext(opts));
    return;
  }
  const result = await writeReportContext(opts);
  console.error(`[build-report-context] wrote ${result.outputPath} (${result.bytes} bytes)`);
}

const isCli = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isCli) {
  main().catch((error) => {
    console.error(`[build-report-context] FATAL: ${error.message}`);
    process.exit(1);
  });
}
