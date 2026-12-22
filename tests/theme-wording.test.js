import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildSynthesizerPrompt } from '../scripts/hermes/build-synthesizer-prompt.mjs';
import { buildCuratorPrompt } from '../src/curators/_base.js';
import {
  emDashRe,
  findBannedTerms,
  halfwidthPunctRe,
  loadBannedTerms,
  parseBannedTerms,
  wordingPath,
} from '../src/lib/wording.js';

const THEMES_DIR = path.resolve('themes');
const HEADING = '## 用字與標點';

function promptFiles(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...promptFiles(p));
    else if (e.name.endsWith('.md')) out.push(p);
  }
  return out;
}

// Backticked text is code / literal punctuation the rules themselves must name.
const withoutCodeSpans = (line) => line.replace(/`[^`]*`/g, '');

function violations(re) {
  const hits = [];
  for (const file of promptFiles(THEMES_DIR)) {
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (re().test(withoutCodeSpans(line)))
          hits.push(`${path.relative(THEMES_DIR, file)}:${i + 1}: ${line.trim().slice(0, 80)}`);
      });
  }
  return hits;
}

describe('theme prompts obey the wording block', () => {
  it('finds the prompt files', () => {
    const names = promptFiles(THEMES_DIR).map((f) => path.relative(THEMES_DIR, f));
    expect(names).toContain('ai-builder/wording.md');
    expect(names).toContain('ai-builder/quality.md');
    expect(names).toContain('ai-builder/sections/tech/curator.md');
  });

  it('no 「——」 in any theme prompt (an example the model sees is a licence to copy it)', () => {
    expect(violations(() => /——/)).toEqual([]);
  });

  it('no half-width punctuation used as Chinese punctuation in any theme prompt', () => {
    expect(violations(halfwidthPunctRe)).toEqual([]);
  });
});

describe('wording checks', () => {
  const half = (s) => s.match(halfwidthPunctRe()) ?? [];

  it('flags half-width punctuation glued to Chinese text', () => {
    expect(half('支援,分散式訓練')).toEqual([',']);
    expect(half('Titan X(12GB)靠 sd.cpp 跑通')).toEqual([')']);
    expect(half('舊顯卡上的建置(#21)')).toEqual(['(']);
    expect(half('這樣可以嗎?')).toEqual(['?']);
  });

  it('leaves full-width punctuation, numbers and English prose alone', () => {
    expect(half('支援，分散式訓練（12GB）。')).toEqual([]);
    expect(half('scored as 命中 or 落空, so write (預計 / 預估) plainly')).toEqual([]);
    expect(half('售價 3,500 元，v1.2 (Q4_K_M) 版')).toEqual([]);
  });

  it('flags em dashes in Chinese text but not in English', () => {
    expect('很具體——不執行模型'.match(emDashRe())).toEqual(['——']);
    expect('前者 — 後者'.match(emDashRe())).toEqual(['—']);
    expect('a rule — with a reason'.match(emDashRe())).toBeNull();
  });
});

describe('banned-term table', () => {
  const banned = loadBannedTerms('ai-builder');
  const terms = banned.map((b) => b.term);

  it('parses the always-banned table, not the context-dependent one', () => {
    for (const t of ['顯存', '內存', '視頻', '窗口', '併發', '並發', '算法']) {
      expect(terms).toContain(t);
    }
    // legitimate in another sense (reasoning, figures, ticker symbol) — prompt-only
    for (const t of ['推理', '數據', '代碼', '支持', '項目']) expect(terms).not.toContain(t);
    expect(terms.length).toBeGreaterThanOrEqual(25);
    expect(terms.length).toBeLessThanOrEqual(45);
    expect(terms.every((t) => /^[㐀-鿿]+$/.test(t))).toBe(true);
  });

  it('a replacement never contains another banned term', () => {
    for (const { term, use } of banned) {
      expect(use.length, term).toBeGreaterThan(0);
      for (const u of use)
        expect(
          findBannedTerms(
            u,
            banned.filter((b) => b.term !== term),
          ),
          `${term} → ${u}`,
        ).toEqual([]);
    }
  });

  it('does not count a term inside its own replacement', () => {
    expect(findBannedTerms('靠演算法進步', banned)).toEqual([]);
    // Two words that only spell a banned one where they meet.
    expect(findBannedTerms('開源記憶體平台，並發表 12 篇論文', banned)).toEqual([]);
    expect(findBannedTerms('這是陳腔濫調用詞', banned)).toEqual([]);
    expect(findBannedTerms('處理高並發請求', banned).map((h) => h.term)).toEqual(['並發']);
    expect(findBannedTerms('這個算法比演算法快', banned)).toEqual([{ term: '算法', index: 2 }]);
    expect(findBannedTerms('低顯存出圖，顯存峰值', banned).map((h) => h.term)).toEqual([
      '顯存',
      '顯存',
    ]);
  });

  it('parseBannedTerms splits multi-spelling cells and drops parentheticals', () => {
    const md =
      '| 不用 | 改用 |\n|---|---|\n| 併發／並發 | 並行／同時（看句子） |\n\n| 看語意 | 改用 |\n|---|---|\n| 推理 | 推論 |\n';
    expect(parseBannedTerms(md)).toEqual([
      { term: '併發', use: ['並行', '同時'] },
      { term: '並發', use: ['並行', '同時'] },
    ]);
  });
});

describe('both prompt paths carry the wording block exactly once', () => {
  const block = readFileSync(wordingPath('ai-builder'), 'utf8').trim();
  const count = (prompt, needle) => prompt.split(needle).length - 1;

  it('wording.md starts with the heading the assembled prompts are checked for', () => {
    expect(block.startsWith(HEADING)).toBe(true);
  });

  it.each(['discoveries', 'pulse', 'market', 'tech'])('curator prompt: %s', async (section) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wording-curator-'));
    try {
      const prompt = await buildCuratorPrompt(section, { stagingDir: dir, seenLedger: {} });
      expect(count(prompt, block)).toBe(1);
      expect(count(prompt, HEADING)).toBe(1);
      // After the inlined inputs, right before the execute instruction: ahead of
      // them the tech curator ignored it (half-width commas in 20/20 takeaways).
      expect(prompt.indexOf(block)).toBeGreaterThan(prompt.lastIndexOf('<file path='));
      expect(prompt.indexOf(block)).toBeLessThan(prompt.indexOf('## Execute now'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('synthesizer prompt', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wording-synth-'));
    try {
      writeFileSync(path.join(dir, 'metadata.json'), '{}');
      const prompt = await buildSynthesizerPrompt({ date: '2026-11-29', stagingDir: dir });
      expect(count(prompt, block)).toBe(1);
      expect(count(prompt, HEADING)).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
