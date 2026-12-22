// The theme's wording block (themes/<theme>/wording.md) is the single source of
// the Taiwan-wording rules: curators and the synthesizer receive the file
// verbatim, and the report lint reads its "不用 | 改用" table from the same
// file. Parsing the Markdown is simpler than keeping the table as data and
// rendering it into the prompt: the model reads exactly the file a human
// edits, and there is no second copy to drift.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// CJK ideographs (Ext-A + URO) — what "a Chinese sentence" means to the checks.
const CJK = '\\u3400-\\u9fff';

// Half-width punctuation used as Chinese punctuation: glued to a CJK character
// with no space after it (`支援,分散式`, `建置(#21`, `12GB)靠`). English prose
// that merely mentions a Chinese term (`命中 or 落空, so …`, `(預計 / 預估)`)
// has a space or an ASCII neighbour there and is left alone.
const HALFWIDTH_SOURCE = `(?<=[${CJK}])[,;:?!](?! )|(?<=[${CJK}])\\(|[,;:?!)](?=[${CJK}])`;
export const halfwidthPunctRe = () => new RegExp(HALFWIDTH_SOURCE, 'g');

// 「——」 anywhere, or a single em dash touching Chinese text.
const EM_DASH_SOURCE = `——|—(?=\\s*[${CJK}])|(?<=[${CJK}]\\s*)—`;
export const emDashRe = () => new RegExp(EM_DASH_SOURCE, 'g');

export function wordingPath(theme) {
  return path.join(REPO_ROOT, 'themes', theme, 'wording.md');
}

const cells = (line) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());

/**
 * Parse the always-banned table: the Markdown table whose header's first cell
 * is exactly 「不用」. A left cell may hold several spellings separated by 「／」;
 * the right cell's alternatives (parentheticals dropped) are kept so a banned
 * term that is a substring of its own replacement (算法 in 演算法) is not counted.
 * The context-dependent table has a different header and is prompt-only: its
 * terms are legitimate in another sense, which a substring match cannot tell.
 *
 * @param {string} text wording.md content
 * @returns {{term: string, use: string[]}[]}
 */
export function parseBannedTerms(text) {
  const out = [];
  let inTable = false;
  for (const line of text.split('\n')) {
    if (!line.trim().startsWith('|')) {
      inTable = false;
      continue;
    }
    const row = cells(line);
    if (row[0] === '不用') {
      inTable = true;
      continue;
    }
    if (!inTable || /^:?-+:?$/.test(row[0])) continue;
    const use = (row[1] ?? '')
      .replace(/（[^）]*）/g, '')
      .split('／')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const term of row[0].split('／').map((s) => s.trim())) {
      if (term) out.push({ term, use });
    }
  }
  return out;
}

const cache = new Map();

/** Banned terms of a theme's wording block (cached). Throws if the file is missing. */
export function loadBannedTerms(theme) {
  if (!cache.has(theme))
    cache.set(theme, parseBannedTerms(readFileSync(wordingPath(theme), 'utf8')));
  return cache.get(theme);
}

const words = new Intl.Segmenter('zh-Hant', { granularity: 'word' });

/**
 * Occurrences of banned terms in a string. One that starts or ends inside
 * another word is not the term (`，並發表聯合聲明` is 並 + 發表). Over the reports
 * up to 2026-12-22 that dropped 11 of 874 matches: eight were false, three were
 * real ones the segmenter splits differently (`擴大顯存在` read as 顯 + 存在).
 * @param {string} text
 * @param {{term: string, use: string[]}[]} banned
 * @returns {{term: string, index: number}[]}
 */
export function findBannedTerms(text, banned) {
  const hits = [];
  let edges;
  for (const { term, use } of banned) {
    if (!text.includes(term)) continue;
    edges ??= new Set([text.length, ...[...words.segment(text)].map((w) => w.index)]);
    let masked = text;
    for (const u of use) {
      if (u.includes(term)) masked = masked.split(u).join('\u0000'.repeat(u.length));
    }
    for (let i = masked.indexOf(term); i !== -1; i = masked.indexOf(term, i + term.length)) {
      if (edges.has(i) && edges.has(i + term.length)) hits.push({ term, index: i });
    }
  }
  return hits;
}
