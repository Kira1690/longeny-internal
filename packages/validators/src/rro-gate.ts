import {
  RRO_CONFIRMABLE_STATES,
  RRO_DOMAINS,
  RRO_DOMAIN_STATUSES,
  RRO_SUGGESTION_SOURCES,
} from '@longeny/types';
import { z } from 'zod';

/**
 * The physician-confirm gate (framework section 13): the AI recommends, the lead physician
 * confirms, the platform updates. These are the two bodies that make up the gate.
 */

/** One domain as the lead decides it. */
export const rroConfirmDomainSchema = z
  .object({
    domain: z.enum(RRO_DOMAINS),
    status: z.enum(RRO_DOMAIN_STATUSES),
    /** 0-4; omitted when the lead gives a status without a score. */
    score: z.number().int().min(0).max(4).optional(),
  })
  .strict();

/**
 * POST /profiles/:id/rro-state/confirm.
 *
 * `state` is the final decision, whether or not it matches the suggestion. `domains` are
 * the lead's own statuses and override, per domain, whatever `classificationId` supplies.
 */
export const rroConfirmSchema = z
  .object({
    state: z.enum(RRO_CONFIRMABLE_STATES),
    classificationId: z.string().uuid().optional(),
    domains: z
      .array(rroConfirmDomainSchema)
      .max(RRO_DOMAINS.length)
      .refine((d) => new Set(d.map((x) => x.domain)).size === d.length, {
        message: 'each domain may appear once',
      })
      .optional(),
    reason: z.string().trim().min(1).max(1000),
  })
  .strict();
export type RroConfirmInput = z.infer<typeof rroConfirmSchema>;

/** POST /internal/rro-state/suggestion: what ai-content hands user-provider after classifying. */
export const rroSuggestionSchema = z
  .object({
    profileId: z.string().uuid(),
    suggestedState: z.enum(RRO_CONFIRMABLE_STATES),
    suggestedBy: z.enum(RRO_SUGGESTION_SOURCES),
    classificationId: z.string().uuid(),
    rationale: z.string().max(2000),
  })
  .strict();
export type RroSuggestionInput = z.infer<typeof rroSuggestionSchema>;
