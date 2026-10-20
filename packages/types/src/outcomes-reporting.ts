/**
 * Outcomes and reporting (V-W13-2): constants shared by the provider reports, the admin report,
 * their validators and the tests. The read models are built in user-provider-service and
 * documented in docs/30.
 *
 * Spec: plan/rro/week-10-dashboards-reporting.md section 10.2 (XLS rows 17-19), framework
 * section 12 steps 9 and 10 ("review, adjust and optimise"), diagram "9 Review, adjust & optimise"
 * and "Shared infrastructure" (admin reporting).
 */

/** `granularity=` on the transitions report. */
export const REPORT_GRANULARITIES = ['week', 'month'] as const;
export type ReportGranularity = (typeof REPORT_GRANULARITIES)[number];
export const REPORT_DEFAULT_GRANULARITY: ReportGranularity = 'week';

/** Date range: the default is the last 90 days (today included), the longest is 366 days. */
export const REPORT_DEFAULT_RANGE_DAYS = 90;
export const REPORT_MAX_RANGE_DAYS = 366;

/**
 * What kind of move a transition was. Mutually exclusive, first match wins:
 * `red_flag_step_back` (the lead's step back to Reverse under an open flag), `override_of_review`
 * (the lead confirmed a stage the review did not support), `hold` (same stage), `forward`,
 * `step_back`. A profile's first row (no `from_state`) is its creation, not a move, and is
 * left out of every count and list.
 */
export const TRANSITION_DIRECTIONS = [
  'forward',
  'step_back',
  'override_of_review',
  'red_flag_step_back',
  'hold',
] as const;
export type TransitionDirection = (typeof TRANSITION_DIRECTIONS)[number];

/** The class of reason behind a transition. Never the free text the clinician wrote. */
export const TRANSITION_REASON_CLASSES = [
  'red_flag_step_back',
  'review_override',
  'physician_confirm',
  'clinician',
  'admin',
  'patient',
  'system',
  'other',
] as const;
export type TransitionReasonClass = (typeof TRANSITION_REASON_CLASSES)[number];

/** Transitions list page size. */
export const REPORT_LIST_DEFAULT_LIMIT = 50;
export const REPORT_LIST_MAX_LIMIT = 200;

/** `window=` (days) on the adherence report. */
export const ADHERENCE_REPORT_DEFAULT_WINDOW = 28;
export const ADHERENCE_REPORT_MAX_WINDOW = 366;

/**
 * Adherence distribution buckets: [0,25), [25,50), [50,75), [75,100]. 100 belongs to the last,
 * so every percentage falls in exactly one bucket.
 */
export const ADHERENCE_BUCKET_EDGES = [25, 50, 75] as const;
export const ADHERENCE_BUCKETS = ['0-25', '25-50', '50-75', '75-100'] as const;
export type AdherenceBucket = (typeof ADHERENCE_BUCKETS)[number];

/**
 * Small-cell suppression (admin report): a count of 1 to 4 is returned as this string, so a
 * rare combination cannot be traced to one or a few people. Zero is returned as 0.
 */
export const SMALL_CELL_THRESHOLD = 5;
export const SMALL_CELL_MASK = '<5';
