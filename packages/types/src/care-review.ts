/**
 * Care team change, outcome review and reassessment trigger (V-W12-3).
 * Framework section 12 step 9 (review, adjust and optimise) and step 6 (care team assignment).
 * One definition of each vocabulary: the schema CHECKs, the validators, the services and the
 * docs all name these values.
 */

/** What the lead decides at a review point. A review records the decision; it never moves the stage (that is the confirm route). */
export const OUTCOME_REVIEW_DECISIONS = [
  'continue',
  'adjust_plan',
  'step_back_review',
  'discharge_to_optimise_monitoring',
] as const;
export type OutcomeReviewDecision = (typeof OUTCOME_REVIEW_DECISIONS)[number];

/** Why a reassessment was queued (framework section 12 step 9, decision F8). */
export const REASSESSMENT_REASONS = ['observation_period', 'new_report', 'check_in'] as const;
export type ReassessmentReason = (typeof REASSESSMENT_REASONS)[number];

/** The reasons another service may queue over HMAC. `observation_period` comes only from the scan. */
export const REASSESSMENT_EVENT_REASONS = ['new_report', 'check_in'] as const;

export const REASSESSMENT_STATUSES = ['pending', 'done'] as const;
export type ReassessmentStatus = (typeof REASSESSMENT_STATUSES)[number];

/** The operations a single care team change request may carry. */
export const CARE_TEAM_CHANGE_OPS = ['add', 'remove', 'change_role', 'transfer_lead'] as const;
export type CareTeamChangeOp = (typeof CARE_TEAM_CHANGE_OPS)[number];

/** Most operations in one change request. */
export const CARE_TEAM_CHANGE_MAX_OPS = 10;
