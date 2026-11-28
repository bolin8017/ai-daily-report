import { describe, expect, it } from 'vitest';
import { githubTopicsForDate, loadInterests, rotatingForDate } from '../src/lib/interests.js';

// `count` consecutive calendar dates starting at `start` (YYYY-MM-DD, UTC).
function dates(start, count) {
  const t0 = Date.parse(`${start}T00:00:00Z`);
  return Array.from({ length: count }, (_, i) =>
    new Date(t0 + i * 86400000).toISOString().slice(0, 10),
  );
}

// 21 rotating interests, 8 per day: the production shape before the 2026-11-28
// re-level (19 since). The ring length is arbitrary for what these tests check.
function makeReg(n, perDay) {
  const interests = { core1: { level: 'core', label: 'C', github: ['core-term'], arxiv: [] } };
  for (let i = 0; i < n; i++) {
    const id = `r${String(i).padStart(2, '0')}`;
    interests[id] = { level: 'rotating', label: id, github: [`t-${id}`], arxiv: [] };
  }
  return { rotation: { rotating_per_day: perDay }, interests };
}

function countByTerm(reg, days) {
  const counts = {};
  for (const e of Object.values(reg.interests)) {
    if (e.level === 'rotating') for (const g of e.github) counts[g] = 0;
  }
  for (const d of days) {
    for (const term of githubTopicsForDate(reg, d)) if (term in counts) counts[term]++;
  }
  return counts;
}

describe('rotating interest coverage', () => {
  const reg = makeReg(21, 8);

  it('searches every rotating interest exactly 80 of 210 consecutive days', () => {
    // 210 days x 8 per day / 21 interests = 80. The date-hash sampler this
    // replaced ranged 17..43 around an expectation of 26.7 over 70 days.
    const counts = countByTerm(reg, dates('2026-09-20', 210));
    expect(new Set(Object.values(counts))).toEqual(new Set([80]));
  });

  it('searches every rotating interest exactly 8 days in any 21-day window', () => {
    for (const start of ['2026-01-01', '2026-02-27', '2026-12-25', '2028-02-20']) {
      const counts = countByTerm(reg, dates(start, 21));
      expect(new Set(Object.values(counts))).toEqual(new Set([8]));
    }
  });

  it('never leaves a rotating interest unsearched for more than ceil(21/8) days', () => {
    const days = dates('2026-09-20', 210);
    const last = {};
    let maxGap = 0;
    days.forEach((d, i) => {
      for (const term of githubTopicsForDate(reg, d)) {
        if (term === 'core-term') continue;
        if (term in last) maxGap = Math.max(maxGap, i - last[term]);
        last[term] = i;
      }
    });
    expect(maxGap).toBeLessThanOrEqual(3);
  });

  it('picks exactly rotating_per_day distinct interests each day', () => {
    for (const d of dates('2026-12-20', 30)) {
      const picks = rotatingForDate(Object.keys(reg.interests).slice(1), 8, d);
      expect(new Set(picks).size).toBe(8);
    }
  });

  it('is a pure function of the date, not of yaml declaration order', () => {
    const reversed = {
      rotation: reg.rotation,
      interests: Object.fromEntries(Object.entries(reg.interests).reverse()),
    };
    for (const d of dates('2026-11-01', 30)) {
      expect(new Set(githubTopicsForDate(reversed, d))).toEqual(
        new Set(githubTopicsForDate(reg, d)),
      );
    }
  });

  it('stays even after an interest is added (22 interests: each 80 of 220 days)', () => {
    const counts = countByTerm(makeReg(22, 8), dates('2026-09-20', 220));
    expect(new Set(Object.values(counts))).toEqual(new Set([80]));
  });

  it('takes every rotating interest when rotating_per_day covers the list', () => {
    const small = makeReg(3, 8);
    expect(githubTopicsForDate(small, '2026-11-28')).toHaveLength(1 + 3);
  });

  it('rejects a date it cannot index', () => {
    expect(() => githubTopicsForDate(reg, 'not-a-date')).toThrow(/date/);
  });
});

describe('rotation in the shipped registry', () => {
  it('reads rotating_per_day from interests.yaml and covers every interest evenly', async () => {
    const real = await loadInterests('ai-builder');
    const rotating = Object.entries(real.interests).filter(
      ([, e]) => e.level === 'rotating' && e.github.length > 0,
    );
    const perDay = real.rotation.rotating_per_day;
    const tally = Object.fromEntries(rotating.map(([id]) => [id, 0]));
    for (const d of dates('2026-09-20', 210)) {
      const picks = rotatingForDate(
        rotating.map(([id]) => id),
        perDay,
        d,
      );
      expect(picks).toHaveLength(Math.min(perDay, rotating.length));
      for (const id of picks) tally[id]++;
    }
    // Whatever the list length, consecutive windows tile the ring, so no two
    // interests can differ by more than one search over any span.
    const values = Object.values(tally);
    expect(Math.max(...values) - Math.min(...values)).toBeLessThanOrEqual(1);
  });
});
