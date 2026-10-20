/**
 * Fixture shapes for the per-domain eval (P-W11-4).
 *
 * A fixture is a hand-built engine input plus the expectation the FRAMEWORK DOCUMENT
 * (client doc 2026-10-20) pins down. An expectation the document does not state is left out
 * ("any"); never fill one in from what the engine happens to return.
 */
import type {
  DomainEvidenceInput,
  RroDomain,
  RroDomainStatus,
  RroRedFlagCode,
  RroSuggestedState,
} from '@longeny/types';

export const DOMAIN_EVAL_SECTIONS = [
  'gating',
  'profile',
  'indicators',
  'red_flags',
  'transitions',
  'acute',
  'insufficient_data',
  'needs_review',
  'medication_layer',
] as const;
export type DomainEvalSection = (typeof DOMAIN_EVAL_SECTIONS)[number];

export interface DomainExpectation {
  /** Pinned per-domain statuses. A domain not listed is "any". */
  domains?: Partial<Record<RroDomain, RroDomainStatus>>;
  /** Pinned overall suggestion (null = cannot be classified). Always pinned. */
  overall: RroSuggestedState | null;
  /** Pinned only where the document (or the test plan) states it. */
  reviewRequired?: boolean;
  /** Exact set of red-flag codes. Omitted = any. */
  redFlags?: RroRedFlagCode[];
  /** Exact risk flags. Omitted = any. */
  riskFlags?: string[];
  /** Per domain: marker codes that must appear as `excluded_marker` in the basis. */
  excludedMarkers?: Partial<Record<RroDomain, string[]>>;
}

export interface TransitionPair {
  /** Shared by the two members of a pair. */
  id: string;
  role: 'before' | 'after';
  /** forward = after is a better state (section 9, 10); backward = after is worse (section 11). */
  direction: 'forward' | 'backward';
}

export interface DomainFixture {
  /** Unique, stable. Quoted in every failure message. */
  id: string;
  section: DomainEvalSection;
  /** Must start with the document section: `§7 "any critical domain scores 3"`. */
  source: string;
  description: string;
  input: DomainEvidenceInput;
  expect: DomainExpectation;
  pair?: TransitionPair;
  /** The engine does not match the document here. Suite stays green but lists it. */
  knownGap?: string;
}
