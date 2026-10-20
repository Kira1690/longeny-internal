/**
 * The clinician workspace (V-W12-1 provider queue, V-W12-2 case detail).
 *
 * Spec: prep/planning/13-rro-domain-level-framework.md section 12 step 5 (clinical review) and
 * plan/rro/week-08-workspace.md sections 8.1 and 8.2. Constants only; the read models are built
 * in user-provider-service and documented in docs/26.
 */

/** `flag=` filter on the provider queue. */
export const QUEUE_FLAG_FILTERS = ['open', 'acute', 'none'] as const;
export type QueueFlagFilter = (typeof QUEUE_FLAG_FILTERS)[number];

/** Queue page size: the default keeps the pre-existing "everything" answer for a normal caseload. */
export const QUEUE_DEFAULT_LIMIT = 100;
export const QUEUE_MAX_LIMIT = 200;

/** `plan.status` on a queue row. `approved` means a plan is in effect; `draft` means one is being written. */
export const QUEUE_PLAN_STATUSES = ['none', 'draft', 'approved'] as const;
export type QueuePlanStatus = (typeof QUEUE_PLAN_STATUSES)[number];

/**
 * The sections of `GET /profiles/:id/case`. Each is read independently; `sections_status` says,
 * per section, whether it was read (`ok`, possibly empty) or could not be (`unavailable`).
 */
export const CASE_SECTIONS = [
  'consent',
  'rro',
  'intake',
  'readings',
  'reports',
  'plan',
  'tasks',
  'notes',
  'check_ins',
  'adherence',
  'domain_map',
  'transition_review',
  'red_flags',
  'reassessments',
  'outcome_reviews',
  'care_team',
] as const;
export type CaseSection = (typeof CASE_SECTIONS)[number];

export type CaseSectionStatus = 'ok' | 'unavailable';

/** Per-list caps of the case detail. */
export const CASE_LIMITS = {
  notes: { default: 10, max: 50 },
  check_ins: { default: 14, max: 90 },
  outcome_reviews: { default: 5, max: 20 },
  reports: { default: 3, max: 10 },
  transitions: 10,
  tasks: 100,
  red_flags: 100,
  reassessments: 50,
} as const;
