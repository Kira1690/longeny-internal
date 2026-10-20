/**
 * Profile-level red flags (framework section 8, V-W12-5).
 *
 * A red flag puts a profile into "clinical review required": routine RRO management (plan
 * approval, stage transitions) is refused until a lead clinician clears every open flag.
 * Spec: prep/planning/13-rro-domain-level-framework.md section 3.4-3.5.
 */
import { RRO_RED_FLAG_CODES, type RroRedFlagCode } from './rro-domain-config.js';

/** Keys a clinician may raise: the nine section 8 terms, or `other` with a note. */
export const RED_FLAG_CLINICIAN_KEYS = [...RRO_RED_FLAG_CODES, 'other'] as const;
export type RedFlagClinicianKey = (typeof RED_FLAG_CLINICIAN_KEYS)[number];

/** Every key a stored flag can carry: the clinician keys plus `acute` (a domain scored 4, classifier only). */
export const RED_FLAG_KEYS = [...RED_FLAG_CLINICIAN_KEYS, 'acute'] as const;
export type RedFlagKey = (typeof RED_FLAG_KEYS)[number];

export const RED_FLAG_SOURCES = ['classifier', 'clinician'] as const;
export type RedFlagSource = (typeof RED_FLAG_SOURCES)[number];

export const RED_FLAG_STATUSES = ['open', 'cleared'] as const;
export type RedFlagStatus = (typeof RED_FLAG_STATUSES)[number];

/** A detected flag as the classifier hands it over. */
export interface ClassifierRedFlagInput {
  code: RroRedFlagCode;
  matched: string;
}
