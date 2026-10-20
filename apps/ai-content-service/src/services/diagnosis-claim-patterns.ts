/**
 * The ONE list of "you have <condition>" style diagnosis claims (P-W12-3, SSOT).
 *
 * Used by the care-plan draft validator (care-plan-draft/validator.ts) and by SafetyService
 * (document-gen and recommendation). Anchored on purpose: a bare `you have` also matched
 * "any questions you have" (P-W11-11). Add a pattern here and both guardrails pick it up.
 */
export const DIAGNOSIS_CLAIM_PATTERNS: readonly RegExp[] = [
  /\byou\s+(?:are|were)\s+diagnosed\b/i,
  /\byou\s+(?:are\s+suffering|suffer)\b/i,
  /\byou\s+have\s+(?:diabetes|prediabetes|hypertension|high\s+blood\s+pressure|fatty\s+liver|an?\s+[a-z ]{0,40}(?:disease|disorder|condition|syndrome))\b/i,
  /\byour\s+results\s+(?:show|mean|confirm|indicate)\s+(?:that\s+)?you\s+have\b/i,
];
