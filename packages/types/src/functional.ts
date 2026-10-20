/**
 * Functional assessment inputs (RRO framework §6 input C, "Function").
 *
 * The domain engine reads these values; the intake form only captures them.
 * Every field is optional: a patient or clinician supplies what they have.
 *
 * The bounds are plausibility limits, not clinical thresholds. They exist to
 * reject a typo (a grip strength of 400 kg) or a unit mix-up (a gait speed of
 * 120 "m/s" entered in cm/s), not to judge whether a result is good or bad.
 * Interpretation belongs to the engine's configuration. The ranges were chosen
 * by engineering and are listed for clinician review in the V-W11-8 report.
 */

/** Who produced the numbers. Required whenever any measurement is present. */
export const FUNCTIONAL_METHODS = ['self_reported', 'clinician_measured'] as const;
export type FunctionalMethod = (typeof FUNCTIONAL_METHODS)[number];

export interface FunctionalBound {
  readonly min: number;
  readonly max: number;
  readonly unit: string;
  /** True when only whole numbers are valid (counts, ordinal scores). */
  readonly integer: boolean;
}

/** Inclusive numeric bounds, one entry per measurement. Shared by validator, engine and tests. */
export const FUNCTIONAL_BOUNDS = {
  gripStrengthKg: { min: 0, max: 100, unit: 'kg', integer: false },
  walkingSpeedMps: { min: 0, max: 3, unit: 'm/s', integer: false },
  sixMinuteWalkMetres: { min: 0, max: 1000, unit: 'm', integer: false },
  chairStand30sCount: { min: 0, max: 60, unit: 'repetitions in 30 s', integer: true },
  timedUpAndGoSeconds: { min: 1, max: 120, unit: 's', integer: false },
  singleLegStandSeconds: { min: 0, max: 120, unit: 's', integer: false },
  vo2MaxMlKgMin: { min: 5, max: 90, unit: 'mL/kg/min', integer: false },
  skeletalMuscleMassKg: { min: 5, max: 80, unit: 'kg', integer: false },
  skeletalMuscleIndex: { min: 2, max: 15, unit: 'kg/m²', integer: false },
  katzIndex: { min: 0, max: 6, unit: 'score (6 = fully independent)', integer: true },
} as const satisfies Record<string, FunctionalBound>;

export type FunctionalMeasurementKey = keyof typeof FUNCTIONAL_BOUNDS;

/** Maximum length of the free-text note. */
export const FUNCTIONAL_NOTE_MAX = 500;

/** Activities of daily living. At least one key when the object is present. */
export interface ActivitiesOfDailyLiving {
  /** Katz Index of Independence in ADL, 0-6 (6 = fully independent). */
  katzIndex?: number;
  /** Independent in instrumental ADLs (shopping, cooking, medication, finances). */
  instrumentalAdlIndependent?: boolean;
}

export interface FunctionalAssessment {
  gripStrengthKg?: number;
  walkingSpeedMps?: number;
  sixMinuteWalkMetres?: number;
  chairStand30sCount?: number;
  timedUpAndGoSeconds?: number;
  singleLegStandSeconds?: number;
  vo2MaxMlKgMin?: number;
  skeletalMuscleMassKg?: number;
  skeletalMuscleIndex?: number;
  activitiesOfDailyLiving?: ActivitiesOfDailyLiving;
  /** Required when any measurement is present. */
  method?: FunctionalMethod;
  /** ISO date (YYYY-MM-DD), not in the future. */
  assessedOn?: string;
  note?: string;
}
