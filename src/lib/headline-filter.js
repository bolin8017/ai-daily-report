// Keyword pre-filter for high-volume general-news feeds (Stage 1).
//
// Three Taiwan media feeds deliver ~180 headlines a day between them and the
// curators pick about 3% (measured over 61 reports, 2026-09-20 → 2026-11-28).
// A source that sets `headlineFilter: true` in the registry has its items kept
// only when the title names something the theme follows. The vocabulary is the
// `headlines` terms of the non-off interests in themes/<theme>/interests.yaml
// (src/lib/interests.js `headlineTerms`), so there is no keyword list in code.
//
// Matching is on the title only. The description is deliberately not read: its
// length differs by feed (techbang ships a 500-char body, technews one line),
// and a body mentions "AI" in passing often enough that it would let most of
// a feed through.

const ASCII_ONLY = /^[\x20-\x7e]+$/;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// NFKC folds full-width forms (ＡＩ → AI, ＤＲＡＭ → DRAM) and compatibility
// characters; lower-casing makes ASCII terms case-insensitive.
const fold = (s) => (s ?? '').normalize('NFKC').toLowerCase();

/**
 * Compile a term list into a title matcher.
 *
 * An ASCII term ("AI", "SSD", "TSMC") matches only as a whole token: it must
 * not touch another ASCII letter or digit, so "AI" matches "AI伺服器" and
 * "ＡＩ" but not "Air" or "OpenAI". A term with any CJK character (台積電,
 * 記憶體) matches as a plain substring, since Chinese has no word separator.
 *
 * @param {string[]} terms
 * @returns {(title: string) => boolean} always false for an empty term list
 */
export function compileHeadlineMatcher(terms) {
  const folded = [...new Set((terms ?? []).map(fold).filter(Boolean))];
  const ascii = folded.filter((t) => ASCII_ONLY.test(t)).map(escapeRe);
  const cjk = folded.filter((t) => !ASCII_ONLY.test(t)).map(escapeRe);
  const parts = [];
  if (ascii.length) parts.push(`(?<![a-z0-9])(?:${ascii.join('|')})(?![a-z0-9])`);
  if (cjk.length) parts.push(cjk.join('|'));
  if (parts.length === 0) return () => false;
  const re = new RegExp(parts.join('|'));
  return (title) => re.test(fold(title));
}

/**
 * Drop off-topic items from the opted-in sources; pass every other item through.
 *
 * @param {object[]} items - raw feed items ({source, title, ...})
 * @param {object} opts
 * @param {Iterable<string>} opts.sourceIds - sources with `headlineFilter: true`
 * @param {string[]} opts.terms - the theme vocabulary
 * @returns {{items: object[], stats: Record<string, {delivered: number, kept: number, dropped: number}>}}
 *   `stats` has one entry per opted-in source that delivered at least one item.
 *   With an empty vocabulary nothing is filtered and `stats` is empty: a theme
 *   that declares no terms must not silently empty its feeds.
 */
export function filterHeadlines(items, { sourceIds, terms }) {
  const ids = new Set(sourceIds ?? []);
  const stats = {};
  if (ids.size === 0 || !(terms ?? []).length) return { items: items ?? [], stats };
  const matches = compileHeadlineMatcher(terms);
  const kept = [];
  for (const it of items ?? []) {
    if (!ids.has(it.source)) {
      kept.push(it);
      continue;
    }
    stats[it.source] ??= { delivered: 0, kept: 0, dropped: 0 };
    const s = stats[it.source];
    s.delivered++;
    if (matches(it.title)) {
      s.kept++;
      kept.push(it);
    } else {
      s.dropped++;
    }
  }
  return { items: kept, stats };
}

/** One log line for the collect banner, e.g. `money-udn-tech 412/1390 kept`. */
export function headlineFilterNote(stats) {
  return Object.entries(stats)
    .map(([id, s]) => `${id} ${s.kept}/${s.delivered} kept (${s.dropped} dropped)`)
    .join(', ');
}
