import { z } from 'zod';

// The arXiv query domains. The order is load-bearing: it is the precedence a
// paper matching several domains is counted under, and the order unused quota
// is handed out in (src/fetchers/providers/arxiv-rss.js).
export const ARXIV_DOMAINS = ['generation', 'efficiency', 'agents', 'storage'];

const TopicSchema = z.object({
  level: z.enum(['core', 'rotating', 'off']),
  label: z.string(),
  github: z.array(z.string().min(1)).default([]),
  arxiv: z.array(z.string().min(1)).default([]),
  // Which arXiv query this interest's keywords join. Defaults to the broadest
  // domain so an interest added without one is still queried.
  domain: z.enum(ARXIV_DOMAINS).default('agents'),
  // Terms a headline must contain to pass the Stage 1 pre-filter on sources
  // with `headlineFilter: true` (src/lib/headline-filter.js).
  headlines: z.array(z.string().min(1)).default([]),
  note: z.string().optional(),
});

// Per-domain overrides of the arXiv query (src/fetchers/providers/arxiv-rss.js).
// Both optional; a domain without an entry uses the provider's defaults.
const ArxivDomainSchema = z
  .object({
    // arXiv categories this domain's query is restricted to, e.g. cs.AR. The
    // pattern keeps anything but a category name out of the search_query.
    categories: z
      .array(z.string().regex(/^[a-z-]+(\.[A-Za-z-]+)?$/))
      .min(1)
      .optional(),
    // Most papers the domain stages per day. Unset: an equal share of the
    // staged total, plus a turn at whatever the other domains leave unused.
    quota: z.number().int().positive().optional(),
  })
  .strict();

export const InterestsSchema = z.object({
  arxiv_domains: z.partialRecord(z.enum(ARXIV_DOMAINS), ArxivDomainSchema).default({}),
  // Required, no default: interests.yaml is the single place that says how
  // many rotating interests are searched per day.
  rotation: z.object({ rotating_per_day: z.number().int().positive() }),
  interests: z.record(z.string(), TopicSchema),
});
