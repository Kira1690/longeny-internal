import type {
  DomainClassification,
  DomainEvidenceInput,
  RroDomainConfigV1,
  RroSuggestedState,
} from '@longeny/types';
import type { UsageContext } from '../../../usage/recorder.js';

/** Which implementation produced (or was asked to produce) a domain assessment. */
export type DomainProviderName = 'rules' | 'bedrock';

/**
 * Why a provider produced no assessment. `rules` never refuses; every reason below is a
 * model provider's, and every one of them sends the request to the deterministic engine.
 */
export const DOMAIN_REFUSAL_REASONS = [
  /** The call failed: unreachable, throttled, timed out, denied. */
  'model_unreachable',
  /** The model declined (stop reason `refusal`). */
  'model_refused',
  /** The reply held no JSON object, or it did not parse. */
  'malformed_output',
  /** The JSON parsed but broke the contract or a coherence rule. */
  'invalid_output',
  /** There was nothing to assess; the model was not called (no spend). */
  'no_evidence',
] as const;
export type DomainRefusalReason = (typeof DOMAIN_REFUSAL_REASONS)[number];

/**
 * Checks run on a model's own domain scores. Recorded for the eval and the logs; never
 * enforced and never used to change what the model said.
 */
export interface DomainAssessmentDiagnostics {
  /** True when the model's overall state follows `config.gating` from the model's own scores and flags. */
  gatingConsistent: boolean;
  /** What the gating rule gives for the model's scores and flags (null = nothing scored). */
  gatingExpected: RroSuggestedState | null;
  /** One line per inconsistency, e.g. `overall optimise but gating gives reverse: critical domain at 3 or above: metabolic 3`. */
  gatingViolations: string[];
  /** Domains whose score is not the highest score in their own basis. */
  scoreBasisInconsistent: string[];
  /** Citations (reading ids / marker codes) that are not in the evidence the model was given. */
  ungroundedCitations: string[];
  /** Scored basis items that cite a marker the prompt listed as excluded (pending review, no tier, unmapped). */
  excludedMarkersCited: string[];
}

export interface DomainAssessed {
  refused: false;
  classification: DomainClassification;
  /** Null for the deterministic engine (it is the reference, not a candidate). */
  diagnostics: DomainAssessmentDiagnostics | null;
  /** Tokens billed for the call; null when no model was used. */
  tokens: { input: number; output: number } | null;
  /** Model calls made for this answer: 1, or 2 after the one retry. Absent for the engine. */
  attempts?: number;
}

export interface DomainAssessmentRefusal {
  refused: true;
  reason: DomainRefusalReason;
  /** Short and free of patient text: it is stored in `fallback_reason`. */
  detail: string;
  /** Model calls made before giving up: 1, or 2 when the retry also failed. Absent when none was made. */
  attempts?: number;
}

export type DomainAssessmentResult = DomainAssessed | DomainAssessmentRefusal;

/**
 * The two implementations behind the domain-classification route.
 *
 * `rules` is the deterministic engine. `bedrock` is the model working from the RAW
 * evidence: it is never shown the engine's output, and nothing it returns is relabelled
 * or repaired. A model result that cannot be used is a refusal, and the caller falls back
 * to `rules` and records why. Neither provider moves a stage.
 */
export interface DomainAssessmentProvider {
  readonly name: DomainProviderName;
  /** Model identifier for the audit row; null for the engine. */
  readonly modelId: string | null;
  /** The prompt version for a model provider; null for the engine. */
  readonly promptVersion: string | null;
  assess(
    evidence: DomainEvidenceInput,
    config: RroDomainConfigV1,
    usage?: UsageContext,
    options?: AssessOptions,
  ): Promise<DomainAssessmentResult>;
}

export interface AssessOptions {
  /** Human name for a marker code, for the prompt. Optional: the code alone is enough. */
  markerName?: (code: string) => string | undefined;
}
