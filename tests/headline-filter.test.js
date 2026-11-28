// Stage 1 headline pre-filter: the matcher, the per-source opt-in, the yield
// stats, and the vocabulary coming from the theme rather than from code.

import { describe, expect, it } from 'vitest';
import { applyHeadlineFilter } from '../src/collect.js';
import {
  compileHeadlineMatcher,
  filterHeadlines,
  headlineFilterNote,
} from '../src/lib/headline-filter.js';
import { headlineTerms, loadInterests } from '../src/lib/interests.js';
import { buildSectionFeedSlices } from '../src/lib/section-condense.js';
import { resolveEffectiveSources } from '../src/lib/sources.js';
import { StagingMetadataSchema } from '../src/schemas/staging.js';

describe('compileHeadlineMatcher', () => {
  const m = compileHeadlineMatcher(['AI', 'SSD', 'NVIDIA', '輝達', '台積', 'SK Hynix', 'KV-cache']);

  it('matches an ASCII term next to CJK text, as Taiwan headlines write it', () => {
    expect(m('神達衝刺 AI 伺服器業務 桃園租地蓋新廠')).toBe(true);
    expect(m('OCP峰會揭AI基建4大升級　台廠卡位次世代商機')).toBe(true);
    expect(m('AI吃電怪獸逼出800V革命！')).toBe(true);
  });

  it('folds case and full-width forms', () => {
    expect(m('ＡＩ伺服器需求爆發')).toBe(true);
    expect(m('ai 需求爆發')).toBe(true);
    expect(m('Nvidia 財報優於預期')).toBe(true);
    expect(m('ＮＶＩＤＩＡ　財報')).toBe(true);
    expect(m('企業級ｓｓｄ報價續揚')).toBe(true);
  });

  it('matches an ASCII term only as a whole token', () => {
    expect(m('MacBook Air 降價')).toBe(false);
    expect(m('Nokia 重返手機市場')).toBe(false);
    expect(m('OpenAI 發表新模型')).toBe(false); // needs its own term
    expect(m('AI2 研究所')).toBe(false);
    expect(m('AI-PC 換機潮')).toBe(true);
    expect(m('「AI」是什麼')).toBe(true);
  });

  it('matches a CJK term as a substring, in either language form', () => {
    expect(m('輝達傳砸數十億美元 挺日月光擴增 CoWoS 產能')).toBe(true);
    expect(m('台積電德國廠2027年底投產？')).toBe(true);
    expect(m('NVIDIA RTX Spark 電腦強攻高階市場')).toBe(true);
  });

  it('keeps multi-word and punctuated terms intact', () => {
    expect(m('SK Hynix 第四季營益估首破 100 兆韓圜')).toBe(true);
    expect(m('KV-Cache 卸載到 SSD')).toBe(true);
    expect(m('SK 集團改組')).toBe(false);
  });

  it('rejects an off-topic headline, an empty title and a missing title', () => {
    expect(m('今彩539第115288期開獎')).toBe(false);
    expect(m('')).toBe(false);
    expect(m(undefined)).toBe(false);
  });

  it('treats regex metacharacters in a term literally', () => {
    const c = compileHeadlineMatcher(['C++', 'a.b']);
    expect(c('C++ 26 定案')).toBe(true);
    expect(c('axb')).toBe(false);
  });

  it('matches nothing when the term list is empty', () => {
    expect(compileHeadlineMatcher([])('AI')).toBe(false);
  });
});

describe('filterHeadlines', () => {
  const items = [
    { source: 'money-udn-tech', title: '美光：長鑫震撼只是煙霧彈' },
    { source: 'money-udn-tech', title: '進口水泥侵蝕三成市場' },
    { source: 'money-udn-tech', title: '新台幣貶2分　收32.508元' },
    { source: 'techbang', title: 'Razer Basilisk V4 Pro 上市' },
    { source: 'ithome', title: '新台幣貶2分　收32.508元' },
    { source: 'hackernews', title: 'Show HN: a cement simulator' },
  ];
  const opts = { sourceIds: ['money-udn-tech', 'techbang', 'technews-tw'], terms: ['美光', 'AI'] };

  it('filters only the opted-in sources and passes every other item through', () => {
    const { items: out } = filterHeadlines(items, opts);
    expect(out.map((i) => `${i.source}|${i.title}`)).toEqual([
      'money-udn-tech|美光：長鑫震撼只是煙霧彈',
      'ithome|新台幣貶2分　收32.508元',
      'hackernews|Show HN: a cement simulator',
    ]);
  });

  it('counts delivered / kept / dropped per opted-in source that delivered', () => {
    const { stats } = filterHeadlines(items, opts);
    expect(stats).toEqual({
      'money-udn-tech': { delivered: 3, kept: 1, dropped: 2 },
      techbang: { delivered: 1, kept: 0, dropped: 1 },
    });
    // technews-tw delivered nothing, so it has no record.
    expect(stats['technews-tw']).toBeUndefined();
    expect(headlineFilterNote(stats)).toBe(
      'money-udn-tech 1/3 kept (2 dropped), techbang 0/1 kept (1 dropped)',
    );
  });

  it('does not mutate its input', () => {
    const before = JSON.stringify(items);
    filterHeadlines(items, opts);
    expect(JSON.stringify(items)).toBe(before);
  });

  it('filters nothing when no source opted in or the vocabulary is empty', () => {
    expect(filterHeadlines(items, { sourceIds: [], terms: ['AI'] })).toEqual({ items, stats: {} });
    expect(filterHeadlines(items, { sourceIds: ['techbang'], terms: [] })).toEqual({
      items,
      stats: {},
    });
  });
});

describe('applyHeadlineFilter (collect wiring)', () => {
  const sources = [{ id: 'techbang', headlineFilter: true }, { id: 'ithome' }];
  const items = [
    { source: 'techbang', title: 'iPhone 18 開箱' },
    { source: 'ithome', title: 'iPhone 18 開箱' },
  ];

  it('reads the opt-in from the source records', async () => {
    const r = await applyHeadlineFilter(items, sources, async () => ['AI']);
    expect(r.items).toEqual([{ source: 'ithome', title: 'iPhone 18 開箱' }]);
    expect(r.stats).toEqual({ techbang: { delivered: 1, kept: 0, dropped: 1 } });
  });

  it('passes everything through, with the reason, when the vocabulary fails to load', async () => {
    const r = await applyHeadlineFilter(items, sources, async () => {
      throw new Error('interests.yaml unreadable');
    });
    expect(r.items).toEqual(items);
    expect(r.stats).toEqual({});
    expect(r.error).toBe('interests.yaml unreadable');
  });

  it('does not load the vocabulary when no source opted in', async () => {
    let loaded = false;
    const r = await applyHeadlineFilter(items, [{ id: 'ithome' }], async () => {
      loaded = true;
      return ['AI'];
    });
    expect(loaded).toBe(false);
    expect(r).toEqual({ items, stats: {} });
  });
});

describe('a source filtered down to zero is quiet, not degraded', () => {
  const sectionMap = {
    sourcesForSection: (s) => (s === 'market' ? ['techbang', 'inside', 'ghost'] : []),
  };
  const raw = [
    { source: 'techbang', title: 'iPhone 18 開箱', url: 'https://www.techbang.com/posts/1' },
    { source: 'inside', title: 'AI 新創募資', url: 'https://www.inside.com.tw/a' },
  ];

  it('keeps it out of the slice degraded list; a source that delivered nothing stays in', () => {
    const { items, stats } = filterHeadlines(raw, { sourceIds: ['techbang'], terms: ['AI'] });
    expect(items.map((i) => i.source)).toEqual(['inside']);
    const slices = buildSectionFeedSlices(items, {
      sectionMap,
      date: '2026-11-28',
      delivered: new Set(Object.keys(stats)),
    });
    expect(slices.market.items.map((i) => i.source)).toEqual(['inside']);
    expect(slices.market.degraded).toEqual(['ghost']);
    expect(slices.market.ok).toBe(true);
  });

  it('without the delivered set the same source would be reported degraded', () => {
    const { items } = filterHeadlines(raw, { sourceIds: ['techbang'], terms: ['AI'] });
    const slices = buildSectionFeedSlices(items, { sectionMap, date: '2026-11-28' });
    expect(slices.market.degraded).toEqual(['techbang', 'ghost']);
  });
});

describe('headline_filter in staging metadata', () => {
  const base = {
    date: '2026-11-28',
    collected_at: '2026-11-28T00:00:00.000Z',
    timezone: 'Asia/Taipei',
    sources: {
      feeds: { ok: true, count: 10 },
      trending: { ok: true, count: 1 },
      search: { ok: true, count: 1 },
      developers: { ok: true, count: 1 },
    },
  };

  it('accepts the per-source stats and stays optional', () => {
    const stats = { techbang: { delivered: 17, kept: 9, dropped: 8 } };
    expect(
      StagingMetadataSchema.parse({ ...base, headline_filter: stats }).headline_filter,
    ).toEqual(stats);
    expect(StagingMetadataSchema.parse(base).headline_filter).toBeUndefined();
  });

  it('rejects a malformed record', () => {
    expect(() =>
      StagingMetadataSchema.parse({ ...base, headline_filter: { techbang: { kept: -1 } } }),
    ).toThrow();
  });
});

describe('vocabulary comes from the theme', () => {
  const reg = {
    rotation: { rotating_per_day: 1 },
    interests: {
      a: { level: 'core', label: 'A', headlines: ['AI', '台積'] },
      b: { level: 'rotating', label: 'B', headlines: ['HBM', 'AI'] },
      c: { level: 'off', label: 'C', headlines: ['機器人'] },
      d: { level: 'core', label: 'D' },
    },
  };

  it('unions the headlines of non-off interests, deduped', () => {
    expect(headlineTerms(reg)).toEqual(['AI', '台積', 'HBM']);
  });

  it('turning an interest off removes its terms from the filter', () => {
    const off = structuredClone(reg);
    off.interests.b.level = 'off';
    const m = compileHeadlineMatcher(headlineTerms(off));
    expect(m('HBM 供應吃緊')).toBe(false);
    expect(compileHeadlineMatcher(headlineTerms(reg))('HBM 供應吃緊')).toBe(true);
  });

  it('the active theme declares a vocabulary that keeps real picks and drops real noise', async () => {
    const terms = headlineTerms(await loadInterests('ai-builder'));
    expect(terms.length).toBeGreaterThan(50);
    const m = compileHeadlineMatcher(terms);
    // Picked by the curators (market.taiwan / pulse.chinese_community), 2026-09 → 11.
    for (const t of [
      '三星示警 DRAM明年更吃緊 有助南亞科、華邦接單量能',
      '力成、和碩迎 SK 海力士集團千億 AI 存儲大單',
      '聯電奪矽光子大單 中際旭創、賽麗等都上門 單價是傳統 CMOS 製程七倍',
      '強攻 AI 與企業級市場，潘健成：群聯擺脫依賴低價庫存邁入 AI 營運收割期',
      '全球唯一獨立磁頭供應商TDK 打算不玩了， 引發希捷與東芝兩大硬碟廠收購對決',
    ]) {
      expect(m(t), t).toBe(true);
    }
    // Delivered by the same feeds, never picked.
    for (const t of [
      '今彩539第115288期開獎',
      '進口水泥侵蝕三成市場 台泥董座張安平籲政府正視基礎產業發展',
      '統一傳買亞洲肯德基、必勝客業務 年底前有望達成協議',
      'Razer Basilisk V4 Pro 上市：8,000Hz 輪詢率、50,000 DPI 感測器、275小時續航',
      '東南亞旅遊訂單回溫',
    ]) {
      expect(m(t), t).toBe(false);
    }
  });

  it('the registry opts in exactly the three high-volume Taiwan media feeds', async () => {
    const ids = (await resolveEffectiveSources()).filter((s) => s.headlineFilter).map((s) => s.id);
    expect(ids.sort()).toEqual(['money-udn-tech', 'techbang', 'technews-tw']);
  });
});
