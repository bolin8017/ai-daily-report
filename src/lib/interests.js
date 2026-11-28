// Reads themes/<theme>/interests.yaml (the topic-subscription registry) and
// projects it to fetch inputs: GitHub topic terms + arxiv keywords by domain.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { ARXIV_DOMAINS, InterestsSchema } from '../schemas/interests.js';
import { ACTIVE_THEME } from './config.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export async function loadInterests(theme = ACTIVE_THEME) {
  const file = path.join(REPO_ROOT, 'themes', theme, 'interests.yaml');
  const parsed = YAML.parse(await readFile(file, 'utf8'));
  return InterestsSchema.parse(parsed);
}

const DAY_MS = 86_400_000;

// Whole days since the Unix epoch for a YYYY-MM-DD calendar date.
function dayIndex(dateString) {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(dateString)
    ? Date.parse(`${dateString}T00:00:00Z`)
    : Number.NaN;
  if (!Number.isFinite(ms)) {
    throw new Error(`interests: cannot index date "${dateString}" (expected YYYY-MM-DD)`);
  }
  return Math.floor(ms / DAY_MS);
}

// Date-indexed round-robin: the ids form a ring in sorted order, and day N
// takes the `perDay` ids that follow where day N-1 stopped, wrapping.
//
// Guarantees, for a ring of L ids:
//   - pure function of (ids, perDay, date): re-running a day gives the same set
//   - every id is taken exactly `perDay` times in any L consecutive days
//   - an id waits at most ceil(L / perDay) days between appearances
// The date-hash sampler this replaced was an independent draw per day, which
// has neither bound: over 70 days at 8-of-21 the counts ranged 17..43 around
// an expectation of 26.7.
//
// The ring is sorted by id, not by yaml position, so reordering or regrouping
// interests.yaml changes nothing. Adding, removing or renaming an id (or
// changing `perDay`) changes the ring, which re-phases the rotation from that
// day on: coverage stays even under the new ring, but the sets for later dates
// differ from what the old ring would have produced, and across the switch an
// id can once wait longer than the usual gap.
export function rotatingForDate(ids, perDay, dateString) {
  const ring = [...ids].sort();
  const n = Math.min(perDay, ring.length);
  if (n === 0) return [];
  // dayIndex * n stays far below 2^53 (about 2e4 days times a small count).
  const start = (dayIndex(dateString) * n) % ring.length;
  return Array.from({ length: n }, (_, i) => ring[(start + i) % ring.length]);
}

// Core interests' github terms (every day) + that day's round-robin share of
// the rotating interests' github terms. Deduped; `off` excluded. How many
// rotate in per day is `rotation.rotating_per_day` in interests.yaml, the only
// place that number lives.
export function githubTopicsForDate(reg, dateString) {
  const all = Object.entries(reg.interests);
  const core = all.filter(([, e]) => e.level === 'core').map(([, e]) => e);
  // Rotating entries with no github terms are left out of the ring so a slot
  // is never spent on one; core entries with empty github resolve harmlessly
  // in the flatMap below (they contribute nothing).
  const rotating = new Map(
    all.filter(([, e]) => e.level === 'rotating' && (e.github?.length ?? 0) > 0),
  );
  const picks = rotatingForDate(
    [...rotating.keys()],
    reg.rotation.rotating_per_day,
    dateString,
  ).map((id) => rotating.get(id));
  const terms = [...core, ...picks].flatMap((e) => e.github ?? []);
  return [...new Set(terms)];
}

// arXiv keywords of every non-off interest, grouped by the interest's
// `domain`: `[{ domain, keywords }]` in ARXIV_DOMAINS order, keywords deduped
// within a group, domains with no keywords left out. A keyword two interests
// of different domains share is sent with both groups. A domain's
// `arxiv_domains` overrides (`categories`, `quota`) ride along when set.
export function arxivKeywordGroups(reg) {
  const byDomain = new Map(ARXIV_DOMAINS.map((d) => [d, new Set()]));
  for (const e of Object.values(reg.interests)) {
    if (e.level === 'off') continue;
    for (const kw of e.arxiv ?? []) byDomain.get(e.domain ?? 'agents').add(kw);
  }
  return ARXIV_DOMAINS.map((domain) => ({
    domain,
    keywords: [...byDomain.get(domain)],
    ...reg.arxiv_domains?.[domain],
  })).filter((g) => g.keywords.length > 0);
}

// Union of headline terms across all non-off interests. Deduped. The whole
// vocabulary of the Stage 1 headline pre-filter (src/lib/headline-filter.js):
// turning an interest off, or adding one, changes the filter with no code edit.
export function headlineTerms(reg) {
  const terms = Object.values(reg.interests)
    .filter((e) => e.level !== 'off')
    .flatMap((e) => e.headlines ?? []);
  return [...new Set(terms)];
}
