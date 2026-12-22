// Deterministic, no-LLM report linter — greps the composed report's prose for
// defects the synthesizer prompt is asked to avoid but can drift on: leaked id
// slugs, mojibake, the project's own banned 套語 phrases, unhedged
// forward-looking magnitudes, and the theme wording block's rules (em dashes,
// mainland-China terms from its 「不用」 table, half-width punctuation). Findings → report.meta.lint. Pure, non-fatal:
// the caller (merge.js) wraps the call so a finding never aborts the report
// (cure-don't-abort, like the confidence band and the dangling-link cure).

import { ACTIVE_THEME } from './config.js';
import { emDashRe, findBannedTerms, halfwidthPunctRe, loadBannedTerms } from './wording.js';

// Leaked Hermes-Wiki id slugs (arc/topic/thread/pred). Require >=2 kebab
// segments after the prefix so legit single-segment words ("thread-safe",
// "topic-based") don't false-positive; real leaked slugs are multi-segment.
const SLUG_LEAK_RE = /\b(?:arc|topic|thread|pred)-[a-z0-9]+(?:-[a-z0-9]+)+\b/g;

// Encoding fallout: replacement char, 3+ question-mark runs, common
// GBK->UTF-8 mojibake markers.
const MOJIBAKE_RES = [/�/, /\?{3,}/, /锟斤拷/];

// Note: a discoveries-tab repo name like `arc-agi-benchmark` mentioned in prose can
// match; accepted as non-fatal log noise (findings never gate the report).

// quality.md 套語擴充 ban-list (copied verbatim).
const SLOP_PHRASES = Object.freeze([
  '值得關注',
  '不容忽視',
  '深入探討',
  '全面提升',
  '大勢所趨',
  '持續發酵',
  '的轉折點',
  '結構性切換',
  '產生深遠影響',
  '至關重要',
  '積極佈局',
  '前景看好',
  '時差狀態',
  '稀缺度極高',
  '時間窗口',
  '密切關注',
]);

// Forward-claim hedging — shared with the synthesizer / curator prompt rules.
const HEDGE_RE = /預計|預估|預期|預測|將|上看|有望|估計|估算|forecast|projected|expected|likely/i;
const MAGNITUDE_RE = /\$\s?\d|\d\s*%|\d\s*(?:億|兆|萬)|\d\s*[x倍]/;
const YEAR_RE = /\b(20\d{2})\b/g;

const NON_SECTION_KEYS = new Set(['schema_version', 'date', 'theme', 'lead', 'signals', 'meta']);
const SIGNAL_FIELDS = ['title', 'body', 'mechanism', 'evidence', 'product_opportunity'];
const ITEM_FIELDS = ['title', 'takeaway', 'desc', 'relevance'];
const SOURCE_LANGUAGE_FIELDS = new Set(['title', 'desc']);

const snip = (s, i, len) => s.slice(Math.max(0, i - 10), i + len + 10).replace(/\s+/g, ' ');

// Wording checks apply to prose the pipeline's models wrote. An item's `title`
// and `desc` keep the source's own language and wording, so they are skipped.
// em_dash / mainland_term: one finding per occurrence (the counts are what a
// regression shows up in). halfwidth_punct: one per field — a run that uses
// half-width commas uses them in every sentence.
function lintWording(text, path, banned, findings) {
  if (typeof text !== 'string' || text.length === 0) return;
  // The lead's fixed date header (`<h3>YYYY-MM-DD — 今日重點</h3>`) is template, not prose.
  const s = text.replace(/<h3>[^<]*<\/h3>/g, '').replace(/<[^>]+>/g, '');
  for (const m of s.matchAll(emDashRe())) {
    findings.push({ check: 'em_dash', path, snippet: snip(s, m.index, m[0].length) });
  }
  for (const { term, index } of findBannedTerms(s, banned)) {
    const use = banned.find((b) => b.term === term).use.join('／');
    findings.push({
      check: 'mainland_term',
      path,
      snippet: `${term} → ${use}: ${snip(s, index, term.length)}`,
    });
  }
  const half = halfwidthPunctRe().exec(s);
  if (half) findings.push({ check: 'halfwidth_punct', path, snippet: snip(s, half.index, 1) });
}

function lintProseField(text, path, reportYear, isForwardScope, findings) {
  if (typeof text !== 'string' || text.length === 0) return;

  for (const m of text.matchAll(SLUG_LEAK_RE)) {
    findings.push({ check: 'slug_leak', path, snippet: m[0] });
  }
  for (const re of MOJIBAKE_RES) {
    const m = text.match(re);
    if (m) {
      findings.push({ check: 'mojibake', path, snippet: m[0] });
      break;
    }
  }
  for (const phrase of SLOP_PHRASES) {
    if (text.includes(phrase)) findings.push({ check: 'slop_phrase', path, snippet: phrase });
  }
  if (isForwardScope) {
    const hasFutureYear = [...text.matchAll(YEAR_RE)].some((m) => Number(m[1]) > reportYear);
    if (hasFutureYear && MAGNITUDE_RE.test(text) && !HEDGE_RE.test(text)) {
      findings.push({ check: 'unhedged_forward', path, snippet: text.slice(0, 80) });
    }
  }
}

/**
 * Lint the composed report's prose fields. Pure; returns findings + counts.
 * @param {object} report
 * @param {object} [opts]
 * @param {{term: string, use: string[]}[]} [opts.bannedTerms] default: the 「不用」 table of the
 *   report's theme wording block (themes/<theme>/wording.md); none if that file is unreadable
 * @returns {{findings: {check: string, path: string, snippet: string}[], counts: Record<string, number>}}
 */
export function lintReport(report, opts = {}) {
  const findings = [];
  if (!report || typeof report !== 'object') return { findings, counts: {} };

  const reportYear = Number(String(report.date ?? '').slice(0, 4)) || Number.POSITIVE_INFINITY;

  let banned = opts.bannedTerms;
  if (!banned) {
    try {
      banned = loadBannedTerms(typeof report.theme === 'string' ? report.theme : ACTIVE_THEME);
    } catch {
      banned = [];
    }
  }
  const lintOwnProse = (text, path, isForward = false) => {
    lintProseField(text, path, reportYear, isForward, findings);
    lintWording(text, path, banned, findings);
  };

  lintOwnProse(report.lead?.html, 'lead.html');

  const sig = report.signals ?? {};
  const walkSignal = (s, base) => {
    if (!s || typeof s !== 'object') return;
    for (const f of SIGNAL_FIELDS) lintOwnProse(s[f], `${base}.${f}`);
  };
  for (const [i, s] of (sig.focus ?? []).entries()) walkSignal(s, `signals.focus[${i}]`);
  walkSignal(sig.sleeper, 'signals.sleeper');
  walkSignal(sig.contrarian, 'signals.contrarian');
  lintOwnProse(sig.contrarian?.verification, 'signals.contrarian.verification');
  for (const [i, p] of (sig.predictions ?? []).entries()) {
    lintOwnProse(p?.text, `signals.predictions[${i}].text`);
    lintOwnProse(p?.rationale, `signals.predictions[${i}].rationale`);
  }
  for (const [i, u] of (sig.prediction_updates ?? []).entries()) {
    lintOwnProse(u?.note, `signals.prediction_updates[${i}].note`);
  }

  for (const [key, section] of Object.entries(report)) {
    if (NON_SECTION_KEYS.has(key)) continue;
    if (!section || typeof section !== 'object') continue;
    const forwardScope = key === 'market' || key === 'tech';
    for (const [groupName, group] of Object.entries(section)) {
      if (!Array.isArray(group)) continue;
      for (const [i, item] of group.entries()) {
        if (!item || typeof item !== 'object') continue;
        for (const f of ITEM_FIELDS) {
          const isForward = forwardScope && f === 'takeaway';
          const path = `${key}.${groupName}[${i}].${f}`;
          if (SOURCE_LANGUAGE_FIELDS.has(f)) {
            lintProseField(item[f], path, reportYear, isForward, findings);
          } else lintOwnProse(item[f], path, isForward);
        }
      }
    }
  }

  const counts = {};
  for (const f of findings) counts[f.check] = (counts[f.check] ?? 0) + 1;
  return { findings, counts };
}
