/**
 * The one retry (P-W11-3b). Pure: no client, no I/O, so every branch is testable over
 * hand-written reply text.
 *
 * The first paid eval (92 fixtures) lost 10 answers to a single contract violation: the model
 * scored domains and still returned `overall.state` null. That is a slip the model can fix
 * when told, so exactly that rejection earns ONE more call. Nothing else does: a refusal, a
 * cut-off, an unreachable model, malformed JSON, a dropped clinician red flag and every other
 * validator rule fall back to the engine at once.
 *
 * The follow-up quotes the validator's own sentence, which describes the rule and holds no
 * patient text. It never repeats the first reply, and it adds no evidence of its own.
 */

/** Calls per assessment: the first plus one retry. Never more. */
export const MAX_ATTEMPTS = 2;

/** The validator's sentence for this violation (packages/validators rro-domain-classification). */
export const OVERALL_NULL_VIOLATION =
  'overall.state: overall state may be null only when every domain is insufficient_data';

/** Either arm of a provider's interpreted reply; only a refusal carries a reason and detail. */
export interface RetryInput {
  refused: boolean;
  reason?: string;
  detail?: string;
}

export type RetryDecision = { retry: false } | { retry: true; violation: string };

/**
 * Whether a first attempt that came back as `outcome` deserves the one retry. True only for
 * an `invalid_output` rejection about overall state being null while a domain is scored.
 * (A model that returns an overall state with nothing scored is not rejected today, only
 * flagged in the diagnostics, so it is not a retry case.)
 */
export function decideRetry(outcome: RetryInput): RetryDecision {
  if (!outcome.refused) return { retry: false };
  if (outcome.reason !== 'invalid_output') return { retry: false };
  if (!outcome.detail?.includes(OVERALL_NULL_VIOLATION)) return { retry: false };
  return { retry: true, violation: OVERALL_NULL_VIOLATION };
}

/**
 * The user message appended after the original prompt for the second call. Quotes the
 * contract violation and restates the null rule; carries nothing from the first reply.
 */
export function buildRetryMessage(violation: string): string {
  return [
    'Your previous answer to this assessment was rejected by the contract check:',
    `"${violation}"`,
    'In other words: you scored at least one domain, so "overall.state" cannot be null. Answer the same assessment again, from the same evidence. If any domain has a score, "overall.state" must be "reverse", "restore" or "optimise" by the gating rule (any critical domain at 3, any domain at 4 or a red flag => reverse; otherwise any domain at 2 => restore; otherwise optimise). It is null only when every domain is insufficient_data and there is no red flag. Keep every other rule, including that a negated or historical finding is not a red flag.',
    'Return the complete JSON object now.',
  ].join('\n');
}
