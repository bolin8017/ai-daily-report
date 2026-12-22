// Evidence for the predictions due for a verdict, looked up by code in Stage
// 2.5 and inlined in report-context.md. Stage 3 sees only the day's feeds, which
// rarely mention an outcome that happened before that day: 17 of the first 22
// verdicts closed `unclear`, some on facts one GitHub call away. The LLM stages
// stay tool-less; this module does the fetching.
//
// Fail-soft throughout: a lookup that fails leaves its line out, never throws.

import { readFileSync } from 'node:fs';
import { makeOctokit } from './github.js';
import {
  DEFAULT_SNAPSHOTS_PATH,
  DEFAULT_STAGED_PATH,
  shareTiedRanks,
} from './leaderboard-snapshots.js';
import { evidenceTargets } from './prediction-targets.js';
import { DEFAULT_HISTORY_PATH } from './star-history.js';
import { stripControlChars } from './text-utils.js';

const TIMEOUT_MS = 10_000;
const PER_PAGE = 100;
const RELEASE_PAGES = 3;
const COMMIT_PAGES = 5;
// Releases are listed from this many days before the issue date: a prediction
// can be issued on something already out (LMCache v0.5.9-rocm, 2026-12-02/03).
const LOOKBACK_DAYS = 7;
const MAX_RELEASES = 40;
const MAX_COMMITS = 25;
const MAX_DERIVED = 10;
const BOARD_ROWS = 10;
const MAX_LINE = 2_500;
// What the entries of one line may take, leaving the rest to its header.
const MAX_LIST = 1_900;

const TZ = process.env.REPORT_TIMEZONE ?? 'Asia/Taipei';
const localDay = (iso) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: TZ });
const clean = (s, max) => stripControlChars(String(s)).replace(/\s+/g, ' ').trim().slice(0, max);

// The first entries that fit in one line, joined. The header has to say how many
// those are, so the choice is made before it is written: a list cut afterwards
// would still call itself complete, and the judge reads absence from that.
function fitLine(entries, separator) {
  let length = 0;
  const shown = [];
  for (const e of entries) {
    length += e.length + separator.length;
    if (length > MAX_LIST) break;
    shown.push(e);
  }
  return { list: shown.join(separator), count: shown.length };
}

// Words of the claim that say nothing about which commit it means.
const COMMIT_STOPWORDS = new Set(
  'github commit commits release releases repo master main merge merged pr pull request and or the of in by to for before after at least one vs gpu'.split(
    ' ',
  ),
);

/** Latin / numeric terms of a claim to look for in commit titles. */
export function commitTerms(text, slugs) {
  let rest = text.replace(/\d{4}-\d{2}-\d{2}/g, ' ');
  for (const part of slugs.flatMap((s) => [s, s.split('/')[1]])) {
    rest = rest.replaceAll(new RegExp(part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' ');
  }
  const words = rest.match(/[A-Za-z][A-Za-z0-9.-]*[A-Za-z0-9]/g) ?? [];
  return [...new Set(words.map((w) => w.toLowerCase()))].filter((w) => !COMMIT_STOPWORDS.has(w));
}

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
};

function defaultGithub() {
  const octokit = makeOctokit();
  return async (route, params) => {
    const request = { retries: 0, signal: AbortSignal.timeout(TIMEOUT_MS) };
    return (await octokit.request(route, { ...params, request })).data;
  };
}

async function defaultHuggingFace(path) {
  const res = await fetch(`https://huggingface.co/api/${path}`, {
    headers: { 'User-Agent': 'ai-daily-report/1.0', Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// Newest-first pages until one is short or `done` says the window is covered.
async function pages(fetchPage, max, done = () => false) {
  const all = [];
  for (let page = 1; page <= max; page++) {
    const data = await fetchPage(page);
    all.push(...data);
    if (data.length < PER_PAGE || done(data)) return { all, complete: true };
  }
  return { all, complete: false };
}

async function releasesLine(gh, repo, { issued, due }) {
  const from = new Date(Date.parse(issued) - LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);
  const { all, complete } = await pages(
    (page) => gh('GET /repos/{owner}/{repo}/releases', { ...repo, per_page: PER_PAGE, page }),
    RELEASE_PAGES,
    // The list is ordered by creation, not publication, so only a whole page
    // older than the window ends the search.
    (data) => data.every((r) => r.published_at && localDay(r.published_at) < from),
  );
  const inWindow = all
    .filter((r) => !r.draft && r.published_at)
    .map((r) => ({ tag: clean(r.tag_name, 60), day: localDay(r.published_at), pre: r.prerelease }))
    .filter((r) => r.day >= from && r.day <= due);
  const total = inWindow.length;
  const stable = inWindow.filter((r) => !r.pre && !/rc|nightly|alpha|beta|dev/i.test(r.tag));
  const stableOnly = total > MAX_RELEASES;
  const listed = stableOnly ? stable : inWindow;
  const { list, count } = fitLine(
    listed
      .slice(0, MAX_RELEASES)
      .map(
        (r) =>
          `${r.tag} (${r.day}${r.pre ? ', pre-release' : ''}${r.day < issued ? ', before the prediction was issued' : ''})`,
      ),
    ', ',
  );
  const scope = [
    ...(complete ? [] : ['INCOMPLETE list, older ones not fetched']),
    ...(complete && count === listed.length ? ['complete list'] : []),
    ...(count < listed.length
      ? [`INCOMPLETE list, newest ${count} of ${listed.length} shown`]
      : []),
    ...(stableOnly ? [`stable tags only, ${total} releases in all`] : []),
  ].join('; ');
  return `releases published ${from}..${due} (${scope}): ${list || 'none'}`;
}

async function commitsLine(gh, repo, text, slugs, { issued, due }) {
  const terms = commitTerms(text, slugs);
  if (terms.length === 0) return null;
  const { all, complete } = await pages(
    (page) =>
      gh('GET /repos/{owner}/{repo}/commits', {
        ...repo,
        since: `${issued}T00:00:00+08:00`,
        until: `${due}T23:59:59+08:00`,
        per_page: PER_PAGE,
        page,
      }),
    COMMIT_PAGES,
  );
  const titles = all.map((c) => ({
    day: localDay(c.commit.committer.date),
    title: clean(c.commit.message.split('\n')[0], 140),
  }));
  const hits = titles.filter((t) => terms.some((w) => t.title.toLowerCase().includes(w)));
  const { list, count } = fitLine(
    hits.slice(0, MAX_COMMITS).map((t) => `"${t.title}" (${t.day})`),
    '; ',
  );
  return (
    `default-branch commits ${issued}..${due}: ${hits.length} of ` +
    `${titles.length}${complete ? '' : ' newest (INCOMPLETE, older ones not fetched)'} titles contain ` +
    `any of [${terms.join(', ')}]${hits.length > count ? `, newest ${count} shown` : ''}` +
    `${list ? `: ${list}` : ''}`
  );
}

async function githubLines(gh, slug, entry, stars) {
  const [owner, repo] = slug.split('/');
  let meta;
  try {
    meta = await gh('GET /repos/{owner}/{repo}', { owner, repo });
  } catch {
    return []; // not a GitHub repo (or unreachable)
  }
  const window = { issued: entry.issued, due: entry.resolution_date };
  const snapshot = (stars[slug.toLowerCase()] ?? []).filter((s) => s.date <= window.due).at(-1);
  const onDue = snapshot ? `; ${snapshot.stars} on ${snapshot.date}` : '';
  const aboutCommits = /commit|合併|併入|主線|merge|\bPR\b/i.test(entry.text);
  const rest = await Promise.allSettled([
    releasesLine(gh, { owner, repo }, window),
    aboutCommits ? commitsLine(gh, { owner, repo }, entry.text, [slug], window) : null,
  ]);
  return [
    `GitHub ${slug}: ${meta.stargazers_count} stars today${onDue}`,
    ...rest.flatMap((r) =>
      r.status === 'fulfilled' && r.value ? [`GitHub ${slug}: ${r.value}`] : [],
    ),
  ];
}

// `downloads` is the last 30 days (Hugging Face Hub API docs); the cumulative
// count has to be asked for.
const HF_FIELDS = ['downloads', 'downloadsAllTime', 'likes', 'createdAt']
  .map((f) => `expand[]=${f}`)
  .join('&');

async function huggingFaceLines(hf, slug) {
  const model = (m) =>
    `${clean(m.id, 120)} (${m.downloadsAllTime} downloads in total, ${m.downloads} in the last 30 days, ${m.likes} likes, created ${localDay(m.createdAt)})`;
  let main;
  try {
    main = await hf(`models/${slug}?${HF_FIELDS}`);
  } catch {
    return []; // not a Hugging Face model (or unreachable)
  }
  const lines = [`Hugging Face today: ${model(main)}`];
  try {
    const derived = await hf(
      `models?filter=base_model:${encodeURIComponent(slug)}&sort=downloads&direction=-1&limit=${MAX_DERIVED}&${HF_FIELDS}`,
    );
    if (derived.length) {
      const { list, count } = fitLine(derived.map(model), ', ');
      lines.push(
        `Hugging Face today: top ${count} models by 30-day downloads with base_model ${slug}: ${list}`,
      );
    }
  } catch {}
  return lines;
}

function boardLines(key, ledger, staged) {
  const top = (rows) =>
    shareTiedRanks(rows)
      .slice(0, BOARD_ROWS)
      .map((r) => `#${r.rank} ${clean(r.model_id, 80)}`)
      .join(', ');
  const published = ledger[key]?.length ? top(ledger[key]) : null;
  const today = staged[key]?.length ? top(staged[key]) : null;
  if (today && today === published) {
    return [`leaderboard ${key}, same in the last published report and today: ${today}`];
  }
  return [
    ...(published ? [`leaderboard ${key} as of the last published report: ${published}`] : []),
    ...(today ? [`leaderboard ${key} today: ${today}`] : []),
  ];
}

/**
 * @param {object[]} due ledger entries offered for a verdict today
 * @param {object} [deps] injectable I/O
 * @returns {Promise<Map<string, string[]>>} evidence lines by prediction id
 */
export async function collectEvidence(
  due,
  {
    github = defaultGithub(),
    huggingFace = defaultHuggingFace,
    starHistory = readJson(DEFAULT_HISTORY_PATH),
    boards = readJson(DEFAULT_SNAPSHOTS_PATH),
    stagedBoards = readJson(DEFAULT_STAGED_PATH),
  } = {},
) {
  const stars = Object.fromEntries(
    Object.entries(starHistory).map(([repo, rec]) => [repo.toLowerCase(), rec.snapshots ?? []]),
  );
  const found = await Promise.all(
    due.map(async (entry) => {
      const targets = evidenceTargets(entry.text);
      const looked = await Promise.allSettled(
        targets.slugs.flatMap((slug) => [
          githubLines(github, slug, entry, stars),
          huggingFaceLines(huggingFace, slug),
        ]),
      );
      const lines = [
        ...looked.flatMap((r) => (r.status === 'fulfilled' ? r.value : [])),
        ...targets.boards.flatMap((key) => boardLines(key, boards, stagedBoards)),
      ];
      return [entry.id, lines.map((l) => l.slice(0, MAX_LINE))];
    }),
  );
  return new Map(found);
}
