#!/usr/bin/env bash
# Stage 3: Synthesize — single claude -p call.
# Reads curated/* + raw staging + bounded Hermes report-context, writes ONLY
# the editorial layer (lead/signals) to data/staging/editorial.json.
# Stage 4 (merge-report.sh) composes the final report from editorial +
# curated/*; the synthesizer never re-emits curated content or writes legacy memory.
#
# Env:
#   CLAUDE_MODEL — model (default: the `sonnet` alias, i.e. the current Sonnet)
#   STAGING_DIR  — input (default: data/staging)
#   CURATED_DIR  — curated input dir (default: <STAGING_DIR>/curated)
#   CLAUDE_CODE_MAX_OUTPUT_TOKENS — output cap (default: 64000)
#
# Exit: 0 ok | 1 claude failed | 2 schema validation failed | 3 missing input

set -uo pipefail

MODEL="${CLAUDE_MODEL:-sonnet}"
STAGING_DIR="${STAGING_DIR:-data/staging}"
CURATED_DIR="${CURATED_DIR:-${STAGING_DIR}/curated}"
FALLBACK_MODEL="${SYNTH_FALLBACK_MODEL:-sonnet}"
# Lean-context flags: see curate.sh — --bare drops auth in our env, so use
# --strict-mcp-config (keeps auth + tools).
# claudeMdExcludes drops this repo's CLAUDE.md and the operator's user-level one
# from the model's context. See llm-settings.sh.
# The settings JSON (claudeMdExcludes + the secrets deny-list) is shared by all
# three LLM stage scripts: see llm-settings.sh.
# shellcheck source=/dev/null
source "$(dirname "${BASH_SOURCE[0]}")/llm-settings.sh"
# --effort pins the thinking budget so it does not follow the operator's
# interactive effortLevel / modelSettings. `high` is what the synthesizer ran at
# (inherited) through 2026-11.
LEAN_FLAGS=(--strict-mcp-config --mcp-config '{"mcpServers":{}}'
  --setting-sources "" --settings "$(llm_settings_json)" --effort high)
# Same timezone source as run.sh / merge-report.sh — the date the LLM writes
# into editorial.date becomes report.date, while merge-report.sh names the
# report file from REPORT_TIMEZONE; deriving them differently can split
# filename and body date across midnight.
TODAY="$(TZ="${REPORT_TIMEZONE:-Asia/Taipei}" date +%F)"
REPORT_FILE="data/reports/${TODAY}.json"
EDITORIAL_FILE="${STAGING_DIR}/editorial.json"
REPORT_CONTEXT_FILE="${STAGING_DIR}/report-context.md"

# CLI default output cap is 32K. The editorial-only output rarely exceeds
# ~6K tokens (curated bundles are no longer in the synth output — that's
# what blew the 32K cap on 2026-05-24), but keep 64K headroom in case the
# editorial layer grows. Thinking counts toward this cap.
export CLAUDE_CODE_MAX_OUTPUT_TOKENS="${CLAUDE_CODE_MAX_OUTPUT_TOKENS:-64000}"

# Resolve prompt paths from the active theme bundle.
ACTIVE_THEME="${ACTIVE_THEME:-ai-builder}"
SYNTH_PROMPT_FILE_PATH="themes/${ACTIVE_THEME}/synthesizer.md"
QUALITY_FILE_PATH="themes/${ACTIVE_THEME}/quality.md"

LOG_DIR="$CURATED_DIR/.logs"
mkdir -p "$LOG_DIR" "data/reports"
# A run that stops before the claude call must not report the last call's usage.
rm -f "$LOG_DIR/synthesize.meta.json"

for sec in discoveries pulse; do
  if [ ! -f "$CURATED_DIR/$sec.json" ]; then
    echo "[synthesize.sh] Missing critical $sec.json — aborting" >&2
    exit 3
  fi
done

PROMPT_FILE="$LOG_DIR/synthesizer.prompt.txt"

if ! node scripts/hermes/build-synthesizer-prompt.mjs \
  --date "$TODAY" \
  --theme "$ACTIVE_THEME" \
  --editorial-file "$EDITORIAL_FILE" \
  --report-context-file "$REPORT_CONTEXT_FILE" \
  --synth-prompt "$SYNTH_PROMPT_FILE_PATH" \
  --quality "$QUALITY_FILE_PATH" \
  --staging-dir "$STAGING_DIR" \
  --curated-dir "$CURATED_DIR" \
  --output "$PROMPT_FILE"; then
  echo "[synthesize.sh] prompt generation failed" >&2
  exit 3
fi

echo "[synthesize.sh] starting (model=$MODEL date=$TODAY)"

# The prompt inlines the curated files, the small raw inputs and the schema
# source (build-synthesizer-prompt.mjs), so the common path is one turn; Read /
# Grep remain only for targeted lookups in the large raw feeds. The reply is
# the editorial JSON — no Write tool: the Read-everything-then-Write loop took
# ~23 turns, each re-sending the whole accumulated context.
# Thinking is ON here: nothing in this call disables it, and the CLI's
# adaptive thinking spent ~15-18K thinking tokens per run in 2026-09 (the
# envelope's modelUsage.thinkingTokens). Opus 5.6 and Sonnet 5.6 cannot turn it
# off; --effort is the control. On an earlier model, with thinking off
# (2026-09-28 staging), cost fell 1.33 -> 0.90 USD but source_links fell
# 27 -> 15 and em dashes rose 1 -> 9.
(
  claude -p \
    --model "$MODEL" \
    --fallback-model "$FALLBACK_MODEL" \
    --output-format json \
    --tools "Read,Grep" \
    --allowed-tools Read Grep \
    --no-session-persistence \
    "${LEAN_FLAGS[@]}" \
    < "$PROMPT_FILE" \
    > "$LOG_DIR/synthesizer.raw.txt" \
    2> "$LOG_DIR/synthesizer.err.txt"
) &
CLAUDE_PID=$!

bash scripts/watchdog.sh "$CLAUDE_PID" > "$LOG_DIR/synthesizer.watchdog.log" 2>&1 &
WATCHDOG_PID=$!

wait "$CLAUDE_PID"
RC=$?
kill "$WATCHDOG_PID" 2>/dev/null || true

node src/lib/claude-envelope.js sidecar "$LOG_DIR/synthesizer.raw.txt" "$LOG_DIR/synthesize.meta.json" "synthesize" 2>/dev/null || true

if [ "$RC" -ne 0 ]; then
  echo "[synthesize.sh] claude -p failed rc=$RC" >&2
  cat "$LOG_DIR/synthesizer.err.txt" >&2
  exit 1
fi

# The reply is the editorial: extract its JSON object (a stray fence or
# preamble is stripped). An empty reply is the same failure the missing-file
# check used to catch.
rm -f "$EDITORIAL_FILE"
node src/lib/claude-envelope.js json "$LOG_DIR/synthesizer.raw.txt" > "$EDITORIAL_FILE"
if [ ! -s "$EDITORIAL_FILE" ]; then
  echo "[synthesize.sh] $EDITORIAL_FILE empty — synthesizer returned no editorial" >&2
  rm -f "$EDITORIAL_FILE"
  exit 2
fi

# Safety net: repair known synthesizer drift before schema validation rather
# than throwing away an expensive synthesis. With Hermes Wiki migration, legacy
# memory is no longer an input; terse/unknown prediction updates are dropped
# unless report-context supplied complete prediction details.
SYNTH_EDITORIAL_FILE="$EDITORIAL_FILE" node --input-type=module -e '
  import { readFile, writeFile } from "node:fs/promises";
  import { repairEditorial } from "./src/lib/repair-editorial.js";
  const EDITORIAL_FILE = process.env.SYNTH_EDITORIAL_FILE;
  const doc = JSON.parse(await readFile(EDITORIAL_FILE, "utf8"));
  const r = repairEditorial(doc);
  const done = Object.entries(r).filter(([, n]) => n > 0).map(([k, n]) => k + "=" + n);
  if (done.length > 0) {
    await writeFile(EDITORIAL_FILE, JSON.stringify(doc, null, 2));
    console.error("[synthesize.sh] repaired editorial: " + done.join(" "));
  }
'

if ! SYNTH_EDITORIAL_FILE="$EDITORIAL_FILE" node -e '
  import("./src/schemas/editorial.js").then(async m => {
    const fs = await import("node:fs/promises");
    const doc = JSON.parse(await fs.readFile(process.env.SYNTH_EDITORIAL_FILE, "utf8"));
    m.EditorialSchema.parse(doc);
    console.log("[synthesize.sh] editorial validates against EditorialSchema 2.1-editorial");
  }).catch(e => { console.error("[synthesize.sh] EDITORIAL VALIDATION FAILED:", e.message); process.exit(2); });
' 2> >(tee "$LOG_DIR/synthesizer.err.txt.validate" >&2); then
  # Parseable and fresh, a rejected editorial would count as finished on a later
  # resume. The reply itself stays in synthesizer.raw.txt.
  rm -f "$EDITORIAL_FILE"
  exit 2
fi

echo "[synthesize.sh] done. editorial: $EDITORIAL_FILE"
exit 0
