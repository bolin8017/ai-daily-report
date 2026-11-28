import { getPrev } from '../../../lib/leaderboard-snapshots.js';

export async function loadPrevSnapshot(bench) {
  return getPrev(bench);
}

// A parser that can read the upstream's own freshness date cheaply (a dated
// filename, a publish-date column, the newest row) reports it by attaching it
// to the ranking it returns. Non-enumerable, so the ranking still compares,
// spreads and serialises as the plain array every consumer expects; the
// provider wrapper lifts it into meta.upstream_date. Anything that does not
// start with YYYY-MM-DD is ignored — the board is then simply not assessed.
export function withUpstreamDate(ranking, date) {
  const day = typeof date === 'string' ? date.slice(0, 10) : '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    Object.defineProperty(ranking, 'upstream_date', { value: day, enumerable: false });
  }
  return ranking;
}

export function diffSnapshots(prev, curr) {
  // A board can list one model_id twice (e.g. two tau2 submissions); keep the
  // first (best-ranked) row so a duplicate never counts twice or flips a rank.
  const seenCurr = new Set();
  curr = curr.filter((e) => !seenCurr.has(e.model_id) && seenCurr.add(e.model_id));
  const top5 = curr.slice(0, 5).map((e) => e.model_id);

  if (!prev || !Array.isArray(prev) || prev.length === 0) {
    return { new_top_5: top5, rank_changes: [], top_5_today: top5 };
  }

  // First-wins: an old stored snapshot may still hold a duplicate id.
  const prevById = new Map();
  for (const e of prev) if (!prevById.has(e.model_id)) prevById.set(e.model_id, e.rank);

  const new_top_5 = top5.filter((m) => {
    const prevRank = prevById.get(m);
    return prevRank === undefined || prevRank > 5;
  });

  const rank_changes = [];
  for (const e of curr.slice(0, 10)) {
    const prevRank = prevById.get(e.model_id);
    if (prevRank !== undefined && prevRank !== e.rank) {
      const dir = e.rank < prevRank ? '↑' : '↓';
      rank_changes.push(`${e.model_id}: #${prevRank} → #${e.rank} ${dir}`);
    }
  }
  return { new_top_5, rank_changes, top_5_today: top5 };
}

export async function fetchText(url, { timeoutMs = 20000 } = {}) {
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'ai-daily-report/1.0' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);
  return resp.text();
}

export async function fetchJson(url, { timeoutMs = 20000 } = {}) {
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'ai-daily-report/1.0', Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);
  return resp.json();
}

// Minimal RFC-4180-ish CSV parser: handles quoted fields, embedded commas /
// newlines, and "" escapes. Returns an array of row objects keyed by the
// header row. Used by the leaderboard parsers that read official CSV exports.
export function parseCsv(text) {
  // Strip a leading UTF-8 BOM — otherwise it corrupts the first header key
  // (e.g. "﻿Model") and that column reads as undefined for every row,
  // silently emptying the board.
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const records = [];
  let record = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      record.push(field);
      field = '';
    } else if (c === '\n') {
      record.push(field);
      records.push(record);
      record = [];
      field = '';
    } else if (c !== '\r') {
      field += c;
    }
  }
  if (field.length > 0 || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  if (records.length === 0) return [];
  const headers = records[0];
  return records
    .slice(1)
    .filter((r) => r.length === headers.length)
    .map((r) => Object.fromEntries(headers.map((h, idx) => [h, r[idx]])));
}
