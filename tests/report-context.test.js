import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildReportContext, writeReportContext } from '../scripts/hermes/build-report-context.mjs';

async function writeJson(file, value) {
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function fixtureRoot() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'adr-report-context-'));
  const stagingDir = path.join(root, 'staging');
  const curatedDir = path.join(stagingDir, 'curated');
  const wikiRoot = path.join(root, 'wiki');
  await mkdir(curatedDir, { recursive: true });
  await mkdir(path.join(wikiRoot, 'tracking'), { recursive: true });
  await mkdir(path.join(wikiRoot, 'report-context'), { recursive: true });
  await writeFile(path.join(root, '.keep'), '', 'utf8');
  await writeFile(path.join(wikiRoot, 'index.md'), '# Wiki Index\n', 'utf8');
  await writeFile(
    path.join(wikiRoot, 'tracking', 'active.md'),
    `# Active Tracking Items\n\n## track-local-inference\n\n- title: Local inference productization\n- thesis: Local inference is becoming a product constraint.\n- promotion_rule: Include when today's evidence mentions local inference or offline mode.\n- evidence:\n  - 2026-06-01: old evidence\n`,
    'utf8',
  );
  await writeFile(
    path.join(wikiRoot, 'tracking', 'candidates.md'),
    '# Tracking Candidates\n\n## candidate-agent-tooling\n\n- thesis: Agent tooling may consolidate.\n',
    'utf8',
  );
  // The prediction ledger is injected, so no test reads data/ or invokes git.
  // Fourteen are due on 2026-06-03 inside the 14-day judging window (more than
  // the per-day cap of 12), one is past the window, one is not yet due and one
  // is already resolved.
  const entry = (n, resolution_date, extra = {}) => ({
    id: `2026-03-0${n}:pred-${n}`,
    issued: `2026-03-0${n}`,
    source_report: `2026-03-0${n}`,
    text: `Prediction number ${n} happens.`,
    resolution_date,
    status: 'pending',
    resolved_on: null,
    note: null,
    unclear_on: [],
    ...extra,
  });
  const ledgerPath = path.join(root, 'predictions.json');
  await writeJson(ledgerPath, {
    updated: '2026-06-02',
    predictions: [
      entry(1, '2026-05-27'),
      entry(2, '2026-05-26'),
      entry(3, '2026-05-25'),
      entry(4, '2026-05-24'),
      entry(5, '2026-05-23'),
      entry(6, '2026-05-22'),
      entry(7, '2026-05-21'),
      { ...entry(1, '2026-05-30'), id: '2026-03-01:extra-a' },
      { ...entry(1, '2026-05-31'), id: '2026-03-01:extra-b' },
      { ...entry(1, '2026-06-01'), id: '2026-03-01:extra-c' },
      { ...entry(1, '2026-06-02'), id: '2026-03-01:extra-d' },
      { ...entry(1, '2026-06-02'), id: '2026-03-01:extra-e' },
      { ...entry(1, '2026-06-03'), id: '2026-03-01:extra-f' },
      { ...entry(1, '2026-06-03'), id: '2026-03-01:extra-g' },
      { ...entry(1, '2026-05-19'), id: '2026-03-01:too-old' },
      entry(8, '2026-07-15'),
      entry(9, '2026-04-01', { status: 'hit', resolved_on: '2026-04-02', note: 'done' }),
    ],
  });
  const predictions = { ledgerPath, branchRead: () => ({ status: 'absent' }) };

  await writeJson(path.join(curatedDir, 'discoveries.json'), {
    rising: [
      {
        id: 'discoveries.rising.0:local-llm-app',
        name: 'Local LLM App',
        takeaway: 'A desktop AI app added offline local inference mode for 7B models.',
      },
    ],
    dev_watch: [],
  });
  await writeJson(path.join(curatedDir, 'pulse.json'), {
    hn: [
      {
        id: 'pulse.hn.0:agent-thread',
        title: 'Agent tooling discussion',
        takeaway: 'Developers compare MCP agent workflows.',
      },
    ],
    lobsters: [],
    chinese_community: [],
    ai_bloggers: [],
  });
  await writeJson(path.join(curatedDir, 'market.json'), {
    ma: [],
    funding: [],
    policy: [],
    taiwan: [],
  });
  await writeJson(path.join(curatedDir, 'tech.json'), {
    vendor: [],
    models: [
      {
        id: 'tech.models.0:tiny-model',
        title: 'Tiny model release',
        takeaway: 'A compact model targets on-device inference.',
      },
    ],
    benchmarks: [],
    aidaptiv: [],
  });
  await writeJson(path.join(stagingDir, 'source-ages.json'), {
    'discoveries.rising.0:local-llm-app': 1,
    'pulse.hn.0:agent-thread': 2,
    'tech.models.0:tiny-model': 3,
  });

  return { root, stagingDir, wikiRoot, predictions };
}

describe('build-report-context', () => {
  it('builds bounded markdown from curated items plus local-only Wiki tracking', async () => {
    const { stagingDir, wikiRoot, predictions } = await fixtureRoot();

    const markdown = await buildReportContext({
      date: '2026-06-03',
      stagingDir,
      wikiRoot,
      predictions,
    });

    expect(markdown).toContain('# Report Context for 2026-06-03');
    expect(markdown).toContain('## Curated evidence snapshot');
    expect(markdown).toContain('discoveries.rising.0:local-llm-app');
    expect(markdown).toContain('offline local inference mode');
    expect(markdown).toContain('## Selected tracking items');
    expect(markdown).toContain('track-local-inference');
    expect(markdown).toContain('Local inference is becoming a product constraint');
    expect(markdown.length).toBeLessThan(12_000);
  });

  it('lists the due predictions from the ledger: oldest first, capped at 12, nothing else', async () => {
    const { stagingDir, wikiRoot, predictions } = await fixtureRoot();

    const markdown = await buildReportContext({
      date: '2026-06-03',
      stagingDir,
      wikiRoot,
      predictions,
    });

    const section = markdown.split('## Predictions due for resolution')[1].split('\n## ')[0];
    const lines = section.split('\n').filter((l) => l.startsWith('- '));
    expect(lines.map((l) => l.match(/`([^`]+)`/)[1])).toEqual([
      '2026-03-07:pred-7',
      '2026-03-06:pred-6',
      '2026-03-05:pred-5',
      '2026-03-04:pred-4',
      '2026-03-03:pred-3',
      '2026-03-02:pred-2',
      '2026-03-01:pred-1',
      '2026-03-01:extra-a',
      '2026-03-01:extra-b',
      '2026-03-01:extra-c',
      '2026-03-01:extra-d',
      '2026-03-01:extra-e',
    ]);
    expect(markdown).not.toContain('extra-f'); // due, but past the cap
    expect(markdown).not.toContain('too-old'); // past the judging window
    expect(lines[0]).toBe(
      '- `2026-03-07:pred-7` (issued 2026-03-07; due 2026-05-21) — Prediction number 7 happens.',
    );
    expect(markdown).not.toContain('pred-8'); // not yet due
    expect(markdown).not.toContain('pred-9'); // already resolved
  });

  it('puts the looked-up evidence under the prediction it belongs to', async () => {
    const { root, stagingDir, wikiRoot, predictions } = await fixtureRoot();
    const ledgerPath = path.join(root, 'one.json');
    const ledger = JSON.parse(await readFile(predictions.ledgerPath, 'utf8'));
    const [one] = ledger.predictions;
    await writeJson(ledgerPath, {
      ...ledger,
      predictions: [{ ...one, text: 'GPT-5.2 tops tau2-bench.' }],
    });
    const boards = { tau2: [{ model_id: 'RAFT', rank: 1, score: 1 }] };
    const markdown = await buildReportContext({
      date: '2026-06-03',
      stagingDir,
      wikiRoot,
      predictions: { ...predictions, ledgerPath, evidence: { boards, stagedBoards: {} } },
    });
    expect(markdown).toContain(
      'GPT-5.2 tops tau2-bench.\n  - evidence: leaderboard tau2 as of the last published report: #1 RAFT\n',
    );
  });

  it('still lists the due predictions when the evidence lookup itself breaks', async () => {
    const { stagingDir, wikiRoot, predictions } = await fixtureRoot();
    const markdown = await buildReportContext({
      date: '2026-06-03',
      stagingDir,
      wikiRoot,
      predictions: { ...predictions, evidence: { starHistory: null } },
    });
    expect(markdown).toContain('`2026-03-07:pred-7`');
  });

  it('says so instead of failing when the ledger cannot be read', async () => {
    const { stagingDir, wikiRoot } = await fixtureRoot();
    const markdown = await buildReportContext({
      date: '2026-06-03',
      stagingDir,
      wikiRoot,
      predictions: {
        ledgerPath: path.join(stagingDir, 'none.json'),
        branchRead: () => ({ status: 'error', detail: 'no ref' }),
      },
    });
    expect(markdown).toContain('- none (prediction ledger unavailable)');
  });

  it('writes data/staging/report-context.md and archives a copy in the Wiki', async () => {
    const { stagingDir, wikiRoot, predictions } = await fixtureRoot();

    const result = await writeReportContext({
      date: '2026-06-03',
      stagingDir,
      wikiRoot,
      predictions,
    });

    expect(result.outputPath).toBe(path.join(stagingDir, 'report-context.md'));
    expect(result.archivePath).toBe(path.join(wikiRoot, 'report-context', '2026-06-03.md'));
    await expect(readFile(result.outputPath, 'utf8')).resolves.toContain(
      'Report Context for 2026-06-03',
    );
    await expect(readFile(result.archivePath, 'utf8')).resolves.toContain(
      'Report Context for 2026-06-03',
    );
  });

  it('uses staging metadata date when date is omitted', async () => {
    const { stagingDir, wikiRoot, predictions } = await fixtureRoot();
    await writeJson(path.join(stagingDir, 'metadata.json'), { date: '2026-06-04' });

    const result = await writeReportContext({ stagingDir, wikiRoot, predictions });

    expect(result.archivePath).toBe(path.join(wikiRoot, 'report-context', '2026-06-04.md'));
    await expect(readFile(result.archivePath, 'utf8')).resolves.toContain(
      'Report Context for 2026-06-04',
    );
  });

  it('fails with a clear message when no wiki root is given or set', async () => {
    const { stagingDir } = await fixtureRoot();
    const saved = process.env.AI_DAILY_REPORT_WIKI_ROOT;
    delete process.env.AI_DAILY_REPORT_WIKI_ROOT;
    try {
      await expect(writeReportContext({ date: '2026-06-03', stagingDir })).rejects.toThrow(
        /wiki root not set/,
      );
    } finally {
      if (saved !== undefined) process.env.AI_DAILY_REPORT_WIKI_ROOT = saved;
    }
  });
});
