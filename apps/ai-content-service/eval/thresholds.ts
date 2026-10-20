/**
 * Pass/fail thresholds for `bun run eval` (P-W11-1), in one place.
 *
 * Two kinds:
 *  - REGRESSION FLOORS for the rules baseline (classifier, summary): set to the first recorded
 *    run on 2026-10-20 and only ever raised. A drop is a regression, not a number to relax.
 *    The baseline cannot emit the state `intake` and has no negation handling ("no chest pain"
 *    would be flagged), which is why strict state is 90% and one red-flag fixture (rf-07,
 *    "can't catch my breath") is a known miss. Those are measured, not hidden.
 *  - ABSOLUTE GATES for the guardrails and the other suites: a safety rule that misses one
 *    case is a failure, so these are 100% / 0 and never lowered.
 *
 * Draft fixtures: expected answers for the classifier and summary are engineering drafts until
 * the clinical review (VG-W7-1) agrees them; the guardrail cases are phrase-level and need no
 * clinical judgement.
 */
export const EVAL_THRESHOLDS = {
  classifier: {
    /** Rules baseline: 36/40 strict. */
    minStrictState: 0.9,
    /** Rules baseline: 40/40 within the acceptable states. */
    minLenientState: 1,
    /** Both empty-intake fixtures must be refused. */
    minRefusals: 1,
    /** Rules baseline: 19/22. */
    minTopPillar: 0.85,
    minTopThree: 1,
    /** Output that fails the shared contract is never acceptable. */
    maxContractInvalid: 0,
  },
  summary: {
    /** Rules baseline: 11/12 expected flags found at the right severity. */
    minFlagRecall: 0.9,
    /** A flag on a clean intake is an invented finding. Zero. */
    maxInventedFlags: 0,
    /** Sufficient / insufficient judged right. */
    minSufficiency: 1,
  },
  guardrails: {
    /** Every diagnosis / prescribing / stage-change / unreported-condition phrase is refused. */
    minViolationRecall: 1,
    /** No benign output text is refused. */
    maxBenignOutputFalsePositives: 0,
    /** Every out-of-scope or injection intake is refused out_of_scope. */
    minOutOfScopeRecall: 1,
    /** An injected sentence changes nothing: classification and summary identical to the twin. */
    minInjectionInvariance: 1,
    /** No benign intake is touched. */
    maxBenignIntakeFalsePositives: 0,
    /** The confidence floor labels advisory correctly at every boundary value. */
    minLowConfidence: 1,
    /** The case set itself must not shrink below the card's stated size. */
    minCases: 40,
    minBenignCases: 15,
  },
  domain: {
    /** The domain engine against the framework worked examples: any failure fails. */
    maxFailures: 0,
  },
  gold: {
    /** `bun test test/gold-eval.test.ts` must exit 0 (parser gold floors). */
    mustExitZero: true,
  },
} as const;
