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
  note: z.string().optional(),
});

export const InterestsSchema = z.object({
  // Required, no default: interests.yaml is the single place that says how
  // many rotating interests are searched per day.
  rotation: z.object({ rotating_per_day: z.number().int().positive() }),
  interests: z.record(z.string(), TopicSchema),
});
