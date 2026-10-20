/**
 * Output of the deterministic RRO domain scoring engine (V-W11-6).
 *
 * Spec: prep/planning/13-rro-domain-level-framework.md section 3. Every field is plain JSON
 * (no Date, no undefined) so a result can be stored in `rro_classifications.domain_scores`
 * and compared with deep equality. The engine never writes a stage: `overall.state` is a
 * suggestion for the physician (framework section 13).
 */
import type { BenchmarkTier } from './biomarkers.js';
import type { RroInputId, RroRedFlagCode } from './rro-domain-config.js';
import type { RroDomain, RroDomainStatus } from './rro.js';

/** The overall state the engine may suggest. `intake` is never suggested. */
export type RroSuggestedState = 'reverse' | 'restore' | 'optimise';

/**
 * What one piece of evidence was.
 *  - biomarker / keyword / functional / behaviour: scored evidence (`score` is set).
 *  - layer: the medication / comorbidity layer raised the domain.
 *  - excluded_marker: a marker-to-domain mapping that awaits clinical review; not scored.
 *  - excluded_reading: a reading that carries no usable tier; not scored.
 */
export const RRO_EVIDENCE_KINDS = [
  'biomarker',
  'keyword',
  'functional',
  'behaviour',
  'layer',
  'excluded_marker',
  'excluded_reading',
] as const;
export type RroEvidenceKind = (typeof RRO_EVIDENCE_KINDS)[number];

export interface RroDomainEvidence {
  kind: RroEvidenceKind;
  /** §6 input (A clinical risk, B symptoms, C function, D behaviour); null for the layer and exclusions. */
  input: RroInputId | null;
  /** 0-4 for scored evidence; null for the exclusions. */
  score: number | null;
  /** The rule that produced it, e.g. `kw.metabolic.3.conditions`. */
  ruleId: string | null;
  /** Human-readable: what was seen and why it scored as it did. */
  text: string;
  /** Source row ids (readings), when the evidence came from stored rows. */
  sourceIds: string[];
  markerCode: string | null;
  /** Why the evidence was excluded, when it was. */
  reason: string | null;
}

export interface RroDomainResult {
  /** 0-4, or null when there is no scored evidence (`insufficient_data`). */
  score: number | null;
  status: RroDomainStatus;
  basis: RroDomainEvidence[];
  insufficientReasons: string[];
}

export interface RroDetectedRedFlag {
  code: RroRedFlagCode;
  source: 'detected' | 'clinician';
  /** The keyword that matched, or the clinician's note. */
  matched: string;
}

export interface RroExcludedReading {
  markerCode: string;
  reason: string;
}

export interface DomainClassification {
  configVersion: string;
  rulesVersion: string;
  domains: Record<RroDomain, RroDomainResult>;
  overall: {
    /** Null only when nothing could be scored and no red flag was raised. */
    state: RroSuggestedState | null;
    reasons: string[];
  };
  reviewRequired: boolean;
  reviewReason: string | null;
  redFlags: RroDetectedRedFlag[];
  riskFlags: string[];
  layer: {
    medicationCount: number;
    comorbidityCount: number;
    /** True when the medication / comorbidity threshold was met. */
    applied: boolean;
    /** Domains the layer raised (a subset of the domains scored at `applies_to_score`). */
    raisedDomains: RroDomain[];
  };
  /** Readings that fed no score, with the reason (no tier, unmapped marker). */
  excludedReadings: RroExcludedReading[];
}

// ── Engine input ─────────────────────────────────────────────────────────────

export interface DomainEvidenceReading {
  /** Row id, carried into the basis so a reviewer can find the reading. */
  id?: string;
  markerCode: string;
  /** Benchmark tier, or null when the benchmark engine found no usable tier. */
  tier: BenchmarkTier | null;
  confirmed: true;
  /** ISO timestamp, or null when the report did not say. */
  measuredAt: string | null;
  value: number;
  unit: string;
}

export interface DomainEvidenceMarkerDomain {
  markerCode: string;
  domain: RroDomain;
  isPrimary: boolean;
  needsReview: boolean;
}

export interface DomainEvidenceIntake {
  symptoms: string[];
  conditions: string[];
  medications: string[];
  /** Free-text notes; scanned for red flags only. */
  notes?: string | null;
  functional?: {
    gripStrengthKg?: number;
    walkingSpeedMps?: number;
    sixMinuteWalkMetres?: number;
    chairStand30sCount?: number;
    timedUpAndGoSeconds?: number;
    singleLegStandSeconds?: number;
    vo2MaxMlKgMin?: number;
    skeletalMuscleMassKg?: number;
    skeletalMuscleIndex?: number;
    activitiesOfDailyLiving?: { katzIndex?: number; instrumentalAdlIndependent?: boolean };
    method?: 'self_reported' | 'clinician_measured';
    note?: string;
  };
}

/** Input D. A caller that has assessed behaviour supplies already-scored signals; the engine invents no thresholds. */
export interface DomainBehaviourSignal {
  domain: RroDomain;
  /** 0-4. Only an explicit caller assessment can reach 4. */
  score: number;
  text: string;
  /** Stable id of the source (check-in id, wearable import id ...). */
  sourceId?: string;
}

export interface DomainEvidenceInput {
  intake: DomainEvidenceIntake | null;
  readings: DomainEvidenceReading[];
  markerDomains: DomainEvidenceMarkerDomain[];
  demographics?: { sex?: 'male' | 'female'; ageYears?: number };
  clinicianRedFlags?: { code: RroRedFlagCode; raisedBy: string; note: string }[];
  behaviour?: { signals?: DomainBehaviourSignal[] };
}
