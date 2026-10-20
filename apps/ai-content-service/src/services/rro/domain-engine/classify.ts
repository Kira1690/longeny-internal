/**
 * DB-backed wrapper around the pure engine (V-W11-6).
 *
 * `classifyDomains` gathers the evidence and returns the result. It writes NOTHING: no
 * rro_state, no rro_domain_state. Persisting a suggestion belongs to the physician-gate card;
 * `recordDomainClassification` is the helper that card will call, and it only inserts an
 * audit row in `rro_classifications` (a suggestion, `transitioned = false`).
 */
import type {
  DomainClassification,
  DomainEvidenceInput,
  RroDomainConfigV1,
  RroRedFlagCode,
} from '@longeny/types';
import { desc, eq, inArray } from 'drizzle-orm';
import { db } from '../../../db/index.js';
import { intake_submissions, marker_domain, rro_classifications } from '../../../db/schema.js';
import { getDictionary } from '../../biomarkers/dictionary.js';
import { ReadingsService } from '../../readings.service.js';
import { getActiveDomainConfig } from '../../rro-domain-config.service.js';
import { RRO_EVIDENCE_RULES_V1, type RroEvidenceRules } from './rules/rro-evidence-rules.v1.js';
import { scoreDomains } from './score-domains.js';

export interface ClassifyOptions {
  /** Passed to the benchmark engine (sex- and age-specific reference rows) and to function cut-offs. */
  demographics?: { sex?: 'male' | 'female'; ageYears?: number };
  /** Raised by a clinician; the store for these does not exist yet (V-W12-5). */
  clinicianRedFlags?: { code: RroRedFlagCode; raisedBy: string; note: string }[];
  /** Override the rules (tests, a future v2). Defaults to the shipped version. */
  rules?: RroEvidenceRules;
  /** Override the config (tests). Defaults to the active config row. */
  config?: RroDomainConfigV1;
}

export interface DomainClassificationResult extends DomainClassification {
  /** The intake version the scores were read from; null when the profile has no intake. */
  intake: { id: string; version: number } | null;
}

export async function classifyDomains(
  profileId: string,
  options: ClassifyOptions = {},
): Promise<DomainClassificationResult> {
  const config = options.config ?? (await getActiveDomainConfig()).config;
  const rules = options.rules ?? RRO_EVIDENCE_RULES_V1;

  const [intakeRow] = await db
    .select()
    .from(intake_submissions)
    .where(eq(intake_submissions.profile_id, profileId))
    .orderBy(desc(intake_submissions.version))
    .limit(1);

  const subject = { sex: options.demographics?.sex, ageYears: options.demographics?.ageYears };
  const confirmed = await ReadingsService.confirmedWithBenchmarks(
    profileId,
    subject,
    getDictionary(),
  );
  const mapped = confirmed.flatMap(({ row, benchmark }) =>
    row.marker_code === null ? [] : [{ row, code: row.marker_code, benchmark }],
  );
  const codes = [...new Set(mapped.map((m) => m.code))];
  const markerRows = codes.length
    ? await db.select().from(marker_domain).where(inArray(marker_domain.marker_code, codes))
    : [];

  const input: DomainEvidenceInput = {
    intake: intakeRow
      ? {
          symptoms: intakeRow.symptoms,
          conditions: intakeRow.conditions,
          medications: intakeRow.medications,
          notes: intakeRow.notes,
          functional: intakeRow.functional ?? undefined,
        }
      : null,
    readings: mapped.map(({ row, code, benchmark }) => ({
      id: row.id,
      markerCode: code,
      tier: benchmark.tier,
      confirmed: true,
      measuredAt: row.measured_at ? row.measured_at.toISOString() : null,
      value: Number(row.value),
      unit: row.unit,
    })),
    markerDomains: markerRows.map((m) => ({
      markerCode: m.marker_code,
      domain: m.domain,
      isPrimary: m.is_primary,
      needsReview: m.needs_review,
    })),
    demographics: options.demographics,
    clinicianRedFlags: options.clinicianRedFlags,
  };

  const result = scoreDomains(input, config, rules);
  return { ...result, intake: intakeRow ? { id: intakeRow.id, version: intakeRow.version } : null };
}

/** `contract_version` written on rows from this engine; distinguishes them from the legacy classifier's. */
export const DOMAIN_CONTRACT_VERSION = 'domain-1';

/**
 * Store a classification as an audit row. Called by the physician-gate card, not by
 * `classifyDomains`. The row is a suggestion: `state` stays null (the legacy classifier's
 * column), `suggested_state` carries the engine's overall state, `transitioned` is false.
 */
export async function recordDomainClassification(
  profileId: string,
  result: DomainClassification,
  link: { intakeId?: string | null; intakeVersion?: number | null } = {},
) {
  // Store the scores only: a caller may hand in the wrapper's result, which also names the intake.
  const scores: DomainClassification = {
    configVersion: result.configVersion,
    rulesVersion: result.rulesVersion,
    domains: result.domains,
    overall: result.overall,
    reviewRequired: result.reviewRequired,
    reviewReason: result.reviewReason,
    redFlags: result.redFlags,
    riskFlags: result.riskFlags,
    layer: result.layer,
    excludedReadings: result.excludedReadings,
  };
  const refused = scores.overall.state === null;
  const insufficient = Object.entries(scores.domains)
    .filter(([, d]) => d.status === 'insufficient_data')
    .map(([domain]) => domain);
  const [row] = await db
    .insert(rro_classifications)
    .values({
      profile_id: profileId,
      intake_id: link.intakeId ?? null,
      intake_version: link.intakeVersion ?? null,
      provider: 'rules',
      model_id: null,
      contract_version: DOMAIN_CONTRACT_VERSION,
      prompt_version: scores.rulesVersion,
      state: null,
      confidence: null,
      rationale: scores.overall.reasons.join('\n'),
      missing_data: insufficient,
      // The existing refusal convention: a classification that could not be made is stored,
      // with the reason, because a refused attempt is still evidence.
      refused_reason: refused ? 'insufficient_data' : null,
      refused_detail: refused ? scores.overall.reasons.join('; ') : null,
      transitioned: false,
      not_transitioned_reason: refused ? 'refused' : 'suggestion_only',
      domain_scores: scores,
      suggested_state: scores.overall.state,
      config_version: scores.configVersion,
      rules_version: scores.rulesVersion,
    })
    .returning();
  return row;
}

/** A stored suggestion: the audit row plus the full scored result. */
export interface StoredDomainClassification {
  id: string;
  profile_id: string;
  intake_id: string | null;
  intake_version: number | null;
  provider: 'rules';
  contract_version: string;
  config_version: string;
  rules_version: string;
  suggested_state: 'reverse' | 'restore' | 'optimise' | null;
  refused_reason: string | null;
  refused_detail: string | null;
  transitioned: false;
  created_at: Date;
  classification: DomainClassification;
}

/**
 * Score a profile and store the suggestion (one `rro_classifications` row per call).
 * Writes nothing to rro_state or rro_domain_state: the lead physician confirms (framework 13).
 * When no domain can be scored the row is stored as a refusal (`insufficient_data`).
 */
export async function classifyAndRecord(
  profileId: string,
  options: ClassifyOptions = {},
): Promise<StoredDomainClassification> {
  const { intake, ...classification } = await classifyDomains(profileId, options);
  const row = await recordDomainClassification(profileId, classification, {
    intakeId: intake?.id,
    intakeVersion: intake?.version,
  });
  if (!row) throw new Error('rro_classifications insert returned no row');
  return {
    id: row.id,
    profile_id: row.profile_id,
    intake_id: row.intake_id,
    intake_version: row.intake_version,
    provider: 'rules',
    contract_version: row.contract_version,
    config_version: classification.configVersion,
    rules_version: classification.rulesVersion,
    suggested_state: classification.overall.state,
    refused_reason: row.refused_reason,
    refused_detail: row.refused_detail,
    transitioned: false,
    created_at: row.created_at,
    classification,
  };
}
