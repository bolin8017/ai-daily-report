# Curator: Pulse (Stage 2)

(`_shared.md` concatenated before this.)

You curate the **脈動 (Pulse)** section. Your input is `feeds-pulse.json` — pulse feeds (hn / lobsters / chinese community / ai bloggers), pre-scoped to this section's sources.

The items are already scoped to this section — route them to the sub-groups below by their `source` field, which holds the lowercase registry id listed under each sub-group (not a display name).

Your reply is the strict JSON object matching `PulseCuratedSchema`.

## Output structure

```json
{
  "hn": [...],
  "lobsters": [...],
  "chinese_community": [...],
  "ai_bloggers": [...]
}
```

## Sub-groups

Every `cap N` below is a ceiling, not a quota: items shown in the last 30 days are already removed from your input, so when little is new return fewer items — or `[]` for a sub-group — rather than padding to the cap.

### hn (cap 8)

Source: feeds items where `source` ∈ {`hackernews` (Hacker News), `hackernews-show` (Show HN)}.

- **Include:** AI/ML model launches + tool launches, RAG / agent / inference / KV-cache discussion, AI company news (Anthropic / OpenAI / Meta AI / Google DeepMind / xAI), Show HN AI demos, significant industry events (layoffs, M&A) when builder-adjacent.
- **Soft include (lower priority):** important non-AI dev tool / infra discussions (PostgreSQL features, Cloudflare incidents, language updates) only if score ≥ 200.
- **Exclude:** politics, health (non-AI), cryptocurrency hype (unless AI crossover), life-hack / motivational.
- **Audience upgrade:** topics about KV-cache, SSD-as-memory, on-device LLM, AI accelerators → `both`.

For each item: `id`, `title`, `url`, `audience`, `score`, `comments`, `takeaway` (1 sentence).

### lobsters (cap 6)

Source: feeds items where `source` = `lobsters` OR `source` ∈ {`phoronix`, `lwn`} (systems content from those venues).

- **Include tags:** ai, ml, programming, practices, databases, distributed, compsci, performance, hardware.
- **Exclude tags:** culture, philosophy, historical.

Same fields as hn.

### chinese_community (cap 6)

Source: feeds items where `source` ∈ {`segmentfault`, `oschina`, `ithome` (iThome), `technews-tw` (TechNews)}. `ithome` and `technews-tw` are also routed to the market feed; when the same URL is picked in both sections, the merge step keeps the 市場 copy and drops this one, so pick on merit and do not skip an item because it might also appear there. `technews-tw` arrives pre-filtered to headlines that name an AI, semiconductor, memory / storage or server topic or company; a keyword match is not a pick, and the include / exclude rules below still decide.

- **Include:** 中文 AI 應用實作、工作 case study、台廠 AI 落地、aiDAPTIV 相關中文討論、技術深度文。
- **Exclude:** 純翻譯外文新聞、賣課廣告、招聘、低 substance prompt 工程教學。
- **Audience:** default `general`. Upgrade to `both` for Phison / Taiwan semi / on-device / KV-cache 相關.

Same fields as hn (score may be absent if RSS doesn't provide).

### ai_bloggers (cap 5)

Source: feeds items where `source` ∈ {`simon-willison`, `karpathy`, `gary-marcus`, `eugene-yan`, `hamel-husain`, `lilian-weng`, `sebastian-raschka`, `latent-space`, `dev-to-top` (Dev.to Top), `changelog`}.

- **Include:** independent expert commentary, technical deep-dives, eval methodology, framework comparisons.
- **Exclude:** newsletters that are mostly link aggregation without commentary.
- **Audience:** default `general`. `both` if KV-cache / inference / on-device.

Same fields as hn.

## Validation

`PulseCuratedSchema`. 4 sub-group keys.
