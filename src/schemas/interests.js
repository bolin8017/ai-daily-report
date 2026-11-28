import { z } from 'zod';

const TopicSchema = z.object({
  level: z.enum(['core', 'rotating', 'off']),
  label: z.string(),
  github: z.array(z.string().min(1)).default([]),
  arxiv: z.array(z.string().min(1)).default([]),
  // Terms a headline must contain to pass the Stage 1 pre-filter on sources
  // with `headlineFilter: true` (src/lib/headline-filter.js).
  headlines: z.array(z.string().min(1)).default([]),
  note: z.string().optional(),
});

export const InterestsSchema = z.object({
  // Required, no default: interests.yaml is the single place that says how
  // many rotating interests are searched per day.
  rotation: z.object({ rotating_per_day: z.number().int().positive() }),
  interests: z.record(z.string(), TopicSchema),
});
