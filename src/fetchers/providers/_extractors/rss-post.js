// Site homepages rendered as markdown vary widely, but blog-style sites tend
// to share three patterns:
//   - **[Title](url)** (link in bold) → most common for atom-rendered entries
//   - ### [Title](url)              → section heading for new entries, also as a
//                                     list row with more links after it
//   - [**Title**](url) (bold in link) → how Firecrawl renders such a row
// We dedupe by URL and skip nav/footer links by requiring title length >= 15
// and skipping URLs containing fragment / common navigation paths.
const NAV_PATTERNS =
  /\/(login|signup|terms|privacy|search|tag|category|atom|rss|feed|about|contact|sitemap)(?:\/|$|\?)/i;

// Dates as these pages print them: "Dec 21, 2026", "May 22, 2026".
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DATE = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \\d{1,2}, 20\\d{2}';
const DATE_HEADING_RE = new RegExp(`^#{1,4}\\s+(${DATE})\\s*$`, 'gm');
// A date that stands on its own (start of a line or after a link, and followed
// by a link, a separator, another date or the end of the line). One inside a
// sentence says nothing about when the entry was published.
const LONE_DATE_RE = new RegExp(
  `(?:^|[)\\]|·•])[^\\S\\n]*((?:${DATE}[^\\S\\n]*)+)(?=$|[[|·•])`,
  'gm',
);
const NEXT_ENTRY_RE = /\n(?:[*-]|#{1,4})\s/;

function toIsoDay(text) {
  const [, mon, day, year] = text.match(/^([A-Za-z]{3})[a-z]* (\d{1,2}), (\d{4})/);
  const d = new Date(Date.UTC(Number(year), MONTHS.indexOf(mon.toLowerCase()), Number(day)));
  return d.getUTCDate() === Number(day) ? d.toISOString().slice(0, 10) : null;
}

/**
 * The publication day of the entry whose link spans [start, end), or null when
 * the page does not say so unambiguously: the date heading it sits under, else
 * the one lone date between the start of its line and the next entry.
 */
function entryDay(markdown, start, end) {
  const heading = [...markdown.slice(0, start).matchAll(DATE_HEADING_RE)].at(-1);
  if (heading) return toIsoDay(heading[1]);
  const lineStart = markdown.lastIndexOf('\n', start - 1) + 1;
  const [rest] = markdown.slice(end).split(NEXT_ENTRY_RE, 1);
  const block = markdown.slice(lineStart, end) + rest;
  const days = new Set();
  for (const m of block.matchAll(LONE_DATE_RE)) {
    for (const d of m[1].match(new RegExp(DATE, 'g'))) days.add(toIsoDay(d));
  }
  return days.size === 1 ? [...days][0] : null;
}

export function extractRSSPost(markdown, { sourceName, category, sourceUrl } = {}) {
  const items = [];
  const seen = new Set();
  const patterns = [
    /\*\*\[([^\]]{15,})\]\((https?:\/\/[^)]+)\)\*\*/g,
    /^(?:[*-]\s+)?#{2,4}\s+\[([^\]]{15,})\]\((https?:\/\/[^)]+)\)/gm,
    /\[\*\*([^\]*]{15,})\*\*\]\((https?:\/\/[^)]+)\)/g,
  ];
  let rank = 0;
  for (const re of patterns) {
    while (true) {
      const m = re.exec(markdown);
      if (m === null) break;
      const title = m[1].trim();
      const url = m[2];
      if (seen.has(url)) continue;
      if (url === sourceUrl) continue;
      if (NAV_PATTERNS.test(url)) continue;
      if (url.includes('#')) continue;
      seen.add(url);
      rank++;
      items.push({
        source: sourceName ?? 'unknown',
        category,
        title,
        url,
        published: entryDay(markdown, m.index, re.lastIndex),
        rank,
      });
      if (rank >= 30) break;
    }
    if (rank >= 30) break;
  }
  return items;
}
