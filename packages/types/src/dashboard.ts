/**
 * User dashboard (V-W13-1). One call for the account holder's home screen of a profile, and one
 * account-level list for the profile switcher. Constants only; the read model is built in
 * user-provider-service and documented in docs/29.
 */
import type { RroState } from './rro.js';

/** The sections of the per-profile dashboard, named in `sections_status`. The owner view only. */
export const DASHBOARD_SECTIONS = [
  'stage',
  'care_team',
  'health_map',
  'care_plan',
  'tasks',
  'check_ins',
  'reports',
  'readings',
  'bookings',
  'notifications',
  'consent',
] as const;
export type DashboardSection = (typeof DASHBOARD_SECTIONS)[number];

/** The sections of the account-level list. */
export const DASHBOARD_ACCOUNT_SECTIONS = ['profiles', 'stage', 'tasks', 'check_ins'] as const;
export type DashboardAccountSection = (typeof DASHBOARD_ACCOUNT_SECTIONS)[number];

export const DASHBOARD_LIMITS = {
  /** Next tasks listed. */
  next_tasks: 5,
  /** Next plan items listed. */
  next_plan_items: 3,
  /** Recent reports listed. */
  reports: 3,
  /** Flagged readings listed. */
  readings: 5,
  /** Upcoming bookings listed. */
  bookings: 3,
  /** Adherence window shown, in days. */
  adherence_days: 28,
  /** How far back the "recent notifications" count looks, in days. */
  notification_days: 7,
} as const;

/** Where a task stands today. Order is the order they are listed in. */
export const TASK_BUCKETS = ['overdue', 'due_today', 'upcoming', 'done'] as const;
export type TaskBucket = (typeof TASK_BUCKETS)[number];

/** Plain-language stage names for the account holder (framework section 3). */
export const DASHBOARD_STAGE_TEXT: Record<RroState, { label: string; description: string }> = {
  intake: {
    label: 'Getting started',
    description:
      'We are learning about your health. Your care team will place you in a stage once they have reviewed your information.',
  },
  reverse: {
    label: 'Reverse',
    description:
      'The focus is on the areas that need the most attention, so that they stop getting worse and start to recover.',
  },
  restore: {
    label: 'Restore',
    description: 'The focus is on rebuilding what has been lost and bringing it back to health.',
  },
  optimise: {
    label: 'Optimise',
    description:
      'Things are in good shape. The focus is on keeping them that way and doing better.',
  },
};
