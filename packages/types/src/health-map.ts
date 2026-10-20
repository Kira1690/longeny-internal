/**
 * RRO Health Map (V-W13-5). Framework section 14: "Each individual should have a visible RRO
 * Health Map showing baseline, current status and target by domain", plus why / working on / next
 * (the closing paragraph of that section). Constants only; the read model is built in
 * user-provider-service and documented in docs/27.
 */
import type { RroDomain } from './rro.js';

/** Who the answer is written for. The route is one; the audience decides the shape. */
export const HEALTH_MAP_VIEWS = ['owner', 'care_team'] as const;
export type HealthMapView = (typeof HEALTH_MAP_VIEWS)[number];

/**
 * What a lead may set as a domain's target. `reverse` and `acute` describe active dysfunction, not
 * somewhere to aim for, so they are refused (the framework table's Goal column holds only
 * Restore / Optimise).
 */
export const HEALTH_MAP_GOAL_TARGETS = ['restore', 'optimise'] as const;
export type HealthMapGoalTarget = (typeof HEALTH_MAP_GOAL_TARGETS)[number];

/** The 90 Days column: the newest classification at least this many days old. */
export const HEALTH_MAP_NINETY_DAYS = 90;

/** How many classifications are read from ai-content to find the 90-day one (its route caps at 50). */
export const HEALTH_MAP_HISTORY_LIMIT = 50;

/** Longest note on a goal. */
export const HEALTH_MAP_GOAL_NOTE_MAX = 1000;

/** Why the 90 Days cell has no status. */
export const NINETY_DAY_REASONS = [
  'not_enough_history',
  'history_truncated',
  'unavailable',
  /** Owner view: a past classification the physician never confirmed is not shown (G106). */
  'not_confirmed',
] as const;
export type NinetyDayReason = (typeof NINETY_DAY_REASONS)[number];

/** Plain-language names for the owner view. */
export const HEALTH_MAP_DOMAIN_LABELS: Record<RroDomain, string> = {
  metabolic: 'Metabolism',
  cardiovascular: 'Heart and circulation',
  liver: 'Liver',
  gut: 'Gut',
  muscle_function: 'Muscle and movement',
  brain_mental: 'Brain and mood',
  sleep_recovery: 'Sleep and recovery',
  nutrition_lifestyle: 'Nutrition and lifestyle',
};
