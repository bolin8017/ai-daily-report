# Comprehensive repo review — 2026-11-28

Sixty days after the last commit to `main` (`aaff1f5`, 2026-09-29) and sixteen
weeks after the [2026-08-07 review](./2026-08-07-comprehensive-review.md). The
code did not change in that time; the world around it did. Most of what follows
is therefore not "a bug was introduced" but "an upstream moved, a login expired,
or a design gap that was tolerable at day 10 is visible at day 60".

Scope: a full pass in four parallel read-only sweeps (collect + fetchers;
pipeline + ops + scripts; merge + schemas + themes + site; docs + CI +
dependencies), each finding re-read against the cited lines afterwards, plus
production evidence from the run state directory and the last 30 published
reports (2026-10-22 → 2026-11-20).

Severity: **H** = user-visible breakage or data loss on realistic input ·
**M** = silent misbehavior / broken contract · **L** = edge case or hygiene.
`[tested]` = reproduced empirically (scratch copy, live endpoint, or production
artifact). Findings without the tag were verified by reading only.

Baseline at review time: `npm test` 790 passed / 0 failed (97 files),
`npm run lint` 0 errors / 28 warnings (all `noDescendingSpecificity` in
`site/assets/style.css`), `npm run check:sources` in sync (10/10).

## Headline

**Production was down for eight consecutive days and nobody noticed.** Every run
from 2026-11-21 through 2026-11-28 failed at the curate stage with
`OAuth session expired and could not be refreshed`. Reports for 11-21 → 11-27
are permanently lost (their staging inputs were overwritten); 11-28 was
recovered during this review with `--recover-from curate.discoveries` after an
interactive session refreshed the login.

The alerting did not fail. A pre-expiry warning was delivered on each of the
eight mornings before expiry, and a failure notice with the correct remedy on
each of the eight mornings after. What failed is salience: the warning is the
second-to-last line of a message headed "completed successfully", the failure
notice is headed a generic `FAILED`, fires once a day, never escalates, and
never says "day 5, 4 reports lost" (`ops-1` … `ops-4`).

Behind that, **four High findings about what the report says when it does
publish**:

- `tau2-bench` has published the same phantom rank change ("GPT-5.2 rises from
  #11 to #3") in **30 of the last 30 reports** (`col-1`).
- Pulse / market / tech have no cross-day dedup. `tech.models` filled 180 slots
  over 30 days with 39 distinct URLs; one model appeared on all 30 days
  (`rpt-1`).
- Four sources have been failing daily for weeks because their upstreams moved
  or died (`col-3`).
- `/archive/2026-05-01.html` is a 404 on the live site, and the May cold archive
  holds 1 of 30 reports (`arc-1`).

## Cross-cutting themes

1. **"ok with zero items" is indistinguishable from "upstream is dead".** The
   event-driven leaderboards are silent by design when nothing changes, so a
   board whose upstream froze (LiveBench, since June), emptied (the LMArena
   mirror, for a week before it started 404ing) or is pinned to a dead subset
   (SWE-bench-Live) looks healthy forever. Same shape as the Miniflux stall that
   #217/#218 fixed for feeds; leaderboards never got the equivalent.
2. **State is advanced at collect time, before anything is published.**
   Leaderboard snapshots are saved during fetch. Eight failed days each consumed
   that day's rank changes; a partial fetch became the next day's baseline; a
   same-day full re-run diffs against the failed attempt and goes silent.
3. **Only discoveries has memory.** `seen-repos.json` keeps 新發現 fresh; every
   other tab re-selects from a slowly-moving pool and the caps act as quotas —
   seven sub-groups sat exactly at their cap on 30 of 30 days.
4. **Notices are written for a reader who reads them.** They are correct and
   complete, and structured like a log. After 170 daily "completed successfully"
   messages, the line that matters has to be the first line.
5. **Prompt, schema and template have drifted three ways.** The synthesizer is
   told a contrarian "MUST include" fields the schema does not declare and no
   template renders; curators are told to copy fields staging does not carry;
   every item is tagged with an `audience` no UI reads.
6. **The docs describe several past versions of the product at once.** README is
   two cutovers behind; `CLAUDE.md` is 301 lines, about a third of it dated
   narration.

## Findings

### Operations and alerting (`ops`)

**ops-1 · H · An auth failure waits 30 minutes to retry something that cannot
self-heal** `[tested]`
`src/pipeline/run.js:318-340`, `src/pipeline/stages.js:72,120-122`.
All four curators fail in ~1.9 s with the auth error; the sequencer logs
`auto-recover: waiting 30m before retry`, then fails identically. Every failed
run took 1,948–1,993 s. Retryability is static per stage and the only delay
bypass is by exit code (`immediateRetryExitCodes`, synthesize only); `curate.sh`
exits 1 for auth and transient alike. Fix: exclude recovery targets whose error
matches the auth pattern already defined in `production-run.js`
(`AUTH_EXPIRED_ERROR`), so the run ends at ~07:03 and the first monitor tick
reports it.

**ops-2 · H · The failure notice does not lead with the action, repeat, or
count** `[tested]`
`src/ops/production-run.js:86-91` (`decideNotice`), `:229-241`
(`authFailureRemedy`), `:620-652` (gap scan).
`decideNotice` returns null once the day's `failed` marker exists: one message
at ~07:46, then 23 hours of silence. The headline is `FAILED`; the remedy block
sits under `run_id` / `final_rc` and carries literal `<state-dir>` / `<wiki>`
placeholders. `missing_days` is computed only inside
`if (runRc === 0 && !skipPush)`, so all eight failed run files have
`publish.missing_days: null` and the 11-28 notice was structurally identical to
11-21's. Fix: (a) headline `ACTION REQUIRED: claude login expired — day N, M
reports lost`; (b) run the gap scan on failed runs too; (c) re-emit an
auth-failure notice on a time-bucketed marker while same-day recovery is still
possible; (d) print the real state-dir and wiki-root.

**ops-3 · M · The pre-expiry warning only rides on the success notice**
`[tested]`
`src/ops/production-run.js:204-224,304`.
`authHealth()` read the expiry correctly (run states for 11-13 → 11-20 record
`days_left` 7 → 0) and `authWarning()` appended one line to a message headed
"completed successfully". Fix: a standalone notice keyed `auth-<date>` when
`days_left ≤ 7`, headed by the warning. The current login expires
2026-12-27 (UTC).

**ops-4 · M · A failed pipeline run is invisible to the scheduler's own failure
tracking** `[tested]`
`src/ops/production-run.js:757`.
`monitor` always exits 0; the scheduler recorded 802 `completed` monitor runs
and `failure_streak 0` across the outage. Delivery rides entirely on non-empty
stdout. Fix direction: exit non-zero on `failed` / `orphan` / `stale` once it is
confirmed how the scheduler treats non-zero-plus-stdout for a script job (not
established here).

**ops-5 · M · A collect crash is reported as yesterday's collect health**
`src/ops/production-run.js:151-181`.
`collectHealth()` reads `data/staging/metadata.json` without checking
`meta.date`. If `collect.js` dies before writing it, the notice shows the
previous day's `collect: ok`. Fix: require `meta.date === report_date`, else
`failed`.

**ops-6 · M · A failed faithfulness judge is reported as `faithfulness: ok`**
`scripts/check-faithfulness.sh:94-98`, `src/pipeline/satisfied.js:86-88`.
When the judge `claude -p` exits non-zero the script sets `RAN_JUDGE=false`,
applies temporal-only repairs, writes `editorial.faithfulness`, exits 0. Nothing
outside `faithfulness.js` reads `ran_judge`, so "judge failed" equals "no claims
to judge" and the degradation reporting added in the 08-07 round cannot see it.
Fix: record `judge_failed` and classify the stage `degraded`.

**ops-7 · L · Rejected curator output survives a failed repair**
`scripts/curate.sh:204-208` vs the `rm -f` at `:218`.
Schema-invalid output followed by a repair `claude` that exits non-zero returns
1 without removing `$out_file`; the comment ten lines below explains exactly why
that file must not be left. Fix: `rm -f` on that path too. Downstream impact not
demonstrated.

**ops-8 · L · Manual recovery takes no lock**
`src/ops/production-run.js:544-682`.
The `flock` lives only in the external cron wrapper. The documented
`production-run.js run --recover-from …` can overlap the 07:00 run; both write
`data/staging/` and `latest.json`. Fix: take `start.lock` inside `cmdRun`.

### Collection and leaderboards (`col`)

**col-1 · H · Duplicate `model_id` makes tau2 emit the same false rank change
every run** `[tested]`
`src/fetchers/providers/leaderboards-parsers/_base.js:18`, `tau2.js:10-21`.
Two tau2 submissions share `model_name: "GPT-5.2"` (ranks 3 and 11).
`new Map(prev.map(e => [e.model_id, e.rank]))` is last-write-wins and stores 11,
so the rank-3 row reads as `#11 → #3 ↑` and a new top-5 entrant on identical
data. Two back-to-back fetches diffed against each other reproduce it. Published
in 30 of 30 reports in the window. Fix: dedupe by `model_id` keeping the best
score (as `epoch.js` and `gaia.js` already do) and make `diffSnapshots`
first-wins; add a duplicate-id test.

**col-2 · M · A partial tau2 fetch is saved as the baseline and fabricates an
event the next day** `[tested]`
`leaderboards-parsers/tau2.js:27-34`, `leaderboard-html.js:41-45`.
On 2026-11-27 (run `20261126230004`) 29 of 30 submission fetches failed; the
parser warned, returned the one survivor, and that one-row ranking was saved.
The next day's staging carries `Claude Opus 4.5: #1 → #4 ↓` built from
submissions dated April–October. **This item is in the 11-28 staging used for
the recovered report.** Fix: throw when any (or more than a small fraction of)
submissions fail, so nothing is saved.

**col-3 · H · Four sources have been failing daily because their upstreams
moved** `[tested]`

| Source | Failing since | Measured cause | Fix direction |
|---|---|---|---|
| `leaderboard-artificial-analysis` | 2026-11-05 | `GET /api/v2/data/llms/models` → HTTP 410, "legacy /api/v2/data/* endpoints were retired on 04 Nov 2026". Key is fine. | Move `AA_URL` to the documented replacement (`/api/v2/language/models/free`, same row shape, **paginated**: 4 pages of 200) and loop pages before ranking. |
| `leaderboard-lmarena` | 2026-10-15 | The third-party mirror's daily fetch broke on 2026-10-08; its dated directories now hold an empty index and `text.json` 404s. | Read the official HF dataset `lmarena-ai/leaderboard-dataset` (parquet; `hyparquet` is already a dependency). Model ids differ, so expect one cold-start diff. |
| `leaderboard-epoch-hle` | 2026-10-20 | Epoch's ECI CSV no longer contains an `HLE` benchmark (57 names, none HLE; `GPQA diamond` still has 181 rows). | Retire the board. HLE survives only in a zip as a re-hosted external dataset whose newest row is 2026-10-07. |
| Miniflux `reddit-stablediffusion` | 2026-11-17 | `/r/*/.rss` and site-root `/.rss` return 404 with an Atom "Not Found" stub, browser UA applied, requests spaced > 65 s. 144 consecutive parse errors. | Retire the feed. Not established whether this is global or specific to this host's IP. |

Column legend — *Source*: id as it appears in `metadata.degraded`. *Failing
since*: first run whose state lists it. *Measured cause*: what the upstream
returned on 2026-11-28. *Fix direction*: proposed, not yet implemented.

**col-4 · M · SWE-bench-Live is pinned to a dead two-row subset** `[tested]`
`leaderboards-parsers/swebench-live.js:6,12-13`.
The parser prefers `set === 'verified'`, which has 2 rows dated 2025-12-31 (the
stored snapshot: leader at 40%). `lite` has 24 rows up to 2026-10-08 with a
leader at 71% and is used only when `verified` is empty. Reports ok with 0 items
indefinitely. Fix: rank `lite`, or pick the set with the newest date.

**col-5 · M · Snapshots advance at collect time, so a run that never publishes
consumes that day's events**
`src/fetchers/providers/leaderboard-html.js:44-45`,
`src/lib/leaderboard-snapshots.js:31-48`.
Collect ran on all eight failed days; any top-5 change in that span was diffed
away unseen. The same mechanism empties the documented same-day "full re-run"
recovery. Fix: write the new snapshot to staging and promote it at merge, or
diff against the last *published* copy on `origin/data`.

**col-6 · M · No staleness signal for a frozen leaderboard upstream**
`leaderboard-html.js:53-56`.
LiveBench's newest table is `2026_06_25`; BFCL's CSV was last modified
2026-10-17. Both read as "no rank change". Fix: parsers return an upstream date
where one exists and collect adds a degraded note past N days — the leaderboard
equivalent of `miniflux_feed_health`.

**col-7 · L · `leaderboards.ok` is hard-coded `true`**
`src/collect.js:128-135`. All nine boards failing still yields
`{ok: true, count: 0}` in `source_health`. Fix: derive it.

**col-8 · L · AA failures are recorded as "no rankings parsed"**
`leaderboards-parsers/artificial-analysis.js:20-40`. The fetcher returns `[]`
for a missing key *and* for any HTTP error; the real cause (410) reached only a
`console.warn`, which is why this took 23 days to diagnose. `CLAUDE.md` says a
missing key is a "silent skip"; it is reported as degraded daily. Fix: throw on
HTTP errors; return a distinct skipped result for no key.

**col-9 · L · The developers chain can fall through to a tier that fabricates
repo cards**
`src/fetchers/providers/github-developers-api.js:142`,
`github-developers-html.js:27-34`. With an expired `GITHUB_TOKEN` every user
search swallows its error, the API tier returns ok with 0 items, and the HTML
tier emits `<login>/_user` items with `stars: 0` that reach `star-history.json`.
Not forced in testing. Fix: `ok: false` when all searches fail; drop the HTML
tier.

**col-10 · L · npm weekly downloads are looked up by bare repo name**
`src/collect.js:292-295`, `src/lib/registry-downloads.js:7-16`. `owner/poly` is
scored on whatever npm package is named `poly`. Capped at 0.05 of the score.
Fix: verify the npm package's `repository` field.

**col-11 · L · Aggregator images are unpinned**
`docker/aggregator/docker-compose.yml` uses `:latest` for RSSHub and Miniflux.
Fix: pin tags.

### Report content and site (`rpt`)

**rpt-1 · H · Pulse, market and tech re-publish the same items day after day**
`[tested]`
Share of slots whose URL had already appeared on an earlier day in the 30-report
window:

| Sub-group | Repeat share | Worst case |
|---|---|---|
| `tech.models` | 141/180 (78%) | one HF model on 30/30 days, another on 28, another on 21 |
| `pulse.ai_bloggers` | 91/150 (61%) | one blog post on 13 days |
| `tech.vendor` | 120/240 (50%) | one vendor page on 11 days |
| `tech.aidaptiv` | 75/155 (48%) | |
| `market.ma` | 22/49 (45%) | |
| `market.funding` | 56/143 (39%) | |

Column legend — *Repeat share*: repeated slots / total slots, counted by exact
URL. *Worst case*: the single most-repeated URL in that sub-group.

`tech.models` is fed by `hf_trending.json`, which moves slowly, and its cap of 6
was filled on 30 of 30 days. Fix: a mechanical cross-day URL ledger in the shape
of `seen-repos.json`, applied before the curator sees the items — **needs an
owner decision** on the re-show rule (never / after N days / only when
materially updated).

**rpt-2 · M · Every archive page shows the latest report's confidence badge**
`[tested]`
`site/_includes/base.njk:59-66` reads the global `report`; `site/archive.njk:14`
rebinds `report` inside page content only, which the layout does not see. Live
archive pages for four October/November dates all show the 11-20 value. Fix:
move the badge into `report-body.njk`. Related: the band was `reliable` on 30 of
30 days, so the badge currently carries no information.

**rpt-3 · M · `&` in signal text is double-escaped on the page** `[tested]`
`eleventy.config.js:125-134` runs `sanitizeHtml` over signal fields that
`site/_includes/v2/section-signals.njk` then renders autoescaped. The live
2026-10-25 page shows a literal `&amp;` in a publication name. Fix: stop
sanitizing fields that render escaped; keep it for `lead.html`.

**rpt-4 · M · RSS item identity changes after one day** `[tested]`
`site/feed.njk:15-16`. The newest item's `<link>` is the site root and its guid
`…/#<date>`; a day later the same report is emitted with the archive URL as both.
Readers see each report twice and the first copy's link then points at a
different day. Fix: use the archive URL for every item. The channel description
also still says "side project ideas".

**rpt-5 · M · Signal content the prompt demands is never rendered; prediction
tracking is inert**
`site/_includes/v2/section-signals.njk:47-67`, `src/schemas/items.js:88-103`,
`themes/ai-builder/synthesizer.md:124`. Sleeper `product_opportunity` /
`mechanism` and contrarian `resolution_date` / `verification` are produced on
26–30 of 30 days and rendered on none; the schema does not declare the
contrarian fields, so the model invents key names. 193 of 193 predictions are
`pending` and `prediction_updates` is absent from all 30 reports. **Needs an
owner decision**: render them, or stop asking for them.

**rpt-6 · M · Curator source lists do not match staging `source` ids; some feeds
have no destination**
`themes/ai-builder/sections/{pulse,market,tech}/curator.md`. Staging carries slug
ids; the prompts route by display name. #224 fixed `tech.vendor` only. `lawfare`
(9 items in one day's market feed) and `samsung-semiconductor` had 0 picks in 30
reports; `ithome` / `technews-tw` route to both pulse and market, producing 12
same-day duplicates. Effect on selection is measured; that the name mismatch is
the cause is not established. Fix: finish the #224 sweep; dedupe cross-section
URLs at merge.

**rpt-7 · L · Source-link cure prefers index over slug** `[tested]`
`src/lib/merge.js:140-151`. With curated `pulse.hn.3:hn-222` and
`pulse.hn.4:hn-111`, a citation of `pulse.hn.3:hn-111` is rewritten to the wrong
item. No dead or wrong links occurred in the window (0 of 784). Fix: exact, then
slug, then prefix.

**rpt-8 · L · Fields requested or read that nothing produces or consumes**
`language` on discoveries items (prompt says "copied from staging"; 0 of 265
carry it); `companies` and `region` (requested, never rendered); the `audience`
tag on all 2,062 items (rendered as `data-audience`, no filter chips exist
although `CLAUDE.md` describes them); `theme.yaml` `llm.*` / `output_budget`.

**rpt-9 · L · Aged facts in prompts**
`themes/ai-builder/sections/tech/curator.md:43` ("2026 Q1-Q2 watch list"), `:123`
(CES/GTC 2026), `synthesizer.md:102-104` (lead example pinned to 2026-05-22),
and each curator's "Read … via the Read tool" lines describing the tool flow
retired on 2026-09-29.

**rpt-10 · L · No test renders a template**
`sanitizeReport` is a closure inside `eleventy.config.js`; `rpt-2`, `rpt-3` and
`rpt-5` are invisible to CI beyond "the build exits 0". No feed test; no
duplicate-id merge or `diffSnapshots` case.

### Archive and the data branch (`arc`)

**arc-1 · H · May 2026 is neither archived nor fully served** `[tested]`
Release `archive-2026-05` holds one report (14 KB tarball; other months are
200–500 KB). The 29 reports for 05-02 → 05-31 are still on `data`;
`scripts/archive-month.sh:219-221` skips May as "already archived" and
`scripts/hydrate-archive.sh:73-75` skips it because local May files exist, so
05-01 is never pulled back. `/archive/2026-05-01.html` → 404,
`/archive/2026-05-02.html` → 200. Fix: rebuild the May release with all 30
files, then remove May from `data` — an operator action on a public release,
**needs explicit go**.

**arc-2 · M · "Rerun to clean up" never cleans up**
`scripts/archive-month.sh:219-222,283,314`. If the uploads succeed and the
`--remove` push fails, the rerun sees both assets, hits `continue`, and the
month stays on `data` forever with exit 0. Fix: on the "already archived"
branch, still queue removal when the month's files are on `origin/data`.

**arc-3 · M · The public `data` branch carries files the docs say are never
committed** `[tested]`
37 files under `data/staging/**` (curator raw logs, prompt dumps), plus
`data/memory/` and `data/reports/lenses/` leftovers. A scan found no home paths
or session ids in them. Fix: one `commit.js --remove` pass — **needs explicit
go**.

### Dependencies and CI (`dep`)

**dep-1 · M · Ten Dependabot PRs open; `npm audit` reports 9 advisories (3
moderate, 6 high)** `[tested]`
None of the high ones is reachable in this codebase except `zod < 4.6.6`
(memory exhaustion while validating oversized collections; worst case one failed
run; not demonstrated). Clearing order, verified in a scratch clone:

1. Merge #238, #239, #237, #235, #232 (any order), and #228 (independent).
2. Bring `sanitize-html` to 2.18.1 — **not** #233 as-is: 2.18.0 is itself inside
   a later advisory range.
3. #231 and #234 then close themselves.
4. Leave #236 (see dep-2).

**dep-2 · L · #236 fails because `@biomejs/biome@2.6.0` shipped without platform
binaries** `[tested]`
`npm view @biomejs/cli-linux-x64@2.6.0` → E404. Behind it: biome ≥ 2.6.2 also
checks Markdown and YAML, 31 new format errors here. Fix: bump biome separately
to a version with binaries and either exclude `.md` / `.yml` in `biome.json` or
format them.

**dep-3 · L · Grouped and individual Dependabot PRs overlap**
`.github/dependabot.yml:11-15` — the group has no `applies-to`, so security
updates arrive one PR per package. Fix: add a group with
`applies-to: security-updates`.

**dep-4 · L · CI runs Node 22, production runs Node 24** `[tested]`
`.nvmrc` and `deploy.yml:173` pin 22. The #236 lockfile installed silently on
one npm and was rejected by the other.

**dep-5 · L · `node_modules` on the production tree is behind the lockfile**
`[tested]` — installed `undici` 7.29.0 vs locked 7.30.0. Nothing in the run path
runs `npm ci`.

### Security (`sec`)

**sec-1 · M · `security` · LLM stages can read `.env`, and the repair call can
write the repo**
`scripts/synthesize.sh:92-93`, `scripts/curate.sh:189-190`. The synthesizer runs
with `Read,Grep` and the repo root as cwd, over prompts that inline untrusted
feed text; `.env` holds a contents-write token and the output is published. The
curate repair call has `Read,Write`. Mechanism present; no exploit attempted,
hence capped at M. Fix: add a `permissions.deny` block (`.env`, credential
directories, writes outside `data/staging/curated/`) to the settings JSON these
calls already pass.

**sec-2 · L · `security` · Workflow permissions wider than needed**
`.github/workflows/deploy.yml:87-90` grants `pages: write` and `id-token: write`
at workflow level, so the `build` job that runs PR code holds them. Fix: move
both to the `deploy` job.

**sec-3 · L · `main` has no branch protection or ruleset** — "bot never pushes
to main" is convention only. Owner decision.

### Documentation (`doc`)

**doc-1 · M · README describes a retired product**
`README.md:14,16,24,26,34-43,74,82`: "Sonnet 4.6", curators
"shipped / pulse / market / tech", six tabs including 動手做 and 上線, the source
list "in sources.yaml". Same "shipped" list in `docs/architecture.md:269,374`.

**doc-2 · M · `.claude/rules/agent-prompts.md` never loads and describes a dead
pipeline** — its `paths:` point at `.claude/lenses/*.md`, which does not exist;
the body describes tool-using curators.

**doc-3 · M · "All fetchers are dual-mode" is false** `[tested]`
`CLAUDE.md:51,73`, `.claude/rules/node-source.md:20-27`.
`src/fetchers/_dispatch.js` has zero importers; the documented example command
exits 0 with no output. Only `src/fetchers/miniflux.js` has a CLI.

**doc-4 · M · The topic-search floor is documented as both 100 and 40**
`CLAUDE.md:144`, `README.md:66` say `stars:>100`; `CLAUDE.md:17` and
`src/fetchers/providers/github-search-api.js:6` say 40.

**doc-5 · L · Absolute home paths in versioned files** `[tested]`
Live code: `scripts/hermes/build-report-context.mjs:172,225` (default wiki
root). Live docs: `CLAUDE.md:19,177`, `docs/architecture.md:39,326`,
`.env.example:50`. The `CLAUDE.md` path also differs from the code default.

**doc-6 · L · `CLAUDE.md` is 301 lines / ~50 KB against a ~200-line budget**
About a third is dated narration (cutover history, measurement stories, removed
features) that belongs in `docs/architecture.md`; the Themes section duplicates
it outright. The Project Structure tree is stale (unlisted: `scripts/context.sh`,
`scripts/check-faithfulness.sh`, `scripts/hermes/`, ~25 `src/lib` files).

**doc-7 · L · Dead code**
`_dispatch.js`; `CatalogItem` (`src/schemas/items.js:53`, no users);
`eleventy.config.js:178-199` parsing `data/reports/lenses/` on every build for an
unreachable template; `scripts/drill-fallback.sh` and
`scripts/sim-section-condense.mjs` referenced nowhere.

### Dimensions with no findings

- **XSS**: `lead.html` is the only `| safe` field in v2 and is sanitized; CSP
  present.
- **Report data integrity** (30-report window): 0 dead `source_links` of 784, 0
  items missing title or url, 0 ids leaked into prose.
- **`commit.js`**: isolated index, lease pinned to the fetched parent, token
  stays off argv and `.git/config`.
- **Archive delete ordering**: deletion follows only same-run uploads that
  passed a member-list and size check.
- **Secrets**: none committed; both `.env` files ignored.
- **Action pins**: current, SHAs match tags; no workflow injection.
- **Miniflux pull and feed-health check**; **star-history guard**;
  **`report-nav.js`**.
- **2026-08-07 review**: no item from it is still open, except `doc-3`, whose
  dead example was replaced by an equally dead one.

## Roadmap

One batch = one concern = one PR. Ordered by severity, then independence.

**Operator actions (no code; each needs an explicit go)**

- **A. Merge the Dependabot set** per `dep-1`; `npm ci` on the production tree.
- **B. Repair the May archive** (`arc-1`) and **clean the `data` branch**
  (`arc-3`).
- **C. Decide issue #240** (an unsolicited request to add an external RSS feed).
- **D. Re-login before 2026-12-27**, or the outage repeats before batch 1 would
  matter.

**Code batches**

| # | Batch | Findings | Type | Est. size |
|---|---|---|---|---|
| 1 | Make an auth failure loud, fast and counted | ops-1, ops-2, ops-3 | `fix(ops)` | ~150 lines |
| 2 | Stop tau2 fabricating rank changes | col-1, col-2 | `fix(leaderboards)` | ~60 lines |
| 3 | Follow the upstreams: AA endpoint, LMArena dataset, SWE-bench-Live subset; retire HLE and the Reddit feed | col-3, col-4, col-8 | `fix(sources)` | ~250 lines |
| 4 | Promote leaderboard snapshots at publish, not at collect | col-5 | `fix(leaderboards)` | ~120 lines |
| 5 | Cross-day URL dedup for pulse / market / tech | rpt-1 | `feat(curate)` | ~300 lines — **decision first** |
| 6 | Site correctness: archive badge, double-escape, feed identity | rpt-2, rpt-3, rpt-4, rpt-10 | `fix(site)` | ~120 lines |
| 7 | Archive rerun cleanup | arc-2 | `fix(archive)` | ~40 lines |
| 8 | Honest stage status: collect date check, judge failure, repair leftover, run lock | ops-5 … ops-8 | `fix(ops)` | ~120 lines |
| 9 | Deny-list for LLM stages; narrow workflow permissions | sec-1, sec-2 | `fix(security)` | ~40 lines |
| 10 | Leaderboard staleness signal; derive `leaderboards.ok` | col-6, col-7 | `feat(collect)` | ~150 lines |
| 11 | Signals: render or stop requesting | rpt-5, rpt-8 | `feat(site)` or `refactor(prompt)` | **decision first** |
| 12 | Curator routing sweep and aged prompt facts | rpt-6, rpt-9 | `fix(prompt)` | ~80 lines |
| 13 | Docs: README, slim `CLAUDE.md`, rules files, home paths, dead code | doc-1 … doc-7 | `docs` + `chore` | 2 PRs |
| 14 | Tooling: biome bump, Dependabot security group, CI on Node 24 | dep-2, dep-3, dep-4 | `build` / `ci` | ~60 lines + formatting |

Column legend — *#*: suggested order. *Findings*: ids from the sections above.
*Type*: Conventional Commits type and scope for the PR. *Est. size*: rough
changed lines including tests; batches marked "decision first" cannot start
until the owner picks an option.

Batches 1–4 are independent of each other and of everything else; 4 touches the
same provider file as 2 and 3, so land it after them. Deferred as not worth a
batch on their own: col-9, col-10, col-11, rpt-7, ops-4 (blocked on scheduler
behavior not established here), dep-5 (covered by operator action A), sec-3.
