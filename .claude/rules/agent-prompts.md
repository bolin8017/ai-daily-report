---
paths:
  - "themes/**/*.md"
---

# Agent prompt editing rules

## These files are the quality lever

The prompts under `themes/<ACTIVE_THEME>/` drive the LLM-produced daily report: `synthesizer.md` + `quality.md` (Stage 3), `sections/_shared.md` + `sections/<id>/curator.md` (Stage 2), and `wording.md` (both stages). Changes here directly affect report quality, schema compliance, and voice.

## How they are consumed

- **Curators** are single-turn `claude -p` calls with no tools. `src/curators/_base.js` (`buildCuratorPrompt()`) inlines the section's staging slice after the curator prompt; the reply is the JSON object, which `scripts/curate.sh` extracts and validates.
- **Synthesizer**: `scripts/hermes/build-synthesizer-prompt.mjs` inlines curated output, report context and the small raw inputs ahead of `synthesizer.md` + `quality.md`. It has Read/Grep only (for the large `feeds-*.json` files); its reply is the editorial JSON only.

## When editing prompts

- **Outcome-oriented, not mechanism-prescriptive**: describe the reader persona and show good/bad examples rather than hard count/length rules. Counts in a prompt are ceilings, not targets.
- Keep the audience lock: the reader is an **AI engineer who builds** the engine layer under image and video generation and looks for new uses of SSDs in AI systems (`synthesizer.md` "Reader" is the full definition), not a decision-maker
- Section descriptions say **what question the section answers**, not how many items or words to write
- Schema is the contract: if the prompt and schema disagree about a field, schema wins. Update the section `schema.js` first if you need a new field, then the prompt, then the template `site/_includes/v2/section-<id>.njk`
- Sources are named by their staging `source` id, not by display name; `tests/curator-source-routing.test.js` fails when a prompt routes a source that does not exist
- Wording rules (Taiwan terms, full-width punctuation, no em dash) live only in `themes/<theme>/wording.md`, which `_base.js` (after the inlined inputs: ahead of them the tech curator ignored it) and `build-synthesizer-prompt.mjs` (after `quality.md`) inline verbatim; change them there, never by pasting a copy into another prompt. Its 「不用 | 改用」 table is also what `src/lib/report-lint.js` counts, so a term that is legitimate in another sense goes in the 「看語意才換」 table (prompt-only), not the first one
- Chinese examples in any theme prompt must obey those rules (no `——`, no half-width punctuation glued to Chinese text): the model copies what it is shown. `tests/theme-wording.test.js` enforces it; backticked text is exempt
- After prompt changes, run `npm test`, then a `--skip-push` pipeline to verify the agent still produces schema-valid output
- The prompts were calibrated against 4 external reviewers; avoid removing constraints without understanding why they were added
