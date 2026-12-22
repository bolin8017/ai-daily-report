#!/usr/bin/env bash
# scripts/drill-fallback.sh — verify fallback chains actually work end-to-end
# by disabling the named providers and checking telemetry confirms fallback
# to a later tier.
#
# Usage:
#   bash scripts/drill-fallback.sh rsshub        # does Jina answer?
#   bash scripts/drill-fallback.sh rsshub jina   # does Firecrawl? (last tier)
#
# A tier is only reached when every tier before it is down, so testing the last
# one takes both. A cloud provider that is not named is switched on, whatever
# .env says. Firecrawl needs FIRECRAWL_API_KEY in the environment and spends
# one credit per source.
#
# Output: prints which sources fell back from tier 0 to which downstream tier,
# plus which sources failed entirely. Useful as a periodic (quarterly) drill
# to make sure cloud fallbacks haven't silently broken.

set -euo pipefail

[ $# -gt 0 ] || set -- rsshub
export SKIP_PUSH=1 JINA_DISABLED=0 FIRECRAWL_DISABLED=0

for provider in "$@"; do
  case "$provider" in
    rsshub)
      # Force rsshub provider to fail by pointing at an unreachable host
      export RSSHUB_URL="https://drill-rsshub-not-real.invalid"
      ;;
    firecrawl) export FIRECRAWL_DISABLED=1 ;;
    jina) export JINA_DISABLED=1 ;;
    *)
      echo "unknown provider: $provider" >&2
      echo "usage: $0 [rsshub|jina|firecrawl]..." >&2
      exit 1
      ;;
  esac
done
echo "[drill] disabled: $*"

node src/collect.js --skip-push 2>&1 | tail -5
echo

DATE=$(date +%F)
TELEMETRY="data/runs/$DATE.json"

if [[ ! -f "$TELEMETRY" ]]; then
  echo "FAIL: no telemetry written to $TELEMETRY" >&2
  exit 1
fi

echo "--- Sources that fell back ---"
jq '.sources[] | select(.tier_used > 0) | {source_id, tier_used, provider, fallback_reason}' "$TELEMETRY"

echo
echo "--- Sources that failed entirely ---"
jq '.sources[] | select(.tier_used == -1) | {source_id, fallback_reason}' "$TELEMETRY"

echo
echo "--- Summary ---"
jq '.summary' "$TELEMETRY"
