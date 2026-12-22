// Cross-day dedup ledger for the 脈動 / 市場 / 技術 (pulse / market / tech)
// tabs: a url shown in a published report is not offered to the Stage 2
// curators again for RETENTION_DAYS. The 新發現 tab keeps its own ledger
// (seen-repos.js); this one is its url-keyed sibling and follows the same
// rules.
//
// Shape: { "<normalized url>" | "title:<source>|<normalized title>":
// "<YYYY-MM-DD last shown>" }. The title key catches an article its site serves
// at several addresses (two SK hynix posts took seven slots in December 2026).
// Lives on the `data`
// branch (committed by run.sh with the report), written by Stage 4 (merge),
// read by Stage 2 (curators/_base.js) to filter the staging inputs.
//
// Read order: local file → the data branch via `git show` → cold start. A cold
// start (no ledger anywhere) is seeded from the reports already in
// data/reports/. "Empty" is never inferred from a *failed* read: recordShown
// refuses to write when the prior state is unknowable, exactly as
// seen-repos.js's appendSeen does. Paths and the branch reader are
// parameterised so tests never touch the real file or invoke git.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { atomicWriteFileSync } from './fs-atomic.js';

export const DEFAULT_LEDGER_PATH = 'data/seen-items.json';
export const DEFAULT_REPORTS_DIR = 'data/reports';
export const RETENTION_DAYS = 30;
const DATA_BRANCH_REF = 'refs/remotes/origin/data';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Staging inputs whose items each carry their own url. leaderboards.json and
// mops.json are deliberately absent: a board re-emits the same board url every
// time its ranking changes, and every MOPS filing of one company shares that
// company's disclosure-page url, so url identity is not item identity there.
export const FILTERED_INPUTS = new Set([
  'feeds-pulse.json',
  'feeds-market.json',
  'feeds-tech.json',
  'hf_trending.json',
  'arxiv.json',
]);

// The report-side mirror of those two exemptions, so their urls never enter
// the ledger (a feed item pointing at a board must not be filtered by it).
const SECTIONS = ['pulse', 'market', 'tech'];
const EXEMPT_SUBGROUPS = new Set(['tech.benchmarks']);
const EXEMPT_HOSTS = new Set(['mops.twse.com.tw']);

const ARXIV_PATH_RE = /^\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?\/?$/;
// Shorter titles are too likely to be shared by different items.
const MIN_TITLE_KEY = 12;

export const SeenItemsSchema = z.record(z.string(), z.string().regex(DATE_RE));

/**
 * The one url identity both sides of the ledger use: lowercase host, no
 * fragment, no trailing slash, no utm_* params, an arXiv paper by its id. Path case and every other
 * query param are kept (`?co_id=3711`, `/Lightricks/LTX-2.5` are identity).
 * @param {unknown} raw
 * @returns {string|null} null when `raw` is not an http(s) url
 */
export function normalizeItemUrl(raw) {
  if (typeof raw !== 'string') return null;
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  // One paper, whichever version or form a source links to.
  const paper = /(^|\.)arxiv\.org$/.test(u.host) && u.pathname.match(ARXIV_PATH_RE);
  if (paper) return `https://arxiv.org/abs/${paper[1]}`;
  for (const key of [...u.searchParams.keys()]) {
    if (key.toLowerCase().startsWith('utm_')) u.searchParams.delete(key);
  }
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}${u.search}`;
}

/**
 * normalizeItemUrl, or null when the url does not identify one item: every MOPS
 * filing of a company shares that company's page.
 * @param {unknown} raw
 * @returns {string|null}
 */
export function itemIdentityUrl(raw) {
  const url = normalizeItemUrl(raw);
  return url && !EXEMPT_HOSTS.has(new URL(url).host) ? url : null;
}

/** Letters and digits only, lowercase: titles differ in quotes, dashes and spacing. */
export function normalizeTitle(raw) {
  if (typeof raw !== 'string') return '';
  return raw.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

// The keys one item is known by: its url, and its title within its source.
function itemKeys(item) {
  const url = normalizeItemUrl(item?.url);
  if (!url) return [];
  const title = item.source ? normalizeTitle(item.title) : '';
  return title.length >= MIN_TITLE_KEY ? [url, `title:${item.source}|${title}`] : [url];
}

// Entries written before a url rule existed, under the key it gives them now.
function rekey(ledger) {
  const out = {};
  for (const [key, date] of Object.entries(ledger)) {
    const k = key.startsWith('title:') ? key : (normalizeItemUrl(key) ?? key);
    if (!out[k] || out[k] < date) out[k] = date;
  }
  return out;
}

// YYYY-MM-DD `days` before `date`; entries dated before it have aged out.
function cutoffFor(date, days = RETENTION_DAYS) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/**
 * Ledger keys of everything a report shows in pulse / market / tech, minus the
 * exempt sub-group and hosts. Order of first appearance, deduplicated.
 * @param {object} report
 * @returns {string[]}
 */
export function collectShownKeys(report) {
  const keys = new Set();
  for (const section of SECTIONS) {
    for (const [sub, items] of Object.entries(report?.[section] ?? {})) {
      if (!Array.isArray(items) || EXEMPT_SUBGROUPS.has(`${section}.${sub}`)) continue;
      for (const item of items) {
        if (!itemIdentityUrl(item?.url)) continue;
        for (const key of itemKeys(item)) keys.add(key);
      }
    }
  }
  return [...keys];
}

/**
 * Drop the items of one staging input (`{ items: [...] }`) that were shown on
 * an earlier day inside the retention window. An entry dated `reportDate`
 * itself filters nothing, so a same-day re-run still sees the picks Stage 4
 * already recorded for today (the bug #129 fixed for seen-repos).
 * @param {unknown} data parsed staging file
 * @param {Record<string,string>} ledger
 * @param {string} reportDate YYYY-MM-DD
 * @returns {{data: unknown, dropped: number}} a copy; `data` is not mutated
 */
export function filterSeenItems(data, ledger, reportDate) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.items)) return { data, dropped: 0 };
  const cutoff = cutoffFor(reportDate);
  const items = data.items.filter((item) => {
    return !itemKeys(item).some((key) => {
      const shown = ledger[key];
      return shown && shown < reportDate && shown >= cutoff;
    });
  });
  return { data: { ...data, items }, dropped: data.items.length - items.length };
}

// Same three-way reader as seen-repos.js: { status: 'ok', raw } | 'absent' (the
// ref exists and holds no ledger — a genuine cold start) | 'error' (ref missing
// or git failed — prior state unknowable, NOT known-empty).
export function gitShowBranchFile(ledgerPath) {
  try {
    const raw = execFileSync('git', ['show', `${DATA_BRANCH_REF}:${ledgerPath}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 'ok', raw };
  } catch (err) {
    const stderr = err?.stderr?.toString?.() ?? '';
    if (/does not exist in|exists on disk, but not in/.test(stderr)) return { status: 'absent' };
    return { status: 'error', detail: stderr.trim() || err.message };
  }
}

// Cold-start seed: what the reports dated [date - RETENTION_DAYS, date] showed.
// An unreadable report is skipped — the seed is best-effort by nature.
function seedFromReports(reportsDir, date) {
  const cutoff = cutoffFor(date);
  const ledger = {};
  let files = [];
  try {
    files = readdirSync(reportsDir).sort();
  } catch {}
  for (const file of files) {
    const day = file.replace(/\.json$/, '');
    if (!file.endsWith('.json') || !DATE_RE.test(day) || day < cutoff || day > date) continue;
    try {
      const report = JSON.parse(readFileSync(join(reportsDir, file), 'utf8'));
      for (const key of collectShownKeys(report)) ledger[key] = day;
    } catch (err) {
      console.error(`[seen-items] seed: skipping unreadable ${file} (${err.message})`);
    }
  }
  return ledger;
}

/**
 * Load the ledger. provenance: 'local' | 'branch' — a real ledger loaded;
 * 'seeded' — no ledger exists anywhere, rebuilt from the local reports;
 * 'unavailable' — prior state exists (or may exist) but could not be read, so
 * the ledger is empty for filtering and must not be written.
 * @param {string} date YYYY-MM-DD the run's report date (bounds the seed)
 * @param {{ledgerPath?: string, reportsDir?: string, branchRead?: function}} [opts]
 * @returns {{ledger: Record<string,string>, provenance: string}}
 */
export function loadSeenItems(
  date,
  {
    ledgerPath = DEFAULT_LEDGER_PATH,
    reportsDir = DEFAULT_REPORTS_DIR,
    branchRead = gitShowBranchFile,
  } = {},
) {
  const localExists = existsSync(ledgerPath);
  if (localExists) {
    try {
      const ledger = SeenItemsSchema.parse(JSON.parse(readFileSync(ledgerPath, 'utf8')));
      return { ledger: rekey(ledger), provenance: 'local' };
    } catch (err) {
      console.error(`[seen-items] local ledger unreadable (${err.message}) — trying data branch`);
    }
  }
  const br = branchRead(ledgerPath);
  if (br.status === 'ok') {
    try {
      return { ledger: rekey(SeenItemsSchema.parse(JSON.parse(br.raw))), provenance: 'branch' };
    } catch (err) {
      console.error(`[seen-items] data-branch ledger unreadable (${err.message})`);
    }
    return { ledger: {}, provenance: 'unavailable' };
  }
  if (br.status === 'error') {
    console.error(`[seen-items] data-branch read failed (${br.detail})`);
    return { ledger: {}, provenance: 'unavailable' };
  }
  // Branch says absent: a cold start only if no local file existed either.
  if (localExists) return { ledger: {}, provenance: 'unavailable' };
  return { ledger: seedFromReports(reportsDir, date), provenance: 'seeded' };
}

/**
 * Record what `report` showed on `date`: last-shown moves forward (never back),
 * entries older than the retention window are pruned, and the file is written
 * only when its content changes — so re-merging the same day is a no-op.
 * Committing the file is the caller's job.
 *
 * Refuses to write when the prior ledger could not be read (`skipped: true`):
 * losing one day's entries is the far cheaper side of that asymmetry.
 *
 * @param {object} report composed report
 * @param {string} date YYYY-MM-DD
 * @param {{ledgerPath?: string, reportsDir?: string, branchRead?: function}} [opts]
 * @returns {{added:number, total:number, skipped?:boolean}}
 */
export function recordShown(report, date, opts = {}) {
  if (!DATE_RE.test(date)) {
    throw new Error(`[seen-items] recordShown: date must be YYYY-MM-DD, got "${date}"`);
  }
  const ledgerPath = opts.ledgerPath ?? DEFAULT_LEDGER_PATH;
  const { ledger, provenance } = loadSeenItems(date, opts);
  if (provenance === 'unavailable') {
    console.error(
      '[seen-items] prior ledger could not be read — refusing to start fresh. ' +
        'Restore the file or `git fetch origin data`, then re-run.',
    );
    return { added: 0, total: 0, skipped: true };
  }
  let added = 0;
  const next = { ...ledger };
  for (const key of collectShownKeys(report)) {
    if (!(key in next)) added++;
    if (!next[key] || next[key] < date) next[key] = date;
  }
  const cutoff = cutoffFor(date);
  const kept = Object.entries(next)
    .filter(([, shown]) => shown >= cutoff)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const content = `${JSON.stringify(Object.fromEntries(kept), null, 2)}\n`;
  const current = provenance === 'local' ? readFileSync(ledgerPath, 'utf8') : null;
  if (content !== current && (kept.length > 0 || current !== null)) {
    atomicWriteFileSync(ledgerPath, content);
  }
  return { added, total: kept.length };
}
