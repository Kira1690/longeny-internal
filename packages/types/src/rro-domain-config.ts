/**
 * RRO domain configuration: the shape of the scoring rules the engine reads.
 *
 * Content comes from the client's RRO Classification Framework (2026-10-20):
 * §5 domain table, §6 inputs A-D, §7 scoring and gating, §8 red flags. Anything
 * the document does not say is marked PROPOSED and listed in `proposed_items`,
 * so a reviewer can see what is the client's word and what is ours.
 *
 * Gating rules are data, not code: the engine interprets them, a new version of
 * the config changes behaviour without a deploy. Spec:
 * prep/planning/13-rro-domain-level-framework.md.
 */
import type { RroDomain, RroDomainScore } from './rro.js';

/** §6 inputs. A clinical risk, B symptoms, C function, D resilience / behaviour. */
export const RRO_INPUT_IDS = ['A', 'B', 'C', 'D'] as const;
export type RroInputId = (typeof RRO_INPUT_IDS)[number];

export const RRO_CONFIG_STATUSES = ['draft', 'active', 'retired'] as const;
export type RroConfigStatus = (typeof RRO_CONFIG_STATUSES)[number];

/** §8: the system action for any red flag. */
export const RRO_RED_FLAG_ACTIONS = ['clinical_review_required'] as const;
export type RroRedFlagAction = (typeof RRO_RED_FLAG_ACTIONS)[number];

/** The nine §8 red-flag terms, as stable codes. */
export const RRO_RED_FLAG_CODES = [
  'very_abnormal_glucose',
  'severe_hypertension',
  'acute_neurological_symptoms',
  'unexplained_weight_loss',
  'gi_bleeding',
  'major_deterioration',
  'severe_depression_or_suicidality',
  'suspected_serious_disease',
  'significant_medication_complication',
] as const;
export type RroRedFlagCode = (typeof RRO_RED_FLAG_CODES)[number];

/** §5 row: indicator text per stage. `acute` is the document's "Accute Indicators" column. */
export interface RroDomainIndicators {
  reverse: string[];
  restore: string[];
  optimise: string[];
  acute: string[];
}

export interface RroDomainConfig {
  label: string;
  indicators: RroDomainIndicators;
  /** §7 "critical domain": a score of 3 here makes the overall status Reverse. */
  critical: boolean;
  /** Which §6 inputs feed this domain. PROPOSED: the document does not map inputs to domains. */
  inputs: RroInputId[];
}

export interface RroInputDefinition {
  id: RroInputId;
  label: string;
  items: string[];
}

export interface RroScoreDefinition {
  score: RroDomainScore;
  label: string;
  interpretation: string;
}

/** A gating condition. The engine evaluates `rule` against the domain scores and flags. */
export type RroGatingCondition =
  | { rule: 'any_critical_domain_score_gte'; value: number }
  | { rule: 'any_domain_score_eq'; value: number }
  | { rule: 'any_noncritical_domain_score_eq'; value: number }
  | { rule: 'red_flag' };

export interface RroGatingRules {
  /** §7: "This should be a gating model, not an average-score model." */
  model: 'gating';
  overall_reverse_if: RroGatingCondition[];
  overall_restore_if: RroGatingCondition[];
  /** Applies when neither list matches. */
  overall_optimise_otherwise: true;
  /** Plan 13 §3.3: a domain at score 4 sends the overall status to Reverse. */
  acute_score_forces_overall: 'reverse';
  /** §7/§8: an acute score needs clinical review. */
  acute_score_forces_review: true;
  /** Domains with no evidence are `insufficient_data` and excluded from gating. */
  insufficient_data_excluded: true;
}

export interface RroRedFlag {
  code: RroRedFlagCode;
  /** The document's wording. */
  label: string;
  /** Lowercase substrings matched against free text. PROPOSED vocabulary; the term list is the document's. */
  keywords: string[];
}

export interface RroRedFlagHandling {
  action: RroRedFlagAction;
  /** Either a detected finding or a clinician can raise one (plan 13 §3). */
  raised_by: ('detected' | 'clinician')[];
  /** §8 sub-items: location-based routing, human intervention (call, message, email). */
  routing: 'location_based';
  human_intervention_channels: ('call' | 'message' | 'email')[];
  /** F3/F5: what the MVP actually does. PROPOSED. */
  mvp_behaviour: string;
}

/** Medication burden and comorbidity: a cross-cutting layer, never a domain (§5). */
export interface RroMedicationLayer {
  status: 'proposed';
  pending_decision_from: string;
  /** The layer never becomes a ninth domain. */
  creates_domain: false;
  rule: {
    /** PROPOSED: the document gives no number. */
    polypharmacy_min_regular_medications: number;
    chronic_comorbidities_min: number;
    applies_to_score: RroDomainScore;
    raises_to_score: RroDomainScore;
    flag: 'layer_raised';
    surfaced_as_risk_flag: true;
  };
  note: string;
}

export interface RroProposedItem {
  key: string;
  description: string;
  value: string;
  pending_decision_from: string;
}

export interface RroDomainConfigV1 {
  version: string;
  source: string;
  domains: Record<RroDomain, RroDomainConfig>;
  inputs: RroInputDefinition[];
  scoring: { scores: RroScoreDefinition[] };
  gating: RroGatingRules;
  red_flags: RroRedFlag[];
  red_flag_handling: RroRedFlagHandling;
  medication_layer: RroMedicationLayer;
  /** F2: how long behaviour must hold before Restore to Optimise (§10). PROPOSED. */
  observation_period_days: number;
  proposed_items: RroProposedItem[];
}
