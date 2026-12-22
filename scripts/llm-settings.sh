#!/usr/bin/env bash
# Shared --settings JSON for the pipeline's headless `claude -p` calls
# (curate.sh, synthesize.sh, check-faithfulness.sh). Sourced, not executed.
#
# Those calls run over prompts that inline untrusted feed text, with the repo
# root as cwd, and their output is published. The repo's .env holds a
# contents-write GitHub token, so an injected instruction must not be able to
# pull it (or any other credential) into a reply. Permission rules are enforced
# by Claude Code, not by the model, and a deny from any source cannot be
# re-allowed by --allowed-tools:
#   https://code.claude.com/docs/en/permissions
#
# - Read(...) deny rules cover Read, Grep and Glob, and also block Edit/Write
#   on the same path. `**/.env` matches at any depth under cwd; `~/` anchors at
#   the home directory.
# - blockReads/WritesOutsideWorkingDirectories confine the file tools to cwd in
#   every permission mode, so the home-directory rules are a second layer.
# - claudeMdExcludes drops two files from the model's context: this repo's
#   CLAUDE.md (developer docs, ~18K tokens) and the operator's user-level
#   CLAUDE.md (coding-agent rules; the theme owns the report's wording). The
#   repo path resolves from the repo root, where run.sh runs every stage;
#   elsewhere that exclude simply matches nothing.

# The pipeline must not inherit the operator's interactive preferences from
# ~/.claude/settings.json. Measured 2026-11-29: an `advisorModel` set there for
# interactive use made every stage consult a second, larger model with its whole
# input (discoveries: $1.01 for the stage model + $4.37 for the advisor; run
# total ~$11.9 against a $3.6 median; curate.discoveries 941 s against 297 s).
# This documented switch ignores any configured advisor
# (https://code.claude.com/docs/en/advisor.md). An inline
# `"advisorModel": null` is NOT an alternative: it fails validation and the
# whole --settings object is then dropped, deny-list included.
export CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1
# Effort is pinned per stage with --effort (see each script). The environment
# variable outranks that flag, so make sure a stray one cannot override it
# (https://code.claude.com/docs/en/model-config.md).
unset CLAUDE_CODE_EFFORT_LEVEL

# Nor may it carry the operator's own context. A session under their config dir
# adds this repo's auto-memory index and the account's email address to every
# prompt (measured 2026-12-22 on a recorded request); those are not files the
# model reads, so the deny-list below cannot stop them. A config dir of the
# pipeline's own has neither. It holds no login, so it needs the setup-token.
# The callers also pass `--setting-sources ""`: no user, project or local
# settings file is loaded, only the JSON below.
export CLAUDE_CODE_DISABLE_AUTO_MEMORY=1
if [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
  export CLAUDE_CONFIG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/ai-daily-report/claude"
else
  echo "[llm-settings.sh] WARN: no CLAUDE_CODE_OAUTH_TOKEN: using the stored login, so prompts carry the account's email address" >&2
fi

llm_settings_json() {
  local deny=(
    'Read(**/.env)' 'Read(**/.env.*)'
    'Read(~/.claude/**)' 'Read(~/.claude.json)' 'Read(~/.hermes/**)'
    'Read(~/.ssh/**)' 'Read(~/.gnupg/**)' 'Read(~/.aws/**)'
    'Read(~/.config/**)' 'Read(~/.docker/**)'
    'Read(~/.netrc)' 'Read(~/.npmrc)' 'Read(~/.git-credentials)'
  )
  local rules="" rule
  for rule in "${deny[@]}"; do
    rules+="${rules:+,}\"$rule\""
  done
  printf '{"claudeMdExcludes":["%s/CLAUDE.md","%s/CLAUDE.md"],"permissions":{"blockReadsOutsideWorkingDirectories":true,"blockWritesOutsideWorkingDirectories":true,"deny":[%s]}}' \
    "$PWD" "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "$rules"
}

# Allow rule that pre-approves edits under one directory only. The path
# anchors: `/x` at the primary working directory, `//x` at the filesystem root.
# Pair it with `--permission-mode dontAsk`, which denies every call that no
# allow rule covers, so a Write anywhere else is refused.
llm_write_rule() {
  local dir="${1%/}"
  case "$dir" in
    /*) printf 'Edit(/%s/**)' "$dir" ;;
    *) printf 'Edit(/%s/**)' "${dir#./}" ;;
  esac
}
