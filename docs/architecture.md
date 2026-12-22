# Architecture

This is the **canonical system architecture reference** for the AI Daily Report pipeline — the design, components, and end-to-end flow, with diagrams. Read it to see how the system is built and how data moves through it. For day-to-day commands see [README.md](./README.md); for agent-facing operational context and environment setup see [CLAUDE.md](./CLAUDE.md); for the per-source fetch catalogue see [data-sources.md](./data-sources.md). Historical and superseded design/migration docs (including the old Hermes production-runner migration guide) live in [docs/archive/](./archive/).

**Contents:** [Goals](#goals) · [System overview](#hermes--ci-architecture) · [Ingestion](#fetcher-strategy) · [Data flow](#data-flow) · [Four-stage pipeline](#why-four-stages-instead-of-one-analyze-call) · [Schemas](#schema-first-design) · [Prompt design](#agent-prompt-as-the-design-surface) · [Themes](#theme-bundle) · [Storage](#storage-hotcold-split) · [Deploy](#scheduled-deployment-via-hermes-cron) · [Trade-offs](#trade-offs-and-known-issues)

---

## Goals

1. **Highest-quality AI analysis** — use the Claude Max subscription via `claude -p` without API billing.
2. **Minimum self-maintained code** — outsource everything else to well-maintained open source.
3. **Fully automated end-to-end** — from scheduled trigger to live site, no manual steps in the steady state.
4. **Cheap** — hosting costs $0/month (GitHub Pages + GitHub Actions free tier; the report pipeline runs on the existing Hermes host).
5. **Schema-first** — catch shape drift between LLM output and templates at validate time, never at render time.

## Hermes + CI Architecture

```mermaid
flowchart TD
  Timer["Hermes cron @ 07:00 Asia/Taipei<br/>delivery: Telegram on failure/notable completion"] --> Host

  subgraph Host["Hermes host / local repo"]
    CronRun["Hermes job or operator wrapper<br/>loads repo env + Claude auth"]
    CronRun --> Entry["repository working tree<br/>npm ci when needed"]

      subgraph Stage1["Stage 1: Collect (node src/collect.js)"]
        Fetch["fetchMinifluxEntries() — native-RSS half<br/>+ runAll() chains — HN/Lobsters, RSSHub-only, structured"]
        Fetch --> Condense["section-aware condense + buildSnapshot()"]
        Condense --> WriteStaging["write data/staging/* (local staging, not committed)"]
      end

      subgraph Stage2["Stage 2: Curate (scripts/curate.sh)"]
        Curate["4 parallel claude -p (Haiku),<br/>one per section"]
        Curate --> WriteCurated["Write data/staging/curated/<section>.json"]
      end

      subgraph Stage25["Stage 2.5: Context (scripts/hermes/build-report-context.mjs)"]
        Ledger["data/predictions.json<br/>(predictions due)"]
        Ledger --> Context["Write bounded data/staging/report-context.md"]
      end

      subgraph Stage3["Stage 3: Synthesize (scripts/synthesize.sh)"]
        Synth["claude -p (Sonnet)"]
        Synth --> WriteEditorial["Write data/staging/editorial.json only"]
      end

      subgraph Stage4["Stage 4: Merge (scripts/merge-report.sh → src/lib/merge.js)"]
        Compose["composeReport() — no LLM,<br/>idempotent; validate source_links"]
        Compose --> WriteReport["Write data/reports/YYYY-MM-DD.json"]
        WriteReport --> Validate["Zod: ReportSchema"]
        Validate --> CommitReport["commit + push report + feeds snapshot"]
      end

      Entry --> Stage1
      Stage1 --> Stage2
      Stage2 --> Stage25
      Stage25 --> Stage3
      Stage3 --> Stage4
  end

  subgraph Agg["docker/aggregator (self-hosted on host, 127.0.0.1, boot-persistent)"]
    direction LR
    RSSHubBox["RSSHub :1200"] --> MinifluxBox["Miniflux :8080<br/>polls native-RSS feeds 24/7"]
  end
  MinifluxBox -.->|"GET /v1/entries (16d window)"| Fetch

  Timer --> CronRun
  CommitReport --> DataBranch[(data branch<br/>orphan, bot-only — reports + feeds snapshot)]

  CronRun -->|"repository_dispatch<br/>(data-committed) after report push"| GHA[GitHub Actions: deploy.yml]

  subgraph GHACI["GITHUB ACTIONS — hosted, free"]
    GHA --> Hydrate[hydrate data/ from<br/>`data` branch]
    Hydrate --> Lint[lint + test]
    Lint --> RevValidate[schema re-validation]
    RevValidate --> Build[npx @11ty/eleventy → _site/]
    Build --> Upload[upload-pages-artifact]
    Upload --> Deploy[actions/deploy-pages OIDC]
  end

  DataBranch -.-> Hydrate
  Deploy --> Pages[🌐 GitHub Pages CDN]
```

### Where each responsibility lives

| Concern | Where | Why |
|---|---|---|
| **Scheduling** | Hermes cron | Runs where Hermes already has Telegram delivery, session logs and tools. Daily target remains 07:00 Asia/Taipei. |
| **LLM call** | `claude -p` from the repository pipeline | Uses Max subscription (no API billing). It remains the primary LLM subprocess for Stage 2/3; Hermes orchestrates, observes, and reports rather than replacing the curator/synthesizer roles. |
| **Cross-day input** | `data/predictions.json` + bounded `report-context.md` | The synthesizer sees only the past predictions due for resolution, each with looked-up evidence. |
| **Build (11ty)** | CI | Deterministic, no secrets needed, free hosted runner. |
| **Deploy (Pages)** | CI | Official `actions/deploy-pages@v4` is the cleanest path. |

**What we tried first (and why it failed)**: the earlier architecture ran the daily pipeline as a scheduled Claude Code agent task on Anthropic Cloud Runtime (CCR). Two architectural walls:

1. **Nested `claude -p` deadlock** — CCR sessions are themselves `claude` processes, so spawning `claude -p` as a subprocess produced 74-minute SSE keepalive hangs with zero streamed tokens. Small test prompts succeeded (response <10 bytes, streaming channel never strained) which masked the issue until real-payload runs.
2. **10K-token Read-tool limit** — the agent design needed to Read a merged digest of 4 condensed sources (~19-30K tokens total). The Read tool refused anything over 10K per call. Splitting into multiple Reads worked, but by that point the design was hostile to CCR's constraints.

The current Hermes-hosted/local workflow sidesteps both: `claude -p` is the primary subprocess launched from the repository pipeline (no nested cloud runtime), and staging files are read from disk rather than piped through a giant prompt body. The persona/voice/slop rules live in the theme bundle (`themes/ai-builder/synthesizer.md` + `quality.md`) and are assembled into the prompt at invocation time, keeping the voice rules while shedding the agent-loop framing.

## Data flow

```mermaid
sequenceDiagram
  autonumber
  participant Timer as Hermes cron
  participant CronRun as Hermes/operator wrapper
  participant Entry as repository working tree
  participant Collect as src/collect.js
  participant Fetchers as src/fetchers/*
  participant Miniflux as Miniflux (docker/aggregator)
  participant Seq as src/pipeline/run.js
  participant Curate as scripts/curate.sh (Haiku × 4)
  participant Context as scripts/context.sh
  participant Synth as scripts/synthesize.sh (Sonnet)
  participant Faith as scripts/check-faithfulness.sh
  participant Merge as scripts/merge-report.sh
  participant Git
  participant GHA as GitHub Actions
  participant Pages

  Timer->>CronRun: trigger (07:00 Asia/Taipei)
  CronRun->>CronRun: load env / secrets and set workdir
  CronRun->>Entry: run repository pipeline
  Entry->>Entry: git pull origin main when needed
  Entry->>Entry: npm ci when package-lock changed

  Entry->>Seq: node src/pipeline/run.js --from collect --auto-recover --publish

  Note over Seq,Collect: Stage 1: Collect
  Seq->>Collect: node src/collect.js
  Collect->>Fetchers: runAll() — chains only (Miniflux-handled feeds filtered out)
  Fetchers->>Collect: chain items (HN/Lobsters, RSSHub-only) + structured (trending, search, developers, leaderboards, mops, hf, arxiv)
  Collect->>Miniflux: fetchMinifluxEntries() — native-RSS half (16d window)
  Miniflux->>Collect: native-RSS items (mapped by feed.title → source id)
  Collect->>Collect: merge Miniflux + chain items into the feeds bucket
  Collect->>Collect: section-aware condense + buildSnapshot(raw.feeds) → data/feeds-snapshot.json
  Collect->>Collect: write data/staging/* (local staging, not committed)

  Note over Seq,Merge: Stage 2-4: Analyze (curate → synthesize → merge)
  Seq->>Curate: bash scripts/curate.sh <section> (×4 — parallel batch)
  Curate->>Curate: claude -p (Haiku), staging slice inlined after themes/.../sections/<id>/curator.md
  Curate->>Curate: Write data/staging/curated/<section>.json
  Seq->>Context: bash scripts/context.sh
  Context->>Context: build report-context.md from curated items + due predictions
  Seq->>Synth: bash scripts/synthesize.sh
  Synth->>Synth: claude -p (Sonnet), read curated/* + report-context.md + themes/.../synthesizer.md + quality.md
  Synth->>Synth: Write data/staging/editorial.json only
  Seq->>Faith: bash scripts/check-faithfulness.sh
  Faith->>Faith: temporal + attribution audit, soft-repair editorial.json (never-abort)
  Seq->>Merge: bash scripts/merge-report.sh
  Merge->>Merge: composeReport() — editorial + curated → report; validate source_links
  Merge->>Merge: Zod validate ReportSchema
  Merge->>Merge: Write data/reports/YYYY-MM-DD.json
  Seq->>Git: commit + push report + feeds snapshot (x-access-token URL)

  CronRun->>GHA: POST repository_dispatch (data-committed)
  Note over GHA: fired by the Hermes cron production pipeline<br/>right after the push (replaced the old schedule poll)
  GHA->>Git: fetch + checkout origin/data -- data/
  GHA->>GHA: lint + test + validate + 11ty build
  GHA->>Pages: actions/deploy-pages OIDC
  Pages-->>Timer: live in ~30s
```

### Why four stages instead of one analyze call

The pipeline was a single `claude -p` "analyze" stage through early 2026, then briefly a three-stage curate → synthesize split. The current four-stage shape (collect → curate → synthesize → **merge**) is the durable fix for a specific failure that hit on 2026-05-24: the synthesizer, asked to emit the *entire* report (editorial layer **plus** all curated `shipped`/`pulse`/`market`/`tech` content), ran into the 32K output-token cap mid-write and produced a truncated, schema-invalid report.

Raising the cap only buys time — a richer signal day would hit it again. The structural fix is to stop the LLM from re-emitting content it didn't author. So Stage 3 now writes **only** the editorial layer (`lead` / `signals` / `ideation`) to `data/staging/editorial.json` — roughly 3-5K tokens, comfortably under any cap — and Stage 4 (`scripts/merge-report.sh` → `src/lib/merge.js`) mechanically composes the final `data/reports/<date>.json` by stitching `editorial.json` together with the already-validated `curated/*.json` from Stage 2. The merge is pure / deterministic / idempotent (no LLM, no token cap, re-running it yields the same bytes), and it checks that every `source_links` id referenced from the editorial layer resolves to a curated item; an id that doesn't (after slug-suffix–tolerant prefix matching) is dropped and logged rather than aborting the run — the citing item still renders, just without that dead cross-tab anchor. The synthesizer prompt is the primary defense (cite-or-empty, never invent an id); this deterministic drop is the backstop. (Originally a hard abort; relaxed to a degrade on 2026-06-04, after concluding one hallucinated id should not kill a whole day's report — and that CLI structured-output / JSON-Schema enum enforcement is too fragile for these schemas to prevent it at the source.)

A side benefit: the curators (4 parallel Haiku calls, one per section) and the synthesizer (1 Sonnet call) now have cleanly separated jobs. Curators classify and filter raw items into sections cheaply; the expensive model spends its whole budget on the editorial voice rather than transcribing items it was handed.

## Schema-first design

Every data shape is defined once in `src/schemas/` and reused everywhere:

```mermaid
flowchart LR
  Sections[themes/&lt;theme&gt;/sections/*/schema.js] --> Build[buildReportSchema&#40;&#41;<br/>composes ReportSchema]
  Build --> Curators[Curators write to<br/>each section's shape]
  Build --> Validator[Validator at runtime]
  Build --> Tests[Vitest tests]
```

`ReportSchema` is no longer a single static object — it's **composed at runtime** by `buildReportSchema()` (in `src/schemas/report.js`) from the per-section `schema.js` files of the active theme. Adding or removing a report section is therefore a folder-level operation under `themes/<theme>/sections/` rather than an edit to a monolithic schema. This means:

1. When you change a section's `schema.js`, that section's curator prompt should be updated to match (but the composed validator catches it if you forget).
2. When an LLM stage's output drifts (a common LLM problem), validation aborts the pipeline before broken data hits `_site/`.
3. Vitest tests assert that real fixture data passes the schema, catching schema-vs-reality drift on every commit.

**Schema versioning**: post-cutover reports are `schema_version: 2.1`; legacy `2.0` reports (pre-2026-05-24) still validate and render through the same v2 unified partial. `buildReportSchema()` accepts both via a `z.union([z.literal(2), z.literal(2.1)])`, so the archive stays renderable without a migration pass.

**The passthrough trade-off**: `ReportSchema` uses `.passthrough()` at its top level and makes most sub-fields optional. This is deliberate — an LLM's output shape naturally drifts with prompt iteration, and a strict schema would reject valid-looking reports for cosmetic reasons. The templates handle missing fields as empty renders rather than crashes.

## Agent prompt as the design surface

The persona / voice prompt at `themes/ai-builder/synthesizer.md` (with `themes/ai-builder/quality.md`) is the single biggest lever for output quality on this project, and it's designed around a specific philosophy: **outcome-oriented prompting**, not mechanism-prescriptive rule-listing. (Before the 2026-05-24 theme-bundle move these files lived under `.claude/synthesizer.md` and `.claude/daily-report-quality.md`; relocating them into `themes/<theme>/` is what makes swapping the brief's whole focus a single-directory edit — see "Theme bundle" below.)

### Why outcome-oriented

The original prompt was a ~300-line rule book — hard counts (3 ideas, 12-20 shipped items, ≤5 dev_watch per region), length caps (800-1500 chars HTML for lead), banned phrase lists (innovative, ecosystem, leverage, game-changer...). This approach was brittle in three ways:

1. **False positives**: "partner ecosystem with $100M fund" is legitimate industry vocabulary; the banned-phrase list flagged it as slop. Mechanical word filters can't distinguish load-bearing industry terms from corporate marketing filler.
2. **False negatives**: slop isn't limited to 10 words. "This represents a significant step forward for the industry" contains zero banned words but is pure slop. Sentence-level structure patterns (rule-of-three, participial tack-ons, negative parallelisms) matter more than vocabulary.
3. **Over-constraint of judgment**: Claude Opus 4.5/4.6 responds better to "describe the outcome you want" than "enumerate mechanical rules". Hardcoded counts tell the model "hit this number" — not "write what the day's signal richness warrants". Anthropic's own Claude 4.6 best-practices doc explicitly warns against this: *"Tell Claude what to do instead of what not to do"* and *"dial back aggressive language like CRITICAL / MUST"*.

### What the current prompt does instead

The rewrite of Steps 6 (editorial writing) and 7 (self-check) draws on a research round that surveyed:

- `langchain-ai/open_deep_research` — "each section should be as long as necessary"
- `assafelovic/gpt-researcher` — "MUST determine your own concrete and valid opinion. Do NOT defer to general and meaningless conclusions"
- `anthropics/anthropic-cookbook` — query-type triage, "NEVER create a subagent to generate the final report", the `<frontend_aesthetics>` template shape (diagnosis → positive direction → negative specifics → attitude directive)
- `adenaufal/anti-slop-writing` — structural patterns (句長分布、Rule of Three、分詞尾巴、否定對仗) catch slop that vocabulary filters miss; ICLR 2026 Antislop paper finding
- Anthropic Claude 4.6 best practices — positive phrasing, dial back MUSTs, examples over rules
- Stratechery / Latent Space / Pragmatic Engineer / Money Stuff voice analysis — named protagonist openers, transitions by contrast (not connective adverbs), role-anchored action advice

Synthesis principles implemented in the current prompt:

1. **Open with diagnosis, not instructions** — Step 6 starts with "你天然會收斂到『安全、平均、每一天都適用』的寫法" so the model knows *why* every subsequent rule exists
2. **Describe the reader, not the format** — reader is locked as "AI engineer who builds (RAG/VLM/fine-tuning/agent/MCP)", with explicit negative carve-outs ("not a decision-maker; if you catch yourself writing 'discuss with your CTO', stop")
3. **Single slop test** — "delete this sentence; what specific thing does the reader lose?" replaces the entire word blacklist
4. **Positive paragraph examples** — three actual reviewer-praised passages from earlier iterations are embedded as `<example>` blocks to show voice and rhythm, not just describe it
5. **Tier A / Tier B watchlist (not banlist)** — Tier A words (`innovative`, `game-changing`, `cutting-edge`) default to cutting; Tier B words (`ecosystem`, `leverage`, `platform`) only require judgment check
6. **Structural anti-slop** — 5 rules attacking sentence-length uniformity, rule-of-three compulsion, participial tack-ons, negative parallelisms, em-dash overuse
7. **Chinese translation-smell patterns** — 12 specific 翻譯腔 patterns (`被`字句濫用、英式長定語、空間隱喻直譯、`自己` 當 "itself" 殘留, etc.) sourced from a Chinese-language editor external review
8. **Force an opinion, forbid hedging** — "you must take a position. A confident wrong call beats a hedged 'interesting developments to watch'. You can be wrong; you can't be boring"
9. **Role-anchored action advice** — format is "`when you're [specific state] doing [specific thing], [specific code-level action], because [specific reason]`"; generic "consider this trend" is explicitly flagged
10. **Length follows signal** — no character targets; the one length rule is "what can you delete without losing information?"

### External review as calibration

A pre-finalization version of the prompt was audited by four external reviewers (dispatched as separate sub-agents with different personas):

| Reviewer | Role | Caught |
|---|---|---|
| **Tech editor** (FT / Bloomberg / The Information voice) | Editorial quality, attribution, news value | Unverifiable "first-ever" superlative claims, 1-hour cross-vendor benchmark claim that's actually 3 days of engineering, commercial path that ignored legal-tech procurement realities |
| **Chinese-language editor** (天下 / 報導者 / 端傳媒 senior editor) | 翻譯腔, 句長節奏, 套語, 詞彙純度 | 12 specific translation-smell sentences across lead + ideas + signals, "繼續發酵" / "的轉折點" / "結構性切換" half-slop terms, sentence-length flatness in the weakest lead paragraph |
| **Strategy analyst** (Stratechery / McKinsey-style) | Strategic insight quality, prediction scorecard, idea business viability | A fundamental technical error in Idea #1 (MegaTrain CPU-offload being "天作之合" with Apple Silicon unified memory — actually the opposite direction), the biggest missed story of the day (an empty `google/agents-cli` repo that was "the dog that didn't bark"), unfalsifiable compound-OR predictions |
| **Non-AI product manager** (Notion / Linear / Figma tier SaaS PM) | Readability, jargon barrier, bullshit detector, subscribe decision | `arc-xxx-xxx` kebab-case memory slugs leaking into reader-facing prose (9 occurrences), "audience split personality" (report served two masters — builder and decision-maker — and served neither well), "carve-out" English term that's inaccessible to non-AI readers even when they read fluent Chinese |

All 4 reviewers independently flagged **pattern-matching to overconfidence** (e.g., "4 events on the same day is a coincidence, not a trend, unless you can name the mechanism"). Three of the 4 independently praised the same paragraph (an HN-story contrast juxtaposing Anthropic's political statements with unanswered billing tickets). The convergence/divergence matrix resolved directly into prompt rule changes.

### Iteration infrastructure

Prompt iteration happens locally via two complementary paths:

- `bash scripts/run.sh --skip-push` — runs Stage 1 + the analyze stages (curate → synthesize → merge) without pushing, useful for end-to-end validation of a prompt change.
- `bash scripts/run.sh --analyze` — runs the analyze stages only (reuses existing staging data), useful for rapid prompt iteration without re-fetching sources. The inner loop is ~2-3 minutes per prompt tweak.

The theme prompts (`themes/ai-builder/synthesizer.md`, `quality.md`, and the per-section `curator.md` files) are read fresh on every invocation, so editing a prompt doesn't require a rebuild.

**The convergence bar**: "would I personally want to read this report if I wasn't the one writing it?" Three iteration rounds (v1-initial → v2-audience-lock → v3-slug-precision) were needed to reach convergence on the current prompt. That bar survived two later structural refactors — the VM migration's move from a 10-step agent workflow to a direct `claude -p` call, and the 2026-05-24 split that pushed item-classification down to the Haiku curators so the Sonnet synthesizer writes only the editorial voice layer.

## Theme bundle

Everything that defines *this particular brief* — persona, voice, anti-slop rules, source list, section definitions — lives under `themes/<ACTIVE_THEME>/` (default `ai-builder`). Before 2026-05-24 these assets were scattered: the persona prompt under `.claude/lenses/`, the source list and lens overlays inside `config.json`, curator prompts under `.claude/curators/`, section schemas inline in `src/schemas/report.js`, and tab labels hardcoded in templates. Swapping the brief's focus (say, "AI builder" → "ML researcher") meant touching eight-plus files across the repo and was easy to get half-done.

The bundle collapses that into a single directory:

```
themes/ai-builder/
├── theme.yaml        # manifest: persona, model assignment, section list + order
├── sources.yaml      # GitHub topics + RSS/API feed config (moved out of config.json)
├── synthesizer.md    # editorial prompt — persona / voice (was .claude/synthesizer.md)
├── quality.md        # anti-slop rules (was .claude/daily-report-quality.md)
└── sections/<id>/    # one per report section (discoveries, pulse, market, tech)
    ├── manifest.yaml # id, tab label, groups, staging inputs
    ├── curator.md    # this section's curator prompt (was .claude/curators/<id>.md)
    └── schema.js     # Zod sub-schema, composed by buildReportSchema()
```

The loader is `src/lib/theme.js` (`loadTheme` / `loadSection` / `listActiveSections`). The fetcher providers read their source list through `getThemeSources()` rather than `config.json`, and the report schema is composed from the active sections' `schema.js` files. Swapping the focus of the content is `cp -r` the theme dir, edit, and set `ACTIVE_THEME`. The theme does not cover the site (templates, tab labels, title: `site/_includes/`) or the set of sections, which the pipeline names in code; "Theme workflows" lists where. Per-section `partial.njk` files, a `ui-strings.yaml` and `critical` flags were part of the original design, but nothing ever read them, and they were removed on 2026-12-22.

**What stayed in `config.json`**: nothing, as of 2026-07-21 — the `providers` / `report` fields that survived the cutover turned out to be read by no code (the firecrawl / jina providers hardcode their constants) and were removed; the file is an empty placeholder validated strictly at startup. The `sources` and `lenses` blocks that used to live there moved into each theme's `sources.yaml`, because they *are* theme-specific.

## Fetcher strategy

Fetchers are organized as **providers** under `src/fetchers/providers/`, each self-registering with `_registry.js` and run in parallel by `run-all.js`. Sources (RSS routes, GitHub topics, developer lists) come from the active theme's `sources.yaml` via `getThemeSources()`, not from `config.json`.

### Native-RSS ingestion via self-hosted Miniflux (2026-06-06 cutover)

The native-RSS feed half (~37 sources at the cutover, 58 on 2026-12-22: blogs, vendor blogs, Taiwan/Chinese media) is no longer fetched per-source through provider chains. A self-hosted **Miniflux** — fed by a self-hosted **RSSHub**, both in `docker/aggregator/` under host networking and bound to `127.0.0.1` — polls every feed 24/7; Stage 1 does one windowed `GET /v1/entries` pull (`src/fetchers/miniflux.js`) and merges the result into the feeds bucket. The feed list of record is `themes/<theme>/feeds.opml` (generated from the registry by `scripts/gen-feeds-opml.mjs`, provisioned into Miniflux by `scripts/miniflux-sync.mjs`); `collect.js` partitions sources by it — feeds in the OPML come from Miniflux, the rest from chains.

Three motivations: (1) continuous polling removes the per-day-snapshot sparsity (a heavy fetch day no longer collapses a source to one item — the problem [docs/superpowers condense redesign] also targeted); (2) it centralizes feed management + dead-feed visibility instead of hand-maintained chains + a public RSSHub instance list; (3) self-hosting RSSHub removes public-instance drift.

**Carve-outs stay on chains:** HN/Lobsters (Plan X ranks them by native score, which plain RSS/Miniflux cannot carry), the RSSHub-only `dev-to-top` / `anthropic-news`, the very slow `sk-hynix-news` (21–43 s, exceeds Miniflux's fetch timeout), and all structured sources.

**Two design wrinkles worth noting:** (a) Miniflux refuses to fetch loopback addresses (SSRF guard) and rewrites a feed's stored url when it redirects — so RSSHub stays loopback-only for the chain's use, and source identity is carried by tagging each Miniflux feed's *title* with the registry source id and reading it back from `entry.feed.title` (redirect-proof) rather than matching on url. (b) The Miniflux pull window (16 d) must exceed section-condense's widest per-source recency window (14 d), else long-window blogs get pre-starved; precise per-source windowing stays in section-condense. There is no chain fallback for Miniflux-handled feeds — an outage degrades the feed half gracefully; if Miniflux is unconfigured (local dev), collect falls back to chains.

```mermaid
flowchart TD
  OPML["themes/&lt;theme&gt;/feeds.opml<br/>= the feed list of record"]
  OPML -->|"scripts/miniflux-sync.mjs provisions + tags title=source id"| MF["Miniflux :8080<br/>polls 24/7"]
  RH["self-hosted RSSHub :1200<br/>(loopback-only)"] -. "feeds lacking native RSS" .-> MF

  subgraph collect["collect.js — partitions every source by feeds.opml"]
    A["in OPML → fetchMinifluxEntries()"]
    B["not in OPML → runAll() chains"]
    A --> Bucket["feeds bucket"]
    B --> Bucket
  end
  MF -->|"GET /v1/entries (16d window)"| A
  Carve["carve-outs on chains: HN/Lobsters (native score) ·<br/>dev-to-top / anthropic-news (RSSHub-only) · sk-hynix (too slow) ·<br/>github / arxiv / leaderboards / mops (structured)"] --> B
  Bucket --> Cond["section-aware condense → feeds-{pulse,market,tech} slices"]
```

| Provider | Source | Method | Why |
|---|---|---|---|
| `fetchers/miniflux.js` | self-hosted Miniflux REST API | one `GET /v1/entries` pull, mapped by `feed.title` → source id | Native-RSS feeds (58 on 2026-12-22) — 24/7 polling removes per-day-snapshot sparsity; replaces per-source RSS chains |
| `providers/rsshub.js` + `native-rss.js` / `native-json.js` | self-hosted RSSHub + native JSON/RSS | fetch + parse | Only the RSSHub-dependent carve-outs (`dev-to-top`, `anthropic-news`, `hackernews`, `hf-daily-papers`); `rsshub_urls` now points at the self-hosted instance |
| `providers/github-trending-html.js` | github.com/trending | cheerio + Octokit enrichment (README excerpts) | HTML scraping is unavoidable, but cheerio is far more robust than regex |
| `providers/github-search-api.js` | GitHub Search API | Octokit + `created:>30daysAgo` freshness-first query + README enrichment per result (batched 5 at a time) | Returns genuinely fresh topic-matched repos as a candidate source for the 新發現 (discoveries) excellence funnel — not "popular-with-CI-activity" heavyweights |
| `providers/github-developers-api.js` | GitHub Search Users + Repos APIs | Octokit (batches of 5) + README enrichment | Used to be 273 lines of bash + curl + jq; rewritten to reuse Octokit's built-in throttling and retry |
| `providers/hf-trending-json.js`, `leaderboard-html.js`, `mops-twse-openapi.js`, `arxiv-rss.js` | HuggingFace, leaderboards, TWSE MOPS, arXiv | per-source fetch | Theme-specific signal sources; written raw to staging (bypass condense) since payloads are small + structured |

**HN scoring trick**: the front-page list doesn't expose scores, so the HN provider enriches each item's `score` and `comments` via the Algolia API (`src/fetchers/enrichers/hn-algolia.js`) in parallel batches. A separate `providers/hn-firebase.js` covers the Firebase item API.

**github-search freshness rewrite**: the original query was `topic:X stars:>50 pushed:>yesterday`. In 2026, this returned the same long-lived heavyweights every day (langchain 132k★, ShareX from 2013, etc.) because every popular repo has nightly CI commits matching "pushed yesterday". The agent correctly refused to put langchain in "今日上線", so the fetcher was contributing 0 items to shipped. Query rewritten to `topic:X stars:>100 created:>30daysAgo` (the floor was later lowered to 40: `MIN_STARS` in `github-search-api.js`) + README excerpt enrichment + higher per-topic limit (5 → 10). The result (the shipped section was retired on 2026-06-15; these repos now feed the 新發現 funnel): the shipped section then got 3–5 discovery picks per report from repos that haven't reached HN / Trending yet, which is the only way to differentiate the brief from "today's HN front page + github trending".

## Memory model

Cross-day state is a set of small, code-owned ledgers on the `data` branch (see "Staging files and cross-day ledgers"). No LLM writes them. The one that reaches the synthesizer is `data/predictions.json`: Stage 2.5 puts the predictions due for resolution, with looked-up evidence, into the bounded `data/staging/report-context.md`.

Two earlier designs are gone. `data/memory.json` and its `MemorySchema` were an LLM-written blob, removed from the codebase entirely. From 2026-06 to 2026-12 the context also read a tracking file in a local Hermes Wiki directory; nobody maintained it, so the synthesizer was handed the file's own instructions as a "selected tracking item" in 180 of 181 archived contexts (review 2026-12-22, `rpt-18`), and the input was removed.

## Quality tooling

| Tool | Purpose | Why this and not alternatives |
|---|---|---|
| **Biome** | Lint + format JS/JSON | One binary, one config, 10× faster than ESLint+Prettier |
| **Vitest** | Schema smoke tests | Native ESM, native TS, 10× faster than Jest |
| **Zod** | Schema validation | TypeScript-first, single source of truth |
| **Octokit** | GitHub API client | Bundles `@octokit/plugin-throttling` and `@octokit/plugin-retry` by default |
| **cheerio** | HTML parsing | Used in `providers/github-trending-html.js` to replace a regex-based scraper |
| **11ty** | Static site build | Mature, fast, ESM-native, no React/Vue overhead for content sites |

## Deploy

GitHub Pages source: **GitHub Actions** (`build_type: workflow`).

The legacy `gh-pages` branch is no longer used. Build runs in CI via `actions/deploy-pages@v4`, which:

1. Builds `_site/` in a clean Ubuntu runner
2. Uploads as a Pages artifact (signed via OIDC)
3. Deploys atomically (no force-push, no orphan commits)

## Scheduled deployment via Hermes cron

Production runs under **Hermes cron** at 07:00 Asia/Taipei, with Telegram delivery for failures or notable completion. The pipeline runs directly against a working copy of the repository on the Hermes host, which already has Claude Code auth, and repo access — no container and no separate scheduler.

**Pipeline lifecycle:**

**Stage 1 — Collect** (deterministic Node process, `src/collect.js`):

1. Compute today's date in `Asia/Taipei`
2. Partition sources by `feeds.opml`: `runAll()` fetches the chain half in parallel; `fetchMinifluxEntries()` pulls the native-RSS half from Miniflux and merges it into the feeds bucket; degraded sources are tolerated
3. `buildSnapshot(raw.feeds)` — writes `data/feeds-snapshot.json` for 11ty
4. section-aware condense — per-section slices for prompt-size control
5. Write condensed data + metadata to `data/staging/`
6. **No commit here** — Stage 1 only writes staging; commits happen in Stage 5. Staging stays ephemeral, but the `feeds-snapshot.json` it builds is committed by Stage 5 (the 11ty footer needs it at build time). The `data` branch otherwise stays trimmed to reports + `feeds-snapshot.json`.

**Stages 2-4 — Analyze** (`scripts/run.sh` drives the `src/pipeline/run.js` sequencer over three sub-stages):

1. **Curate** (`scripts/curate.sh`) — 4 parallel single-turn `claude -p` subprocesses (`CURATE_MODEL`, default the `haiku` alias), one per section (discoveries / pulse / market / tech). Each gets its staging slice inlined after `themes/<theme>/sections/<id>/curator.md`; the reply's JSON is written to `data/staging/curated/<section>.json` and validated. The sequencer treats all four as required (see CLAUDE.md for the batch-mode exception).
2. **Context** (`scripts/hermes/build-report-context.mjs`) — writes a digest of the curated items and the predictions due for resolution into the bounded `data/staging/report-context.md`.
3. **Synthesize** (`scripts/synthesize.sh`) — one `claude -p` call (`CLAUDE_MODEL`, default the `sonnet` alias). Reads `curated/*` + raw staging + `report-context.md` + `themes/<theme>/synthesizer.md` + `quality.md`, writes **only** the editorial layer to `data/staging/editorial.json`.
4. **Merge** (`scripts/merge-report.sh` → `src/lib/merge.js`) — mechanical, no LLM, idempotent. Composes `data/reports/YYYY-MM-DD.json` from `editorial.json` + `curated/*.json`; a `source_links` id that resolves to no curated item is dropped and logged (the citing item still renders), not aborted.
5. Validate outputs: composed `ReportSchema.parse(report)`.
6. Commit via `src/lib/commit.js` — stages the report + feeds snapshot files, commits as `report: <date> daily creative brief`, and pushes to the `data` orphan branch (git plumbing + `x-access-token:$GITHUB_TOKEN` URL rewrite; never touches `main`'s working tree).
7. The pipeline POSTs a `repository_dispatch` (type `data-committed`) as soon as the push above lands, firing `deploy.yml`, which hydrates `data/` from the `data` branch and deploys to Pages within seconds. The dispatch is needed because the `data` orphan has no `.github/workflows/` tree, so pushes there cannot themselves fire the workflow — and it replaced a `schedule: 0 0 * * *` poll that GitHub drifted by hours, lagging the published site.

**Why Hermes cron instead of GitHub Actions `schedule:`:** GHA schedules run on hosted runners without Claude Code subscription auth, forcing `ANTHROPIC_API_KEY` billing or OAuth secret juggling. Hermes cron runs on the host that already has Claude Code auth, repo access and Telegram delivery.

**Resource budget**: keep pipeline subprocesses bounded with explicit timeouts and failure reporting rather than silent runaway jobs, so a stuck `claude -p` never starves colocated services on the host.

## Storage: hot/cold split

Reports accumulate forever, but the `data` orphan branch is cloned on every container run and every CI build — an unbounded archive there would slow both. So the report store is split:

- **Hot** — the most recent `HOT_DAYS` (default 60) of `data/reports/*.json` plus `data/feeds-snapshot.json` live on the `data` branch, always present after a clone.
- **Cold** — older reports are packed monthly into `reports-YYYY-MM.tar.gz` (+ a `.sha256`) and uploaded to **GitHub Releases** under `archive-YYYY-MM` tags. `scripts/archive-month.sh` runs monthly under Hermes cron, packs the reports as they are on the `data` branch (never the local `data/reports/`, which also holds unpublished ones), removes the now-archived files from that branch, and is idempotent: a month whose Release already has both assets is not re-uploaded, but any of its files still on `data` (a removal that failed last time) are removed once the existing tarball is verified (sha256 + every file present); a short tarball removes nothing and exits 2.

At CI build time `scripts/hydrate-archive.sh` pulls the last `HYDRATE_MONTHS` (default 12) months of cold tarballs back into `data/reports/` so 11ty can paginate them into archive pages. Both scripts talk to the GitHub REST API directly with **curl**, not the `gh` CLI — the production runtime isn't guaranteed to have `gh` installed, and adding it just for an upload wasn't worth the dependency.

This is why Stage 1's bulky staging (condensed source dumps, ~hundreds of KB) and Hermes-derived `report-context.md` stay off the `data` branch: keeping the branch lean and public-only is the point, so only durable public artifacts (reports plus the small, overwritten `feeds-snapshot.json` the 11ty footer reads at build time) belong there.

## Trade-offs and known issues

| Issue | Impact | Mitigation |
|---|---|---|
| **GitHub Trending HTML can change** | github-trending provider returns 0 repos | cheerio is more resilient than regex; `runAll` tolerates degraded sources; schema validator catches empty report and aborts the deploy |
| **Self-hosted aggregator dependency** (Miniflux + RSSHub, `docker/aggregator`) | If the stack is down at collect time, the native-RSS feed half is thin that day | Stage 1 degrades gracefully — the half is listed in `metadata.json → degraded` while HN/Lobsters/shipped/structured still produce a report; `collect.js` falls back to chain-fetching everything if Miniflux is unconfigured. The stack is `restart: unless-stopped` + docker enabled at boot, bound to `127.0.0.1` (not publicly exposed). (Self-hosting was previously rejected as overkill for a once-a-day read; the per-day-snapshot sparsity + public-instance drift changed that calculus on 2026-06-06.) |
| **HN Algolia API is undocumented** | Score enrichment may break | Wrapped in try/catch; missing scores degrade report quality but don't break the pipeline |
| **LLM synthesis is the quality single point of failure** | Schema-invalid output blocks the day | The synthesizer writes only the small editorial layer (no 32K-cap exposure); the merge step composes and validates the report deterministically; Zod validation in the merge stage aborts the run before commit. Yesterday's report stays live. |
| **Hermes cron / host failure** | Report missed for the day | Hermes cron should deliver failures back to Telegram. Manual recovery remains `bash scripts/run.sh --skip-push`, followed by validation before enabling publish. |
| **Push to `data` fails** (network, GitHub) | Report late | The `publish` stage is retried once after `AUTORECOVER_RETRY_DELAY_MIN`. If that fails too the day stays in `data/unpublished.json`, the notice gives the `--recover-from publish` command, and the next run publishes it before it collects |
| **Claude subscription token expires** | `claude -p` calls start failing | `~/.claude` needs to be re-authed; pipeline fails loudly rather than silently degrading. Run `claude setup-token` and update the two `CLAUDE_CODE_OAUTH_TOKEN*` lines in `.env`, or re-run `claude /login` when no token is set. |

## Future work

Things considered but not implemented:

- **Article content extraction with `@mozilla/readability`** — would feed the LLM fuller context than titles alone.
- **Missed-run catchup** — the next morning could detect a missing `data/reports/YYYY-MM-DD.json` from yesterday and produce a two-day brief. In practice the failure mode is rare enough not to justify the complexity yet.
- **Sentry / Better Stack error tracking** — for now `/var/log/ai-daily-report.log` + CI red-X on GHA is enough. Would become useful if the pipeline grew past one-person operations.
- **Prediction tracking dashboard** — separate page rendering historical prediction outcomes. (The per-report scoreboard and resolution loop shipped 2026-11; a standalone history page has not.)

Things considered and explicitly **not** pursued:

- **TypeScript migration** — schemas already give the value TS would add; a half-TS `checkJs` setup existed briefly and caught nothing useful.
- **CHANGELOG.md** — solo personal project, `git log` is the change log (and history is periodically squashed to a single init commit when the project reaches a new "this is what it is now" equilibrium).
- **Split into two newsletters (builder + decision-maker)** — considered after the non-AI PM external reviewer flagged "audience split personality". Rejected in favor of locking the audience to builders only; the README, prompt, and CLAUDE.md all explicitly scope the project to AI engineers who ship code. A separate decision-maker brief would be a fundamentally different product.

## Reference detail moved from CLAUDE.md

These paragraphs used to sit in `CLAUDE.md`. They are kept here verbatim (apart from home paths, relative links, and two edits: the citation of the gitignored design specs and the sentence about `CatalogItem`, now removed) so the root instruction file can stay short. `CLAUDE.md` carries the present-tense rule or command; this section carries the history, measurements and long-form detail behind it.

### Project overview and data-branch detail

An AI-powered daily creative tech brief for **AI engineers who build** (RAG / VLM / fine-tuning / agent / MCP). Every day, a Claude Code agent collects signals from GitHub Trending, GitHub topic search (freshness-first, ≤30-day-old repos), GitHub developer activity, Hacker News, Lobsters, Dev.to, Anthropic News, HuggingFace Daily Papers, and ~10 other RSS sources (Simon Willison, Karpathy, Gary Marcus, Google AI Blog, Phoronix, LWN, etc.), then synthesizes them into a deep analyst-style brief published to GitHub Pages.

The tone is **senior analyst briefing a busy CTO** — FT / Bloomberg / The Information / Stratechery voice — not corporate marketing. Mechanism over metaphor, specific over generic, builder-oriented action advice over decision-maker strategy talk. The audience is deliberately locked to builders (not PMs, not founders, not decision-makers); if a section drifts into "talk to your CTO about vendor strategy" territory, the prompt's Step 7 self-check catches it.

- **`data`** (orphan branch, no shared history with `main`): bot-produced public artifacts — `data/reports/` (rolling 60-day hot window), `data/feeds-snapshot.json` (small, overwritten each run — the 11ty footer reads it at build time), `data/seen-repos.json` (small, append-only cross-day dedup ledger for the 新發現 discoveries section — committed each run; mechanical dedup state, distinct from the retired `data/memory.json` LLM blob), `data/seen-items.json` (small cross-day URL dedup ledger for the 脈動 / 市場 / 技術 tabs, 30-day rolling retention — committed each run; see "State Management"), `data/star-history.json` (append-only per-repo daily star/fork snapshot ledger, 30-day rolling retention — the velocity backbone for the 新發現 tab, committed each run alongside the report), `data/predictions.json` (the prediction ledger — every issued prediction and how it was resolved; see "State Management"), and `data/leaderboard-snapshots.json` (per-board ranking snapshot ledger — each board's ranking as of the last published report, the diff baseline for the event-driven 評測 tab; advanced and committed by the publish stage, hydrated in CI). `data/memory.json` is retired from the active pipeline. Only the publish stage (Stage 5) lands public artifacts here. Staging is not committed; older reports archive to GitHub Releases (see "Storage").

`src/lib/commit.js` builds commits using git plumbing (`read-tree` into an isolated `GIT_INDEX_FILE`, `write-tree`, `commit-tree`, then `push commit:refs/heads/data`) — never checks out the data branch, never touches main's working tree or index. It also has a `--remove` mode (used by the monthly archive job to delete archived reports from the data branch). In CI the build job checks out `main` for code, then `git fetch` + `git checkout refs/remotes/origin/data -- data/` to pull in the recent reports, then hydrates older months from Releases before running 11ty.

### Stage 1-4 detail

- **Stage 1 — collect** (`src/collect.js`): pure Node.js — fetches sources in parallel, condenses each to ≤8500 tokens, builds the feeds snapshot, writes condensed data to `data/staging/`. **Does not commit** — staging is local-only; the feeds snapshot it builds is committed later by Stage 5 for the 11ty footer (see "State Management" in CLAUDE.md). The **native-RSS feed half is ingested from a self-hosted Miniflux** (fed by self-hosted RSSHub; see "Native-RSS ingestion via self-hosted Miniflux" above + `docker/aggregator/`), partitioned by `themes/<theme>/feeds.opml`: feeds listed there come from one Miniflux pull, everything else (HN/Lobsters, the RSSHub-only `dev-to-top`/`anthropic-news`, slow `sk-hynix-news`, and all structured sources — github-*, leaderboards, mops, hf-trending, arxiv) still fetches via its provider chain. If Miniflux is unconfigured (local dev without the stack), collect falls back to chain-fetching everything. GitHub topic search uses a widened net (floor 40 stars, 25 results/topic, 8 rotating topics/day). After recording the star snapshot, Stage 1 runs the **excellence funnel** (`src/lib/build-discoveries.js`) over all collected GitHub items and writes `data/staging/feeds-discoveries.json` (non-fatal if it fails). The excellence score blends velocity / engineering / external-validation with three **behavioral signals** computed for the top ~25 survivors only — commit-continuity (built vs spike-and-abandon), contributor-diversity (team vs one-off, both from `src/lib/github.js` `getRecentCommits`/`getContributors`), and npm weekly-downloads (`src/lib/registry-downloads.js`, public HTTP, no GitHub quota). The enrichment costs ~50 extra GitHub-core calls/day total and is fully fail-soft (missing signals default to 0; omitting the fetchers reproduces the pre-behavioral ranking). This is the sole input to the 新發現 (discoveries) tab: the Stage 2 discoveries curator applies the novelty bar to it, and Stage 4 merge re-attaches its deterministic signals (velocity / excellence / eng) by repo key.

- **Stage 2 — curate** (`scripts/curate.sh`): 4 parallel `claude -p --model haiku` subprocesses (one per section: discoveries / pulse / market / tech). Each is a single turn with no tools: `src/curators/_base.js` `buildCuratorPrompt()` inlines the section's staging slice (the manifest's `inputs`, JSON compacted; discoveries drops the diagnostic `rejected[]`) after its prompt at `themes/<ACTIVE_THEME>/sections/<section>/curator.md`, and `curate.sh` writes the reply's JSON object (`claude-envelope.js json`) to `data/staging/curated/<section>.json`, then validates it. (Until 2026-09-29 the curator Read the files and Wrote the output through tools; each extra turn re-sent the whole accumulated context, ~1M cache-read tokens a day.) Criticality is owned by `src/pipeline/stages.js`, which declares **all four curators `required`** — the sequencer invokes `curate.sh <section>` once per section and a non-zero exit fails that stage, blocking merge. `curate.sh`'s own `CRITICAL=(discoveries pulse)` list applies only to the batch invocation (`curate.sh` with no arguments, i.e. local `--curate-only` reruns), where a market/tech failure logs degraded instead of aborting. The `discoveries` curator (新發現) is a critical core curator: it applies the novelty bar to Stage 1's excellence-funnel output (`data/staging/feeds-discoveries.json`), emitting `{rising, dev_watch}` picks (merge re-attaches the deterministic funnel signals by repo key and ranks). The earlier optional `curate.catalog` stage + the 精選/上線 tabs were retired on the 2026-06-15 cutover; archived reports still carry `catalog`/`shipped` and render via the templates' legacy conditional.

- **Stage 2.5 — context** (`scripts/hermes/build-report-context.mjs`): builds a bounded `data/staging/report-context.md` from a digest of the curated items (with each source's age) plus the brief's own past predictions that are due for resolution (from the repo-owned `data/predictions.json` ledger, at most 29 a day). This is the only cross-day input for Stage 3.

- **Stage 3 — synthesize** (`scripts/synthesize.sh`): single `claude -p --model sonnet` invocation. `scripts/hermes/build-synthesizer-prompt.mjs` inlines curated/*, `data/staging/report-context.md`, the small raw inputs (metadata / leaderboards / mops / hf_trending / arxiv), the source ages of the curated urls and the EditorialSchema source ahead of `themes/<ACTIVE_THEME>/synthesizer.md` + `quality.md`; the large raw feeds (`feeds-*.json`) and the full `source-ages.json` stay on disk for targeted Read / Grep lookups (the only tools it has). The reply is **only the editorial layer**, which `synthesize.sh` extracts (`claude-envelope.js json`) to `data/staging/editorial.json` (lead / signals, `EditorialSchema 2.1-editorial`). It does **not** emit curated sub-groups and no longer reads or writes `data/memory.json` — the editorial/merge split is what fixed the 32K output-token cap on 2026-05-24.

- **Stage 4 — merge** (`scripts/merge-report.sh` → `src/lib/merge.js`): pure Node, no LLM, idempotent. Composes the final `data/reports/<date>.json` (ReportSchema 2.1) from `editorial.json` + `curated/*.json`. Referential integrity is **cured, not enforced by abort** (changed 2026-06-04): a `source_links` id that resolves to no curated item (after slug-tolerant prefix matching) is dropped and logged — the citing item still renders without that dead cross-tab anchor — rather than aborting the whole report. The synthesizer prompt is the primary defense (cite-or-empty, never invent an id); this deterministic drop is the backstop. Merge also re-attaches the discoveries funnel signals (via `buildDiscoveriesSection`) and stages the day's prediction ledger. It writes no published ledger.

`scripts/run.sh` drives the `src/pipeline` DAG sequencer (`src/pipeline/run.js`, which reads `stages.js` + `satisfied()`): Stage 1 → 2 → 2.5 → 3 → 3.5 → 4 → 5, skipping already-satisfied stages on `--resume`. `--full` runs it as `--from collect --auto-recover`, so every stage runs again even on a second run the same day. Until 2026-12-22 `run.sh` started collect itself, before the sequencer: a collect that exited non-zero ended the day at once, although `stages.js` declares a retry for it (review 2026-12-22, `ops-11`). There is one recovery pass per run, so a stage that fails after collect used it is not retried.

**Stage 5 — publish** (`src/pipeline/publish.js`): advances the four ledgers that say what readers have been given, then pushes the report, the ledgers and the feeds snapshot with `src/lib/commit.js`. `predictions.json` and `leaderboard-snapshots.json` come from what merge and collect staged; `seen-repos.json` and `seen-items.json` follow from the report itself. Before advancing them it saves all four to `data/staging/ledgers.prev.json` and restores that copy when the push fails, or at the start of the next publish when the run was killed in between. Until 2026-12-22 merge wrote the two seen ledgers and nothing undid that: after the failed push of 2026-11-30, 10 repos were excluded for good and 45 of 46 urls for 30 days although no reader had seen them (`ops-10`). It is a sequencer stage since 2026-12-22, so it has the retry, the state entry and the notice every other stage has. Before that it was shell code after the sequencer: on 2026-11-30 a single DNS error there lost a finished report, and neither the notice nor the next run said or did anything about it (review 2026-12-22, `ops-9`). A day is recorded in `data/unpublished.json` before its first push and struck off after a successful one, and `run.sh --full` starts with `publish.js --catch-up`. At that point the staging is still the owed day's, so all its ledgers go out with it; once a later day has replaced the staging, the owed report is pushed with the two seen ledgers only. The record states an intention, so a `--skip-push` report, which also exists locally and not on `data`, is never picked up. A report that no longer validates is given up with a warning, because one invalid file fails the whole site build.

The earlier `FEATURE_NEW_PIPELINE=0` lens-based single-stage path has been removed; the v1.x reports it produced before 2026-05-22 still live on the `data` branch and render through the templates' legacy lens partial.

GitHub Actions deploys the 11ty site to Pages on a push to `main` (code/site changes) or on a `repository_dispatch` (type `data-committed`) the Hermes cron production pipeline fires after committing the day's report to the `data` branch (`data`-branch pushes can't trigger workflows themselves).

**Why stages split from one process**: the original `pipeline.js` called `claude -p` as a subprocess from Node.js, which hung indefinitely due to FD table / SSE keepalive interactions. Splitting the LLM stages into bash-invoked `claude -p` calls (no Node parent) avoids the hang and gives the agent native tool access (Read/Write) instead of piping 50KB+ through the prompt body. The later editorial/merge split (Stage 3 → Stage 4) additionally keeps LLM output small (~3-5K tokens) so it never hits the output-token cap.

### Source family detail

Sources are fetched through **per-source provider chains** (`src/fetchers/providers/*` + `run-chain.js` / `run-all.js`): each source declares an ordered chain of providers (e.g. RSSHub → native RSS → Jina Reader → Firecrawl) so one provider failing falls through to the next. The base source list lives in `src/sources/registry.js`; the active theme's `sources.yaml` adds a `phison_overlay` (Phison-specific feeds + topics) on top.

- **Community feeds**: native-RSS sources (Simon Willison, Karpathy, Gary Marcus, Google AI Blog, Phoronix, LWN, Chinese-community + Taiwan-media, etc.) are ingested via **self-hosted Miniflux** (see "Aggregator ingestion"). Hacker News (enriched via Algolia for scores/comments), Lobsters, Dev.to, Anthropic News, and HuggingFace Daily Papers stay on provider chains (score-bearing or RSSHub-only), the RSSHub ones now via the self-hosted RSSHub.

  A feed can carry a **per-feed `user_agent`** for a host that serves its feed only to a browser UA: the UA travels registry `userAgent` → `feeds.opml` (`userAgent` attribute) → Miniflux's feed `user_agent` via `scripts/miniflux-sync.mjs`. No feed uses it at present — its one user, `reddit-stablediffusion`, was retired on 2026-11-28 when Reddit's `.rss` endpoints started answering 404 (not established whether for every client or only this host's IP).

  A feed can also carry a **per-feed `block_filter_entry_rules`** (Miniflux's `Field=regex` rule, RE2), which drops matching entries when Miniflux fetches, before collect sees them. It travels the same path: registry `blockFilterEntryRules` → `feeds.opml` attribute → `planMinifluxSync()` → `scripts/miniflux-sync.mjs`. Unlike `user_agent`, the sync also reconciles it on feeds that already exist (`PUT /v1/feeds/{id}` whenever Miniflux's value differs from the OPML, `''` clears it), so the OPML is its source of truth. Also used by the engine-layer feeds and by `vllm-releases` / `lmcache-releases` (final releases only), whose rules live in the theme's `sources.yaml` because an overlay entry replaces the registry entry of the same id. `fastvideo-commits` uses it to drop `[bugfix]`/`[docs]`/`[ci]`/`[chore]`/`[refactor]`/merge commits (48 of the 100 titles measured 2026-09-29). Not applied on the chain-fetch fallback when Miniflux is unconfigured.

  A source can instead opt into the **headline pre-filter** (`headlineFilter: true` in the registry; today `technews-tw`, `money-udn-tech`, `techbang`). These are general news desks: about 77, 87 and 17 headlines a day, of which the curators picked 3.0%, 3.1% and 2.0% over 61 reports (2026-09-20 → 2026-11-28). Collect keeps an item from such a source only when its title contains a `headlines` term of a non-off interest in `themes/<theme>/interests.yaml` (`headlineTerms()` in `src/lib/interests.js`, matcher in `src/lib/headline-filter.js`): an ASCII term matches as a whole token after NFKC + lower-casing (`AI` matches `ＡＩ` and `AI伺服器`, not `Air`), a term with a CJK character matches as a substring. Measured on those 61 reports against the 11,281 titles Miniflux stored for the three feeds, it keeps 323 of the 328 picked items (recall 97.6% / 100% / 95.2% for money-udn-tech / technews-tw / techbang) and drops 60.0% / 43.0% / 44.5% of the delivered titles. Dropping the bare term `AI` would raise the drop rate to 68.2% / 57.3% / 56.6% but lower recall to 95.2% / 94.3% / 85.7%, so it stays. The description is not matched: with it recall is 100% but the drop rate falls to 49.7% / 38.7% / 28.4%.

  It runs in collect rather than as a Miniflux keep rule (`keep_filter_entry_rules`, which the local 2.3.2 instance supports) for four reasons: Miniflux rules are not applied on the chain-fetch fallback; an entry Miniflux rejects is never stored, so a vocabulary gap can be neither counted nor re-judged later; RE2 has no width folding; and the vocabulary would have to be copied into `feeds.opml` and synced to the live instance on every change. The filter is applied to the merged feed items right before the section slices are built, so `feeds-snapshot.json`, `source-dates.json` and the discoveries funnel still see every item. Per-source `delivered` / `kept` / `dropped` counts (over the whole collect pull, up to 16 days on the Miniflux path) go to the collect log and `metadata.headline_filter`; a source filtered down to zero is not listed in the slice's `degraded`, and an unloadable vocabulary lets the feeds through unfiltered. One limit: the market slice already sits at section-condense's 50K-token ceiling, where the trim cuts the largest sources back to their newest ~37 items each. Replaying 2026-11-28 with the three feeds' full in-window entries, the market prompt went from 166.8 KB to 165.3 KB: the filter changes which items fill the ceiling (the newest 38 of 169 on-topic money-udn-tech headlines instead of the newest 37 of all 480), not how large the prompt is.

- **GitHub Trending** (`github-trending-html.js`): scrapes `github.com/trending`, enriches each repo via Octokit. Also one of the GitHub candidate sources feeding the **新發現** excellence funnel — the enrichment must carry `created_at` / `pushed_at`, since the funnel's free gate drops a repo missing them as `too-old` rather than treating them as unknown.

- **GitHub topic search** (`github-search-api.js`): freshness-first `topic:X stars:>40 created:>30daysAgo` + README excerpt; one of the GitHub candidate sources feeding the **新發現** excellence funnel. Topics come from `themes/<theme>/interests.yaml` via `src/lib/interests.js` — each interest declares `level: core` (always on) or `rotating` (date-indexed round-robin; `rotation.rotating_per_day` in that file, currently 8 of 19, is how many take their turn each day). The `github_topics` list in `sources.yaml` is only the `phison_overlay` scope-tagging input (`src/lib/scope.js`), not the search topic source.

- **GitHub developer watch** (`github-developers-api.js`): top global + per-region (Taiwan) developers' newest **non-fork** repo within a 72h window → feeds the **新發現** funnel's `dev_watch` group (the funnel routes `source: 'github-developers'` items there). It scans the newest 5 rather than the newest 1 — same single listing call — because a fork at the top used to be the only repo seen for that developer, hiding what they actually built (the funnel's `freeGates` rejects forks anyway).

- **arXiv keyword queries** (`arxiv-rss.js`): every `arxiv:` keyword of every non-off interest in `interests.yaml` is sent, grouped by the interest's `domain` (`generation` / `efficiency` / `agents` / `storage`; `ARXIV_DOMAINS` in `src/schemas/interests.js`, whose order is the precedence) into one `abs:` query per domain, newest first, 3 s apart (4 requests a day; a domain whose query would pass 2,000 chars is split, never truncated; a keyword with a space or hyphen is sent as a quoted phrase). Categories default to cs.AI / cs.CL / cs.LG / cs.IR / cs.CV; `arxiv_domains.<domain>` in `interests.yaml` overrides a domain's `categories` and `quota` (`storage` adds cs.AR / cs.DC / cs.OS / cs.PF and is capped at 3, from the labelled sample recorded there). Papers submitted more than 3 days (`RECENCY_DAYS`) before the newest paper fetched are dropped first, so a thin domain never fills its share with old matches. Then 32 papers are staged: 8 per domain (or its `quota`, a ceiling), a thin, capped or failed domain's unused slots handed to the others one at a time in domain order; a paper matching several domains is kept once under the first and lists them all in `domains`. `meta.domains.<domain>` records `fetched` / `recent` / `staged`. A failed domain query leaves the chain ok and adds `arxiv-cs-ai (1/4 domain queries failed: <domain>)` to `metadata.degraded`. HF Daily Papers merge in afterwards, outside the quotas.

- **Leaderboards / MOPS / HF trending / arXiv**: structured fetchers written raw to staging (no condense step). Leaderboards are **event-driven**: BFCL, LMArena, SWE-bench-Live, GPQA Diamond (Epoch), tau2-bench, GAIA, Artificial Analysis Intelligence Index — each board emits a `tech.benchmarks` item only when, against the last published report's snapshot (`data/leaderboard-snapshots.json`), a model entered its top 5 or moved within its top 10; frozen or unchanged boards stay silent. GAIA uses `hyparquet` for parquet decode. LMArena reads the official HF dataset the same way (`overall` category); SWE-bench-Live ranks whichever of its `verified` / `lite` sets has the newest submission. Artificial Analysis requires `AA_API_KEY` and is fail-soft (no key → silent skip: the provider reports ok with `meta.skipped`, so it is not listed as degraded; an HTTP error with a key present does fail the board, with the status in the error). A board whose upstream or ranked subset is replaced gets a new ledger key via `cfg.snapshot` in the registry (`lmarena-hf`, `swebench-live-v2`): bench name and url stay, and the first ranking under the new key is a silent baseline rather than a fake "new top-5". OCRBench / Aider Polyglot / SWE-bench main board were removed (data stale / never surfaced); HLE (Epoch) was removed 2026-11-28 (Epoch's ECI CSV no longer carries an `HLE` benchmark); LiveBench was removed 2026-11-28 (upstream newest table `table_2026_06_25.csv`, repo last commit 2026-07-06, frozen five months).

### Schema versions

Note: `ReportSchema` uses `.passthrough()` at the top level and makes most sub-fields optional. This is intentional: the LLM output shape drifts slightly. A strict schema would reject cosmetically varied but semantically valid reports. `schema_version` accepts both `2` (legacy, pre-2026-05-24) and `2.1` (post-cutover editorial+merge); both render via the same v2 unified partial.

### Output and archive navigation

- **Archive:** recent `data/reports/YYYY-MM-DD.json` live on the `data` branch (60-day hot window); older months archive to GitHub Releases and are hydrated back at build time. 11ty pagination generates `_site/archive/YYYY-MM-DD.html` for the most recent 400 reports; all reports kept permanently (hot on branch, cold in Releases). Readers reach past days through prev/next arrows in the header plus an index at `/archive/`, both driven by the `switchableReports` global — the subset of `archiveReports` whose `discoveries` key is present, i.e. the reports that render in the current layout. Selection logic is `src/lib/report-nav.js` (`selectSwitchable` / `neighborsOf` / `groupByMonth`), tested in `tests/report-nav.test.js`. Both globals derive from one array, so a navigable date always has a generated page. Pre-cutover reports still render at their URLs but are not listed.

### Staging files and cross-day ledgers

Public artifacts are hydrated into the working tree by `.github/workflows/deploy.yml` on each CI build.

- `data/staging/report-context.md` — bounded per-run context generated for Stage 3. It is staging-only and not committed.

- `data/reports/YYYY-MM-DD.json` (on `data` branch, 60-day hot window) — daily reports composed by Stage 4. 11ty reads this directory to generate archive pages.

- `data/staging/` — **ephemeral** (not committed). Holds Stage 1 condensed files + `metadata.json` + Stage 2 `curated/*` + Stage 2.5 `report-context.md` + Stage 3 `editorial.json`.

- `data/feeds-snapshot.json` — rebuilt each Stage 1 run and **committed by Stage 5** (small, overwritten daily). The 11ty footer source-status pills + community feed lists read it at build time, and CI builds from the `data` branch, so it must be committed or the footer renders a stale snapshot.

- `data/seen-repos.json` — append-only cross-day dedup ledger for the 新發現 discoveries section. **Committed by Stage 5** each run alongside the report. Contains the canonical repo key of every repo shown in past discoveries items; the excellence funnel (`src/lib/build-discoveries.js`) excludes repos already in this set before building the candidate pool, so the curator only ever sees unseen repos, and Stage 5 (publish) appends the day's shown picks (rising + dev_watch) back to the ledger. Mechanical dedup state — distinct from the retired `data/memory.json` LLM intelligence blob.

- `data/seen-items.json` — cross-day URL dedup ledger for the 脈動 / 市場 / 技術 tabs (`src/lib/seen-items.js`), the URL-keyed sibling of `seen-repos.json`. Shape `{ "<key>": "<YYYY-MM-DD last shown>" }`, 30-day rolling retention (pruned on write). An item has two keys: its normalized url (an arXiv paper by its id, whatever the version) and `title:<source>|<normalized title>`, because some sites serve one article at several addresses. Both come from the staging record, not from the curator's reply (`src/curators/ground-items.js`). Rule: a URL shown in a published report is not offered to the Stage 2 curators again for 30 days. Stage 2 (`buildCuratorPrompt()` in `src/curators/_base.js`) drops matching items from `feeds-{pulse,market,tech}.json`, `hf_trending.json` and `arxiv.json` before inlining them, keyed on the staging `metadata.json` date — an entry dated the report date itself filters nothing, so a same-day re-run keeps its own picks; one `[seen-items] <section>: dropped N …` line per section lands in the curate log. Exempt: `leaderboards.json` / `tech.benchmarks` (a board re-emits the same board URL on every ranking change) and `mops.json` / `mops.twse.com.tw` URLs (every filing of one company shares its disclosure-page URL). Stage 5 (publish) records the report's pulse / market / tech URLs and **commits it** with the report. Cold start (no ledger locally or on the `data` branch) seeds from the last 30 days of local `data/reports/`; when the branch state is unknowable the write is refused, as for `seen-repos.json`.

- `data/star-history.json` — append-only per-repo daily star/fork snapshot ledger (the velocity backbone for the 新發現 tab). **Committed by Stage 5** each run alongside the report; **hydrated in CI** from the `data` branch. 30-day rolling retention. Written by Stage 1 (`src/lib/star-history.js`) from numbers already in the fetched payloads — zero extra GitHub API.

- `data/predictions.json` — the prediction ledger (`src/lib/predictions.js`): every `signals.predictions` entry a report issued, and since 2026-12-22 its contrarian call (title plus how to check it, when it has a resolution date), keyed `<issue date>:<prediction id>`, with `resolution_date`, status (`pending` | `hit` | `miss` | `unclear`), `resolved_on`, the resolution `note` and `closed_reason` (`judged` | `seed_stale` | `expired_unjudged`). It closes the loop that was open until 2026-11: the synthesizer wrote about six dated predictions a day and never saw them again, so none was ever scored. Stage 2.5 lists the due ones in `report-context.md` (resolution date over, still pending, still inside the judging window, `MAX_DUE_PER_DAY` = 29; those naming a repo, model or leaderboard that code can look up come first, once each, then earliest resolution date; one answered `unclear` goes to the back) and puts the looked-up evidence under each; Stage 3 returns one `{id, status, note}` verdict per listed prediction in `signals.prediction_updates`, answering `unclear` when the day's inputs do not settle it; Stage 4 drops a verdict whose id is not in that day's due set, applies the rest, closes a prediction as `unclear` after `UNCLEAR_LIMIT` = 3 unclear answers on separate days, and keeps at most `MAX_NEW_PREDICTIONS` = 3 new predictions. **The queue is bounded by a judging window, not by the cap**: a prediction can only be judged from material near its resolution date, and the model favours month-end dates (98 due on 2026-11-30 and 380 on 2026-12-31 in the production host's reports), so any prediction still without a hit / miss verdict more than `STALE_AFTER_DAYS` = 14 days after its date is closed at merge as `unclear`: `closed_reason: judged` if the synthesizer ever answered it, `expired_unjudged` if it was never reached. The daily cap (`MAX_DUE_PER_DAY` = 29) is sized so that the largest lump, 383 predictions due on 2026-12-31, is offered in full: a simulation on the 2026-12-22 ledger leaves 227 never offered at 12 a day, 3 at 28 and none at 29. Until 2026-12-22 the ledger stored answered ones as `expired_unjudged` too (111 entries); the score counts them by `unclear_on`. The same rule runs at cold start (`seed_stale`) for everything that fell due before the ledger existed. The report stores the day's verdicts (`signals.prediction_updates`) and the running score (`signals.prediction_scoreboard`: `hit` / `miss` / `unclear` — answered so — / `expired` — closed without ever being answered — / `pending`), so an archive page never changes afterwards; unjudged closures move the score and are never listed as resolved. Like `leaderboard-snapshots.json` the ledger advances at publish, not at merge: merge stages `data/staging/predictions.next.json`, and the publish stage promotes it right before the commit and restores the old one if the commit fails — a verdict is a published fact, so a `--skip-push` rehearsal must not leave one behind. Applying a day first undoes that day's own effects (verdicts and expiries; not a seed closure), which makes a same-day re-merge or re-publish idempotent. No retention pruning; cold start seeds from the reports in local `data/reports/`. **Evidence lookup** (`src/lib/prediction-targets.js` + `prediction-evidence.js`, 2026-12): 17 of the first 22 verdicts closed `unclear` because Stage 3 only sees the day's feeds, so an outcome that happened earlier in the window was invisible (LMCache v0.5.9 was out for 11 days when its prediction was closed). Stage 2.5 now fetches, per due prediction, the GitHub releases and matching commit titles between its issue and resolution dates, the star count on the resolution date (from `star-history.json`), Hugging Face download counts and the recorded leaderboard top 10. The judge stays tool-less: the model reads evidence and never chooses what to fetch. Measured 2026-12-20 on the 505 pending predictions due by 2027-01-31, about 30% name something this can look up; outcomes only a news story reports still end `unclear`, which is why the synthesizer prompt now asks for new predictions on checkable subjects.
- `data/leaderboard-snapshots.json` — per-board ranking snapshot ledger (the cross-day diff backbone for the event-driven 評測 / `tech.benchmarks` tab). Shape: `{ "<bench>": [{ model_id, rank, score, ... }], "_previous": { date, rankings } }`. It holds each board's ranking **as of the last published report** and advances only at publish: collect diffs against it without writing it and stages the fresh rankings in `data/staging/leaderboard-snapshots.next.json` (ephemeral); the publish stage promotes staging into the ledger (`promoteSnapshots` — per-board merge, so a board that failed keeps its entry; atomic, idempotent) right before committing, and rolls it back if the commit fails. A failed run or a `SKIP_PUSH` rehearsal therefore leaves the baseline alone and the next run still reports the rank changes. A promotion keeps the rankings it replaces under `_previous` with its date, and a second full run on that date compares with those, so it reports the same changes as the first; the next day's promotion overwrites them. Ranks are shared between equal scores (1, 2, 2, 4), and a rank change is reported only when the places a model covers before and after do not overlap: joining, leaving or being reordered inside a tie is not movement (before 2026-12-22 ties were ordered by the upstream's row order and published as rises and falls). **Committed by the publish stage** each run (only when populated); **hydrated in CI** from the `data` branch.

- `data/staging/feeds-discoveries.json` — **ephemeral** (staging, not committed). Stage 1's excellence-funnel output for the 新發現 tab: novelty-eligible GitHub candidates scored by velocity + engineering signals + external validation + behavioral signals (commit-continuity / contributor-diversity / npm-downloads, attached to the top ~25 survivors as `commit_continuity` / `contributor_diversity` / `downloads`), plus a cold-start watchlist. It also carries `rejected[]` — every repo one of the three gates (free / velocity / engineering) dropped, with the gate, its reason, the `source` intake it came from, and for velocity the full input set (`history_days` / `velocity_per_day` / `total_stars` / `spike` / `has_validation`) so a gate change can be re-judged after the fact; the candidate pool itself lives only in collect's memory and re-running collect samples different topics, so without this a dropped repo left no trace anywhere. `source` is on `candidates` / `watchlist` too, so per-intake yield (how many of an intake's repos survive vs. die at which gate) is answerable from this one file. Built by `src/lib/build-discoveries.js`; consumed by the Stage 2 `discoveries` curator (novelty bar) and Stage 4 merge (`buildDiscoveriesSection` re-attaches its signals by repo key and ranks) — both read only `candidates` / `watchlist`, so `rejected` is diagnostic-only.

- **Cold archive** — reports older than `HOT_DAYS` (60) live in GitHub Releases as `archive-YYYY-MM` tags (`reports-YYYY-MM.tar.gz` + sha256), produced by a monthly Hermes cron job (1st of month, 05:00 Asia/Taipei) that runs `scripts/archive-month.sh`.

`data/memory.json` and its `MemorySchema` have been removed from the codebase. The file is already absent from the `data` branch.

### Environment detail

- `GITHUB_TOKEN` — PAT with `Contents: read/write` scope. Used by Octokit fetchers AND as the commit/push credential in the production pipeline (see `src/lib/commit.js`, which injects the token as an `http.extraheader` via Git 2.31+'s `GIT_CONFIG_COUNT` env vars — the same mechanism `actions/checkout` uses — so the token never touches `.git/config` or the remote URL). Under Hermes cron it comes from the production environment; locally, loaded from `.env`.

- **Aggregator stack (self-hosted Miniflux + RSSHub)** — required in production after the 2026-06-06 cutover. Run `docker compose -f docker/aggregator/docker-compose.yml up -d` (RSSHub + Miniflux + Postgres, host networking, all bound to `127.0.0.1`); provision feeds from `themes/<theme>/feeds.opml` with `node scripts/miniflux-sync.mjs`. Stage 1 reads the native-RSS feed half from Miniflux. Needs `MINIFLUX_URL` + (`MINIFLUX_USERNAME` + `MINIFLUX_PASSWORD`, **or** `MINIFLUX_TOKEN`). If unset, collect falls back to chain-fetching everything. See "Fetcher strategy / Native-RSS ingestion" above.

- **RSSHub** — `themes/<ACTIVE_THEME>/sources.yaml → rsshub_urls` now points at the self-hosted instance (`http://localhost:1200`); the public instances were retired in the cutover. Only the RSSHub-dependent chains (`dev-to-top`, `anthropic-news`, `hackernews`, `hf-daily-papers`) use it, falling through to jina/firecrawl on failure. The native-RSS feeds no longer go through this chain — they are ingested via Miniflux (see the aggregator bullet above).

- `RSSHUB_URL` — env var override. Forces a single URL and **disables the fallback list** — intended for local debugging against a private instance. Production should leave this unset and let `sources.yaml` provide the ordered list.

- `CLAUDE_MODEL` — override the model for the Stage 3 synthesize `claude -p` call; default `sonnet`. Stage 2 curators use `CURATE_MODEL` instead (default `haiku`); both are aliases that follow the current model of the family. The Stage 3.5 faithfulness judge tracks the same model via `FAITHFULNESS_MODEL` (same default). **The production host overrides both in `.env`** — `CLAUDE_MODEL=opus`, `CURATE_MODEL=sonnet` — so the shipped daily report is written a tier above these defaults; the stage-cost figures in the run state reflect that, not the defaults.

- `AA_API_KEY` — Artificial Analysis Intelligence Index API key (free tier, ~100 req/day). Sent as `x-api-key` by the leaderboard fetcher. Leave empty to skip that board (fail-soft; all other leaderboards need no key).

- `AUTORECOVER_RETRY_DELAY_MIN` — default `30`. Minutes the sequencer (`src/pipeline/run.js --auto-recover`) waits before its single retry of a failed retryable stage (e.g. synthesize). A transient API 529/overload usually outlasts an immediate back-to-back retry, so the one retry waits this long first (in-process). Set `0` to retry immediately (pre-2026-06-22 behavior). Exception: when `synthesize` exits 2 (`claude -p` returned but the editorial is missing or fails `EditorialSchema`, e.g. malformed JSON), the retry runs immediately regardless of this setting — a bad output is not overload, so waiting buys nothing (declared as `immediateRetryExitCodes` in `src/pipeline/stages.js`). Retry count is unchanged — still at most one. A stage whose recorded error is an expired claude login (`isAuthExpiredError` in `src/pipeline/stages.js`) is not retried at all — no wait, no second attempt — since only an interactive `/login` fixes it; if every failed stage is one, the run ends failed at once.

### Theme workflows

The structure of a theme directory and the loader API are described under "Theme bundle" above. The original step-by-step workflows:

The pipeline reads its persona, voice, anti-slop rules, source list, and section definitions from `themes/<ACTIVE_THEME>/`. The default theme is `ai-builder`. The structure is designed so that swapping focus (e.g., from "AI builder" to "ML researcher" or "Web3 developer") becomes a single-directory edit rather than touching 8+ files across the repo. The swap covers the *pipeline* layer (sources, prompts, schemas). The site does not read the theme: tab labels, the site title and the section templates are in `site/_includes/`.

Swap a theme:

```bash
# 1. Copy current theme as starting point
cp -r themes/ai-builder themes/ml-researcher

# 2. Edit (everything in one directory)
#    themes/ml-researcher/theme.yaml          — display name, persona, focus
#    themes/ml-researcher/synthesizer.md      — voice / audience / editorial prompt
#    themes/ml-researcher/sources.yaml        — relevant feeds, GitHub topics
#    themes/ml-researcher/sections/*/curator.md

# 3. Switch
ACTIVE_THEME=ml-researcher bash scripts/run.sh --full
```

Add a section:

```bash
mkdir -p themes/ai-builder/sections/research
# Write manifest.yaml + curator.md + schema.js
# Add to themes/ai-builder/theme.yaml `sections:` list:
#   - id: research
#     order: 55
```

The report schema and the merge pick the section up from `theme.yaml`. The rest names its sections in code, so a new one also needs:

- `CURATE_SECTIONS` in `src/pipeline/stages.js`, `ALL_SECTIONS` in `scripts/curate.sh`, and a `src/curators/<id>.js`;
- the section lists in `scripts/merge-report.sh` (two), `scripts/hermes/build-synthesizer-prompt.mjs` and `scripts/hermes/build-report-context.mjs`;
- for a section fed by RSS: `src/lib/section-map.js`, `FEED_SECTIONS` in `src/lib/section-condense.js` and `scripts/gen-feeds-opml.mjs`, the staging files in `src/collect.js`, and `SECTIONS` in `src/lib/seen-items.js`;
- `site/_includes/v2/section-<id>.njk`, plus its tab and include in `unified.njk`.

`tests/theme.test.js` fails when `theme.yaml` and `CURATE_SECTIONS` differ or a section has no template.

Used by `src/curators/_base.js` (curator prompt resolution), `src/lib/sources.js` (`resolveEffectiveSources()`), and `src/schemas/report.js` (`buildReportSchema()`). Test coverage in `tests/theme.test.js`.

### CI/CD detail

| `.github/workflows/deploy.yml` | (a) push to `main` matching the deploy paths (code/site/workflow changes), OR (b) every pull_request (no path filter, so that `build` can be a required check: a filtered-out workflow never reports and would block the PR), OR (c) `repository_dispatch` (type `data-committed`) that the Hermes cron production pipeline POSTs at the end of each daily run — right after the report is pushed to `data` — OR (d) manual `workflow_dispatch`. Note: pushes to the `data` branch **do not** fire the workflow — the orphan `data` branch has no `.github/workflows/` tree, which is why the production pipeline's `repository_dispatch` is the primary auto-deploy path for bot reports (it replaced a `schedule: '0 0 * * *'` poll that GitHub drifted by hours, lagging the published site by most of a morning). | `build` job runs always: checkout `main` → hydrate recent `data/` from `data` branch → **hydrate cold archive from Releases** (`scripts/hydrate-archive.sh`, best-effort) → lint + tests + schema validation + 11ty build. `deploy` job runs on every event except `pull_request`: `upload-pages-artifact` → `deploy-pages` OIDC. PR validation ends after `build`. Concurrency group is per-PR (cancel-in-progress) for PRs and shared `pages` for everything else. |

GitHub Pages source: **GitHub Actions** (`build_type: workflow`). No legacy `gh-pages` branch.

**Node 24**: every pinned action natively declares `node24` as of 2026-07-21 (checkout v7 / setup-node v7 / deploy-pages v5 / upload-pages-artifact v5's inner upload-artifact v7), so the earlier `FORCE_JAVASCRIPT_ACTIONS_TO_NODE24` opt-in has been removed as planned.

### Operational notes detail

- **Scheduling**: production runs under Hermes cron at 07:00 Asia/Taipei, with Telegram reporting for failures/notable completion. A separate monthly Hermes cron job (1st of month, 05:00 Asia/Taipei) runs `scripts/archive-month.sh` for hot/cold storage. The repo now owns the production runner (`src/ops/production-run.js`); how Hermes wraps it (thin start/monitor scripts, state contract, migration steps) was documented in [docs/archive/hermes-production-runner.md](./archive/hermes-production-runner.md) (now archived — historical migration guide; the runner itself is `src/ops/production-run.js`).

- **Missed-day detection**: each production run — in its publish tail, or right after the pipeline when the run failed (fail-soft: an unavailable listing records `null`) — diffs the last 14 calendar days against `origin/data:data/reports/` (`src/ops/report-gaps.js`) and surfaces any missing days in the run state (`publish.missing_days`) and the Telegram success/failure notice. A hole means that day's cron never fired (host down) or failed unrecovered; a report that was finished and only failed to push is published by the next run, which lists it in `publish.caught_up` and its notice. Recover the **same day** with `node --env-file=.env src/ops/production-run.js run --state-dir D` (full re-run) or `--recover-from <stage>`; a day discovered missing later cannot be regenerated faithfully — its staging inputs are gone — so the notice's job is to catch the hole while recovery is still possible.

- **Expired-login notices**: a failed run whose stage error is an expired claude login is headed `ACTION REQUIRED: claude login expired — run /login on the host` (plus `(day N, M reports lost)` when the gap scan shows a run of missing days ending yesterday), prints the recovery command with the run's own `state_dir`, and is re-sent every 4 hours for the rest of its report day (marker `failed-auth-<date>-<HH>`); other failures keep one notice. A successful run with `auth.days_left <= 7` gets, on the monitor tick after its success notice, a standalone `ACTION REQUIRED: claude login expires in N days` notice once per report day (marker `auth-<date>`). With `CLAUDE_CODE_OAUTH_TOKEN` set, the state records `auth.source: token`, the deadline comes from `CLAUDE_CODE_OAUTH_TOKEN_EXPIRES`, and the notices say `claude token` / `claude setup-token` instead; a missing or malformed date is itself announced daily.

- **Re-provisioning a production host**: before the first production run on a fresh working tree, run `git fetch origin data` so `refs/remotes/origin/data` exists. The cross-day ledger guards (star-history / leaderboard-snapshots / seen-repos / seen-items) refuse to start from scratch when the branch state is unknowable — without the fetched ref, `recordSnapshot` (star-history) and `appendSeen` (seen-repos) both skip (loudly) on every run and the ledgers never accrue.

- **Degradation reporting**: a run is `succeeded` whenever no *required* stage failed, so `faithfulness` (the only `optional` stage) can degrade — publishing an un-audited editorial — without changing the verdict. A judge `claude -p` that exits non-zero is one such degradation: `check-faithfulness.sh` still exits 0 but records `judge_failed` + `judge_rc` in `editorial.faithfulness`, and the sequencer's `classify` reports the stage `degraded` (`faithfulness judge failed (rc=N) — editorial published un-audited`). A judge that exits 0 with prose, truncated JSON or a partial list is another: the claims without a usable verdict are counted in `judge_unanswered` (of `judge_claims`). The deterministic half of the stage works sentence by sentence: a same-day or same-week phrase is softened to 「近期」 only in the sentence that names an item older than that, never in the lead's fixed 「今日重點」 heading. Both notices now name any stage that is not `ok`/`skipped` (`degraded: <stage>: <status> — <error>`), not just the failure notice. The sequencer knows only that collect ran, so for a collect that did not fail in this run `collectHealth()` re-derives the run state's entry from `data/staging/metadata.json` (`sources[].ok` + `degraded`; metadata missing or dated another day is `failed: collect wrote no metadata for <date>`). A collect that failed, or never finished, keeps that result and its cause, because the metadata of an earlier run the same day looks just as fresh (`ops-18`). So a Miniflux outage that drops the whole native-RSS feed half shows up as `collect: degraded — degraded sources: miniflux-feeds` instead of leaving no trace. A successful pull cannot see feeds Miniflux quietly stopped polling (after the 2026-09-10 DNS outage 43 feeds froze and the pull shrank from ~4,600 to 25 entries over 18 days while collect stayed ok), so collect also reads `/v1/feeds` (`fetchMinifluxFeedHealth` in `src/fetchers/miniflux.js`; `node src/fetchers/miniflux.js --health` runs it alone): an in-scope feed that is disabled, unchecked for >26h (stalled), at ≥2 consecutive parsing errors (erroring), or absent from Miniflux (missing) is recorded in `metadata.miniflux_feed_health` and adds one bounded note to `degraded`, e.g. `miniflux-feeds (1/49 unhealthy: oschina erroring)` (first 5 named, then `+N more`). It degrades, never fails, the run; a failed `/v1/feeds` call is noted as `miniflux-feed-health (check failed: …)`. Leaderboards get the same treatment for a frozen upstream, which an event-driven board otherwise reports as "ok, no rank change" forever: a parser that can read the upstream's own date (LMArena `leaderboard_publish_date`, Epoch and SWE-bench-Live newest row `date`) returns it as `meta.upstream_date`, and collect adds one bounded note for boards more than 60 days old (`LEADERBOARD_STALE_DAYS`), e.g. `leaderboards (1/3 stale: swebench-live 156d)` — the denominator counts only boards that reported a date; BFCL, tau2, GAIA and Artificial Analysis are not assessed. A fetch that succeeded only in part is named the same way (`mopsVenueNote`, `searchTopicNote`, `fallbackNote` in `src/collect.js`): `mops-disclosure (1/2 venues failed: TPEx)`, `github-search-topics (3/31 topic searches failed: …)`, and sources served by a later provider of their chain, `backup-provider (anthropic-news via jina-reader)`. Providers report such failures in `meta`, the only field besides `items` that `run-chain.js` passes on.

- **Git push auth** — `src/lib/commit.js` injects `$GITHUB_TOKEN` as an `http.extraheader` via `GIT_CONFIG_COUNT` env vars (Git 2.31+). The token never touches `.git/config` or the remote URL, so a mid-pipeline crash can't leave the token persisted on disk. This is the same mechanism GitHub's own `actions/checkout` uses. The archive job's Releases uploads use plain `curl` with the same token.

- **External RSSHub dependency** — `themes/<theme>/sources.yaml → rsshub_urls` now points at the self-hosted RSSHub (`http://localhost:1200`, in `docker/aggregator/`); public instances were retired in the 2026-06-06 cutover. The native-RSS feeds are ingested via Miniflux now, so only the RSSHub-dependent chains (`dev-to-top`, `anthropic-news`, `hackernews`, `hf-daily-papers`) use this, and they fall through to jina/firecrawl on failure. `run-all.js` tolerates a fraction of sources failing at the chain level. `RSSHUB_URL=...` still force-overrides to a single instance for debugging.

- **Provider-chain fetchers** — each source declares an ordered provider chain; `src/fetchers/providers/*` files register providers and `run-chain.js` walks the chain falling through on failure. Theme-aware providers (`rsshub.js`, `github-search-api.js`, `github-developers-api.js`) read their config from `themes/<theme>/sources.yaml` via `getThemeSources()`.

- Report sections (schema 2.1 unified, prompts in `themes/<theme>/synthesizer.md` + `sections/<id>/curator.md`): unified report with 5 top-level tabs — **訊號** (signals: focus / sleeper / contrarian / predictions), **新發現** (discoveries: rising / dev_watch — the excellence-funnel rising-stars tab, deduped across days via `data/seen-repos.json`), **脈動** (pulse: hn / lobsters / chinese_community / ai_bloggers), **市場** (market: ma / funding / taiwan), **技術** (tech: vendor / models / benchmarks / aidaptiv). 新發現 replaced the retired 精選 (catalog) + 上線 (shipped) tabs on the 2026-06-15 cutover. Every item carries an `audience` tag (`general` | `work` | `both`) (recorded on every item and rendered as a `data-audience` attribute; there is no audience filter UI yet). Items carry stable ids so signals/ideas `source_links` back to curated items — the merge step (Stage 4) validates these references. (The design specs for the IA and for the output split / themes / storage were kept under `docs/superpowers/`, which is gitignored and not in the repository.)

- Legacy v1.x reports (pre-2026-05-22) used a different shape (`ideas[]`, flat `shipped[]`, `pulse.curated/hn/lobsters`, `dev_watch`, `signals[]`); templates route them to the legacy partial via `schema_version` check. v2.0 reports (2026-05-22 to 2026-05-24, pre-output-split) and v2.1 reports (post-split) share the same on-disk shape and render via the same v2 unified partial. v2.1 reports from before the 2026-06-15 cutover carry `catalog`/`shipped` sections instead of `discoveries`; `unified.njk` conditions on `report.discoveries` to render either the live 新發現 tab or the legacy 精選+上線 tabs, and the static `ReportSchema` explicitly declares `shipped` (`ShippedSection`); `catalog` has no explicit field there but passes through via the top-level `.passthrough()`. (`CatalogItem` was removed from `src/schemas/items.js` as unused; the legacy templates read the archived JSON directly.)

- **The theme's synthesizer + quality prompts are the quality lever** (`themes/ai-builder/synthesizer.md` + `themes/ai-builder/quality.md`). They're **outcome-oriented, not mechanism-prescriptive**: instead of hard count/length rules, they describe the reader persona (AI engineer who builds), give positive paragraph examples of good vs slop voice, enumerate ~12 Chinese translation-smell patterns for structural anti-slop, and apply a "single slop test" (delete every sentence that, if removed, wouldn't make the reader lose a specific number / name / version / concrete claim). The prompt was calibrated against 4 external reviewers (tech editor / Chinese-language editor / strategy analyst / non-AI product manager) who independently flagged issues invisible to in-domain review (kebab-case slug leaks, unverifiable "first-ever" superlatives, internal contradictions, pattern-matching to overconfidence, audience split-personality). See "Agent prompt as the design surface" above for the design philosophy.

