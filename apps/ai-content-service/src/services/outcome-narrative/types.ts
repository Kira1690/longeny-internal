import type { RroDomain, RroDomainStatus } from '@longeny/types';
import type { UsageContext } from '../usage/recorder.js';

/** The contract id a narrative carries; a change to the shape is a new id. */
export const NARRATIVE_CONTRACT = 'outcome-narrative-v1';

export const NARRATIVE_CHANGES = ['improved', 'unchanged', 'worse', 'unknown'] as const;
export type NarrativeChange = (typeof NARRATIVE_CHANGES)[number];

export const NARRATIVE_NOTICE =
  'A summary written to help the care team prepare for a review. It is not a decision and not a diagnosis; the physician decides.';

/** One domain of the review, as the narrative is written from it. */
export interface NarrativeDomain {
  domain: RroDomain;
  baselineStatus: RroDomainStatus | null;
  /** The latest classification's status, or the confirmed one when there is none. */
  currentStatus: RroDomainStatus | null;
  change: NarrativeChange;
}

/**
 * What a narrative is written from: the structured outcome review, reduced to facts. No profile
 * name, no clinician note text, no ids. Built from user-provider's `GET /profiles/{id}/outcome-review`.
 */
export interface NarrativeInput {
  /** The stage the lead physician confirmed; null when none. */
  stage: string | null;
  reviewRequired: boolean;
  adherence: {
    overallPct: number | null;
    days: number;
    checkInCount: number;
    expectedTotal: number;
  };
  checkInStreakDays: number;
  /** Adherence of the stored outcome periods, newest first; null when a period had nothing expected. */
  outcomePeriods: { periodEnd: string; adherencePct: number | null }[];
  domains: NarrativeDomain[];
  transitionReview:
    | {
        available: true;
        outcome: string;
        forwardTarget: string | null;
        meetsSuggestedCriteria: boolean;
        stepBackTarget: string | null;
        blockedByCount: number;
      }
    | { available: false };
  openFlagKeys: string[];
  pendingReassessmentReasons: string[];
  /** Decision names only (never the note text), newest first. */
  recentDecisions: string[];
}

export interface DomainNote {
  domain: RroDomain;
  change: NarrativeChange;
  text: string;
}

/** Contract `outcome-narrative-v1`. */
export interface Narrative {
  contract: typeof NARRATIVE_CONTRACT;
  summary: string;
  domain_notes: DomainNote[];
  discussion_points: string[];
}

export type NarrativeProviderName = 'rules' | 'bedrock';

export const NARRATIVE_REFUSAL_REASONS = [
  'model_unreachable',
  'model_refused',
  'malformed_output',
  'invalid_output',
] as const;
export type NarrativeRefusalReason = (typeof NARRATIVE_REFUSAL_REASONS)[number];

export interface NarrativeGenerated {
  refused: false;
  narrative: Narrative;
  tokens: { input: number; output: number } | null;
}

export interface NarrativeRefusal {
  refused: true;
  reason: NarrativeRefusalReason;
  /** Short and free of patient text: it is stored in `fallback_reason`. */
  detail: string;
}

export interface NarrativeGenerator {
  readonly name: NarrativeProviderName;
  readonly modelId: string | null;
  readonly promptVersion: string;
  generate(
    input: NarrativeInput,
    usage?: UsageContext,
  ): Promise<NarrativeGenerated | NarrativeRefusal>;
}
