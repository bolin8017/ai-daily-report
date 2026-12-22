// Stage 3.5 faithfulness guard — detect + soft-repair the two recurring
// connective-tissue hallucinations (temporal "同天" fabrication, named-author
// misattribution) before publish. Pure + in-place; scripts/check-faithfulness.sh
// wires the file I/O + the one claude -p judge call.
//
// Method: decompose-then-verify against ONLY the cited source's takeaway
// (RAGAS faithfulness arXiv:2309.15217, FACTS Grounding arXiv:2501.03200,
// Anthropic quote-first). Dates are extracted deterministically, never reasoned
// over by the LLM (ChronoQA / date-tokenization unreliability). Repair softens
// rather than aborts; never autonomous self-correction (TACL 2025 survey).

import { idPrefix } from './merge.js';

const MONTHS = {
  jan: '01',
  feb: '02',
  mar: '03',
  apr: '04',
  may: '05',
  jun: '06',
  jul: '07',
  aug: '08',
  sep: '09',
  oct: '10',
  nov: '11',
  dec: '12',
};

function normalizeMonth(m) {
  if (/^\d{1,2}$/.test(m)) {
    const n = Number(m);
    return n >= 1 && n <= 12 ? String(n).padStart(2, '0') : null;
  }
  return MONTHS[m.slice(0, 3).toLowerCase()] ?? null;
}

/**
 * Recover a source's publish date from its URL path. Returns 'YYYY-MM-DD' or null.
 * @param {string} url
 * @returns {string|null}
 */
export function extractSourceDate(url) {
  if (typeof url !== 'string') return null;
  const iso = url.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    const mm = normalizeMonth(iso[2]);
    const dd = Number(iso[3]);
    if (mm && dd >= 1 && dd <= 31) return `${iso[1]}-${mm}-${iso[3]}`;
    return null;
  }
  const path = url.match(/\/(\d{4})\/(\d{1,2}|[A-Za-z]{3,9})\/(\d{1,2})(?=\/|#|\?|$)/);
  if (path) {
    const mm = normalizeMonth(path[2]);
    const dd = Number(path[3]);
    if (mm && dd >= 1 && dd <= 31) {
      return `${path[1]}-${mm}-${String(path[3]).padStart(2, '0')}`;
    }
  }
  return null;
}

/**
 * Resolve a source's publish date: the sidecar (url→date, built in collect.js
 * from raw feed items) first — it covers URLs the path-regex can't date — then
 * the URL-path regex fallback.
 * @param {string} url
 * @param {Record<string, string>} [sidecar]
 * @returns {string|null}
 */
export function resolveSourceDate(url, sidecar = {}) {
  if (typeof url === 'string' && sidecar && typeof sidecar[url] === 'string') {
    return sidecar[url];
  }
  return extractSourceDate(url);
}

/**
 * Index curated items by id-prefix (same resolution as merge's dangling check)
 * and keep a flat list for the lead's entity-match path.
 * @param {object} curated  { discoveries:{...}, pulse:{...}, market:{...}, tech:{...} }
 * @returns {{ byPrefix: Map<string, object>, items: object[] }}
 */
export function buildCuratedIndex(curated) {
  const byPrefix = new Map();
  const items = [];
  for (const section of Object.values(curated ?? {})) {
    if (!section || typeof section !== 'object') continue;
    for (const group of Object.values(section)) {
      if (!Array.isArray(group)) continue;
      for (const item of group) {
        if (item?.id) {
          byPrefix.set(idPrefix(item.id), item);
          items.push(item);
        }
      }
    }
  }
  return { byPrefix, items };
}

/**
 * Flatten the editorial's prose-bearing fields. lead.html has no source_links
 * (sourceLinks=null → entity-match path); signal fields carry them.
 * @param {object} editorial
 * @returns {{path:string, text:string, sourceLinks:(string[]|null)}[]}
 */
export function collectProseFields(editorial) {
  const fields = [];
  const lead = editorial?.lead?.html;
  if (typeof lead === 'string') fields.push({ path: 'lead.html', text: lead, sourceLinks: null });

  const sig = editorial?.signals ?? {};
  const signalEntries = [
    ...(Array.isArray(sig.focus) ? sig.focus.map((it, i) => [`signals.focus[${i}]`, it]) : []),
    ...(sig.sleeper ? [['signals.sleeper', sig.sleeper]] : []),
    ...(sig.contrarian ? [['signals.contrarian', sig.contrarian]] : []),
  ];
  for (const [base, it] of signalEntries) {
    for (const f of ['body', 'mechanism']) {
      if (typeof it?.[f] === 'string') {
        fields.push({ path: `${base}.${f}`, text: it[f], sourceLinks: it.source_links ?? [] });
      }
    }
  }

  return fields;
}

// Sentences of a prose field, each an exact substring of it so a repair can find
// it again. The lead's fixed `<h3>YYYY-MM-DD — 今日重點</h3>` is template, not a
// claim: its 「今日」 used to be the marker found, and the one rewritten.
function sentencesOf(text) {
  return text
    .split(/(?<=[。！？!?\n]|<\/(?:p|h3|h4)>)/)
    .filter((s) => s.trim() !== '' && !s.includes('<h3>'));
}

const plain = (html) => html.replace(/<[^>]+>/g, '');

// A name as a whole word next to Latin text; Chinese may follow it directly.
function names(text, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z\\d])${escaped}(?![A-Za-z\\d])`, 'i').test(text);
}

const VERSIONED_NAME_RE = /[A-Z][A-Za-z-]*(?: [A-Z][A-Za-z-]*)?[ -]\d+(?:\.\d+)*/g;

// What prose calls an item: its feed (`simon-willison`, `lmcache-releases`), its
// repo or model, a product with its version, or the title itself.
function namesOf(item) {
  const out = [];
  if (typeof item.source === 'string') {
    out.push(item.source.replace(/-(?:commits|releases|news|blog)$/, '').replaceAll('-', ' '));
  }
  const repo = String(item.url ?? '').match(
    /^https?:\/\/(?:github\.com|huggingface\.co)\/[^/]+\/([^/?#]+)/,
  );
  if (repo) out.push(repo[1]);
  const title = typeof item.title === 'string' ? item.title : '';
  if (title.length >= 6) out.push(title);
  for (const name of title.match(VERSIONED_NAME_RE) ?? []) {
    out.push(name, name.split(' ').slice(-2).join(' '));
  }
  return new Set(out.filter((n) => n.length >= 4).map((n) => n.toLowerCase()));
}

/**
 * The items one sentence names, grouped by the name it uses. A `#1234` settles
 * it; without one, a repo's name stands for all of its items, so the group is
 * what the sentence may mean, not what it does mean.
 * @param {string} sentence plain text
 * @param {object[]} items
 * @returns {object[][]}
 */
function mentionedGroups(sentence, items) {
  const numbered = [...sentence.matchAll(/#(\d{3,})/g)]
    .map(([, n]) => {
      const re = new RegExp(`[#/]${n}(?!\\d)`);
      return items.filter((it) => re.test(`${it.title ?? ''} ${it.url ?? ''}`));
    })
    .filter((group) => group.length > 0);
  if (numbered.length > 0) return numbered;
  const groups = new Map();
  for (const it of items) {
    for (const name of namesOf(it)) {
      if (names(sentence, name)) groups.set(name, [...(groups.get(name) ?? []), it]);
    }
  }
  return [...groups.values()];
}

/**
 * Resolve a prose field to its curated source items. Fields with source_links
 * resolve by id-prefix; lead (sourceLinks=null) by what its sentences name.
 * @param {{sourceLinks:(string[]|null), text:string}} field
 * @param {{byPrefix:Map, items:object[]}} index
 * @returns {object[]}
 */
export function resolveFieldItems(field, { byPrefix, items }) {
  if (Array.isArray(field.sourceLinks)) {
    const out = [];
    for (const link of field.sourceLinks) {
      const it = byPrefix.get(idPrefix(link));
      if (it) out.push(it);
    }
    return out;
  }
  const named = sentencesOf(field.text ?? '').flatMap((s) => mentionedGroups(plain(s), items));
  return [...new Set(named.flat())];
}

// Same-day and same-week convergence markers. 同時 only counts before a publish
// verb (發/推/宣/揭) so "同時發布" matches but "同時支援" (concurrent capability,
// not temporal convergence) does not; likewise 今天, which mostly speaks of the
// report's own day (「今天就該查」, 「今天 0 星」).
const DAY_MARKER =
  '同一?天|同日|同時(?=發|推|宣|揭)|(?:今日|今天|本日)(?=[^，。；]{0,6}(?:發布|發佈|發表|推出|宣布|宣佈|公開|公布|公佈|開源|釋出|上線|合併|併入))|same[-\\s]?day|today';
const WEEK_MARKER = '同一?週|本週|這週|same[-\\s]?week|this week';
const DAY_RE = new RegExp(DAY_MARKER, 'i');
const MARKER_RE = new RegExp(`${DAY_MARKER}|${WEEK_MARKER}`, 'i');
const WEEK_TOLERANCE_DAYS = 7;

function dayDiff(a, b) {
  const ms = Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`);
  if (Number.isNaN(ms)) return Number.POSITIVE_INFINITY;
  return Math.round(Math.abs(ms) / 86_400_000);
}

/**
 * Flag each sentence that uses a same-day (same-week) marker about a source
 * whose recovered date is more than toleranceDays (a week) from the report date.
 * A sentence is about the items it names: a name shared by several is off only
 * when all of them are. One in a signal card that names none is about every item
 * the card cites. A lead sentence that names none is left alone.
 * @returns {{path:string, type:'temporal', marker:string, span:string,
 *   offDate:{id:string,date:string}[]}[]}
 */
export function detectTemporalFlags(
  editorial,
  index,
  { reportDate, toleranceDays = 1, sidecar = {} } = {},
) {
  const flags = [];
  for (const field of collectProseFields(editorial)) {
    const cited = field.sourceLinks ? resolveFieldItems(field, index) : null;
    for (const span of sentencesOf(field.text)) {
      const sentence = plain(span);
      const marker = sentence.match(MARKER_RE);
      if (!marker) continue;
      const tolerance = DAY_RE.test(sentence) ? toleranceDays : WEEK_TOLERANCE_DAYS;
      const offItems = (group) =>
        group
          .map((it) => ({ id: it.id, date: resolveSourceDate(it.url, sidecar) }))
          .filter((x) => x.date && dayDiff(x.date, reportDate) > tolerance);
      const dated = (group) => group.filter((it) => resolveSourceDate(it.url, sidecar)).length;
      const groups = mentionedGroups(sentence, cited ?? index.items);
      const offDate =
        groups.length > 0
          ? groups
              .map((g) => [g, offItems(g)])
              .flatMap(([g, off]) => (off.length === dated(g) ? off : []))
          : offItems(cited ?? []);
      if (offDate.length === 0) continue;
      const byId = new Map(offDate.map((x) => [x.id, x]));
      flags.push({
        path: field.path,
        type: 'temporal',
        marker: marker[0],
        span,
        offDate: [...byId.values()],
      });
    }
  }
  return flags;
}

const CLAIM_VERB_RE = /確認|證實|表示|指出|宣布|認為|confirmed|stated|said|showed|claims/i;
// Latin author name = two Capitalized tokens (Sebastian Raschka, Simon Willison…)
const NAME_RE = /[A-Z][a-z]+ [A-Z][a-z]+/g;

// Capitalized bigrams that are products / orgs / publications — they cannot
// "say" things, so an attribution verb near one is not a personal claim. Seeded
// from real false positives; tune from the editorial.faithfulness audit log.
const NON_PERSON_BIGRAMS = new Set([
  'Claude Code',
  'VAST Data',
  'SK Hynix',
  'Latent Space',
  'Hugging Face',
  'DeepSeek V4',
  'Compound Engineering',
  'Agent Skills',
  'Series B',
]);

function extractSentence(text, needle) {
  const clean = text.replace(/<[^>]+>/g, ' ');
  const parts = clean.split(/(?<=[。！？!?\n])/);
  for (const p of parts) {
    if (p.includes(needle)) return p.trim();
  }
  return clean.trim();
}

function mentionsAuthor(item, author) {
  const a = author.toLowerCase();
  const aNoSpace = a.replace(/\s+/g, '');
  const src = (item.source ?? '').toLowerCase().replaceAll('-', ' ');
  const title = (item.title ?? '').toLowerCase();
  const id = (item.id ?? '').toLowerCase().replace(/[^a-z]/g, '');
  return src.includes(a) || title.includes(a) || id.includes(aNoSpace);
}

/**
 * Find spans where a named author co-occurs with a claim verb. citedItems are
 * resolved by the same two paths as detectTemporalFlags, then filtered to the
 * named author. citedItems:[] (author not in the cited sources) is itself a
 * flag — the repair de-names it.
 * @returns {{path:string, author:string, span:string, citedItems:object[]}[]}
 */
export function detectAttributionClaims(editorial, index, { sidecar = {} } = {}) {
  const claims = [];
  for (const field of collectProseFields(editorial)) {
    if (!CLAIM_VERB_RE.test(field.text)) continue;
    const names = [...new Set(field.text.match(NAME_RE) ?? [])];
    for (const author of names) {
      if (NON_PERSON_BIGRAMS.has(author)) continue;
      const span = extractSentence(field.text, author);
      if (!CLAIM_VERB_RE.test(span)) continue; // verb must be in the same sentence
      const citedItems = resolveFieldItems(field, index)
        .filter((it) => mentionsAuthor(it, author))
        .map((it) => ({
          id: it.id,
          title: it.title,
          takeaway: it.takeaway,
          source: it.source,
          date: resolveSourceDate(it.url, sidecar),
        }));
      claims.push({ path: field.path, author, span, citedItems });
    }
  }
  return claims;
}

/**
 * Build the one quote-first judge prompt for all named-author claims.
 * @param {object[]} claims  from detectAttributionClaims
 * @param {string} reportDate
 * @returns {string}
 */
export function buildJudgePrompt(claims, reportDate) {
  const blocks = claims
    .map((c, i) => {
      const sources = c.citedItems.length
        ? c.citedItems
            .map(
              (s) =>
                `  - source="${s.source ?? ''}" date=${s.date ?? '?'} takeaway="${s.takeaway ?? ''}"`,
            )
            .join('\n')
        : '  - (NONE — the claim names an author not present in any cited source)';
      return `Claim ${i} (report date ${reportDate}):\n  text: "${c.span}"\n  attributed author: ${c.author}\n  cited source(s):\n${sources}`;
    })
    .join('\n\n');

  return `You are a strict faithfulness judge. For each claim below, decide ONLY whether the cited source(s) support the specific attribution to the named author. Use a quote-first method.

Treat author/source attribution strictly: when the claim says a named person or organization said / confirmed / announced something, the verdict is SUPPORTED only if a cited takeaway explicitly names that exact entity making that claim; otherwise CONTRADICTED (if the takeaway says something incompatible) or NOT_ENOUGH_INFO.

For each claim, output an object:
  - "index": the claim number
  - "supporting_quote": a verbatim snippet from a cited takeaway that supports the claim, OR the literal string "NO_SUPPORTING_QUOTE"
  - "verdict": "SUPPORTED" if the takeaway supports the attributed claim; "CONTRADICTED" if it says something incompatible; "NOT_ENOUGH_INFO" if the takeaway neither supports nor contradicts (incl. when there are no cited sources, or the author is not the source)
  - "grounded_rewrite": for CONTRADICTED/NOT_ENOUGH_INFO, a Traditional-Chinese rewrite of the claim that asserts ONLY what the takeaway supports (drop unsupported specifics; if the author is not the cited source, remove the attribution). For SUPPORTED, repeat the original text.

Output ONLY a JSON array, no prose.

${blocks}`;
}

const VERDICTS = new Set(['SUPPORTED', 'CONTRADICTED', 'NOT_ENOUGH_INFO']);

/**
 * Parse the judge's JSON array back into verdicts joined to claims by index, one
 * per claim. A claim without a usable answer has none; the audit counts those.
 * Never throws — returns [] on any parse failure (never-abort).
 * @returns {{path:string, author:string, span:string, verdict:string, supporting_quote:string, grounded_rewrite:string}[]}
 */
export function parseJudgeVerdicts(rawText, claims) {
  if (typeof rawText !== 'string') return [];
  const start = rawText.indexOf('[');
  const end = rawText.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  let arr;
  try {
    arr = JSON.parse(rawText.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(arr)) return [];
  const out = [];
  const answered = new Set();
  for (const v of arr) {
    const c = claims[v?.index];
    if (!c || !VERDICTS.has(v.verdict) || answered.has(c)) continue;
    answered.add(c);
    out.push({
      path: c.path,
      author: c.author,
      span: c.span,
      verdict: v.verdict,
      supporting_quote:
        typeof v.supporting_quote === 'string' ? v.supporting_quote : 'NO_SUPPORTING_QUOTE',
      grounded_rewrite: typeof v.grounded_rewrite === 'string' ? v.grounded_rewrite : '',
    });
  }
  return out;
}

function softenMarker(m) {
  return /today|same|this week/i.test(m) ? 'recently' : '近期';
}

// Cheap guard against an obviously broken grounded rewrite (judge returned a
// stub or a fragment that ends mid-clause). Not a grammar check — it only
// rejects deterministically-detectable failure shapes; on reject, applyRepairs
// keeps the original span untouched.
function isCoherentAfterEdit(replacement, original) {
  if (typeof replacement !== 'string') return false;
  const t = replacement.trim();
  if (t.length < Math.min(8, original.length)) return false; // collapsed to a stub
  if (/[，、：；「（,(:]\s*$/.test(t)) return false; // ends on a dangling connective/bracket
  return true;
}

// Path resolver for the prose fields collectProseFields emits.
function locateField(editorial, path) {
  if (path === 'lead.html') {
    return {
      get: () => editorial?.lead?.html,
      set: (v) => {
        editorial.lead.html = v;
      },
    };
  }
  const sig = path.match(/^signals\.focus\[(\d+)\]\.(body|mechanism)$/);
  if (sig) {
    const it = editorial?.signals?.focus?.[Number(sig[1])];
    return it
      ? {
          get: () => it[sig[2]],
          set: (v) => {
            it[sig[2]] = v;
          },
        }
      : null;
  }
  const single = path.match(/^signals\.(sleeper|contrarian)\.(body|mechanism)$/);
  if (single) {
    const it = editorial?.signals?.[single[1]];
    return it
      ? {
          get: () => it[single[2]],
          set: (v) => {
            it[single[2]] = v;
          },
        }
      : null;
  }
  return null;
}

/**
 * Apply deterministic temporal softening + attribution verdicts in place, and
 * attach editorial.faithfulness audit. Never throws.
 * @param {object} editorial  mutated in place
 * @param {{temporalFlags?:object[], attributionVerdicts?:object[]}} repairs
 * @param {{reportDate?:string, model?:string, ranJudge?:boolean, judgeFailedRc?:number|null,
 *   judgeClaims?:number}} meta judgeClaims: how many claims the judge was asked about
 * @returns {{editorial:object, audit:object}}
 */
export function applyRepairs(
  editorial,
  { temporalFlags = [], attributionVerdicts = [] } = {},
  meta = {},
) {
  const audit = {
    checked: true,
    model: meta.model ?? null,
    ran_judge: !!meta.ranJudge,
    report_date: meta.reportDate ?? null,
    flagged: [],
    repaired: 0,
  };
  // The judge process died: say so, so "judge failed" is not read as "no claims".
  if (Number.isInteger(meta.judgeFailedRc)) {
    audit.judge_failed = true;
    audit.judge_rc = meta.judgeFailedRc;
  }

  // It answered, but not every claim: prose, truncated JSON or a partial list.
  if (meta.ranJudge && Number.isInteger(meta.judgeClaims)) {
    audit.judge_claims = meta.judgeClaims;
    const unanswered = meta.judgeClaims - attributionVerdicts.length;
    if (unanswered > 0) audit.judge_unanswered = unanswered;
  }

  for (const flag of temporalFlags) {
    const field = locateField(editorial, flag.path);
    const cur = field?.get();
    if (field && typeof cur === 'string') {
      const softened = flag.span.replace(new RegExp(MARKER_RE, 'gi'), (m) => softenMarker(m));
      const next = cur.replace(flag.span, () => softened);
      if (next !== cur) {
        field.set(next);
        audit.repaired++;
      }
    }
    audit.flagged.push({
      path: flag.path,
      type: 'temporal',
      marker: flag.marker,
      ids: flag.offDate.map((x) => x.id),
    });
  }

  for (const v of attributionVerdicts) {
    audit.flagged.push({
      path: v.path,
      type: 'attribution',
      author: v.author,
      verdict: v.verdict,
      quote: v.supporting_quote ?? null,
    });
    // Confidence-gated repair: ONLY a CONTRADICTED verdict (positive
    // contradiction evidence + a concrete grounded rewrite) may mutate published
    // prose. NOT_ENOUGH_INFO (absence of evidence, low judge confidence) is
    // flag-and-log only — never touch the prose. This is the safeguard against
    // the 5/31 regressions where softening a weak flag mangled correct
    // sentences. The judge ceiling on hard cases is ~69%, so a wrong mutation
    // costs more than skipping a low-confidence flag.
    if (v.verdict !== 'CONTRADICTED') continue;
    const rewrite = typeof v.grounded_rewrite === 'string' ? v.grounded_rewrite.trim() : '';
    if (!rewrite) continue; // CONTRADICTED but no usable rewrite → flag only
    const field = locateField(editorial, v.path);
    const cur = field?.get();
    if (!field || typeof cur !== 'string' || !cur.includes(v.span)) continue;
    if (!isCoherentAfterEdit(rewrite, v.span)) continue; // coherence gate → keep original
    field.set(cur.replace(v.span, rewrite));
    audit.repaired++;
  }

  editorial.faithfulness = audit;
  return { editorial, audit };
}
