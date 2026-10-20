import {
  FUNCTIONAL_BOUNDS,
  FUNCTIONAL_METHODS,
  FUNCTIONAL_NOTE_MAX,
  type FunctionalBound,
  RRO_PILLARS,
} from '@longeny/types';
import { z } from 'zod';

/**
 * The RRO intake form — the one definition.
 *
 * Two things consume this shape: the endpoint a patient submits
 * (`POST /intake`) and the classifier contract that feeds the same answers to a
 * model (`rroClassifierInputSchema.intake`). They were about to be written
 * twice, which is how a field ends up accepted by the form and ignored by the
 * classifier.
 *
 * Every list is bounded. These strings are pasted into a model prompt, so an
 * unbounded array is both a cost problem and a prompt-injection surface.
 */

/** One free-text clinical entry — a symptom, a goal, a condition, a medication. */
const entrySchema = z.string().trim().min(1).max(200);

/**
 * A bounded finite number. `z.number()` already rejects NaN and strings (a
 * numeric string is a client bug, not a measurement); `.finite()` rejects
 * Infinity, which a lenient JSON producer can emit.
 */
function bounded({ min, max, integer }: FunctionalBound) {
  const base = z.number().finite().min(min).max(max);
  return (integer ? base.int() : base).optional();
}

/** Latest calendar date a patient anywhere on Earth could already be on (UTC+14). */
function latestPlausibleDate(): string {
  return new Date(Date.now() + 14 * 3600 * 1000).toISOString().slice(0, 10);
}

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use an ISO date (YYYY-MM-DD)')
  .refine((s) => {
    const t = new Date(`${s}T00:00:00Z`).getTime();
    return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
  }, 'Not a real date')
  .refine((s) => s <= latestPlausibleDate(), 'assessedOn cannot be in the future');

const activitiesOfDailyLivingSchema = z
  .object({
    katzIndex: bounded(FUNCTIONAL_BOUNDS.katzIndex),
    instrumentalAdlIndependent: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'activitiesOfDailyLiving needs at least one value',
  });

/**
 * Functional assessment (RRO input C). Strict: an unknown key is rejected so a
 * misspelt measurement cannot be silently dropped. An object carrying no
 * measurement (only a note, a date or a method) is rejected, and a measurement
 * without `method` is rejected: the engine must know whether a number was
 * measured or remembered.
 */
export const functionalSchema = z
  .object({
    gripStrengthKg: bounded(FUNCTIONAL_BOUNDS.gripStrengthKg),
    walkingSpeedMps: bounded(FUNCTIONAL_BOUNDS.walkingSpeedMps),
    sixMinuteWalkMetres: bounded(FUNCTIONAL_BOUNDS.sixMinuteWalkMetres),
    chairStand30sCount: bounded(FUNCTIONAL_BOUNDS.chairStand30sCount),
    timedUpAndGoSeconds: bounded(FUNCTIONAL_BOUNDS.timedUpAndGoSeconds),
    singleLegStandSeconds: bounded(FUNCTIONAL_BOUNDS.singleLegStandSeconds),
    vo2MaxMlKgMin: bounded(FUNCTIONAL_BOUNDS.vo2MaxMlKgMin),
    skeletalMuscleMassKg: bounded(FUNCTIONAL_BOUNDS.skeletalMuscleMassKg),
    skeletalMuscleIndex: bounded(FUNCTIONAL_BOUNDS.skeletalMuscleIndex),
    activitiesOfDailyLiving: activitiesOfDailyLivingSchema.optional(),
    method: z.enum(FUNCTIONAL_METHODS).optional(),
    assessedOn: isoDate.optional(),
    note: z.string().trim().min(1).max(FUNCTIONAL_NOTE_MAX).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!hasFunctionalMeasurement(v)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'functional needs at least one measurement',
      });
    } else if (v.method === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['method'],
        message: 'method is required when a measurement is present',
      });
    }
  });

export type FunctionalInput = z.infer<typeof functionalSchema>;

/** True when the block carries at least one measured value (not just method / date / note). */
export function hasFunctionalMeasurement(f: {
  [k: string]: unknown;
}): boolean {
  const meta = new Set(['method', 'assessedOn', 'note']);
  return Object.entries(f).some(([k, v]) => !meta.has(k) && v !== undefined && v !== null);
}

export const intakeSchema = z.object({
  symptoms: z.array(entrySchema).max(50).default([]),
  goals: z.array(entrySchema).max(20).default([]),
  conditions: z.array(entrySchema).max(50).default([]),
  medications: z.array(entrySchema).max(50).default([]),
  /** Ranked, highest priority first. The classifier weighs but does not obey this. */
  pillarPriorities: z.array(z.enum(RRO_PILLARS)).max(RRO_PILLARS.length).default([]),
  /** Functional assessment (RRO input C). Absent unless supplied. */
  functional: functionalSchema.optional(),
});

export type Intake = z.infer<typeof intakeSchema>;

/**
 * POST /intake — the submitted body.
 *
 * `profileId` is deliberately absent: the subject of care comes from the
 * resolved profile context (`X-Active-Profile-Id`, ownership re-checked on every
 * request), never from the body. A body-supplied profile id would be a
 * client-controlled scope, which is the whole problem the profile context
 * exists to solve.
 */
export const submitIntakeSchema = intakeSchema
  .extend({
    notes: z.string().trim().max(5000).optional(),
  })
  // Unknown keys are rejected, not dropped. Every field here has a `.default([])`,
  // so a client that wraps its answers in the wrong envelope — `{answers: {...}}`
  // instead of the flat body — had every real field stripped and still got a 201
  // with an empty intake stored against the patient. Silent field-dropping is
  // tolerable on a search filter; on a clinical form it means the patient
  // believes they submitted and the record says they said nothing.
  .strict();

export type SubmitIntake = z.infer<typeof submitIntakeSchema>;

/**
 * An intake carrying nothing at all to store or reason about. A clinic may
 * submit functional measurements alone, so a `functional` block counts.
 */
export function isEmptyIntake(
  intake: Pick<Intake, 'symptoms' | 'goals' | 'conditions'> & { functional?: unknown },
): boolean {
  return !hasNarrative(intake) && intake.functional == null;
}

/**
 * Symptoms, goals or conditions: the narrative the classifier and the summary
 * prompts reason over. They do not read `functional` yet (the deterministic
 * domain engine does), so a functional-only intake is storable but is refused
 * by the AI paths as `insufficient_data`.
 */
export function hasNarrative(intake: Pick<Intake, 'symptoms' | 'goals' | 'conditions'>): boolean {
  return intake.symptoms.length > 0 || intake.goals.length > 0 || intake.conditions.length > 0;
}
