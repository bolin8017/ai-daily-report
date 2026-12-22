import { describe, expect, it } from 'vitest';
import { lintReport } from '../src/lib/report-lint.js';

const checks = (r) => lintReport(r).findings.map((f) => f.check);

function base(overrides = {}) {
  return {
    date: '2026-06-18',
    lead: { html: '<p>clean lead</p>' },
    signals: { focus: [], predictions: [] },
    ...overrides,
  };
}

describe('lintReport — clean report', () => {
  it('returns no findings and zeroed counts for clean prose', () => {
    const r = base({
      signals: {
        focus: [{ id: 'f', title: '乾淨標題', body: 'Anthropic 跳過半年 catch-up' }],
        predictions: [],
      },
      market: { funding: [{ id: 'm', title: 't', takeaway: '本季營收 $2B，年增 40%' }] },
    });
    const out = lintReport(r);
    expect(out.findings).toEqual([]);
    expect(out.counts).toEqual({});
  });
});

describe('lintReport — slug_leak', () => {
  it('flags a leaked multi-segment id slug, not legit hyphenated words', () => {
    const r = base({
      signals: {
        focus: [{ id: 'f', title: 't', body: '見 arc-anthropic-vertical-integration 的脈絡' }],
        predictions: [],
      },
      tech: {
        models: [{ id: 't1', title: 't', takeaway: 'thread-safe 的設計，topic-based 路由' }],
      },
    });
    const f = lintReport(r).findings;
    expect(
      f.some((x) => x.check === 'slug_leak' && x.snippet === 'arc-anthropic-vertical-integration'),
    ).toBe(true);
    // "thread-safe" / "topic-based" are single-segment → NOT flagged
    expect(f.filter((x) => x.check === 'slug_leak')).toHaveLength(1);
  });
});

describe('lintReport — mojibake', () => {
  it('flags the replacement char and 3+ question-mark runs', () => {
    const r = base({ lead: { html: '壞掉的字� 還有 ???? 連續問號' } });
    expect(checks(r)).toContain('mojibake');
    expect(lintReport(r).counts.mojibake).toBe(1);
  });
});

describe('lintReport — slop_phrase', () => {
  it('flags a banned 套語 phrase from quality.md', () => {
    const r = base({
      signals: {
        focus: [{ id: 'f', title: 't', body: '這件事值得關注，且不容忽視' }],
        predictions: [],
      },
    });
    const f = lintReport(r).findings.filter((x) => x.check === 'slop_phrase');
    expect(f.map((x) => x.snippet).sort()).toEqual(['不容忽視', '值得關注']);
  });
});

describe('lintReport — unhedged_forward', () => {
  it('flags a future-year magnitude with no hedge in a market takeaway', () => {
    const r = base({
      market: { funding: [{ id: 'm', title: 't', takeaway: '2028 市場規模 $50B' }] },
    });
    expect(checks(r)).toContain('unhedged_forward');
  });
  it('does NOT flag when hedged', () => {
    const r = base({
      market: { funding: [{ id: 'm', title: 't', takeaway: '預計 2028 市場規模上看 $50B' }] },
    });
    expect(checks(r)).not.toContain('unhedged_forward');
  });
  it('does NOT flag a current/past-year magnitude', () => {
    const r = base({
      market: { funding: [{ id: 'm', title: 't', takeaway: '2025 市場規模 $50B' }] },
    });
    expect(checks(r)).not.toContain('unhedged_forward');
  });
  it('only scopes to market/tech takeaways, not pulse', () => {
    const r = base({
      pulse: { hn: [{ id: 'p', title: '2028 上看 $50B', takeaway: '2028 $50B' }] },
    });
    expect(checks(r)).not.toContain('unhedged_forward');
  });
});

describe('lintReport — counts + robustness', () => {
  it('tallies counts by check and tolerates missing/garbage sections', () => {
    const r = base({
      signals: { focus: [{ id: 'f', title: '值得關注', body: '不容忽視' }], predictions: [] },
      weird: [1, 2, 3],
      market: null,
    });
    const out = lintReport(r);
    expect(out.counts.slop_phrase).toBe(2);
    expect(() => lintReport(null)).not.toThrow();
  });
});

describe('lintReport — wording (driven by the theme wording block)', () => {
  const wordingCounts = (r) => {
    const { counts } = lintReport(r);
    return {
      em_dash: counts.em_dash ?? 0,
      mainland_term: counts.mainland_term ?? 0,
      halfwidth_punct: counts.halfwidth_punct ?? 0,
    };
  };

  it('counts every em dash in Chinese prose, but not the lead date header', () => {
    const r = base({
      lead: {
        html: '<h3>2026-11-29 — 今日重點</h3><p>解法很具體——不執行模型——就掃出問題。</p>',
      },
      signals: { focus: [{ id: 'f', title: 't', body: '兩條路線 — 同一個算式' }], predictions: [] },
    });
    expect(wordingCounts(r)).toEqual({ em_dash: 3, mainland_term: 0, halfwidth_punct: 0 });
  });

  it('counts banned terms from the wording table, one finding per occurrence', () => {
    const r = base({
      signals: {
        focus: [{ id: 'f', title: '決定你能跑什麼的是顯存常駐', body: '低顯存出圖靠演算法。' }],
        predictions: [],
      },
      tech: { vendor: [{ id: 't', title: 'x', takeaway: 'GPU 顯存只守併發上限。' }] },
    });
    const f = lintReport(r).findings.filter((x) => x.check === 'mainland_term');
    expect(f.map((x) => x.path)).toEqual([
      'signals.focus[0].title',
      'signals.focus[0].body',
      'tech.vendor[0].takeaway',
      'tech.vendor[0].takeaway',
    ]);
    expect(f[0].snippet).toContain('顯存 → VRAM／顯示記憶體');
  });

  // Both are rendered and are the model's own prose (review 2026-12-22, rpt-24).
  it('reads the contrarian check and the verdict notes', () => {
    const r = base({
      signals: {
        focus: [],
        contrarian: { id: 'c', title: 't', verification: '看顯存用量' },
        predictions: [],
        prediction_updates: [{ id: 'p', status: 'hit', note: '編程工具已更新' }],
      },
    });
    expect(lintReport(r).findings.map((f) => f.path)).toEqual([
      'signals.contrarian.verification',
      'signals.prediction_updates[0].note',
    ]);
  });

  it('leaves source-language item titles and descriptions alone', () => {
    const r = base({
      pulse: {
        chinese_community: [
          { id: 'p', title: '低顯存跑視頻模型——實測', desc: '內存,硬盤', takeaway: '乾淨的一句。' },
        ],
      },
    });
    expect(wordingCounts(r)).toEqual({ em_dash: 0, mainland_term: 0, halfwidth_punct: 0 });
  });

  it('flags half-width punctuation once per field', () => {
    const r = base({
      tech: {
        vendor: [
          { id: 'a', title: 'x', takeaway: 'ROCm 補齊 Ray 支援,分散式訓練可用,不必改碼。' },
          { id: 'b', title: 'y', takeaway: '售價 3,500 元，v1.2 (Q4_K_M) 版。' },
        ],
      },
    });
    expect(wordingCounts(r)).toEqual({ em_dash: 0, mainland_term: 0, halfwidth_punct: 1 });
  });

  it('accepts an injected table and survives an unknown theme', () => {
    const r = base({ theme: 'no-such-theme', lead: { html: '<p>顯存——測試</p>' } });
    expect(wordingCounts(r)).toEqual({ em_dash: 1, mainland_term: 0, halfwidth_punct: 0 });
    const out = lintReport(r, { bannedTerms: [{ term: '測試', use: ['試驗'] }] });
    expect(out.counts.mainland_term).toBe(1);
  });
});
