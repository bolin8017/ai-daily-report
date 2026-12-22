import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { downstreamOf, runPipeline, spawnStage } from '../src/pipeline/run.js';

const TODAY = '2026-06-04';
const ALL = [
  'collect',
  'curate.discoveries',
  'curate.pulse',
  'curate.market',
  'curate.tech',
  'context',
  'synthesize',
  'faithfulness',
  'merge',
];

let dir;
let staging;
let reports;
beforeEach(() => {
  // Empty temp dirs keep the real satisfiedFn / curateItemCount reads as no-ops;
  // tests below inject satisfiedFn so disk is only used by the suspicious-empty case.
  dir = mkdtempSync(path.join(tmpdir(), 'sequencer-'));
  staging = path.join(dir, 'staging');
  reports = path.join(dir, 'reports');
  mkdirSync(path.join(staging, 'curated'), { recursive: true });
  mkdirSync(reports, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// Synthetic harness: an injected satisfiedFn backed by a Set (no disk), and a
// mock runStage that records call order, tracks max concurrency, marks a stage
// satisfied on a clean exit, and honors per-stage {exitCode, invalid} overrides.
function harness({ satisfied = [], results = {} } = {}) {
  const sat = new Set(satisfied);
  const calls = [];
  const emitted = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const runStage = async (stage) => {
    calls.push(stage.id);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await Promise.resolve(); // yield so concurrent batch members overlap
    const r = results[stage.id] ?? {};
    const exitCode = r.exitCode ?? 0;
    if (exitCode === 0 && !r.invalid) sat.add(stage.id);
    inFlight -= 1;
    return { exitCode, duration_ms: 1, cost_usd: r.cost_usd ?? 0, tokens: r.tokens ?? 0 };
  };
  const satisfiedFn = (id) => ({ satisfied: sat.has(id) });
  const emit = (r) => emitted.push(r);
  return {
    calls,
    emitted,
    run: (opts = {}) =>
      runPipeline({
        today: TODAY,
        stagingDir: staging,
        reportsDir: reports,
        runStage,
        satisfiedFn,
        emit,
        ...opts,
      }),
    get maxInFlight() {
      return maxInFlight;
    },
  };
}

describe('runPipeline — resume / topo', () => {
  it('runs the whole chain in topo order when nothing is satisfied', async () => {
    const h = harness();
    const { ok } = await h.run();
    expect(ok).toBe(true);
    expect([...h.calls].sort()).toEqual([...ALL].sort());
    const pos = (id) => h.calls.indexOf(id);
    expect(pos('collect')).toBeLessThan(pos('curate.discoveries'));
    expect(pos('curate.market')).toBeLessThan(pos('context'));
    expect(pos('context')).toBeLessThan(pos('synthesize'));
    expect(pos('synthesize')).toBeLessThan(pos('faithfulness'));
    expect(pos('faithfulness')).toBeLessThan(pos('merge'));
  });

  it('resume skips satisfied stages and re-runs only the rest (token saving)', async () => {
    const h = harness({
      satisfied: [
        'collect',
        'curate.discoveries',
        'curate.pulse',
        'curate.market',
        'curate.tech',
        'context',
      ],
    });
    const { ok } = await h.run();
    expect(ok).toBe(true);
    expect(h.calls).toEqual(['synthesize', 'faithfulness', 'merge']);
    expect(
      h.emitted
        .filter((e) => e.status === 'skipped')
        .map((e) => e.stage)
        .sort(),
    ).toEqual([
      'collect',
      'context',
      'curate.discoveries',
      'curate.market',
      'curate.pulse',
      'curate.tech',
    ]);
  });

  it('runs the curators as one concurrent batch', async () => {
    const h = harness();
    await h.run();
    // collect alone, then the 4 required curators (discoveries/pulse/market/tech)
    // all batch together (all depend only on collect).
    expect(h.maxInFlight).toBe(4);
  });
});

describe('runPipeline — barrier', () => {
  it('blocks synthesize/context/merge when a required curator fails', async () => {
    const h = harness({ results: { 'curate.market': { exitCode: 1 } } });
    const { ok } = await h.run();
    expect(ok).toBe(false);
    expect(h.calls).not.toContain('context');
    expect(h.calls).not.toContain('synthesize');
    expect(h.calls).not.toContain('merge');
    const blocked = h.emitted.filter((e) => e.status === 'blocked').map((e) => e.stage);
    expect(blocked).toContain('context');
    expect(blocked).toContain('synthesize');
    expect(blocked).toContain('merge');
    expect(h.emitted.find((e) => e.stage === 'curate.market').status).toBe('failed');
  });

  it('a required stage that exits 0 but produces invalid output is failed, not ok', async () => {
    const h = harness({ results: { synthesize: { exitCode: 0, invalid: true } } });
    const { ok } = await h.run();
    expect(ok).toBe(false);
    expect(h.emitted.find((e) => e.stage === 'synthesize').status).toBe('failed');
    expect(h.calls).not.toContain('merge');
  });
});

describe('runPipeline — optional never blocks', () => {
  it('merge still runs when faithfulness fails', async () => {
    const h = harness({ results: { faithfulness: { exitCode: 1 } } });
    const { ok } = await h.run();
    expect(ok).toBe(true);
    expect(h.calls).toContain('merge');
    expect(h.emitted.find((e) => e.stage === 'faithfulness').status).toBe('degraded');
  });

  it('merge still runs when faithfulness exits 0 without writing an audit', async () => {
    const h = harness({ results: { faithfulness: { exitCode: 0, invalid: true } } });
    const { ok } = await h.run();
    expect(ok).toBe(true);
    expect(h.calls).toContain('merge');
    expect(h.emitted.find((e) => e.stage === 'faithfulness').status).toBe('degraded');
  });
});

describe('runPipeline — modes', () => {
  it('--only runs exactly the named stage', async () => {
    const h = harness();
    const { ok } = await h.run({ mode: 'only', targets: ['curate.market'] });
    expect(ok).toBe(true);
    expect(h.calls).toEqual(['curate.market']);
  });

  it('--force re-runs a satisfied stage but leaves a satisfied downstream alone', async () => {
    const h = harness({ satisfied: ALL });
    await h.run({ mode: 'force', targets: ['synthesize'] });
    expect(h.calls).toEqual(['synthesize']); // merge stays satisfied → skipped
  });

  it('--from re-runs the stage and everything downstream', async () => {
    const h = harness({ satisfied: ALL });
    await h.run({ mode: 'from', targets: ['synthesize'] });
    expect(h.calls).toEqual(['synthesize', 'faithfulness', 'merge']);
  });

  it('--accept-missing downgrades a barrier and proceeds (ok)', async () => {
    const h = harness({ results: { 'curate.market': { exitCode: 1 } } });
    const { ok } = await h.run({ acceptMissing: ['curate.market'] });
    expect(ok).toBe(true);
    expect(h.calls).toContain('synthesize');
    expect(h.calls).toContain('merge');
  });
});

// Auto-recover harness: runStage result depends on call COUNT, so a stage can
// fail once then succeed on retry. `failTimes[id] = n` fails the first n calls;
// `alwaysFail` fails every call. `failExit[id]` sets a failing call's exit code
// (default 1); `failError[id]` sets the cause it reports, as spawnStage does.
function recoverHarness({ failTimes = {}, alwaysFail = [], failExit = {}, failError = {} } = {}) {
  const sat = new Set();
  const calls = [];
  const counts = {};
  const emitted = [];
  const runStage = async (stage) => {
    calls.push(stage.id);
    counts[stage.id] = (counts[stage.id] ?? 0) + 1;
    await Promise.resolve();
    const fails = alwaysFail.includes(stage.id) || counts[stage.id] <= (failTimes[stage.id] ?? 0);
    if (fails) sat.delete(stage.id);
    else sat.add(stage.id);
    return {
      exitCode: fails ? (failExit[stage.id] ?? 1) : 0,
      duration_ms: 1,
      cost_usd: 0,
      tokens: 0,
      ...(fails && failError[stage.id] ? { error: failError[stage.id] } : {}),
    };
  };
  return {
    calls,
    counts,
    emitted,
    run: (opts = {}) =>
      runPipeline({
        today: TODAY,
        stagingDir: staging,
        reportsDir: reports,
        runStage,
        satisfiedFn: (id) => ({ satisfied: sat.has(id) }),
        emit: (r) => emitted.push(r),
        retryDelayMs: 0, // keep the retry instant in tests unless a case overrides
        ...opts,
      }),
  };
}

describe('runPipeline — auto-recover', () => {
  it('retries a retryable stage that failed once, then completes downstream', async () => {
    const h = recoverHarness({ failTimes: { 'curate.market': 1 } });
    const { ok, recovery } = await h.run({ autoRecover: true });
    expect(ok).toBe(true);
    expect(h.counts['curate.market']).toBe(2); // failed once, retried, succeeded
    expect(recovery.attempted).toBe(true);
    expect(recovery.targets).toEqual(['curate.market']);
    // downstream that the failure had blocked now runs on the recovery pass
    expect(h.calls).toContain('synthesize');
    expect(h.calls).toContain('merge');
    // sibling curators that already succeeded are NOT re-run
    expect(h.counts['curate.discoveries']).toBe(1);
  });

  it('retries at most once — a persistently failing stage still fails', async () => {
    const h = recoverHarness({ alwaysFail: ['curate.market'] });
    const { ok, recovery } = await h.run({ autoRecover: true });
    expect(ok).toBe(false);
    expect(h.counts['curate.market']).toBe(2); // exactly one retry, then give up
    expect(recovery.attempted).toBe(true);
    expect(h.calls).not.toContain('merge');
  });

  it('never retries a deterministic stage (recovery: none) even on failure', async () => {
    const h = recoverHarness({ alwaysFail: ['merge'] });
    const { ok, recovery } = await h.run({ autoRecover: true });
    expect(ok).toBe(false);
    expect(h.counts.merge).toBe(1); // merge is recovery:'none' — not retried
    expect(recovery.attempted).toBe(false);
  });

  it('retries a failed collect, then runs the day with the run id it wrote', async () => {
    const writeMeta = (run_id) =>
      writeFileSync(path.join(staging, 'metadata.json'), JSON.stringify({ run_id }));
    writeMeta('yesterday');
    const h = harness({ satisfied: ALL });
    let attempts = 0;
    const done = new Set();
    const { ok, recovery } = await h.run({
      mode: 'from',
      targets: ['collect'],
      autoRecover: true,
      retryDelayMs: 0,
      satisfiedFn: (id) => ({ satisfied: done.has(id) }),
      runStage: async (stage) => {
        if (stage.id === 'collect') {
          attempts += 1;
          if (attempts === 1) return { exitCode: 1, error: 'boom' };
          writeMeta('today');
        }
        done.add(stage.id);
        return { exitCode: 0 };
      },
    });
    expect(ok).toBe(true);
    expect(recovery.targets).toEqual(['collect']);
    expect(attempts).toBe(2);
    expect([...done].sort()).toEqual([...ALL].sort());
    // Until collect has run, the metadata on disk is another run's.
    expect(h.emitted[0]).toMatchObject({ stage: 'collect', status: 'failed', run_id: null });
    expect(h.emitted.filter((e) => e.run_id === 'yesterday')).toEqual([]);
    expect(h.emitted.at(-1)).toMatchObject({ stage: 'merge', status: 'ok', run_id: 'today' });
  });

  it('does not retry when --auto-recover is off (default)', async () => {
    const h = recoverHarness({ failTimes: { 'curate.market': 1 } });
    const { ok, recovery } = await h.run();
    expect(ok).toBe(false);
    expect(h.counts['curate.market']).toBe(1);
    expect(recovery.attempted).toBe(false);
  });

  it('waits the configured delay once before the single retry', async () => {
    const h = recoverHarness({ alwaysFail: ['synthesize'] });
    const slept = [];
    const sleep = (ms) => {
      slept.push(ms);
      return Promise.resolve();
    };
    const { recovery } = await h.run({ autoRecover: true, retryDelayMs: 90_000, sleep });
    expect(recovery.attempted).toBe(true);
    expect(h.counts.synthesize).toBe(2); // delay does not change the one-retry bound
    expect(slept).toEqual([90_000]); // slept exactly once, with the configured delay
  });

  it('retries synthesize immediately when its editorial failed validation (exit 2)', async () => {
    const h = recoverHarness({ failTimes: { synthesize: 1 }, failExit: { synthesize: 2 } });
    const slept = [];
    const sleep = (ms) => {
      slept.push(ms);
      return Promise.resolve();
    };
    const { ok, recovery } = await h.run({ autoRecover: true, retryDelayMs: 90_000, sleep });
    expect(ok).toBe(true);
    expect(recovery.targets).toEqual(['synthesize']);
    expect(h.counts.synthesize).toBe(2); // still exactly one retry
    expect(slept).toEqual([]); // a bad output is not overload: no wait
  });

  it('keeps the configured delay when synthesize fails for another reason (exit 1)', async () => {
    const h = recoverHarness({ failTimes: { synthesize: 1 }, failExit: { synthesize: 1 } });
    const slept = [];
    const sleep = (ms) => {
      slept.push(ms);
      return Promise.resolve();
    };
    const { ok } = await h.run({ autoRecover: true, retryDelayMs: 90_000, sleep });
    expect(ok).toBe(true);
    expect(h.counts.synthesize).toBe(2);
    expect(slept).toEqual([90_000]);
  });

  it('keeps the delay for exit 2 from a stage that does not declare it immediate', async () => {
    const h = recoverHarness({
      failTimes: { 'curate.market': 1 },
      failExit: { 'curate.market': 2 },
    });
    const slept = [];
    const sleep = (ms) => {
      slept.push(ms);
      return Promise.resolve();
    };
    await h.run({ autoRecover: true, retryDelayMs: 90_000, sleep });
    expect(slept).toEqual([90_000]);
  });

  // 2026-11-21 → 11-28: all four curators died in ~2 s on an expired login,
  // then the sequencer waited 30 minutes to fail identically. Only a person at
  // a terminal can fix that, so neither the wait nor the retry buys anything.
  const AUTH_ERROR = 'Failed to authenticate: OAuth session expired and could not be refreshed';
  const CURATORS = ['curate.discoveries', 'curate.pulse', 'curate.market', 'curate.tech'];

  it('ends at once, without waiting or retrying, when the failures are an expired login', async () => {
    const h = recoverHarness({
      alwaysFail: CURATORS,
      failError: Object.fromEntries(CURATORS.map((id) => [id, AUTH_ERROR])),
    });
    const slept = [];
    const sleep = (ms) => {
      slept.push(ms);
      return Promise.resolve();
    };
    const { ok, recovery } = await h.run({ autoRecover: true, retryDelayMs: 90_000, sleep });
    expect(ok).toBe(false);
    expect(slept).toEqual([]);
    for (const id of CURATORS) expect(h.counts[id]).toBe(1);
    expect(recovery).toEqual({ attempted: false, targets: [] });
  });

  it('still retries a transient failure next to an auth failure, but not the auth one', async () => {
    const h = recoverHarness({
      alwaysFail: ['curate.pulse', 'curate.market'],
      failError: { 'curate.pulse': AUTH_ERROR, 'curate.market': 'API error 529 overloaded' },
    });
    const { ok, recovery } = await h.run({ autoRecover: true });
    expect(ok).toBe(false);
    expect(recovery.targets).toEqual(['curate.market']);
    expect(h.counts['curate.market']).toBe(2);
    expect(h.counts['curate.pulse']).toBe(1);
  });

  it('does not sleep when there is nothing to retry', async () => {
    const h = recoverHarness({ failTimes: {} }); // everything succeeds first try
    const slept = [];
    const sleep = (ms) => {
      slept.push(ms);
      return Promise.resolve();
    };
    await h.run({ autoRecover: true, retryDelayMs: 90_000, sleep });
    expect(slept).toEqual([]);
  });

  it('resolves the retry delay from AUTORECOVER_RETRY_DELAY_MIN when not passed', async () => {
    const prev = process.env.AUTORECOVER_RETRY_DELAY_MIN;
    process.env.AUTORECOVER_RETRY_DELAY_MIN = '7';
    try {
      const h = recoverHarness({ alwaysFail: ['synthesize'] });
      const slept = [];
      const sleep = (ms) => {
        slept.push(ms);
        return Promise.resolve();
      };
      // retryDelayMs: undefined → runPipeline falls back to the env-derived default
      await h.run({ autoRecover: true, retryDelayMs: undefined, sleep });
      expect(slept).toEqual([7 * 60_000]);
    } finally {
      if (prev === undefined) delete process.env.AUTORECOVER_RETRY_DELAY_MIN;
      else process.env.AUTORECOVER_RETRY_DELAY_MIN = prev;
    }
  });
});

describe('runPipeline — publish', () => {
  it('leaves publish out unless asked, in every mode', async () => {
    for (const opts of [
      {},
      { mode: 'from', targets: ['merge'] },
      { mode: 'force', targets: ['publish'] },
    ]) {
      const h = harness();
      const r = await h.run(opts);
      expect(h.calls).not.toContain('publish');
      expect(h.emitted.map((e) => e.stage)).not.toContain('publish');
      expect(r.ok).toBe(true);
    }
  });

  it('runs it last when asked, and not after a failed merge', async () => {
    const h = harness();
    await h.run({ publish: true });
    expect(h.calls.at(-1)).toBe('publish');

    const broken = harness({ results: { merge: { exitCode: 4 } } });
    const r = await broken.run({ publish: true, autoRecover: true });
    expect(broken.calls).not.toContain('publish');
    expect(r.state.publish).toBe('blocked');
  });

  // 2026-11-30: one DNS error at the push lost a finished report (ops-9).
  it('retries a failed push once, alone, after the delay', async () => {
    const results = { publish: { exitCode: 1 } };
    const h = harness({ results });
    const slept = [];
    const r = await h.run({
      publish: true,
      autoRecover: true,
      retryDelayMs: 1000,
      sleep: async (ms) => {
        slept.push(ms);
        results.publish = {};
      },
    });
    expect(slept).toEqual([1000]);
    expect(h.calls.filter((c) => c === 'publish')).toHaveLength(2);
    expect(h.calls.filter((c) => c === 'merge')).toHaveLength(1);
    expect(r.ok).toBe(true);
  });
});

describe('runPipeline — dry run + emission', () => {
  it('dry-run spawns nothing and reports skip vs would-run', async () => {
    const h = harness({ satisfied: ['collect'] });
    const { ok } = await h.run({ dryRun: true });
    expect(ok).toBe(true);
    expect(h.calls).toEqual([]); // injected runStage never invoked
    expect(h.emitted.find((e) => e.stage === 'collect').status).toBe('skipped');
    expect(h.emitted.find((e) => e.stage === 'synthesize').status).toBe('ok'); // would run
  });

  it('every emitted result carries the §8.3 shape', async () => {
    const h = harness();
    await h.run();
    for (const r of h.emitted) {
      expect(r).toHaveProperty('stage');
      expect(r).toHaveProperty('status');
      expect(r).toHaveProperty('run_id');
      expect(r).toHaveProperty('outputs');
      expect(r).toHaveProperty('cost_usd');
      expect(r).toHaveProperty('tokens');
      expect(r).toHaveProperty('duration_ms');
      expect(r).toHaveProperty('error');
    }
  });
});

describe('runPipeline — suspicious-empty (disk-backed)', () => {
  it('flags a curator that validates but holds zero items, run still ok', async () => {
    // Real satisfiedFn would skip an existing fresh file, so keep the injected
    // satisfiedFn but have the mock runStage WRITE an empty-items output that
    // curateItemCount then reads off disk.
    const sat = new Set([
      'collect',
      'curate.pulse',
      'curate.market',
      'curate.tech',
      'context',
      'synthesize',
      'faithfulness',
      'merge',
    ]);
    const emitted = [];
    const runStage = async (stage) => {
      if (stage.id === 'curate.discoveries') {
        writeFileSync(
          path.join(staging, 'curated', 'discoveries.json'),
          JSON.stringify({ rising: [], dev_watch: [] }),
        );
      }
      sat.add(stage.id);
      return { exitCode: 0, duration_ms: 1, cost_usd: 0, tokens: 0 };
    };
    const { ok } = await runPipeline({
      today: TODAY,
      stagingDir: staging,
      reportsDir: reports,
      runStage,
      satisfiedFn: (id) => ({ satisfied: sat.has(id) }),
      emit: (r) => emitted.push(r),
    });
    expect(ok).toBe(true);
    expect(emitted.find((e) => e.stage === 'curate.discoveries').status).toBe('suspicious-empty');
  });

  // ops-4 (2026-07-21 operational reliability review): curate.market emitted 0
  // items on 5 of 14 runs from ~170-item slices — curator behavior, not empty
  // news days. Under --auto-recover an empty curation gets ONE immediate
  // re-roll before dependents consume the empty file; a still-empty retry is
  // accepted as before (day stays alive).
  const emptyThenFull = (sat, callsPerStage) => async (stage) => {
    callsPerStage[stage.id] = (callsPerStage[stage.id] ?? 0) + 1;
    if (stage.id === 'curate.market') {
      const empty = callsPerStage[stage.id] === 1;
      writeFileSync(
        path.join(staging, 'curated', 'market.json'),
        JSON.stringify(
          empty
            ? { ma: [], funding: [], taiwan: [] }
            : { ma: [{ id: 'x' }], funding: [], taiwan: [] },
        ),
      );
    }
    sat.add(stage.id);
    return { exitCode: 0, duration_ms: 1, cost_usd: 0, tokens: 0 };
  };

  it('re-rolls an empty curation once under auto-recover, before dependents run', async () => {
    const sat = new Set(['collect']);
    const emitted = [];
    const calls = [];
    const callsPerStage = {};
    const inner = emptyThenFull(sat, callsPerStage);
    const slept = [];
    const { ok } = await runPipeline({
      today: TODAY,
      stagingDir: staging,
      reportsDir: reports,
      autoRecover: true,
      sleep: async (ms) => slept.push(ms),
      runStage: async (stage, ctx) => {
        calls.push(stage.id);
        return inner(stage, ctx);
      },
      satisfiedFn: (id) => ({ satisfied: sat.has(id) }),
      emit: (r) => emitted.push(r),
    });
    expect(ok).toBe(true);
    expect(callsPerStage['curate.market']).toBe(2);
    // the empty first attempt is recorded, the final status is ok
    const marketRecords = emitted.filter((e) => e.stage === 'curate.market');
    expect(marketRecords.map((r) => r.status)).toEqual(['suspicious-empty', 'ok']);
    // dependents run only after the re-roll — no synthesize on the empty file
    expect(calls.lastIndexOf('curate.market')).toBeLessThan(calls.indexOf('synthesize'));
    // the re-roll is immediate: no auto-recover delay was spent on it
    expect(slept).toEqual([]);
  });

  it('accepts a still-empty retry without further attempts', async () => {
    const sat = new Set(['collect']);
    const emitted = [];
    const callsPerStage = {};
    const runStage = async (stage) => {
      callsPerStage[stage.id] = (callsPerStage[stage.id] ?? 0) + 1;
      if (stage.id === 'curate.market') {
        writeFileSync(
          path.join(staging, 'curated', 'market.json'),
          JSON.stringify({ ma: [], funding: [], taiwan: [] }),
        );
      }
      sat.add(stage.id);
      return { exitCode: 0, duration_ms: 1, cost_usd: 0, tokens: 0 };
    };
    const { ok } = await runPipeline({
      today: TODAY,
      stagingDir: staging,
      reportsDir: reports,
      autoRecover: true,
      sleep: async () => {},
      runStage,
      satisfiedFn: (id) => ({ satisfied: sat.has(id) }),
      emit: (r) => emitted.push(r),
    });
    expect(ok).toBe(true);
    expect(callsPerStage['curate.market']).toBe(2);
    const final = emitted.filter((e) => e.stage === 'curate.market').at(-1);
    expect(final.status).toBe('suspicious-empty');
  });

  // dr-1 (2026-07-22 review): the empty re-roll and the auto-recover retry are
  // deliberately independent budgets — they target different failure classes
  // (curator output loss vs API transients). When the re-roll itself
  // hard-fails, the recovery pass still gets its one delayed retry rather
  // than losing the day to honor a stricter budget: bounded at 3 invocations,
  // availability first.
  it('a hard-failed re-roll still gets the one recovery retry (budgets stack, bounded)', async () => {
    const sat = new Set(['collect']);
    const emitted = [];
    const callsPerStage = {};
    const runStage = async (stage) => {
      callsPerStage[stage.id] = (callsPerStage[stage.id] ?? 0) + 1;
      if (stage.id === 'curate.pulse') {
        const attempt = callsPerStage[stage.id];
        if (attempt === 1) {
          // validates but empty → suspicious-empty
          writeFileSync(
            path.join(staging, 'curated', 'pulse.json'),
            JSON.stringify({ hn: [], lobsters: [], chinese_community: [], ai_bloggers: [] }),
          );
        } else if (attempt === 2) {
          // the re-roll hard-fails (API transient shape)
          return { exitCode: 1, duration_ms: 1, cost_usd: 0, tokens: 0 };
        } else {
          writeFileSync(
            path.join(staging, 'curated', 'pulse.json'),
            JSON.stringify({
              hn: [{ id: 'x' }],
              lobsters: [],
              chinese_community: [],
              ai_bloggers: [],
            }),
          );
        }
      }
      sat.add(stage.id);
      return { exitCode: 0, duration_ms: 1, cost_usd: 0, tokens: 0 };
    };
    const { ok } = await runPipeline({
      today: TODAY,
      stagingDir: staging,
      reportsDir: reports,
      autoRecover: true,
      sleep: async () => {},
      runStage,
      satisfiedFn: (id) => ({ satisfied: sat.has(id) }),
      emit: (r) => emitted.push(r),
    });
    expect(ok).toBe(true); // the recovery retry saved the day
    expect(callsPerStage['curate.pulse']).toBe(3); // empty + re-roll + recovery, no more
    const statuses = emitted.filter((e) => e.stage === 'curate.pulse').map((r) => r.status);
    expect(statuses).toEqual(['suspicious-empty', 'failed', 'ok']);
  });

  it('does not re-roll empty curations without auto-recover', async () => {
    const sat = new Set(['collect']);
    const callsPerStage = {};
    const runStage = async (stage) => {
      callsPerStage[stage.id] = (callsPerStage[stage.id] ?? 0) + 1;
      if (stage.id === 'curate.market') {
        writeFileSync(
          path.join(staging, 'curated', 'market.json'),
          JSON.stringify({ ma: [], funding: [], taiwan: [] }),
        );
      }
      sat.add(stage.id);
      return { exitCode: 0, duration_ms: 1, cost_usd: 0, tokens: 0 };
    };
    await runPipeline({
      today: TODAY,
      stagingDir: staging,
      reportsDir: reports,
      runStage,
      satisfiedFn: (id) => ({ satisfied: sat.has(id) }),
      emit: () => {},
    });
    expect(callsPerStage['curate.market']).toBe(1);
  });
});

describe('downstreamOf', () => {
  it('returns transitive dependents in the DAG', () => {
    expect(downstreamOf('synthesize').sort()).toEqual(['faithfulness', 'merge', 'publish']);
    expect(downstreamOf('collect')).toContain('merge');
  });
});

// Every `failed` stage used to record `error: null`, so the production notice
// said only "FAILED" — the 2026-08-26 (OAuth) and 08-27 (OAuth) outages both
// needed manual archaeology in curated/.logs to find a cause that was already
// on disk.
describe('runPipeline — failure cause reporting', () => {
  it('records why a stage that exited non-zero failed', async () => {
    const logs = path.join(staging, 'curated', '.logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(
      path.join(logs, 'market.raw.json'),
      JSON.stringify({ is_error: true, result: 'OAuth session expired' }),
    );
    const stage = { id: 'curate.market', command: ['bash', '-c', 'exit 1'] };

    const res = await spawnStage(stage, { stagingDir: staging, repoRoot: process.cwd() });

    expect(res.exitCode).toBe(1);
    expect(res.error).toBe('OAuth session expired');
  });

  // $0.103 was missing from the run state on 2026-12-22 (ops-15).
  it('adds what a curator repair call cost to its stage', async () => {
    const logs = path.join(staging, 'curated', '.logs');
    mkdirSync(logs, { recursive: true });
    const sidecar = (name, usage) => writeFileSync(path.join(logs, name), JSON.stringify(usage));
    sidecar('market.meta.json', { cost_usd: 0.25, output_tokens: 1000 });
    sidecar('market.repair.meta.json', { cost_usd: 0.5, output_tokens: 200 });
    const stage = { id: 'curate.market', command: ['bash', '-c', 'exit 0'] };

    const res = await spawnStage(stage, { stagingDir: staging, repoRoot: process.cwd() });

    expect(res).toMatchObject({ cost_usd: 0.75, tokens: 1200 });
  });

  it('records no error for a stage that exited cleanly', async () => {
    const stage = { id: 'curate.market', command: ['bash', '-c', 'exit 0'] };

    const res = await spawnStage(stage, { stagingDir: staging, repoRoot: process.cwd() });

    expect(res.error).toBeUndefined();
  });

  it('records why a stage that exited 0 without producing its outputs failed', async () => {
    const h = harness({ results: { synthesize: { exitCode: 0, invalid: true } } });

    await h.run();

    const rec = h.emitted.find((r) => r.stage === 'synthesize');
    expect(rec.status).toBe('failed');
    expect(rec.error).toBe('exit 0 but outputs unsatisfied (fresh-outputs)');
  });
});

// ops-6: a faithfulness judge that exited non-zero used to leave the stage `ok`
// (the script still exits 0 after temporal-only repairs), so "judge failed" read
// the same as "no claims to judge".
describe('runPipeline — faithfulness judge failure (disk-backed)', () => {
  const run = async (faithfulness) => {
    const sat = new Set(ALL.filter((id) => id !== 'faithfulness'));
    const emitted = [];
    const runStage = async (stage) => {
      if (stage.id === 'faithfulness') {
        writeFileSync(path.join(staging, 'editorial.json'), JSON.stringify({ faithfulness }));
      }
      if (stage.id !== 'faithfulness' || faithfulness) sat.add(stage.id);
      return { exitCode: 0, duration_ms: 1, cost_usd: 0, tokens: 0 };
    };
    const { ok } = await runPipeline({
      today: TODAY,
      stagingDir: staging,
      reportsDir: reports,
      runStage,
      satisfiedFn: (id) => ({ satisfied: sat.has(id) }),
      emit: (r) => emitted.push(r),
    });
    return { ok, f: emitted.find((e) => e.stage === 'faithfulness') };
  };

  it('classifies a failed judge as degraded, naming the exit code, without failing the run', async () => {
    const { ok, f } = await run({
      checked: true,
      ran_judge: false,
      judge_failed: true,
      judge_rc: 7,
    });
    expect(ok).toBe(true);
    expect(f.status).toBe('degraded');
    expect(f.error).toBe('faithfulness judge failed (rc=7) — editorial published un-audited');
  });

  it('classifies unanswered claims as degraded, with the count', async () => {
    const { f } = await run({
      checked: true,
      ran_judge: true,
      judge_claims: 3,
      judge_unanswered: 2,
    });
    expect(f.status).toBe('degraded');
    expect(f.error).toMatch(/left 2 of 3 claims unanswered/);
  });

  // ops-19: detection threw, the script exited 0 and wrote no audit.
  it('says why when the stage left no audit at all', async () => {
    const { f } = await run(undefined);
    expect(f.status).toBe('degraded');
    expect(f.error).toBe('exit 0 but outputs unsatisfied (editorial-audited)');
  });

  it('stays ok when the judge simply had no claims to judge', async () => {
    const { ok, f } = await run({ checked: true, ran_judge: false });
    expect(ok).toBe(true);
    expect(f.status).toBe('ok');
  });
});
