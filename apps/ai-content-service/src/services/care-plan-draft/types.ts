import type { RroDomain, RroDomainStatus, RroState } from '@longeny/types';
import type { UsageContext } from '../usage/recorder.js';

/**
 * The categories an AI draft may use. `prescription` and `safety` are only ever the two clinician
 * placeholders (prescription line, urgent-care line); the AI writes neither.
 */
export const DRAFT_CATEGORIES = [
  'nutrition',
  'training',
  'lifestyle',
  'monitoring',
  'prescription',
  'safety',
] as const;
export type DraftCategory = (typeof DRAFT_CATEGORIES)[number];

export const DRAFT_FREQUENCIES = ['daily', 'weekly', 'custom'] as const;

/** One line of a draft plan: user-provider's `carePlanItemSchema`, plus the placeholder flag. */
export interface DraftItem {
  item_key: string;
  label: string;
  category: DraftCategory;
  frequency: (typeof DRAFT_FREQUENCIES)[number];
  target_count: number;
  instructions?: string;
  clinician_to_complete?: true;
}

/** A report section the draft is written from. Ids and the writer's own text only. */
export interface DraftSection {
  id: string;
  type: 'suggestion' | 'next_step' | 'flag';
  markerCode: string | null;
  /** The marker's primary domain from the marker-domain mapping; null/absent when unmapped. */
  markerDomain?: RroDomain | null;
  severity: 'info' | 'attention' | 'critical' | null;
  title: string;
  body: string;
}

/** What a draft is generated from. Names and report text are never in here. */
export interface DraftInput {
  /** The stage the lead physician confirmed; null when none was ever confirmed. */
  rroStage: RroState | null;
  /** Only domains that were scored (insufficient_data is left out). */
  domains: {
    domain: RroDomain;
    status: Exclude<RroDomainStatus, 'insufficient_data'>;
    score: number | null;
  }[];
  sections: DraftSection[];
  intake: {
    symptoms: string[];
    goals: string[];
    conditions: string[];
    /** A count only: medication names are never sent to a generator. */
    medicationCount: number;
  } | null;
}

export type DraftProviderName = 'rules' | 'bedrock';

export const DRAFT_REFUSAL_REASONS = [
  'model_unreachable',
  'model_refused',
  'malformed_output',
  'invalid_output',
] as const;
export type DraftRefusalReason = (typeof DRAFT_REFUSAL_REASONS)[number];

export interface DraftGenerated {
  refused: false;
  title: string;
  summary: string;
  /** Without the prescription placeholder: the service adds it. */
  items: DraftItem[];
  tokens: { input: number; output: number } | null;
}

export interface DraftRefusal {
  refused: true;
  reason: DraftRefusalReason;
  /** Short, free of patient text: it is stored in `fallback_reason`. */
  detail: string;
}

export interface DraftGenerator {
  readonly name: DraftProviderName;
  readonly modelId: string | null;
  readonly promptVersion: string;
  generate(input: DraftInput, usage?: UsageContext): Promise<DraftGenerated | DraftRefusal>;
}
