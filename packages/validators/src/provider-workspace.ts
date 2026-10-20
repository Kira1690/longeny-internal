import {
  CASE_LIMITS,
  QUEUE_DEFAULT_LIMIT,
  QUEUE_FLAG_FILTERS,
  QUEUE_MAX_LIMIT,
  RRO_STATES,
} from '@longeny/types';
import { z } from 'zod';

const boolString = z.enum(['true', 'false']).transform((v) => v === 'true');

/**
 * GET /care-team/my-patients — the provider queue. Every parameter is optional; with none the
 * answer is the caller's whole caseload in queue order, as before. Strict: an unknown parameter
 * is a 400 rather than a silently ignored filter.
 */
export const providerQueueQuerySchema = z
  .object({
    stage: z.enum(RRO_STATES).optional(),
    flag: z.enum(QUEUE_FLAG_FILTERS).optional(),
    review_required: boolString.optional(),
    /** Only profiles where the caller is the active lead (`lead_only=true`). */
    lead_only: boolString.optional(),
    /** Case-insensitive match on the patient's name (first, last or both). */
    q: z.string().trim().min(1).max(100).optional(),
    limit: z.coerce.number().int().min(1).max(QUEUE_MAX_LIMIT).default(QUEUE_DEFAULT_LIMIT),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
  })
  .strict();
export type ProviderQueueQuery = z.infer<typeof providerQueueQuerySchema>;

const cap = (c: { default: number; max: number }) =>
  z.coerce.number().int().min(1).max(c.max).default(c.default);

/** GET /profiles/:id/case — how much of each list to include. */
export const caseDetailQuerySchema = z
  .object({
    notes_limit: cap(CASE_LIMITS.notes),
    check_ins_limit: cap(CASE_LIMITS.check_ins),
    outcome_reviews_limit: cap(CASE_LIMITS.outcome_reviews),
    reports_limit: cap(CASE_LIMITS.reports),
  })
  .strict();
export type CaseDetailQuery = z.infer<typeof caseDetailQuerySchema>;
