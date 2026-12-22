# CLAUDE.md

This file provides guidance to Claude Code when working with this repository. History, measurements and long-form detail live in [docs/architecture.md](./docs/architecture.md) ("Reference detail moved from CLAUDE.md"); the public overview is [README.md](./README.md).

## Project Overview

An AI-powered daily creative tech brief for **AI engineers who build**, focused since 2026-12-20 on the engine layer under image and video generation (GPU backends, attention, quantization, VAE, offload) and on SSDs in AI systems; LLM / agent / MCP news is general awareness. Every day a Claude Code agent collects signals from GitHub (Trending, topic search, developer activity), Hacker News, Lobsters, Dev.to, Anthropic News, HuggingFace Daily Papers, leaderboards and ~10+ RSS sources, then synthesizes a deep analyst-style brief published to GitHub Pages.

Tone: **senior analyst briefing a busy CTO** (FT / Bloomberg / The Information / Stratechery voice), not corporate marketing. Mechanism over metaphor, specific over generic, builder-oriented action advice over decision-maker strategy talk. The audience is locked to builders (not PMs, founders or decision-makers); the synthesizer prompt's closing self-check catches drift.

## Pipeline

Five stages, run under Hermes cron (07:00 Asia/Taipei) or local operator control. The only cross-day input to the synthesizer is the past predictions due for resolution, in `data/staging/report-context.md`.

- **Stage 1 collect** (`src/collect.js`): pure Node. Fetches sources in parallel, condenses each to ≤8500 tokens, writes `data/staging/` and builds the feeds snapshot. Never commits (Stage 5 commits the snapshot). The native-RSS half comes from one self-hosted Miniflux pull (feeds listed in `themes/<theme>/feeds.opml`); everything else (HN/Lobsters, RSSHub-only `dev-to-top` / `anthropic-news`, `sk-hynix-news`, github-*, leaderboards, mops, hf-trending, arxiv, hf-daily-papers) uses its provider chain; `hf-daily-papers` papers merge into `data/staging/arxiv.json` (tagged by `source`, deduped by arXiv id, ≤15 HF-only per day). Miniflux unconfigured: collect chain-fetches everything. Then the **excellence funnel** (`src/lib/build-discoveries.js`) scores all GitHub items into `data/staging/feeds-discoveries.json` (non-fatal on failure); it is the sole input of the 新發現 tab.
- **Stage 2 curate** (`scripts/curate.sh`): 4 parallel single-turn, tool-less `claude -p` calls (discoveries / pulse / market / tech; `CURATE_MODEL`). `src/curators/_base.js` `buildCuratorPrompt()` inlines the section's staging slice after `themes/<ACTIVE_THEME>/sections/<section>/curator.md`; `curate.sh` writes the reply's JSON to `data/staging/curated/<section>.json` and validates it; the validator then takes each item's `url` and `source` from its staging record (`src/curators/ground-items.js`), because a model retypes urls and gets one wrong now and then, and writes the `<section>.<group>.<index>` prefix of each id. `src/pipeline/stages.js` declares all four curators `required` (non-zero exit fails the stage and blocks merge); `curate.sh`'s own `CRITICAL=(discoveries pulse)` applies only to a no-argument batch run (local `--curate-only`), where market/tech failure logs degraded.
- **Stage 2.5 context** (`scripts/context.sh` → `scripts/hermes/build-report-context.mjs`): builds a bounded `data/staging/report-context.md` from a digest of the curated items and the past predictions due for resolution from `data/predictions.json` (at most 29 a day), each followed by the `evidence:` lines `src/lib/prediction-evidence.js` looked up for it (GitHub releases / stars / commit titles, Hugging Face downloads, the leaderboard ledger; fail-soft, the LLM stages stay tool-less). The only cross-day input to Stage 3.
- **Stage 3 synthesize** (`scripts/synthesize.sh`): one `claude -p` call (`CLAUDE_MODEL`). `scripts/hermes/build-synthesizer-prompt.mjs` inlines curated/*, report-context, the small raw inputs and the EditorialSchema source ahead of `themes/<ACTIVE_THEME>/synthesizer.md` + `quality.md`; large `feeds-*.json` stay on disk for Read / Grep (its only tools). The reply is **only the editorial layer** (lead / signals, `EditorialSchema 2.1-editorial`), extracted to `data/staging/editorial.json`. Stage 3.5 (`scripts/check-faithfulness.sh`) is an optional faithfulness judge.
- **Stage 4 merge** (`scripts/merge-report.sh` → `src/lib/merge.js`): pure Node, no LLM, idempotent. Composes `data/reports/<date>.json` (ReportSchema 2.1) from `editorial.json` + `curated/*.json`. A `source_links` id that resolves to no curated item is dropped and logged, never aborts the report (the synthesizer prompt's cite-or-empty rule is the primary defense). It re-attaches the discoveries funnel signals. It writes no ledger, only stages the prediction one.
- **Stage 5 publish** (`src/pipeline/publish.js`): advances the four ledgers (predictions and leaderboards from staging, seen-repos and seen-items from the report) and pushes report + ledgers + feeds snapshot to `data` (`src/lib/commit.js`). All four go back to the last published state if the push fails, or at the next run if this one was killed during it (`data/staging/ledgers.prev.json`). The day is on record in `data/unpublished.json` (local only) until its push succeeds; `run.sh --full` starts with `publish.js --catch-up`, which pushes what an earlier run could not. Runs only under `run.js --publish`, which `run.sh` passes unless `SKIP_PUSH=1`, so a rehearsal's report is never published, then or later.

`scripts/run.sh` drives the `src/pipeline` DAG sequencer (`run.js` reads `stages.js` + `satisfied()`): Stage 1 → 2 → 2.5 → 3 → 3.5 → 4 → 5. `--full` always starts from collect (`--from collect`), so collect has the same single retry as every other stage; `--resume` skips already-satisfied stages. GitHub Actions deploys the 11ty site to Pages on a push to `main` or on the `repository_dispatch` (type `data-committed`) the production pipeline fires after pushing the report (`data`-branch pushes cannot trigger workflows). Why the LLM stages are bash-invoked `claude -p` rather than Node subprocesses (an old FD / SSE hang) and why editorial and merge are split (32K output-token cap): see architecture.md.

## Branch layout

- **`main`**: human-authored source (code, templates, CI, scripts, config). Bot never pushes here.
- **`data`** (orphan, no shared history with `main`): bot-produced public artifacts only: `data/reports/` (60-day hot window), `data/feeds-snapshot.json` (11ty footer reads it), and the ledgers `data/seen-repos.json`, `data/seen-items.json`, `data/star-history.json`, `data/leaderboard-snapshots.json`, `data/predictions.json` (see State Management). `data/memory.json` is retired. Only the merge + commit step lands artifacts here. Staging is never committed; older reports archive to GitHub Releases.

`src/lib/commit.js` builds commits with git plumbing (`read-tree` into an isolated `GIT_INDEX_FILE`, `write-tree`, `commit-tree`, `push commit:refs/heads/data`): it never checks out `data` or touches main's working tree / index. Its `--remove` mode lets the monthly archive job delete archived reports. In CI the build job checks out `main`, runs `git fetch` + `git checkout refs/remotes/origin/data -- data/`, then hydrates older months from Releases before 11ty.

**Production runtime**: Hermes cron at 07:00 Asia/Taipei (Telegram on failure or notable completion); a monthly job (1st, 05:00 Asia/Taipei) runs `scripts/archive-month.sh`.

## How to Run

| Command | What it does |
|---|---|
| `npm start` | Local dev: `scripts/run.sh` → Stage 1 only (fetch + snapshot + condense, no push, no LLM). |
| `bash scripts/run.sh --full` | Stage 1 → 2 → 3 → 4 (requires host Claude Code login). |
| `bash scripts/run.sh --skip-push` | Stages 1–4; writes outputs to local `data/` but skips commit/push. Inspect the result by reading the files directly (e.g. `jq . data/reports/$(date +%F).json`). |
| `bash scripts/run.sh --analyze` | Stages 2–4 only (assumes `data/staging/` is populated — run Stage 1 first, or hydrate from `data` branch: `git fetch origin data && git checkout origin/data -- data/`). |
| `npm run collect` / `npm run collect:dry` | Direct invocation of `node src/collect.js` with or without `--skip-push`. |
| `npm run analyze` | Alias for `bash scripts/run.sh --analyze` (Stages 2–4 via the sequencer; **no push** by default — use `--full` or clear `SKIP_PUSH` to publish). |
| `node src/fetchers/miniflux.js [--health]` | The only fetcher with a CLI (`--health` runs just the feed-health check). Run another provider standalone with a 3-line `.mjs` importing its exported function under `node --env-file=.env` (see `.claude/rules/node-source.md`). |
| `node src/lib/condense.js` | Standalone mode reads `tmp/*.json`, writes `tmp/*-condensed.json` — useful for debugging the condense budget. |
| `bash scripts/merge-report.sh [DATE]` | Re-run Stage 4 alone against existing `editorial.json` + `curated/*` (debug the merge / dangling-link check without re-invoking the LLM). |
| `bash scripts/run.sh --recover-from <stage>` | Operator escape hatch: re-run `<stage>` + everything downstream, then publish (honors `SKIP_PUSH=1` for a no-push rehearsal). Auto-recovery for transient failures is automatic inside `--full` via the sequencer's `--auto-recover`; this is the manual equivalent. |
| `node --env-file=.env src/ops/production-run.js run --state-dir D [--skip-push] [--recover-from STAGE]` | Production runner (Hermes-facing): drives `run.sh --full` with auto-recovery, then validates / verifies the remote report / dispatches the Pages build, and writes structured state (`latest.json`) under `D`. `status --json` / `monitor` read that state. The runner loads no `.env` itself: without `--env-file` the report is pushed but the Pages dispatch has no `GITHUB_TOKEN`. The Hermes cron wrapper supplies flock + detach + git sync around it (it still passes a `--wiki-root`, which is accepted and ignored). `--recover-from STAGE` drives `run.sh --recover-from STAGE` instead: resume from STAGE reusing finished upstream stages (no re-collect, no re-spent LLM), then the same publish tail. The cheap way to re-publish after fixing a deterministic stage (e.g. `merge`), and `--recover-from publish` pushes a finished report whose push failed. |
| `ACTIVE_THEME=<name> bash scripts/run.sh --full` | Run the pipeline against an alternate theme directory. |
| `npm run build` | Rebuild the static site. Requires `data/` populated locally — either run Stage 1 first, or `git fetch origin data && git checkout origin/data -- data/`. |
| `npm run serve` | 11ty dev server with live reload. |
| `npm test` | Vitest unit tests (schemas, condense, theme loader, merge, scripts, ...). |
| `npm run lint` / `npm run format` | Biome check / format --write. |
| `npm run check:sources` | Verify `docs/data-sources.md` is in sync with `themes/<ACTIVE_THEME>/sources.yaml`. |
| `npm run validate:report` | Validate the newest report in `data/reports/` against the composed `ReportSchema`. |

## Project Structure

```
.
├── src/
│   ├── collect.js            # Stage 1 entry (fetch → condense → snapshot → staging; no commit)
│   ├── fetchers/             # providers/ (one file per provider, self-registered via
│   │                         #   providers/_registry.js), run-chain.js, run-all.js, enrichers/,
│   │                         #   miniflux.js (Miniflux pull + feed health; the only CLI)
│   ├── sources/              # registry.js (base source list), presets.js
│   ├── curators/             # Stage 2 orchestrators (_base.js builds the prompt) + validate-output.js
│   ├── pipeline/             # stages.js (DAG + recovery policy), satisfied.js, run.js (sequencer),
│   │                         #   publish.js (Stage 5) + unpublished.js (reports still owed)
│   ├── ops/                  # production-run.js (Hermes-facing runner), report-gaps.js, stage-results.js
│   ├── schemas/              # Zod schemas: config, staging, editorial, report, curated, items/
│   └── lib/                  # config, theme, sources, scope, condense, snapshot, merge, data-branch,
│                             #   commit, validate, feeds-opml, miniflux-client/-sync,
│                             #   build-discoveries, excellence, star-history, seen-repos,
│                             #   seen-items, leaderboard-snapshots, faithfulness, report-nav,
│                             #   sanitize-report, claude-envelope, ... (see the directory)
├── themes/ai-builder/        # Default theme: theme.yaml, sources.yaml, interests.yaml,
│                             #   feeds.opml, synthesizer.md, quality.md, wording.md,
│                             #   sections/<id>/{manifest.yaml,curator.md,schema.js}
├── scripts/
│   ├── run.sh                # Pipeline entry; --full publishes
│   ├── curate.sh             # Stage 2 (4 parallel claude -p; accepts a section arg)
│   ├── context.sh            # Stage 2.5 (calls scripts/hermes/build-report-context.mjs)
│   ├── synthesize.sh         # Stage 3 → editorial.json
│   ├── check-faithfulness.sh # Stage 3.5 judge
│   ├── merge-report.sh       # Stage 4
│   ├── llm-settings.sh       # Shared --settings (deny rules) for the headless claude -p calls
│   ├── hermes/               # build-report-context.mjs, build-synthesizer-prompt.mjs
│   ├── archive-month.sh, hydrate-archive.sh   # Cold archive to / from GitHub Releases
│   ├── gen-feeds-opml.mjs, miniflux-sync.mjs  # feeds.opml generation / Miniflux provisioning
│   ├── check-data-sources.mjs                 # backs `npm run check:sources`
│   ├── watchdog.sh           # /proc/$PID/io + CPU liveness monitor for claude -p
│   ├── drill-fallback.sh     # Operator drill: disable providers and verify the chain falls through
│   └── sim-section-condense.mjs  # Debug: replay data/staging through the section condense engine
├── site/                     # 11ty templates (Nunjucks): _includes/ (v2/ is current, lens/ is v1 archive), assets/, feed*.njk, archive*.njk
├── docker/aggregator/        # Self-hosted Miniflux + RSSHub + Postgres (Stage 1 native-RSS ingestion); .env gitignored
├── tests/                    # Vitest
├── data/                     # gitignored on main; artifacts live on the `data` branch (reports/, staging/, ledgers)
├── docs/                     # architecture.md, data-sources.md, archive/ (historical), reviews/
├── .github/workflows/deploy.yml  # CI: hydrate archive → lint/test/validate/build → Pages (OIDC)
├── config.json               # Empty placeholder (validated strictly)
├── biome.json
└── eleventy.config.js        # 11ty config (ESM)
```

`.claude/` holds machine settings + rules only; the active pipeline's prompts live under `themes/<ACTIVE_THEME>/`.

## Data Sources

Authoritative per-source list: [docs/data-sources.md](./docs/data-sources.md); run `npm run check:sources` after changing `themes/<ACTIVE_THEME>/sources.yaml`. The base list is `src/sources/registry.js`; the theme's `sources.yaml` adds a `phison_overlay`.

- Each source declares an ordered **provider chain** (e.g. RSSHub → native RSS → Jina Reader → Firecrawl); `run-chain.js` falls through on failure. Native-RSS feeds come from Miniflux (see Environment); HN (Algolia-enriched), Lobsters, Dev.to, Anthropic News and HF Daily Papers stay on chains.
- Per-feed Miniflux settings travel registry → `feeds.opml` attribute → `scripts/miniflux-sync.mjs`: `userAgent` (no feed uses it now) and `blockFilterEntryRules` (RE2 `Field=regex`, drops entries at Miniflux fetch time; the sync reconciles it on existing feeds, the OPML is the source of truth; used by `fastvideo-commits`, the engine-layer commit / release feeds, and the overlay's `vllm-releases` / `lmcache-releases`, which deliver final releases only; an overlay entry in `sources.yaml` replaces the registry entry of the same id, so its rule must sit there; not applied on the chain-fetch fallback).
- **Headline pre-filter**: a registry source with `headlineFilter: true` (`technews-tw`, `money-udn-tech`, `techbang`) reaches the curators only with items whose title contains a `headlines` term of a non-off interest in `themes/<theme>/interests.yaml` (`src/lib/headline-filter.js`; ASCII terms match as whole tokens, case- and width-folded; CJK terms as substrings). It runs in collect on the merged feed items, so it covers the Miniflux pull and the chain fallback; snapshot, source-dates and the funnel still see everything. Per-source `delivered` / `kept` / `dropped` land in the collect log and `metadata.headline_filter`; a source filtered to zero is not degraded. It does not shrink a section slice that is already at the 50K-token ceiling: it changes which items fill it.
- **GitHub Trending**, **topic search** and **developer watch** feed the 新發現 funnel. Trending enrichment must carry `created_at` / `pushed_at` (the free gate drops a repo missing them as `too-old`). Topic search is `topic:X stars:>40 created:>30daysAgo` (`MIN_STARS = 40`; one 100-result call per topic, capped at 2 results per owner, then cut to 25 — README enrichment runs on the kept 25 only, and the per-topic removals land in the run log and the provider's `meta.owner_capped`) over the topics `themes/<theme>/interests.yaml` resolves for the date (`level: core` always on; `rotating` interests take turns in a date-indexed round-robin, `rotation.rotating_per_day` = 8 of the 24 per day, so each is searched exactly 8 days in every 24; 22 core terms + the day's rotating terms = 30–33 search calls a day); `sources.yaml`'s `github_topics` is only the `phison_overlay` scope-tagging input. Developer watch takes each top global + Taiwan developer's newest non-fork repo in a 72h window (scans the newest 5).
- **Leaderboards / MOPS / HF trending / arXiv** are written raw to staging (no condense); the one change is that large TWD / USD amounts in a MOPS `detail` get their 億 / 萬 figure appended (`annotateAmounts`), so no model converts 仟元. **arXiv** (`arxiv-rss.js`): every `arxiv:` keyword of every non-off interest in `interests.yaml` is sent, grouped by the interest's `domain` (`generation` / `efficiency` / `agents` / `storage`; `ARXIV_DOMAINS` in `src/schemas/interests.js`, whose order is the precedence) into one `abs:` query per domain, newest first, 3 s apart (4 requests a day; a domain whose query would pass 2,000 chars is split, never truncated; a keyword with a space or hyphen is sent as a quoted phrase). Categories default to cs.AI / cs.CL / cs.LG / cs.IR / cs.CV; `arxiv_domains.<domain>` in `interests.yaml` overrides a domain's `categories` and `quota` (`storage` adds cs.AR / cs.DC / cs.OS / cs.PF and is capped at 3, from the labelled sample recorded there; `agents` is capped at 4 since 2026-12-20). Papers submitted more than 3 days (`RECENCY_DAYS`) before the newest paper fetched are dropped first, so a thin domain never fills its share with old matches. Then 32 papers are staged: 8 per domain (or its `quota`, a ceiling), a thin, capped or failed domain's unused slots handed to the others one at a time in domain order; a paper matching several domains is kept once under the first and lists them all in `domains`. `meta.domains.<domain>` records `fetched` / `recent` / `staged`. A failed domain query leaves the chain ok and adds `arxiv-cs-ai (1/4 domain queries failed: <domain>)` to `metadata.degraded`. HF Daily Papers merge in afterwards, outside the quotas. Leaderboards are event-driven: a board emits a `tech.benchmarks` item only when, against `data/leaderboard-snapshots.json`, a model entered its top 5 or moved within its top 10. Artificial Analysis needs `AA_API_KEY` (no key: silent skip). A board whose upstream is replaced gets a new ledger key via `cfg.snapshot` in the registry so the first ranking is a silent baseline.

## Schemas (Zod, single source of truth)

| Schema | Validates | Used at |
|---|---|---|
| `ConfigSchema` | `config.json` (empty placeholder; strict — rejects the removed `providers`/`report` fields) | Startup, in `src/lib/config.js` |
| `StagingMetadataSchema` | `data/staging/metadata.json` | `src/collect.js` before writing (Stage 1 → Stage 2 contract) |
| section `schema.js` (per theme section) | each `data/staging/curated/<section>.json` | Stage 2 curators after writing |
| `EditorialSchema` | `data/staging/editorial.json` | `scripts/synthesize.sh` after Stage 3 |
| `ReportSchema` / `buildReportSchema()` | `data/reports/YYYY-MM-DD.json` | Stage 4 merge + `scripts/run.sh` validate |

`buildReportSchema(theme)` composes the report schema at runtime from the active theme's section `schema.js` modules + the static editorial blocks, so adding a section never requires editing `report.js`. **If validation fails, the pipeline aborts** before broken data reaches `_site/`. `ReportSchema` uses `.passthrough()` and optional sub-fields on purpose (LLM output drifts cosmetically); `schema_version` accepts `2` and `2.1`, which render via the same v2 partial. Older v1.x reports render through the legacy lens partial; pre-2026-06-15 v2.1 reports carry `catalog`/`shipped` instead of `discoveries` (`unified.njk` branches on `report.discoveries`).

## Output

- Static HTML built in CI by 11ty, deployed via `actions/deploy-pages` (OIDC artifact, no `gh-pages` branch). Live: https://bolin8017.github.io/ai-daily-report; RSS: `_site/feed.xml`.
- Archive: recent reports on the `data` branch (60-day hot window), older months in GitHub Releases, hydrated back at build time. 11ty generates `_site/archive/YYYY-MM-DD.html` for the newest 400 reports. Prev/next arrows and `/archive/` use the `switchableReports` global (reports with a `discoveries` key; logic in `src/lib/report-nav.js`).

## State Management

Public artifacts are hydrated into the working tree by `.github/workflows/deploy.yml` on each CI build.

- `data/staging/` is **ephemeral** (never committed): condensed feeds, `metadata.json`, `curated/*`, `report-context.md`, `editorial.json`, `feeds-discoveries.json`. `feeds-discoveries.json` carries `candidates` / `watchlist` (read by the discoveries curator and merge) plus a diagnostic-only `rejected[]`.
- Committed to `data` by Stage 5 each run: the report, `feeds-snapshot.json` (CI builds from the `data` branch, so it must be committed or the footer goes stale), and four ledgers, all hydrated in CI:
  - `seen-repos.json`: repo keys shown in 新發現; the funnel excludes them, Stage 5 appends the day's rising + dev_watch picks.
  - `seen-items.json`: `{key: last-shown date}`, 30-day rolling, where a key is the normalized url (an arXiv paper by its id) or `title:<source>|<title>`; Stage 2 drops matching items from pulse / market / tech feeds, `hf_trending` and `arxiv` (leaderboards and mops exempt); Stage 5 records the report's URLs, so a run that never publishes holds nothing back. Cold start seeds from local `data/reports/`.
  - `star-history.json`: per-repo daily star/fork snapshots, 30-day retention, written by Stage 1 (velocity backbone).
  - `leaderboard-snapshots.json`: each board's ranking **as of the last published report**. Collect only diffs against it and stages `leaderboard-snapshots.next.json`; Stage 5 promotes it right before committing (rolled back if the commit fails), so a failed run or `SKIP_PUSH` rehearsal leaves the baseline alone. Equal scores share a rank (`shareTiedRanks`), and a model counts as moved only when the places it covers before and after do not overlap. `_previous` keeps what the boards changed at the last publish looked like before it, so a second run on that date still has an earlier day to compare with.
  - `predictions.json` (`src/lib/predictions.js`): every `signals.predictions` entry ever issued, and since 2026-12-22 the day's contrarian call when it has a date, keyed `<issue date>:<prediction id>`, status `pending` / `hit` / `miss` / `unclear`, plus `closed_reason` (`judged` / `seed_stale` / `expired_unjudged`). Stage 2.5 offers those whose date is over and still inside the 14-day judging window (`STALE_AFTER_DAYS`), at most 29 a day: first, once each, the ones whose text names something code can look up (`src/lib/prediction-targets.js`), then by earliest resolution date; Stage 3 answers in `prediction_updates` (`{id, status, note}`); merge drops ids outside the due set, closes a prediction after 3 `unclear` days, closes whatever is still pending more than 14 days past its date (`judged` if it was ever answered, `expired_unjudged` if never reached), keeps at most 3 new predictions, and writes the day's verdicts + running score (`hit` / `miss` / `unclear` = answered so / `expired` = never answered / `pending`) into the report (`signals.prediction_updates` / `prediction_scoreboard`); unjudged closures only move the score. Nothing is pruned. Advances at publish like the leaderboard ledger (merge stages `predictions.next.json`; Stage 5 promotes, rolls back on a failed commit); cold start seeds from local `data/reports/`, closing what is already past the window as `seed_stale`.
  - A ledger write is refused when the `data` branch state is unknowable (see Re-provisioning).
- **Cold archive**: reports older than `HOT_DAYS` (60) live in Releases as `archive-YYYY-MM` tags (`reports-YYYY-MM.tar.gz` + sha256), made monthly by `scripts/archive-month.sh`.

## Environment

Required:
- `GITHUB_TOKEN` — PAT with `Contents: read/write`. Used by Octokit fetchers and as the commit/push credential (`src/lib/commit.js` injects it as an `http.extraheader` via `GIT_CONFIG_COUNT`, so it never touches `.git/config` or the remote URL). Hermes cron supplies it; locally it comes from `.env`.
- **Claude Code subscription** — `claude -p` in Stage 2/3 draws from the Max subscription (not API billing); credentials live in `~/.claude` on the production host, or in `.env` as `CLAUDE_CODE_OAUTH_TOKEN` (one-year token from `claude setup-token`; wins over the stored login, which ends after about 30 days) with its last day in `CLAUDE_CODE_OAUTH_TOKEN_EXPIRES` (`YYYY-MM-DD`; update both together).
- **Aggregator stack** (Miniflux + RSSHub + Postgres, host networking, `127.0.0.1` only): `docker compose -f docker/aggregator/docker-compose.yml up -d`; provision feeds with `node scripts/miniflux-sync.mjs`. Needs `MINIFLUX_URL` + (`MINIFLUX_USERNAME` + `MINIFLUX_PASSWORD`, or `MINIFLUX_TOKEN`); unset falls back to chain-fetching everything. `rsshub_urls` in `sources.yaml` points at the self-hosted RSSHub (`http://localhost:1200`); only `dev-to-top`, `anthropic-news`, `hackernews`, `hf-daily-papers` use it, falling through to jina/firecrawl.

Optional:
- `RSSHUB_URL` — forces a single RSSHub URL and **disables the fallback list**; local debugging only.
- `REPORT_TIMEZONE` — default `Asia/Taipei`.
- `CLAUDE_MODEL` — Stage 3 model, default `sonnet`. `CURATE_MODEL` — Stage 2 curators, default `haiku`. `FAITHFULNESS_MODEL` — Stage 3.5 judge, same default as `CLAUDE_MODEL`. These are Claude Code aliases that follow the current model of the family; each stage sidecar and `report.meta.model` record the id the alias resolved to. The production host overrides the first two in `.env` (`opus` / `sonnet`), so run-state cost figures reflect that, not these defaults.
- **Pipeline LLM calls are isolated from the operator's own Claude Code setup** (`scripts/llm-settings.sh`): with `CLAUDE_CODE_OAUTH_TOKEN` set they run under the pipeline's own `CLAUDE_CONFIG_DIR` (`${XDG_STATE_HOME:-~/.local/state}/ai-daily-report/claude`), because a session under `~/.claude` puts the operator's auto-memory index and account email into every prompt. Without the token they use the stored login: auto memory is still off, but the email is in the prompt, and the script warns. Either way each stage passes `--setting-sources ""` (no settings file, hook or plugin is loaded, only the inline JSON with the deny-list) and its own `--effort` (curators and judge `medium`, synthesizer `high`), and `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1` is exported.
- `SKIP_PUSH=1` — skip `git push` (also `--skip-push` on `src/collect.js`).
- `ACTIVE_THEME` — default `ai-builder`. `HOT_DAYS` — default `60`. `HYDRATE_MONTHS` — default `12` (months of archive the CI build pulls back).
- `AA_API_KEY` — Artificial Analysis API key (free tier); empty skips that board.
- `AUTORECOVER_RETRY_DELAY_MIN` — default `30`. Minutes the sequencer (`src/pipeline/run.js --auto-recover`) waits before its single retry of a failed retryable stage; `0` retries immediately. `synthesize` exit 2 (editorial missing or failing `EditorialSchema`) retries immediately (`immediateRetryExitCodes` in `stages.js`). A stage whose error is an expired claude login (`isAuthExpiredError`) is never retried: only an interactive `/login` fixes it.

See `.env.example` for all variables.

## Themes

The pipeline reads persona, voice, anti-slop rules, sources and section definitions from `themes/<ACTIVE_THEME>/` (default `ai-builder`). Loader: `src/lib/theme.js` (`loadTheme` / `loadSection` / `listActiveSections`). To swap focus, `cp -r themes/ai-builder themes/<name>`, edit, run with `ACTIVE_THEME=<name>`. A theme swap changes content, not the site: section templates, tab labels and the title are in `site/_includes/`. Adding a section also takes edits in `src/`, `scripts/` and `site/`, listed in architecture.md "Theme workflows".

## CI/CD

`.github/workflows/deploy.yml` runs on (a) push to `main` matching the deploy paths, (b) every `pull_request`, (c) `repository_dispatch` `data-committed` from the production pipeline, (d) manual `workflow_dispatch`. Pushes to `data` do **not** fire it (the orphan has no workflow tree). `build` always runs (checkout `main` → hydrate `data/` → hydrate cold archive via `scripts/hydrate-archive.sh`, best-effort → lint + tests + schema validation + 11ty build); `deploy` runs on every event except `pull_request`. Pages source is **GitHub Actions** (no `gh-pages` branch).

## Notes

- **Scheduling**: Hermes cron (see Branch layout). The repo owns the production runner `src/ops/production-run.js`; the Hermes wrapper history is in `docs/archive/hermes-production-runner.md`.
- **Missed-day detection**: each production run diffs the last 14 calendar days against `origin/data:data/reports/` (`src/ops/report-gaps.js`; fail-soft, unavailable listing records `null`) and lists missing days in the run state (`publish.missing_days`) and the Telegram notice. A hole means that day's cron never fired or failed unrecovered. A report that was finished and only failed to push is not lost: the next run publishes it (`publish.caught_up`). Recover the **same day** with `node --env-file=.env src/ops/production-run.js run --state-dir D` or `--recover-from <stage>`; a day found missing later cannot be regenerated faithfully (staging inputs are gone).
- **Expired-login notices**: a failed run whose error is an expired claude login is headed `ACTION REQUIRED: claude login expired — run /login on the host` (plus `(day N, M reports lost)`), prints the recovery command with the run's own `state_dir`, and re-sends every 4 hours for the rest of its report day (marker `failed-auth-<date>-<HH>`). A successful run with `auth.days_left <= 7` gets one `ACTION REQUIRED: claude login expires in N days` notice per report day (marker `auth-<date>`). With `CLAUDE_CODE_OAUTH_TOKEN` set, the state records `auth.source: token`, the deadline comes from `CLAUDE_CODE_OAUTH_TOKEN_EXPIRES`, and the notices say `claude token` / `claude setup-token` instead; a missing or malformed date is itself announced daily.
- **Re-provisioning a production host**: before the first run on a fresh working tree, run `git fetch origin data` so `refs/remotes/origin/data` exists. The ledger guards (star-history / leaderboard-snapshots / seen-repos / seen-items) refuse to start from scratch when branch state is unknowable; without the ref, `recordSnapshot` and `appendSeen` skip loudly every run and the ledgers never accrue.
- **Degradation reporting**: a run is `succeeded` whenever no *required* stage failed, so `faithfulness` (the only `optional` stage) can degrade and publish an un-audited editorial; a judge `claude -p` exiting non-zero records `judge_failed` + `judge_rc`, one that leaves claims unanswered records `judge_unanswered`, and the stage shows `degraded` with the reason. Both notices name any stage not `ok`/`skipped`. A collect that failed in this run is reported with its cause; otherwise `collectHealth()` re-derives the `collect` entry from `data/staging/metadata.json` (missing or other-day metadata is `failed`). Collect also reads Miniflux `/v1/feeds` (`fetchMinifluxFeedHealth`; `node src/fetchers/miniflux.js --health`): an in-scope feed that is disabled, unchecked >26h, at ≥2 consecutive parsing errors, or absent is recorded in `metadata.miniflux_feed_health` and adds one bounded note to `degraded` (e.g. `miniflux-feeds (1/49 unhealthy: oschina erroring)`; it degrades, never fails). Leaderboards with an upstream date more than 60 days old (`LEADERBOARD_STALE_DAYS`) add `leaderboards (1/4 stale: swebench-live 156d)`. A fetch that succeeded only in part is named the same way: one MOPS venue down (`mops-disclosure (1/2 venues failed: TPEx)`), failed GitHub topic searches, and sources served by a later provider of their chain (`backup-provider (anthropic-news via jina-reader)`).
- **Schema-first**: when changing report sections, update `themes/<theme>/sections/<id>/schema.js` first (the composer picks it up), then the curator prompt, then `site/_includes/v2/section-<id>.njk`.
- **Git push auth**: see `GITHUB_TOKEN`; the archive job's Releases uploads use plain `curl` with the same token.
- **Provider-chain fetchers**: `src/fetchers/providers/*` register providers; theme-aware ones (`rsshub.js`, `github-search-api.js`, `github-developers-api.js`) read `themes/<theme>/sources.yaml` via `getThemeSources()`. `run-all.js` tolerates a fraction of sources failing.
- **Report sections** (schema 2.1, five tabs): **訊號** (signals: focus / sleeper / contrarian / predictions), **新發現** (discoveries: rising / dev_watch), **脈動** (pulse: hn / lobsters / chinese_community / ai_bloggers), **市場** (market: ma / funding / taiwan), **技術** (tech: vendor / models / benchmarks / aidaptiv). Every item has an `audience` tag (`general` | `work` | `both`) (recorded on every item and rendered as a `data-audience` attribute; no filter UI yet) and a stable id that signals' `source_links` point back to; merge validates them.

## Quality bar

- All active `data/*.json` artifacts validate against Zod schemas (staging metadata in `src/collect.js`, editorial in `scripts/synthesize.sh`, the report in merge); drift aborts the run before any commit.
- JS/JSON formatted with Biome (`npm run lint` on every CI run); Vitest runs on `npm test` and in CI; conventional commits encouraged.
- **The theme's synthesizer + quality prompts are the quality lever** (`themes/ai-builder/synthesizer.md` + `quality.md`). They are outcome-oriented, not mechanism-prescriptive: reader persona, good vs slop paragraph examples, ~12 Chinese translation-smell patterns, and a "single slop test" (delete every sentence whose removal loses no specific number / name / version / claim). Calibrated against 4 external reviewers; rationale in architecture.md "Agent prompt as the design surface".
- **Taiwan wording is owned by the theme, not by the operator's `~/.claude/CLAUDE.md`**: `themes/<theme>/wording.md` (Taiwan terms with a 「不用 | 改用」 table, full-width punctuation, no em dash) is inlined verbatim into every curator prompt and the synthesizer prompt. `tests/theme-wording.test.js` fails when a theme prompt's own Chinese breaks it; `src/lib/report-lint.js` counts `em_dash` / `mainland_term` / `halfwidth_punct` from the same table into `report.meta.lint` and the `[merge] lint findings:` log line (non-fatal).
