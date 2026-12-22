import { getPrev, shareTiedRanks } from '../../../lib/leaderboard-snapshots.js';

export async function loadPrevSnapshot(bench) {
  const tz = process.env.REPORT_TIMEZONE ?? 'Asia/Taipei';
  return getPrev(bench, undefined, new Date().toLocaleDateString('sv-SE', { timeZone: tz }));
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

// model_id → { rank, worst }: the shared rank, and the last place its tie covers
// (five models tied for 2nd cover 2 to 6). A board can list one model_id twice
// (e.g. two tau2 submissions); the first (best-ranked) row wins, so a duplicate
// never counts twice or flips a rank.
function standings(ranking) {
  const byId = new Map();
  for (const e of shareTiedRanks(ranking)) if (!byId.has(e.model_id)) byId.set(e.model_id, e.rank);
  const tied = new Map();
  for (const rank of byId.values()) tied.set(rank, (tied.get(rank) ?? 0) + 1);
  return new Map([...byId].map(([id, rank]) => [id, { rank, worst: rank + tied.get(rank) - 1 }]));
}

/**
 * What moved between two rankings. A model has moved only when the places it
 * covers now and then do not overlap: joining, leaving or being reshuffled
 * inside a tie is not movement. "Top 5" is every model whose shared rank is 5
 * or better, so a tie can make it more than five.
 */
export function diffSnapshots(prev, curr) {
  const now = standings(curr);
  const top5 = [...now].filter(([, s]) => s.rank <= 5).map(([id]) => id);

  if (!prev || !Array.isArray(prev) || prev.length === 0) {
    return { new_top_5: top5, rank_changes: [], top_5_today: top5 };
  }
  const before = standings(prev);

  const new_top_5 = top5.filter((id) => {
    const was = before.get(id);
    return !was || (was.rank > 5 && now.get(id).worst < was.rank);
  });

  const rank_changes = [];
  for (const [id, s] of now) {
    const was = before.get(id);
    if (s.rank > 10 || !was) continue;
    if (s.worst < was.rank) rank_changes.push(`${id}: #${was.rank} → #${s.rank} ↑`);
    else if (s.rank > was.worst) rank_changes.push(`${id}: #${was.rank} → #${s.rank} ↓`);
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
