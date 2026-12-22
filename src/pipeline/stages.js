// Declarative stage registry for the daily pipeline DAG. Read-only data + pure
// helpers; nothing here executes a stage (the sequencer, a later phase, does).
//
// `outputs` are paths RELATIVE TO the staging dir (default data/staging) and are
// consulted by satisfied.js. The `merge` stage is special: its report lands in
// data/reports/<date>.json, so it carries no staging outputs and uses the
// 'report-for-day' satisfied check instead.
//
// criticality is DECLARED here but enforced by nobody yet — the sequencer
// (Phase 2) will read it. Declaring all four curators 'required' now is a pure
// no-op until then, matching the spec's all-required decision.
//
// `command` is the argv the sequencer (src/pipeline/run.js) spawns to produce a
// stage's outputs. It is declarative data only — nothing here executes it.

export const CURATE_SECTIONS = ['discoveries', 'pulse', 'market', 'tech'];

export const STAGES = [
  {
    id: 'collect',
    deps: [],
    cost: 'cheap',
    criticality: 'required',
    outputs: ['metadata.json'],
    satisfiedCheck: 'today-metadata',
    command: ['node', 'src/collect.js', '--skip-push'],
    // Auto-recovery policy (read by the sequencer's --auto-recover pass):
    // 'retry-self' = a transient failure here is worth one re-run (network/LLM
    // flake); 'none' = deterministic, so a re-run on identical inputs can't help.
    recovery: 'retry-self',
  },
  ...CURATE_SECTIONS.map((s) => ({
    id: `curate.${s}`,
    deps: ['collect'],
    cost: 'llm',
    criticality: 'required',
    outputs: [`curated/${s}.json`],
    satisfiedCheck: 'fresh-outputs',
    command: ['bash', 'scripts/curate.sh', s],
    recovery: 'retry-self',
  })),
  {
    id: 'context',
    deps: CURATE_SECTIONS.map((s) => `curate.${s}`),
    cost: 'cheap',
    criticality: 'required',
    outputs: ['report-context.md'],
    satisfiedCheck: 'fresh-outputs',
    command: ['bash', 'scripts/context.sh'],
    recovery: 'none', // local files only; the evidence lookup is fail-soft, so a re-run yields the same result
  },
  {
    id: 'synthesize',
    // curate.* are listed explicitly even though `context` already implies them —
    // a defensive/explicit declaration of the all-curators barrier.
    deps: [...CURATE_SECTIONS.map((s) => `curate.${s}`), 'context'],
    cost: 'llm',
    criticality: 'required',
    outputs: ['editorial.json'],
    satisfiedCheck: 'fresh-outputs',
    command: ['bash', 'scripts/synthesize.sh'],
    recovery: 'retry-self', // one bounded Sonnet re-run (editorial is ~3-5K tokens)
    // synthesize.sh exits 2 only after `claude -p` itself returned 0 — the
    // editorial was never written or failed EditorialSchema (e.g. the
    // 2026-09-10 malformed JSON). That is a bad roll, not API overload, so
    // waiting out AUTORECOVER_RETRY_DELAY_MIN buys nothing: retry at once.
    immediateRetryExitCodes: [2],
  },
  {
    id: 'faithfulness',
    deps: ['synthesize'],
    cost: 'llm', // conditional Sonnet judge today; becomes token-free after the Phase 4 verifier swap
    criticality: 'optional', // never-abort guard
    outputs: ['editorial.json'], // intent annotation only; 'editorial-audited' reads editorial.json directly, not this list
    satisfiedCheck: 'editorial-audited',
    command: ['bash', 'scripts/check-faithfulness.sh'],
    recovery: 'none', // optional guard; never blocks, so never needs recovery
  },
  {
    id: 'merge',
    deps: [...CURATE_SECTIONS.map((s) => `curate.${s}`), 'synthesize', 'faithfulness'],
    cost: 'cheap',
    criticality: 'required',
    outputs: [], // report lands outside staging; see 'report-for-day'
    satisfiedCheck: 'report-for-day',
    command: ['bash', 'scripts/merge-report.sh'],
    recovery: 'none', // pure-Node deterministic compose; a re-run yields the same result
  },
  {
    // Only in scope when the sequencer is told to publish (run.js --publish).
    id: 'publish',
    deps: ['merge'],
    cost: 'cheap',
    criticality: 'required',
    outputs: ['published.json'],
    satisfiedCheck: 'fresh-outputs',
    command: ['node', 'src/pipeline/publish.js'],
    recovery: 'retry-self', // a network error; the push is lease-protected and safe to repeat
  },
];

const BY_ID = new Map(STAGES.map((s) => [s.id, s]));

export function getStage(id) {
  const stage = BY_ID.get(id);
  if (!stage) throw new Error(`unknown stage: ${id}`);
  return stage;
}

// Whether a failed stage is worth one automatic re-run (transient flake) vs a
// deterministic failure a re-run can't fix. Consumed by the sequencer's
// --auto-recover pass (src/pipeline/run.js).
export function isRetryable(id) {
  return getStage(id).recovery === 'retry-self';
}

// Whether the one auto-recover retry of a stage that failed with `exitCode`
// should skip the retry delay: its failure is a bad output, not a transient
// the delay is meant to outlast.
export function retriesImmediately(id, exitCode) {
  return (getStage(id).immediateRetryExitCodes ?? []).includes(exitCode);
}

// An expired `claude -p` login. Two outages 30 days apart (2026-08-26,
// 2026-09-26) and the eight failed days of 2026-11-21 → 11-28 were this one
// failure mode: only an interactive /login fixes it, so a re-run on the same
// credential fails identically however long it waits. Matched against the
// stage's recorded error (stage-error.js), because curate.sh exits 1 for auth
// and transient alike. One definition, shared by the sequencer's recovery pass
// (which skips these) and the production notices (which name the remedy).
const AUTH_EXPIRED_ERROR = /OAuth session expired|Failed to authenticate/i;

export function isAuthExpiredError(error) {
  return AUTH_EXPIRED_ERROR.test(error ?? '');
}

export function allStageIds() {
  return STAGES.map((s) => s.id);
}

// Kahn topological sort. Throws on an unknown dependency or a cycle. The
// sequencer (Phase 2) runs stages in this order; the registry test asserts the
// graph is acyclic and deps precede dependents.
export function topoOrder() {
  const indegree = new Map(STAGES.map((s) => [s.id, 0]));
  const dependents = new Map(STAGES.map((s) => [s.id, []]));
  for (const s of STAGES) {
    for (const d of s.deps) {
      if (!BY_ID.has(d)) throw new Error(`stage ${s.id} depends on unknown stage ${d}`);
      dependents.get(d).push(s.id);
      indegree.set(s.id, indegree.get(s.id) + 1);
    }
  }
  const queue = [...indegree.entries()].filter(([, n]) => n === 0).map(([id]) => id);
  const order = [];
  while (queue.length > 0) {
    const id = queue.shift();
    order.push(id);
    for (const next of dependents.get(id)) {
      indegree.set(next, indegree.get(next) - 1);
      if (indegree.get(next) === 0) queue.push(next);
    }
  }
  if (order.length !== STAGES.length) throw new Error('stage graph has a cycle');
  return order;
}
