/**
 * RRO evidence rules, version `rules-2` (P-W14 review fixes). `rules-1` is never edited once
 * classifications reference it; this file layers exactly two changes on top of it.
 *
 *  1. G222 / rows 6 and 19: the overall suggestion is Optimise only with scored measured
 *     function (input C). Without it the overall state is null (insufficient data) and the
 *     current stage stands. Same rule as the transition review's `requireFunctionEvidence`
 *     (packages/types/src/rro-transition-review.ts), so the suggestion and the review agree.
 *  2. G221 / row 4: a hyphen between letters matches a space and the reverse, so
 *     "sleep-apnoea" matches the "sleep apnoea" keyword. No keyword was added or changed.
 */
import { RRO_EVIDENCE_RULES_V1, type RroEvidenceRules } from './rro-evidence-rules.v1.js';

export const RULES_VERSION_V2 = 'rules-2';

export const RRO_EVIDENCE_RULES_V2: RroEvidenceRules = {
  ...RRO_EVIDENCE_RULES_V1,
  version: RULES_VERSION_V2,
  text: { ...RRO_EVIDENCE_RULES_V1.text, hyphenAsSpace: true },
  optimiseRequiresFunctionEvidence: true,
};
