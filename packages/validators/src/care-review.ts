import {
  CARE_TEAM_CHANGE_MAX_OPS,
  OUTCOME_REVIEW_DECISIONS,
  REASSESSMENT_EVENT_REASONS,
  REASSESSMENT_STATUSES,
} from '@longeny/types';
import { z } from 'zod';

const role = z.enum(['lead', 'doctor', 'physiotherapist', 'nutrition', 'coach', 'ancillary']);
const note = (max: number) => z.string().trim().min(1).max(max);

const addOp = z.object({ op: z.literal('add'), providerId: z.string().uuid(), role }).strict();
const removeOp = z.object({ op: z.literal('remove'), memberId: z.string().uuid() }).strict();
const changeRoleOp = z
  .object({ op: z.literal('change_role'), memberId: z.string().uuid(), role })
  .strict();
const transferLeadOp = z
  .object({
    op: z.literal('transfer_lead'),
    memberId: z.string().uuid(),
    previous_lead_role: role.exclude(['lead']).optional(),
  })
  .strict();

/**
 * POST /profiles/:id/care-team/change. The reason is part of the audit trail, so it is required.
 * Operations run in order inside one transaction; all of them apply or none does.
 */
export const careTeamChangeSchema = z
  .object({
    reason: note(1000),
    changes: z
      .array(z.discriminatedUnion('op', [addOp, removeOp, changeRoleOp, transferLeadOp]))
      .min(1)
      .max(CARE_TEAM_CHANGE_MAX_OPS),
  })
  .strict();
export type CareTeamChangeInput = z.infer<typeof careTeamChangeSchema>;

/** POST /profiles/:id/outcome-review. */
export const outcomeReviewCreateSchema = z
  .object({
    decision: z.enum(OUTCOME_REVIEW_DECISIONS),
    note: note(2000),
    /** Optionally closes a pending reassessment in the same step. */
    reassessment_id: z.string().uuid().optional(),
  })
  .strict();
export type OutcomeReviewCreateInput = z.infer<typeof outcomeReviewCreateSchema>;

/** GET /profiles/:id/outcome-review?history=. How many past decisions to include. */
export const outcomeReviewQuerySchema = z
  .object({ history: z.coerce.number().int().min(0).max(50).default(5) })
  .strict();

/** GET /profiles/:id/reassessments?status=. */
export const reassessmentListQuerySchema = z
  .object({ status: z.enum([...REASSESSMENT_STATUSES, 'all']).default('all') })
  .strict();

/** POST /profiles/:id/reassessments/:rid/done. The note is optional. */
export const reassessmentDoneSchema = z
  .object({ note: z.string().trim().min(1).max(2000).optional() })
  .strict();

/** POST /internal/profiles/:id/reassessment-trigger. */
export const reassessmentTriggerSchema = z
  .object({
    reason: z.enum(REASSESSMENT_EVENT_REASONS),
    sourceRef: z.string().trim().min(1).max(120),
  })
  .strict();

/**
 * POST /internal/reassessment-scan. `asOf` is the TEST CLOCK: it evaluates the scan as of another
 * instant so the 90-day observation period can be exercised. It exists only on this HMAC route.
 */
export const reassessmentScanSchema = z.object({ asOf: z.string().datetime().optional() }).strict();
