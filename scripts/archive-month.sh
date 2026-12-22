#!/usr/bin/env bash
# Phase 3 archive job — packages the data branch's reports older than HOT_DAYS
# into monthly tarballs and uploads to GitHub Releases as archive-YYYY-MM tags.
# The local data/reports/ is never read: it also holds reports that were not
# published. After
# successful upload, removes the archived reports from the data branch via
# src/lib/commit.js --remove (which uses git plumbing, never touching main's
# working tree).
#
# Idempotent and self-healing: if the archive-YYYY-MM Release already has both
# assets, nothing is re-uploaded. Any of that month's reports still on the data
# branch (e.g. an earlier run uploaded, then failed at the removal step) are
# removed on the rerun, but only after the existing tarball is downloaded,
# checked against its .sha256 and shown to contain EVERY one of those files.
# A short tarball (some files missing) removes nothing, counts as a partial
# failure (exit 2) and leaves release and branch untouched; repairing such a
# release is an operator action. Re-running on the same day is safe.
#
# Usage:
#   bash scripts/archive-month.sh                  # archive based on today's date
#   bash scripts/archive-month.sh --dry-run        # show what would happen
#   bash scripts/archive-month.sh --ref YYYY-MM-DD # use this as "today" (testing)
#
# Env:
#   HOT_DAYS=60       # reports newer than this stay on data branch
#   ACTIVE_THEME=ai-builder
#   GITHUB_TOKEN      # required for Releases API + git push
#   GITHUB_REPO       # owner/repo (default: bolin8017/ai-daily-report)
#
# Exits:
#   0 success (incl. nothing to do)
#   1 missing dependency / env
#   2 partial failure (some months uploaded, others not)

set -uo pipefail
cd "$(dirname "$0")/.."

DRY_RUN=0
REF_DATE="$(TZ=Asia/Taipei date +%F)"
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --ref) REF_DATE="$2"; shift 2 ;;
    *) echo "[archive-month] unknown arg: $1" >&2; exit 1 ;;
  esac
done

HOT_DAYS="${HOT_DAYS:-60}"
ACTIVE_THEME="${ACTIVE_THEME:-ai-builder}"
GITHUB_REPO="${GITHUB_REPO:-bolin8017/ai-daily-report}"
API_BASE="https://api.github.com/repos/${GITHUB_REPO}"
UPLOADS_BASE="https://uploads.github.com/repos/${GITHUB_REPO}"

if ! command -v curl >/dev/null 2>&1; then
  echo "[archive-month] FATAL: curl not installed" >&2
  exit 1
fi
if [ -z "${GITHUB_TOKEN:-}" ]; then
  echo "[archive-month] FATAL: GITHUB_TOKEN unset" >&2
  exit 1
fi

CUTOFF=$(date -d "$REF_DATE - $HOT_DAYS days" +%F)
echo "[archive-month] ref=$REF_DATE cutoff=$CUTOFF (HOT_DAYS=$HOT_DAYS)"

DATA_REF="refs/remotes/origin/data"
if ! git fetch -q origin "+data:$DATA_REF"; then
  echo "[archive-month] FATAL: cannot fetch the data branch" >&2
  exit 1
fi

ARCHIVABLE=$(
  git ls-tree --name-only "$DATA_REF:data/reports" \
    | grep -E '^20[0-9]{2}-[0-9]{2}-[0-9]{2}\.json$' \
    | sort \
    | awk -v c="$CUTOFF.json" '$1 < c'
)

if [ -z "$ARCHIVABLE" ]; then
  echo "[archive-month] no reports older than $CUTOFF — nothing to do"
  exit 0
fi

# Only fully-elapsed months are archivable. The cron runs on the 1st, so the
# cutoff always lands mid-month; archiving the cutoff month's early days would
# create a partial release that the already-archived skip then honors forever,
# stranding that month's remaining days on the hot branch permanently. The
# cutoff month (and anything later) stays hot until every one of its days is
# past the cutoff on a later run.
CUTOFF_MONTH="${CUTOFF%-*}"
MONTHS=$(echo "$ARCHIVABLE" | sed 's|\(....-..\)-..\.json|\1|' | sort -u | awk -v cm="$CUTOFF_MONTH" '$1 < cm')

if [ -z "$MONTHS" ]; then
  echo "[archive-month] no fully-elapsed months before $CUTOFF_MONTH — nothing to do"
  exit 0
fi
echo "[archive-month] candidate months:"
echo "$MONTHS" | sed 's/^/  /'

WORK_DIR=$(mktemp -d -t archive-month.XXXXXX)
trap "rm -rf '$WORK_DIR'" EXIT

# Token stays off curl argv (argv is world-readable in /proc/<pid>/cmdline
# while each curl runs); the header lives in a 0600 file curl reads via
# -H @file — same hygiene as commit.js keeping the token out of argv.
AUTH_FILE="$WORK_DIR/auth-header"
(umask 077; printf 'Authorization: token %s\n' "$GITHUB_TOKEN" > "$AUTH_FILE")

# --- GitHub API helpers (curl-based, no gh CLI needed) ---

# Looks up the release for tag $1. On 200 sets REL_ID and REL_ASSETS
# (asset name<TAB>id per line). Returns 0 found, 1 not found (404), 2 API
# error — callers must treat 2 as "state unknown", never as "absent".
get_release() {
  local tag="$1"
  local resp code body
  resp=$(curl -sS -w $'\n%{http_code}' \
    -H "@$AUTH_FILE" \
    -H "Accept: application/vnd.github+json" \
    "$API_BASE/releases/tags/$tag") || {
    echo "[archive-month] release-check curl failed for $tag" >&2
    return 2
  }
  code="${resp##*$'\n'}"
  body="${resp%$'\n'*}"
  case "$code" in
    200)
      REL_ID=$(echo "$body" | jq -r '.id // empty')
      REL_ASSETS=$(echo "$body" | jq -r '.assets[]? | [.name, (.id | tostring)] | @tsv')
      if [ -z "$REL_ID" ]; then
        echo "[archive-month] release-check unparseable response for $tag" >&2
        return 2
      fi
      return 0 ;;
    404) return 1 ;;
    *) echo "[archive-month] release-check unexpected HTTP $code for $tag" >&2; return 2 ;;
  esac
}

# Prints the id of the asset named $1 in REL_ASSETS (empty if absent).
asset_id() {
  printf '%s\n' "$REL_ASSETS" | awk -F'\t' -v n="$1" '$1 == n { print $2; exit }'
}

# Downloads release asset id $1 to path $2 through the API (follows the
# redirect to the storage host; the auth header only goes to the API).
download_asset() {
  curl -fsSL \
    -H "@$AUTH_FILE" \
    -H "Accept: application/octet-stream" \
    -o "$2" \
    "$API_BASE/releases/assets/$1"
}

# Verifies the already-published tarball of month $1 contains every file in
# $2 (newline-separated names). Returns 0 only when it is intact (sha256
# matches) and complete; otherwise logs why and returns 1.
verify_release_covers() {
  local ym="$1" files="$2"
  local tar_name="reports-${ym}.tar.gz" sha_name="reports-${ym}.sha256"
  local dl="$WORK_DIR/existing-${ym}"
  local missing total
  mkdir -p "$dl"
  if ! download_asset "$(asset_id "$tar_name")" "$dl/$tar_name" \
    || ! download_asset "$(asset_id "$sha_name")" "$dl/$sha_name"; then
    echo "[archive-month] cannot download existing $tar_name / $sha_name — leaving $ym untouched" >&2
    return 1
  fi
  if ! (cd "$dl" && sha256sum -c "$sha_name" >/dev/null 2>&1); then
    echo "[archive-month] existing $tar_name fails its sha256 — leaving $ym untouched" >&2
    return 1
  fi
  if ! tar -tzf "$dl/$tar_name" > "$dl/members.txt" 2>/dev/null; then
    echo "[archive-month] existing $tar_name is unreadable — leaving $ym untouched" >&2
    return 1
  fi
  total=$(echo "$files" | wc -l)
  missing=$(comm -23 <(echo "$files" | sort) <(sort "$dl/members.txt") | wc -l)
  if [ "$missing" -gt 0 ]; then
    echo "[archive-month] ERROR: release archive-${ym} is short: $missing of $total report(s) still on the data branch are not in its tarball — removing nothing for $ym (repair the release first)" >&2
    return 1
  fi
}

# True if the current REL_ASSETS list contains an asset named $1.
have_asset() {
  printf '%s\n' "$REL_ASSETS" | cut -f1 | grep -qxF "$1"
}

# Deletes every asset in REL_ASSETS. A partially-uploaded release's tarball
# no longer matches the sha256 we are about to upload (gzip output differs
# per run), so stale assets must go before re-uploading the pair.
delete_stale_assets() {
  local name id code
  [ -z "$REL_ASSETS" ] && return 0
  while IFS=$'\t' read -r name id; do
    [ -z "$name" ] && continue
    code=$(curl -sS -o /dev/null -w "%{http_code}" -X DELETE \
      -H "@$AUTH_FILE" \
      -H "Accept: application/vnd.github+json" \
      "$API_BASE/releases/assets/$id")
    if [ "$code" != "204" ]; then
      echo "[archive-month] failed to delete stale asset $name (HTTP $code)" >&2
      return 1
    fi
  done <<< "$REL_ASSETS"
}

# Creates a release; returns the release id on stdout.
create_release() {
  local tag="$1"
  local title="$2"
  local notes="$3"
  local body
  body=$(jq -n --arg tag "$tag" --arg title "$title" --arg notes "$notes" \
    '{tag_name: $tag, name: $title, body: $notes, draft: false, prerelease: false}')
  local resp
  resp=$(curl -sS -X POST \
    -H "@$AUTH_FILE" \
    -H "Accept: application/vnd.github+json" \
    -d "$body" \
    "$API_BASE/releases")
  local id
  id=$(echo "$resp" | jq -r '.id // empty')
  if [ -z "$id" ]; then
    echo "[archive-month] create_release($tag) failed: $resp" >&2
    return 1
  fi
  echo "$id"
}

# Uploads a file as a release asset and verifies the stored size matches the
# local file — an HTTP 2xx alone doesn't prove the asset arrived intact.
upload_asset() {
  local rel_id="$1"
  local path="$2"
  local name resp size local_size
  name=$(basename "$path")
  resp=$(curl -sS -X POST \
    -H "@$AUTH_FILE" \
    -H "Content-Type: application/octet-stream" \
    --data-binary "@$path" \
    "${UPLOADS_BASE}/releases/${rel_id}/assets?name=${name}") || {
    echo "[archive-month] upload_asset($name) curl failed" >&2
    return 1
  }
  size=$(echo "$resp" | jq -r '.size // empty')
  local_size=$(wc -c < "$path")
  if [ "$size" != "$local_size" ]; then
    echo "[archive-month] upload_asset($name) size mismatch (remote=${size:-none} local=$local_size)" >&2
    return 1
  fi
}

PARTIAL_FAILURES=0
SUCCESSFUL_MONTHS=()

for ym in $MONTHS; do
  TAG="archive-${ym}"
  TARBALL="${WORK_DIR}/reports-${ym}.tar.gz"
  CHECKSUM="${WORK_DIR}/reports-${ym}.sha256"

  REL_ID=""
  REL_ASSETS=""
  get_release "$TAG"
  REL_RC=$?
  if [ "$REL_RC" -eq 2 ]; then
    PARTIAL_FAILURES=$((PARTIAL_FAILURES + 1))
    continue
  fi
  if [ "$REL_RC" -eq 0 ]; then
    if have_asset "reports-${ym}.tar.gz" && have_asset "reports-${ym}.sha256"; then
      MONTH_FILES=$(echo "$ARCHIVABLE" | grep "^${ym}-")
      if [ -z "$MONTH_FILES" ]; then continue; fi
      echo "[archive-month] $TAG already archived (both assets present) — verifying it covers the $(echo "$MONTH_FILES" | wc -l) file(s) still on the data branch"
      if ! verify_release_covers "$ym" "$MONTH_FILES"; then
        PARTIAL_FAILURES=$((PARTIAL_FAILURES + 1))
        continue
      fi
      if [ "$DRY_RUN" = "1" ]; then
        echo "[archive-month] DRY-RUN: would remove $(echo "$MONTH_FILES" | wc -l) already-archived $ym report(s) from the data branch"
      fi
      SUCCESSFUL_MONTHS+=("$ym")
      continue
    fi
    echo "[archive-month] $TAG exists but is missing assets — completing it"
  fi

  MONTH_FILES=$(echo "$ARCHIVABLE" | grep "^${ym}-")
  if [ -z "$MONTH_FILES" ]; then continue; fi

  MONTH_DIR="$WORK_DIR/$ym"
  mkdir -p "$MONTH_DIR"
  if ! git archive "$DATA_REF:data/reports" $MONTH_FILES | tar -xf - -C "$MONTH_DIR" \
    || ! (cd "$MONTH_DIR" && tar -czf "$TARBALL" $MONTH_FILES); then
    echo "[archive-month] tar failed for $ym — skipping month (nothing uploaded or removed)" >&2
    PARTIAL_FAILURES=$((PARTIAL_FAILURES + 1))
    continue
  fi
  # Read the tarball back in full and compare members against what we meant
  # to pack: the sha256 below is computed over the tarball itself, so it is
  # self-consistent even for a truncated file — this check is the only thing
  # standing between a corrupt tarball and the data-branch removal.
  if [ "$(tar -tzf "$TARBALL" 2>/dev/null | sort)" != "$(echo "$MONTH_FILES" | sort)" ]; then
    echo "[archive-month] tarball verification failed for $ym — skipping month" >&2
    PARTIAL_FAILURES=$((PARTIAL_FAILURES + 1))
    continue
  fi
  (cd "$WORK_DIR" && sha256sum "reports-${ym}.tar.gz" > "reports-${ym}.sha256")
  echo "[archive-month] built $TARBALL ($(wc -c < "$TARBALL") bytes)"

  if [ "$DRY_RUN" = "1" ]; then
    echo "[archive-month] DRY-RUN: would create release $TAG with assets:"
    echo "  $TARBALL"
    echo "  $CHECKSUM"
    continue
  fi

  NOTES="Monthly archive of daily reports for ${ym}.

Contents: $(echo "$MONTH_FILES" | wc -l) report JSON files.
Theme: ${ACTIVE_THEME}

These reports were active on the data branch through ${CUTOFF}; this
release is the canonical cold-storage location going forward. The CI
build step hydrates the last HYDRATE_MONTHS months back into
data/reports/ so the static site continues to serve them.

Integrity: sha256 attached as reports-${ym}.sha256."

  if [ -z "$REL_ID" ]; then
    REL_ID=$(create_release "$TAG" "Archive ${ym} (${ACTIVE_THEME})" "$NOTES")
    if [ -z "$REL_ID" ]; then
      PARTIAL_FAILURES=$((PARTIAL_FAILURES + 1))
      continue
    fi
  elif ! delete_stale_assets; then
    PARTIAL_FAILURES=$((PARTIAL_FAILURES + 1))
    continue
  fi

  if ! upload_asset "$REL_ID" "$TARBALL" || ! upload_asset "$REL_ID" "$CHECKSUM"; then
    echo "[archive-month] FAILED to upload assets for $TAG — release exists but is empty" >&2
    PARTIAL_FAILURES=$((PARTIAL_FAILURES + 1))
    continue
  fi

  echo "[archive-month] $TAG uploaded"
  SUCCESSFUL_MONTHS+=("$ym")
done

if [ "${#SUCCESSFUL_MONTHS[@]}" -eq 0 ]; then
  if [ "$PARTIAL_FAILURES" -gt 0 ]; then
    echo "[archive-month] no successful uploads, $PARTIAL_FAILURES failure(s)" >&2
    exit 2
  fi
  echo "[archive-month] nothing newly archived"
  exit 0
fi

if [ "$DRY_RUN" = "1" ]; then
  echo "[archive-month] DRY-RUN complete (would have removed ${#SUCCESSFUL_MONTHS[@]} months from data branch)"
  exit 0
fi

REMOVE_PATHS=()
for ym in "${SUCCESSFUL_MONTHS[@]}"; do
  MONTH_FILES=$(echo "$ARCHIVABLE" | grep "^${ym}-")
  for f in $MONTH_FILES; do
    REMOVE_PATHS+=("data/reports/$f")
  done
done

MSG="archive: move $(echo "${SUCCESSFUL_MONTHS[@]}" | tr ' ' ',') reports to Releases (HOT_DAYS=${HOT_DAYS})"

node src/lib/commit.js "$REF_DATE" "$MSG" --remove "${REMOVE_PATHS[@]}"
RC=$?

if [ "$RC" -ne 0 ]; then
  echo "[archive-month] FAILED to remove from data branch (rc=$RC). Releases were uploaded; rerun to clean up data branch." >&2
  exit 2
fi

echo "[archive-month] done: archived ${#SUCCESSFUL_MONTHS[@]} months, removed $(echo "${REMOVE_PATHS[@]}" | wc -w) reports from data branch"

if [ "$PARTIAL_FAILURES" -gt 0 ]; then
  echo "[archive-month] $PARTIAL_FAILURES month(s) failed to upload — rerun to retry" >&2
  exit 2
fi

exit 0
