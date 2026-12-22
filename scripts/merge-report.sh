#!/usr/bin/env bash
# Stage 4: mechanical merge of editorial.json + curated/*.json →
# data/reports/<date>.json. No LLM, no token cap, no nondeterminism.
# Invoked by the sequencer (src/pipeline/run.js) after Stage 3 (synthesize) succeeds.
#
# Usage:
#   bash scripts/merge-report.sh [DATE]
#
#   DATE defaults to today in REPORT_TIMEZONE (default Asia/Taipei; matches Stage 1).
#
# Exits:
#   0  — report written and validated
#   1  — input missing
#   2  — editorial validation failed
#   4  — composed report failed schema validation
#
# 3 used to mean "dangling source_link". composeReport stopped aborting on those
# in the 2026-06-04 cure-don't-abort change (merge.js drops the dead reference
# and warns), so the code can no longer occur. The number is left retired rather
# than reused so an old log line still reads unambiguously.

set -uo pipefail
cd "$(dirname "$0")/.."

DATE="${1:-$(TZ="${REPORT_TIMEZONE:-Asia/Taipei}" date +%F)}"
STAGING_DIR="${STAGING_DIR:-data/staging}"
CURATED_DIR="${CURATED_DIR:-${STAGING_DIR}/curated}"
EDITORIAL_FILE="${EDITORIAL_FILE:-${STAGING_DIR}/editorial.json}"
REPORT_FILE="data/reports/${DATE}.json"
ACTIVE_THEME="${ACTIVE_THEME:-ai-builder}"

# The cause of a failure, for the run state and the notice (stage-error.js).
ERROR_LOG="${CURATED_DIR}/.logs/merge.err.txt"
mkdir -p "$(dirname "$ERROR_LOG")"

if [ ! -f "$EDITORIAL_FILE" ]; then
  echo "[merge-report] FATAL: editorial input missing at $EDITORIAL_FILE" | tee "$ERROR_LOG" >&2
  exit 1
fi

for sec in discoveries pulse market tech; do
  if [ ! -f "$CURATED_DIR/$sec.json" ]; then
    echo "[merge-report] WARN: curated/$sec.json missing — section will be empty" >&2
  fi
done

mkdir -p data/reports

echo "[merge-report] composing date=$DATE theme=$ACTIVE_THEME"

# All shell-derived values cross into JS via env vars (read with process.env),
# never bash-interpolated into the program text — a quote in any of them would
# otherwise break out of the JS string literal.
MERGE_EDITORIAL_FILE="$EDITORIAL_FILE" \
MERGE_CURATED_DIR="$CURATED_DIR" \
MERGE_STAGING_DIR="$STAGING_DIR" \
MERGE_THEME="$ACTIVE_THEME" \
MERGE_REPORT_FILE="$REPORT_FILE" \
MERGE_DATE="$DATE" \
MERGE_ERROR_LOG="$ERROR_LOG" \
node --input-type=module -e '
import {readFileSync, writeFileSync, existsSync, readdirSync} from "node:fs";
import {composeReport} from "./src/lib/merge.js";
import {aggregateMeta} from "./src/lib/report-meta.js";
import {appendSeen} from "./src/lib/seen-repos.js";
import {recordShown} from "./src/lib/seen-items.js";
import {stagePredictionDay} from "./src/lib/predictions.js";
import {canonicalRepoKey} from "./src/lib/repo-key.js";

const EDITORIAL_FILE = process.env.MERGE_EDITORIAL_FILE;
const CURATED_DIR = process.env.MERGE_CURATED_DIR;
const STAGING_DIR = process.env.MERGE_STAGING_DIR;
const THEME = process.env.MERGE_THEME;
const REPORT_FILE = process.env.MERGE_REPORT_FILE;
const DATE = process.env.MERGE_DATE;

const editorial = JSON.parse(readFileSync(EDITORIAL_FILE, "utf8"));
const curated = {};
for (const sec of ["discoveries", "pulse", "market", "tech"]) {
  const p = CURATED_DIR + "/" + sec + ".json";
  curated[sec] = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : {};
}

// The discoveries funnel signals (excellence_score, velocity, eng) live in the
// Stage-1 staging file; merge re-attaches them onto the curator picks by repo
// key (never trusting the LLM to copy numbers). Best-effort: a missing/unparsable
// staging file leaves every pick provisional (cold-start path in merge).
let discoveriesStaging = null;
try { discoveriesStaging = JSON.parse(readFileSync(STAGING_DIR + "/feeds-discoveries.json", "utf8")); } catch {}

// Observability: assemble report.meta from Stage-1 staging identity/health +
// per-stage usage sidecars (written by claude-envelope.js after each claude -p
// call). Entirely best-effort — any read failure leaves meta partial or null.
let stagingMeta = {};
try { stagingMeta = JSON.parse(readFileSync(STAGING_DIR + "/metadata.json", "utf8")); } catch {}
const stages = {};
try {
  for (const f of readdirSync(CURATED_DIR + "/.logs")) {
    if (!f.endsWith(".meta.json")) continue;
    try {
      const s = JSON.parse(readFileSync(CURATED_DIR + "/.logs/" + f, "utf8"));
      if (s && s.stage) { const {stage, ...rest} = s; stages[stage] = rest; }
    } catch {}
  }
} catch {}
const meta = aggregateMeta({
  stagingMeta,
  stages,
  // CLAUDE_MODEL may be an alias (`sonnet`); prefer the id the synthesize call
  // actually ran on, recorded in its sidecar.
  model: stages.synthesize?.model || process.env.CLAUDE_MODEL || process.env.MODEL,
  generatedAt: new Date().toISOString(),
});

// Prediction ledger: apply the verdicts on past predictions + append the new
// ones, staged under STAGING_DIR for the publish stage to promote (a rehearsal
// never advances data/predictions.json). Best-effort like the ledgers below:
// on any failure the report is composed without resolved items or scoreboard.
let predictionDay = null;
try {
  predictionDay = stagePredictionDay(editorial.signals, DATE, {stagingDir: STAGING_DIR});
  if (!predictionDay) {
    console.error("[merge-report] WARN: prediction ledger NOT updated — report still written, without resolved predictions or scoreboard");
  } else {
    for (const id of predictionDay.dropped) console.error("[merge-report] WARN: dropped prediction_update for an id not due today: " + id);
    const b = predictionDay.scoreboard;
    console.log("[merge-report] predictions (" + predictionDay.provenance + ") +" + predictionDay.added + " new, " + predictionDay.resolved.length + " resolved, " + predictionDay.expired + " expired unjudged (total " + predictionDay.total + ": hit " + b.hit + " / miss " + b.miss + " / unclear " + b.unclear + " / expired " + b.expired + " / pending " + b.pending + ")");
  }
} catch (e) {
  console.error("[merge-report] WARN: prediction ledger update failed (report still written): " + e.message);
}

if (editorial.date !== DATE) {
  console.error("[merge-report] WARN: editorial is dated " + editorial.date + ", report is for " + DATE + " — using " + DATE + "; if the staging is from another day, pass that date");
}
try {
  const report = await composeReport({editorial, date: DATE, curated, themeName: THEME, meta, discoveriesStaging, predictionDay});
  writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2) + "\n");
  console.log("[merge-report] wrote " + REPORT_FILE + " schema_version=" + report.schema_version + (meta ? " meta=yes stages=" + Object.keys(meta.stages || {}).length : " meta=no"));
  try {
    const shown = [
      ...(report.discoveries?.rising ?? []),
      ...(report.discoveries?.dev_watch ?? []),
    ].map((p) => ({ repo: canonicalRepoKey(p), stars: p.stars ?? 0 })).filter((p) => p.repo);
    if (shown.length) {
      const { added, total, skipped } = appendSeen(shown, DATE);
      if (skipped) {
        console.error("[merge-report] WARN: seen-repos ledger NOT updated (prior state unreadable) — report still written; the picks shown today may re-surface tomorrow");
      } else {
        console.log("[merge-report] seen-repos +" + added + " (total " + total + ")");
      }
    }
  } catch (e) {
    console.error("[merge-report] WARN: seen-repos ledger update failed (report still written): " + e.message);
  }
  // Cross-day url ledger for pulse / market / tech (rpt-1): record what this
  // report showed so Stage 2 stops offering it for 30 days. Same contract as
  // seen-repos above: best-effort, never fails the merge, idempotent on re-merge.
  try {
    const { added, total, skipped } = recordShown(report, DATE);
    if (skipped) {
      console.error("[merge-report] WARN: seen-items ledger NOT updated (prior state unreadable) — report still written; the urls shown today may be offered again tomorrow");
    } else {
      console.log("[merge-report] seen-items +" + added + " (total " + total + ")");
    }
  } catch (e) {
    console.error("[merge-report] WARN: seen-items ledger update failed (report still written): " + e.message);
  }
} catch (e) {
  const invalid = e.name === "ZodError";
  const cause = invalid
    ? ["schema validation failed:", ...e.issues.slice(0, 10).map((i) => "  - " + i.path.join(".") + ": " + i.message)].join("\n")
    : e.message;
  console.error("[merge-report] " + cause);
  writeFileSync(process.env.MERGE_ERROR_LOG, cause);
  process.exit(invalid ? 4 : 2);
}
'
RC=$?
if [ "$RC" -ne 0 ]; then
  exit "$RC"
fi

echo "[merge-report] done."
exit 0
