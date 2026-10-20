/**
 * RRO taxonomy — the one definition.
 *
 * The care model has four states and five pillars. Before this file they were
 * about to be written down three times: a Postgres enum, a Zod validator, and
 * the AI prompt contract. Everything derives from here instead, so a state added
 * to the model cannot be added to two of the three and forgotten in the last.
 */

/** Where a profile sits in the care journey. Order is the intended progression. */
export const RRO_STATES = ['intake', 'reverse', 'restore', 'optimise'] as const;
export type RroState = (typeof RRO_STATES)[number];

/**
 * The lifestyle pillars a care plan works across. The classifier ranks these
 * per profile; a care plan targets one or more.
 */
export const RRO_PILLARS = ['nutrition', 'movement', 'sleep', 'stress', 'environment'] as const;
export type RroPillar = (typeof RRO_PILLARS)[number];

/** Who or what caused a state transition. Every transition records one. */
export const RRO_TRANSITION_SOURCES = [
  'system',
  'ai_classifier',
  'clinician',
  'patient',
  'admin',
] as const;
export type RroTransitionSource = (typeof RRO_TRANSITION_SOURCES)[number];

/**
 * Sources that may write a NEW transition row. `ai_classifier` stays in
 * RRO_TRANSITION_SOURCES so history written before the physician-confirm gate
 * (framework section 13) remains readable, but nothing may write it again: an AI result
 * is a suggestion, and only a clinician moves the stage. Enforced in the service
 * and by the `rro_transition_no_ai_source` CHECK constraint.
 */
export const RRO_WRITABLE_TRANSITION_SOURCES = RRO_TRANSITION_SOURCES.filter(
  (s) => s !== 'ai_classifier',
) as readonly Exclude<RroTransitionSource, 'ai_classifier'>[];

/** Who may put a suggestion on `rro_state.suggested_*`. Never a person: they confirm, not suggest. */
export const RRO_SUGGESTION_SOURCES = ['ai_classifier', 'rules'] as const;
export type RroSuggestionSource = (typeof RRO_SUGGESTION_SOURCES)[number];

/** States a suggestion or a confirmation can name. `intake` is where a profile starts, never a target. */
export const RRO_CONFIRMABLE_STATES = ['reverse', 'restore', 'optimise'] as const;
export type RroConfirmableState = (typeof RRO_CONFIRMABLE_STATES)[number];

/** How a profile relates to the account that owns it. */
export const PROFILE_RELATIONS = [
  'self',
  'father',
  'mother',
  'spouse',
  'child',
  'sibling',
  'other',
] as const;
export type ProfileRelation = (typeof PROFILE_RELATIONS)[number];

/** Channels a dependent profile can be reached on. They have no login. */
export const NOTIFICATION_CHANNELS = ['sms', 'email', 'calendar'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

/**
 * Transitions the model permits. Care can move forward, hold, or fall back a
 * step when a profile regresses — it cannot skip from intake to optimise.
 */
const ALLOWED_TRANSITIONS: Record<RroState, readonly RroState[]> = {
  intake: ['reverse'],
  reverse: ['restore', 'intake'],
  restore: ['optimise', 'reverse'],
  optimise: ['restore'],
};

/**
 * Carry-forward D19 (framework section 11: any stage may step back; an acute flag is the one
 * case where Reverse must be reachable from Optimise directly): while a red flag or acute domain
 * is OPEN, `restore` and `optimise` may fall back to `reverse` in one step (restore was already
 * a taxonomy edge; the exception is what lets the lead's confirm bypass the review gate for it). Without an open flag the
 * taxonomy above is exactly as it was.
 */
export interface RroTransitionContext {
  openRedFlag?: boolean;
}

/** Stages from which a step back to Reverse is the review path while a red flag is open (D19, widened from optimise only). */
export function isRedFlagStepBackFrom(from: RroState): boolean {
  return from === 'restore' || from === 'optimise';
}

export function isValidRroTransition(
  from: RroState,
  to: RroState,
  context: RroTransitionContext = {},
): boolean {
  if (to === 'reverse' && isRedFlagStepBackFrom(from) && context.openRedFlag === true) return true;
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/** The next state in the intended progression, or null at the end of it. */
export function nextRroState(current: RroState): RroState | null {
  const index = RRO_STATES.indexOf(current);
  return index >= 0 && index < RRO_STATES.length - 1 ? (RRO_STATES[index + 1] as RroState) : null;
}

// ── Domain-level RRO (client framework §1, §5, §7) ───────────────────────────
// Spec: prep/planning/13-rro-domain-level-framework.md. Eight domains, scored 0–4
// each; the overall state is derived by a gating rule, never by averaging.

/** The eight health domains of framework §5. Medication burden is a layer, not a domain. */
export const RRO_DOMAINS = [
  'metabolic',
  'cardiovascular',
  'liver',
  'gut',
  'muscle_function',
  'brain_mental',
  'sleep_recovery',
  'nutrition_lifestyle',
] as const;
export type RroDomain = (typeof RRO_DOMAINS)[number];

/** §7 scores: 0 optimised, 1 mild opportunity, 2 restore-level deficit, 3 reverse-level dysfunction, 4 acute. */
export const RRO_DOMAIN_SCORES = [0, 1, 2, 3, 4] as const;
export type RroDomainScore = (typeof RRO_DOMAIN_SCORES)[number];

/** A domain's status. `insufficient_data` means no evidence yet; it is excluded from gating. */
export const RRO_DOMAIN_STATUSES = [
  'reverse',
  'restore',
  'optimise',
  'acute',
  'insufficient_data',
] as const;
export type RroDomainStatus = (typeof RRO_DOMAIN_STATUSES)[number];
