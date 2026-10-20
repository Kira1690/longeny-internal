/**
 * Transition review (V-W12-6): "meets suggested criteria" going forward, "step-back suggested"
 * going backward. Framework sections 9 (Reverse to Restore), 10 (Restore to Optimise),
 * 11 (Optimise is a loop; stages can move backwards), 12 steps 9 and 10, 13 (the engine suggests,
 * the lead physician approves).
 *
 * The review is a pure function of data already in the system. It never moves a stage.
 */
import type { RroDomain, RroDomainStatus, RroState } from './rro.js';

export const TRANSITION_REVIEW_VERSION = 'tc-1';

/**
 * Numbers the framework leaves open. Everything here is PROPOSED (engineering's value, not the
 * client's); each has a G row in plan/rro/week-10-gaps.md. The observation period itself is not
 * here: it is `observation_period_days` in the active rro_domain_config (F2, 90 days), read from
 * ai-content so there is one source.
 */
export interface TransitionCriteriaConfig {
  version: string;
  /** Section 9: "exit criteria, not elapsed time". No observation period is applied to Reverse to Restore. */
  reverseToRestore: {
    /** PROPOSED: the latest N classifications must all be free of Reverse-level domains ("clinically stable"). */
    minStableClassifications: number;
  };
  /** Section 10: stronger evidence across four areas plus a defined observation period. */
  restoreToOptimise: {
    /** PROPOSED: the latest N classifications must all qualify (the run is what the observation period is measured over). */
    minStableClassifications: number;
    /** PROPOSED: highest domain / area score that still counts as "Optimise level" (section 7: score 1 is "no active dysfunction"). */
    maxOptimiseScore: number;
    /** PROPOSED: at least this many domains must carry a score ("insufficient data" is not evidence of health). */
    minScoredDomains: number;
    /** PROPOSED: Optimise needs a measured function (input C) in the latest classification (section 4: "functional capacity is adequate"). */
    requireFunctionEvidence: boolean;
  };
}

export const TRANSITION_CRITERIA_V1: TransitionCriteriaConfig = {
  version: TRANSITION_REVIEW_VERSION,
  reverseToRestore: { minStableClassifications: 1 },
  restoreToOptimise: {
    minStableClassifications: 2,
    maxOptimiseScore: 1,
    minScoredDomains: 2,
    requireFunctionEvidence: true,
  },
};

/** One scored piece of evidence, trimmed to what the review reads. */
export interface ReviewEvidence {
  input: 'A' | 'B' | 'C' | 'D' | null;
  score: number | null;
}

export interface ReviewDomainResult {
  score: number | null;
  status: RroDomainStatus;
  evidence: ReviewEvidence[];
}

/** One stored domain classification (ai-content), newest first in the input. */
export interface ReviewClassification {
  id: string;
  /** ISO timestamp. */
  createdAt: string;
  configVersion: string | null;
  suggestedState: 'reverse' | 'restore' | 'optimise' | null;
  domains: Partial<Record<RroDomain, ReviewDomainResult>>;
}

/** A domain as the lead last confirmed it (rro_domain_state). */
export interface ReviewConfirmedDomain {
  domain: RroDomain;
  score: number | null;
  status: RroDomainStatus;
}

export interface ReviewRedFlag {
  id: string;
  flag_key: string;
  source: 'classifier' | 'clinician';
  raised_at: string;
}

export interface TransitionReviewInput {
  currentState: RroState;
  /** ISO timestamp. */
  now: string;
  confirmedDomains: ReviewConfirmedDomain[];
  /** Newest first. */
  classifications: ReviewClassification[];
  openRedFlags: ReviewRedFlag[];
  config: {
    /** The active rro_domain_config version, for the basis. */
    version: string | null;
    observationPeriodDays: number;
    criticalDomains: RroDomain[];
  };
  criteria: TransitionCriteriaConfig;
}

export interface ReviewCriterion {
  key: string;
  met: boolean;
  detail: string;
}

export interface ReviewReason {
  key: string;
  detail: string;
}

export const TRANSITION_REVIEW_OUTCOMES = [
  'not_applicable',
  'insufficient_data',
  'step_back_suggested',
  'meets_suggested_criteria',
  'criteria_not_met',
  'no_change',
] as const;
export type TransitionReviewOutcome = (typeof TRANSITION_REVIEW_OUTCOMES)[number];

export interface TransitionReview {
  current_state: RroState;
  outcome: TransitionReviewOutcome;
  /** "Meets suggested criteria" / "criteria not met" for the next stage; null at Optimise and at intake. */
  forward: {
    target: 'restore' | 'optimise';
    meets_suggested_criteria: boolean;
    criteria: ReviewCriterion[];
  } | null;
  /** "Step-back suggested"; null when the data does not point backwards. */
  step_back: {
    /** The stage the lead can confirm (one step back, or Reverse where an open flag allows it). */
    target: 'restore' | 'reverse';
    /** The worst stage the data supports; differs from `target` only when it cannot be reached directly. */
    supported_stage: 'restore' | 'reverse';
    reasons: ReviewReason[];
  } | null;
  blocked_by: ReviewRedFlag[];
  basis: {
    classification_id: string | null;
    classification_created_at: string | null;
    classifications_considered: number;
    config_version: string | null;
    criteria_version: string;
  };
}

/** True when confirming `target` agrees with what the review suggested. */
export function reviewSupportsTarget(review: TransitionReview, target: RroState): boolean {
  if (review.forward?.meets_suggested_criteria && review.forward.target === target) return true;
  if (review.step_back && review.step_back.target === target) return true;
  return false;
}
