# Comprehensive repo review — 2026-12-22

Twenty-four days after the
[2026-11-28 review](./2026-11-28-comprehensive-review.md), whose code batches
all merged (#243–#259). Since #259 the repo took another 21 commits and about
6,500 added lines: prediction tracking, the arXiv domain queries, the refocus on
the engine layer and SSDs, the token login. Neither those nor the fix batches
had been read as a whole.

Scope: every subsystem, in three parallel read-only passes (collection;
pipeline, ops and scripts; report content and site) plus one on docs, CI,
dependencies and security. Each finding was then re-read at the cited lines.
High and Medium findings were also re-measured or re-run separately from the
pass that reported them, except where the entry says otherwise. Evidence comes
from scratch copies, the production run logs, and the 75 reports published from
2026-10-01 to 2026-12-22.

Severity: **H** = user-visible breakage or data loss on realistic input ·
**M** = silent misbehavior or broken contract · **L** = edge case or hygiene.
`[tested]` = reproduced in a scratch copy, on a live endpoint or on production
output. Findings without the tag were verified by reading only. Ids continue
from the previous reviews.

Baseline at `d2ed03f`: `npm test` 1,143 passed, 2 skipped, 0 failed (108
files); `npm run lint` 0 errors, 42 warnings; `npm run check:sources` in sync
(10 of 10).

## Headline

**3 High, 22 Medium, 32 Low.** The pipeline itself is steady: 22 runs in a row
have succeeded, at about 7 minutes and $2.3 each. The problems are in what
surrounds a successful run, and in facts the page states wrongly.

- **One DNS error at the last step lost a finished report** (`ops-9`). On
  2026-11-30 all nine stages succeeded and only the push failed. The notice did
  not name the step or give a recovery command, and no later run picks the
  report up. It is still on the production host and still validates.
- **Every Hacker News comment count is too low** (`col-12`), by 3 to 6.5 times
  in the stories tried. The page prints 252 where the thread has 1,243.
- **Every MOPS filing links to a page that is not the filing** (`rpt-11`): 118
  of 118 links in the window.
- **One item has a date on it** (`rpt-17`). 383 predictions fall due on
  2026-12-31. At the current 12 a day, 227 will never be looked at, and the
  page will count them as expired.

## Cross-cutting themes

1. **The first and last steps sit outside the sequencer.** Collect and publish
   run as plain shell lines around it, so neither gets the retry, the state
   entry or the notice that every stage in between has (`ops-9`, `ops-11`).
2. **Facts pass through the model when code already has them.** Urls are
   retyped, `source` is lost, ids are improvised. The checks downstream then
   look for fields that are not there and report no problem (`rpt-13`,
   `rpt-14`, `rpt-23`).
3. **There are several ideas of "the same item".** Three places compare urls by
   three different rules, and none recognises one article at two addresses
   (`col-13`, `rpt-14`, `rpt-15`, `rpt-16`).
4. **Partial success is recorded as success.** One venue of two, half the
   topics, a third-choice provider, a judge that answered in prose: all end as
   `ok` (`col-15`, `col-16`, `ops-12`).
5. **Test fixtures have shapes production never writes.** Two findings survived
   because the fixture carries a field or key that real output lacks
   (`rpt-13`, `rpt-25`).

## Findings

### Security (`sec`)

**sec-4 · M · `security` · Pipeline LLM calls load the operator's personal
Claude Code context** `[tested]`
`scripts/llm-settings.sh:24-54`.
#268 and #282 shut out the operator's advisor, effort level and user-level
`CLAUDE.md`. Two other channels remain: the auto memory index for this repo and
the account identity that Claude Code adds to every session. Both reach every
curator, synthesizer and judge call, next to untrusted feed text, and the reply
is published. The deny rules cover file tools, not what the CLI injects.
Evidence: the same flags with the API address pointed at a local recorder; both
appear in the request body, also when a token is used instead of the stored
login. No leak was found: a scan of all 225 published reports (April to
December) turned up neither.
`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` removes only the first. An empty
`CLAUDE_CONFIG_DIR` removes both, which the token login makes possible.
Fix: give the pipeline its own config directory, and pin it with a test that
inspects a recorded request.

**sec-5 · L · A pull request with a red build can be merged**
The `protect-main` ruleset (new since the last review, resolving `sec-3`)
requires a pull request but no status check. A red `main` also fails the next
daily deploy. Fix: require the `build` check. The workflow's path filter must
go first, or docs-only pull requests would wait forever.

### Operations and pipeline (`ops`, `arc`)

**ops-9 · H · A failed publish has no recovery, is not named, and orphans a
finished report** `[tested]`
`scripts/run.sh:33-72,136-141`, `src/ops/production-run.js:371-407`,
`src/pipeline/stages.js`.
Run `20261129230022` finished all nine stages. `commit.js` then failed once on
`Could not resolve host: github.com`.

| Layer | What it does when the push fails |
|---|---|
| `run.sh` | One attempt, then rolls back two of four ledgers |
| Sequencer | Nothing. It has already exited, and publish is not a stage |
| Run state | `publish.attempted: false`, and no field names the failed step |
| Notice | `FAILED`, followed by nine stages marked `ok`; no recovery command |
| Next day's run | Commits its own date only |

Column legend — *Layer*: component involved. *What it does…*: observed in the
production log and in a scratch reproduction.

`run --recover-from merge` on the same day would have published the report
without a single LLM call, but nothing says so. The next day that command acts
on the new date.
Fix: make publish a stage after `merge`, with its own state and error, and
define its work by comparison: publish every valid local report that
`origin/data` lacks.

**ops-10 · M · An unpublished report still marks its items as shown** `[tested]`
`scripts/merge-report.sh:131-160`, `scripts/run.sh:64-72`.
`seen-repos` and `seen-items` are written at merge and are not rolled back.
After 2026-11-30, 10 repos are excluded from 新發現 for good and 45 of 46 urls
were withheld for 30 days, although no reader saw them. Those are the only such
entries in either ledger since October. A `--skip-push` rehearsal does the same.
#254 and #264 moved the other two ledgers to publish time for this reason.
Fix: stage, promote and roll back all four the same way.

**ops-11 · M · Collect declares a retry that production cannot use** `[tested]`
`scripts/run.sh:136-141`, `src/pipeline/stages.js:26-30`.
`--full` runs `collect.js` before the sequencer starts, under `set -e`. If it
exits non-zero the day ends there. Not seen in production so far.
Fix: let the sequencer run collect, forced for `--full`.

**ops-12 · M · A judge reply that cannot be used counts as a clean audit**
`[tested]`
`src/lib/faithfulness.js:293-307`, `scripts/check-faithfulness.sh:117-135`.
Prose, truncated JSON or a partial answer becomes zero verdicts, and the audit
says `ran_judge: true, flagged: []`. #249 covered only a non-zero exit.
Not seen in the 10 judge runs since 2026-10-16.
Fix: compare verdicts with claims and degrade the stage when some are
unanswered.

**ops-13 · M · The missed-day notice prints a command that cannot deploy**
`[tested]`
`src/ops/production-run.js:476-488`; same command in `CLAUDE.md` and
`docs/architecture.md`.
The runner does not load `.env`, so the report is pushed, the Pages dispatch
fails with `GITHUB_TOKEN missing`, and the site stays stale. The expired-login
notice already carries `--env-file=.env`; this one was missed. It also prints
placeholders although the state file has both paths.
Fix: one function builds the recovery command for every notice.

**ops-14 · M · The run verdict and the push lease have no test that can fail**
`[tested]`
`src/ops/production-run.js:893`, `src/lib/commit.js:132,205`.
Three separate changes left every related test green: recording a failed run as
`succeeded`, replacing `--force-with-lease` with `--force`, and treating any
fetch error as a first-time setup.
Fix: drive `cmdRun` end to end against a bare remote; add commit tests for a
moved ref and an unreachable remote.

Low:

- **ops-15** `[tested]` Run-state cost leaves out curator repairs
  (`src/pipeline/run.js:94-105`): $0.103 missing on 2026-12-22.
- **ops-16** `[tested]` A rejected editorial stays on disk and counts as
  finished (`scripts/synthesize.sh:152-162`), so `--recover-from merge` skips
  synthesis and then fails at merge.
- **ops-17** `[tested]` A merge failure reaches the notice only as `exit 4`
  (`src/pipeline/stage-error.js:22-52`).
- **ops-18** `[tested]` If a second run on the same day crashes in collect, the
  notice shows the first run's collect result
  (`src/ops/production-run.js:200-236`).
- **ops-19** `[tested]` `faithfulness` can end `degraded` with `error: null`
  (`src/pipeline/run.js:317-332`).
- **ops-20** `[tested]` A run killed during the commit leaves two ledgers
  advanced (`scripts/run.sh:33-72`).
- **ops-21** `[tested]` `--recover-from` with no value starts a full, paid run
  (`src/ops/production-run.js:513-519`).
- **arc-4** `[tested]` The archive job packs local files instead of what is on
  the `data` branch (`scripts/archive-month.sh:73-78`). The unpublished
  2026-11-30 report would enter the public November archive.

### Collection (`col`)

**col-12 · H · Hacker News comment counts include only top-level comments**
`[tested]`
`src/fetchers/enrichers/hn-algolia.js:19`.
Algolia's item endpoint has no `descendants` field, so the code falls through to
`children.length` and overwrites the correct total from Firebase. Measured on
the live front page: 1,243 comments written as 252, 464 as 145, 144 as 22. When
enrichment times out the correct total survives, so counts are not comparable
between days either. The 75 reports print 583 such counts.
Fix: take the total from a source that has it, and add a test on a captured
payload. The enricher has none.

**col-13 · M · Removing the query string merges all HN text posts into one**
`[tested]`
`src/lib/section-condense.js:77-81`.
Ask HN and Show HN posts without a link differ only in `?id=`. Four were
fetched, one survived, and nothing was logged. No report in the window has more
than one. `normalizeItemUrl` in `seen-items.js` states the opposite rule.
Fix: use that function here too.

**col-14 · M · Sources with a 30-day window get 16 days** `[tested]`
`src/fetchers/miniflux.js:14-18`, `src/lib/section-condense.js:39-45`.
Four sources were given 30 days in #267 and #279; the Miniflux pull still stops
at 16. DirectStorage 1.4, 20 days old and on topic, was never offered. With
daily runs the loss is limited to newly added feeds and long outages.
Fix: derive the pull window from the widest configured window.

**col-15 · M · A partial fetch is recorded as complete** `[tested]`
`src/fetchers/providers/mops-twse-openapi.js:137-139`,
`src/fetchers/providers/github-search-api.js:153-164`,
`src/fetchers/run-chain.js:36`.
`runChain` forwards only `items` and `meta`. If one MOPS venue is down, all its
companies vanish and the day reads as "no filings". Up to half the GitHub
topics can fail the same way. Not seen in the December logs for topics; for
MOPS the logs could not show it.
Fix: put both in `meta` and add a bounded note, as arXiv already does.

**col-16 · M · A source running on its backup leaves no trace**
`src/fetchers/run-chain.js:32-36`.
`anthropic-news` ran on its second provider in 21 of the 22 December runs while
the state said `collect: ok`. On 2026-12-22 the remaining tiers failed too and
the source was lost (#283). `tier_used` is read only by telemetry.
Fix: name the sources that are not on their first provider in the metadata and
the notice.

**col-17 · M · Items from the cloud fallbacks have no date, so age limits do not
apply** `[tested]`
`src/fetchers/providers/_extractors/rss-post.js:47`,
`src/lib/section-condense.js:65-68`.
The extractor sets `published: null` and undated items are always kept. The page
it reads does show dates. Since #248 a repeat is stopped, but an old post can
still be offered once as new.
Fix: parse the date shown beside each entry.

**col-18 · M · Models with equal scores get different ranks, and that was
published as movement** `[tested]`
`src/fetchers/providers/leaderboards-parsers/artificial-analysis.js:18-29`; same
pattern in `epoch.js`, `gaia.js`, `tau2.js`, `swebench-live.js`.
Rank is the position after sorting, so ties follow the upstream's row order. On
2026-12-03 five models tied at 62 when the board began rounding, and the report
announced one as entering the top 5 and another as rising from 5th to 2nd.
Fix: equal scores share a rank, and top-5 entry is decided by score.

**col-19 · M · The Hugging Face cap runs before already-shown models are
removed** `[tested]`
`src/collect.js:582-585`.
Models already shown hold slots and are then dropped: 8 of 25 on 2026-12-02, 15
of 25 on 2026-12-22. On live data the order used now leaves 9 models; the
reverse order leaves 19.
Fix: filter first, then cap.

**col-20 · M · A second full run on the same day loses the leaderboard section**
`[tested]`
`src/fetchers/providers/leaderboard-html.js:57`,
`src/lib/leaderboard-snapshots.js`.
After publishing, the ledger already holds today's ranking, so today is compared
with itself. The other ledgers handle this case. Not seen in production.
Fix: store the report date with the ledger and compare with an earlier date.

Low:

- **col-21** `[tested]` `github_developers.enabled: false` falls through to a
  scraper that produces fake repo cards (`github-developers-api.js:89-91`;
  same cards as `col-9`, reached through a documented setting).
- **col-22** `phison_overlay.enabled` is read by nothing
  (`src/lib/sources.js:16-20`).
- **col-23** `[tested]` `feeds-snapshot.json` keeps the 15 oldest items per
  source (`src/lib/snapshot.js:49-53`). Only the legacy page shows them.
- **col-24** The footer's warning state cannot occur, because a source with no
  items is not in the list at all (`eleventy.config.js:235-240`).
- **col-25** `[tested]` `miniflux-sync` cannot repair a feed whose title was
  never set (`src/lib/miniflux-sync.js:19-45`).
- **col-26** `[tested]` A word between currency and number loses the currency:
  `美金約5,000,000元` gets a plain `500 萬元`
  (`mops-twse-openapi.js:59-79`). Not seen in live filings.
- **col-27** `[tested]` Telemetry counts a source that returned too few items as
  healthy (`src/fetchers/run-chain.js:23-31`).
- **col-28** An author's own GitHub Discussion counts as independent validation
  in the 新發現 funnel (`src/lib/excellence.js:269-283`).
- **col-29** `[tested]` `source-ages.json` compares a UTC day with a Taipei day:
  40 of 575 items on 2026-12-22 are one day off (`src/lib/source-dates.js`).
- **col-30** Show HN falls back to the ordinary front page
  (`src/sources/presets.js:54-61`).

### Report content and site (`rpt`)

**rpt-11 · H · Every MOPS card links to a page that is not the filing**
`[tested]`
`src/fetchers/providers/mops-twse-openapi.js:104`.
The address is no longer served and redirects to an error page, then to the MOPS
home page: 118 of 118 links in the window, 35 of them in December. The old host
still answers but shows an empty search form, so swapping the host does not fix
it. Checked with `curl`, not in a browser.
Fix: find an address that opens the company's filings, and check it in a browser
before use. If none exists, show the ticker and date without a link.

**rpt-12 · M · The same-day check rewrites the fixed heading, not the claim**
`[tested]`
`src/lib/faithfulness.js:157-158,413`.
Every lead must open with the heading 「今日重點」. The pattern matches 「今日」 there
first and replaces only the first match. All 16 leads flagged in the window had
the heading changed to 「近期重點」 while the claim stayed. The 2026-12-21 page is
live with it.
Fix: leave the heading out of the checked text and repair the sentence that
cites the older item. Use the real heading in the fixture.

**rpt-13 · M · The lead is checked against sources it cannot find** `[tested]`
`src/lib/faithfulness.js:148-153,222`, `src/lib/report-confidence.js:127`.
The lookup uses `item.source`, which 1 of 1,287 curated items has since
2026-11-29. The lead matched no item on 11 of 23 days and never more than two.
The fixtures include the field, so the tests pass.
Fix: attach `source` in code from the staging item, and use fixtures in the
shape Stage 2 writes.

**rpt-14 · M · Urls are retyped by the model and never checked** `[tested]`
`src/curators/validate-output.js`, `src/lib/seen-items.js:57-71`.
The 2026-12-01 report links to a commit that does not exist: two characters of
the hash are swapped. Six arXiv papers appeared on two consecutive days because
the model dropped the `v1` suffix once, which makes a different url.
Fix: take the url from the staging record after curation, and identify a paper
by its arXiv id.

**rpt-15 · M · One SK hynix article is published several times under different
addresses** `[tested]`
`src/lib/seen-items.js:57-71`.
The newsroom serves an article at several urls. Between 2026-12-11 and
2026-12-19 two articles took 7 slots, one of them on four consecutive days.
Fix: make source plus title part of an item's identity.

**rpt-16 · M · Same-day dedup covers one pair of groups** `[tested]`
`src/lib/merge.js:136-155`.
Only `market.taiwan` is compared with `pulse.chinese_community`, although the
prompt promises all of 市場. Four December articles appear in both
`market.funding` and pulse on the same day.
Fix: compare every `market` group.

**rpt-17 · M · 「逾期未判」 includes predictions that were judged, and the
2026-12-31 batch does not fit** `[tested]`
`src/lib/predictions.js:33-44,213-215`.
Closing as judged takes three `unclear` answers. A large batch never gets a
third round within 14 days, so it expires, and the docs call that "never
judged". All 111 such entries had been answered once or twice. For the 383
predictions due on 2026-12-31, a simulation with the real functions leaves 227
never offered; the published counter would jump from 385 to at least 665.
Fix: close an answered entry as `unclear`. What to do with the other 227 is an
owner decision, needed before 2027-01-01.

**rpt-18 · M · The Wiki part of the report context has not changed since June**
`[tested]`
`scripts/hermes/build-report-context.mjs:135-155`.
The tracking file still holds only the instructions it was created with. With
nothing else to pick, the code passes those instructions to the synthesizer as a
"selected tracking item": the same text in 180 of 181 archived contexts. The due
predictions, which are real cross-day input, come from the ledger instead.
Fix, owner decision: maintain the file, or drop the Wiki input and its required
`--wiki-root`. Either way an empty source should say so.

Low:

- **rpt-19** `[tested]` All four paid curator repairs in December fixed
  `url: null` on a benchmark, which the prompt invites. Treat `null` as absent
  (`themes/ai-builder/sections/tech/curator.md:111`).
- **rpt-20** `[tested]` The report's date is the one the model typed
  (`src/lib/merge.js:349`). A wrong one would fail every site build until
  corrected. Never happened in 75 reports.
- **rpt-21** `[tested]` `sleeper: null` or a prediction without `id` rejects the
  whole editorial and costs another synthesis (`src/lib/repair-editorial.js`).
- **rpt-22** `[tested]` 「跨來源：N 則」 is a number no prompt defines; 12 of 57 in
  December differ from the links on the same card
  (`section-signals.njk:43`).
- **rpt-23** `[tested]` 327 of 1,075 December ids break the documented format.
  Links still resolve. Assign ids in code.
- **rpt-24** `[tested]` The wording check skips two published fields, and its
  four mainland-term findings since 2026-11-29 were all false
  (`src/lib/report-lint.js:50`).
- **rpt-25** `[tested]` `age_days` never appears in the report context: the
  lookup uses ids, the file is keyed by url
  (`build-report-context.mjs:88-91`). The fixture has the wrong shape too.
- **rpt-26** `[tested]` A long evidence line is cut while its header still says
  "complete list" (`src/lib/prediction-evidence.js:27,244`). Not reached so far.
- **rpt-27** `[tested]` 預測追蹤 counts only new predictions: 「1 項」 above 13
  cards on 2026-12-21 (`section-signals.njk:91`).
- **rpt-28** The contrarian call prints a deadline that nothing follows up: 9
  have passed without a verdict.

### Documentation, dependencies and CI (`doc`, `dep`)

**doc-8 · M · The documented way to change or add a section does not work**
`[tested]`
`CLAUDE.md` (Themes, "Schema-first"), `CONTRIBUTING.md`,
`.claude/rules/agent-prompts.md`, `docs/architecture.md:553-566`.
All of them send the reader to `themes/<theme>/sections/<id>/partial.njk`. No
template includes those files: a marker added there appears 0 times in the built
page, while the same marker in `site/_includes/v2/` appears 4 times. Adding a
section with "no edits in `src/` or `scripts/`" produces no tab and no error,
because the four section names are hard-coded in at least eight places
(`stages.js:16`, `curate.sh:82`, `merge-report.sh:37,74`,
`build-synthesizer-prompt.mjs:14` and others). `ui-strings.yaml` and
`critical:` in `theme.yaml` have no reader either.
Fix, owner decision: wire them up, or delete the unused files and correct the
docs. No second theme or fifth section is planned anywhere in the repo, which
favours deleting.

Low:

- **doc-9** Text that no longer matches the code: `docs/data-sources.md:228-240`
  (floor 100, 10 per topic and "shipped"; the code has 40, 25 and 新發現) and its
  "37 sources"; "top-5 changed" for leaderboards, where the code uses the top
  10; `.claude/rules/tests.md` ("no mocking"; 21 test files mock);
  retired flags in `src/lib/theme.js:3` and `deploy.yml:147`;
  `src/lib/commit.js:226` (`--remove` after the paths fails);
  `SYNTH_FALLBACK_MODEL` missing from `.env.example`; "side project ideas" in
  `site/_includes/base.njk:9,15,20`. `check:sources` cannot catch the first one:
  it compares 10 names, and the registry has 76 sources.
- **doc-10** `[tested]` Two debug tools mislead.
  `scripts/sim-section-condense.mjs` always reports 0 tech items;
  `scripts/drill-fallback.sh` disables one provider at a time, so it could not
  have found the dead Firecrawl API.
- **dep-6** `[tested]` `npm audit` reports 4 high and 3 moderate advisories, all
  through `cheerio`. The `parse5` crash needs a lone surrogate in a JavaScript
  string; both call sites pass decoded UTF-8, which cannot contain one. No
  action until `cheerio` updates. #231 and #234 are superseded by the lockfile;
  #272, #274 and #275 are green and mergeable.

### Dimensions with no findings

- **Site injection**: script, handler and `javascript:` payloads in every
  rendered field produce no active markup and a well-formed feed.
- **Links inside a report**: 0 dead `source_links` of 380 in December.
- **Prediction bookkeeping**: the published score matches a rebuild from the
  ledger on 23 of 23 days.
- **Topic rotation, arXiv quotas and the feed list**: behave as documented.
- **`commit.js`**: isolated index, pinned lease, token kept out of arguments and
  errors.
- **Shell injection and secrets**: feed text never reaches a shell; no secrets
  committed; both `.env` files are owner-only.
- **Aggregator**: all three services listen on loopback only.
- **2026-11-28 review**: `sec-3`, `arc-1` and `arc-3` are resolved. Still
  deferred: `col-9`, `col-10`, `col-11`, `rpt-7`, `ops-4`.

### Not covered

Whether the prose and the prediction verdicts are true; pages in a real browser;
real Firecrawl calls; Miniflux's live state; the effect of the prompt changes in
#279 and #281, which have at most two reports behind them.

## Roadmap

One batch = one concern = one pull request.

**Operator actions (each needs an explicit go)**

- **A. Publish the 2026-11-30 report.** It validates, and a scratch run of the
  same command worked. This also makes its `ops-10` ledger entries true. Its one
  prediction would not enter the ledger.
- **B. Merge #272, #274 and #275; close #231 and #234.**
- **C. Require the `build` check on `main`** (`sec-5`), after removing the
  workflow's path filter.

**Code batches**

| # | Batch | Findings | Type | Est. size |
|---|---|---|---|---|
| 1 | Give pipeline LLM calls their own config directory | sec-4 | `fix(security)` | ~80 lines |
| 2 | Prediction backlog and what "expired" means | rpt-17 | `fix(predictions)` | ~100 lines — **decision first, before 2027-01-01** |
| 3 | Correct HN comment counts | col-12 | `fix(sources)` | ~60 lines |
| 4 | Working MOPS links | rpt-11, col-26 | `fix(mops)` | ~60 lines |
| 5 | Tests for the run verdict and the push | ops-14 | `test(ops)` | ~250 lines |
| 6 | Publish as a stage that catches up on missed reports | ops-9, ops-17 | `fix(ops)` | ~350 lines |
| 7 | All four ledgers advance at publish | ops-10, ops-20 | `fix(ledgers)` | ~200 lines |
| 8 | Item facts come from staging, not from the model | rpt-13, rpt-14, rpt-15, rpt-23 | `fix(merge)` | ~350 lines |
| 9 | A faithfulness check that reports what it checked | rpt-12, ops-12, ops-19 | `fix(faithfulness)` | ~200 lines |
| 10 | One url rule for same-day dedup | col-13, rpt-16 | `fix(dedup)` | ~120 lines |
| 11 | Name partial fetches and backup providers | col-15, col-16, col-27 | `fix(collect)` | ~180 lines |
| 12 | Windows and caps that let new items through | col-14, col-17, col-19, col-29 | `fix(collect)` | ~200 lines |
| 13 | Leaderboard ties and same-day re-runs | col-18, col-20 | `fix(leaderboards)` | ~180 lines |
| 14 | Collect inside the sequencer | ops-11, ops-18, ops-21 | `fix(ops)` | ~200 lines |
| 15 | Recovery commands and costs that are right | ops-13, ops-15, ops-16 | `fix(ops)` | ~150 lines |
| 16 | Wiki context: maintain or remove | rpt-18, rpt-25 | `refactor(context)` | **decision first** |
| 17 | Theme contract: wire up or delete | doc-8, col-22 | `refactor(theme)` | **decision first** |
| 18 | Tolerate small model slips | rpt-19, rpt-20, rpt-21 | `fix(schemas)` | ~120 lines |
| 19 | Signals page details | rpt-22, rpt-24, rpt-26, rpt-27, rpt-28 | `fix(site)` | ~150 lines |
| 20 | Archive from the `data` branch | arc-4 | `fix(archive)` | ~60 lines |
| 21 | Docs and debug tools | doc-9, doc-10 | `docs` | ~120 lines |

Column legend — *#*: suggested order. *Findings*: ids from the sections above.
*Type*: Conventional Commits type and scope. *Est. size*: rough changed lines
including tests.

Dependencies: 5 → 6 → 7 and 6 → 14, because they change the same publish path;
8 → 9, because the check needs `source`. The rest are independent. Not worth a
batch of their own: `col-21`, `col-23`, `col-24`, `col-25`, `col-28`, `col-30`,
`dep-6`.
