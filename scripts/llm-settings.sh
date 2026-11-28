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
# - claudeMdExcludes drops this repo's CLAUDE.md (developer docs, ~18K tokens)
#   from the model's context; the user-level instructions still load. Paths
#   resolve from the repo root, where run.sh runs every stage; elsewhere the
#   exclude simply matches nothing.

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
  printf '{"claudeMdExcludes":["%s/CLAUDE.md"],"permissions":{"blockReadsOutsideWorkingDirectories":true,"blockWritesOutsideWorkingDirectories":true,"deny":[%s]}}' \
    "$PWD" "$rules"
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
