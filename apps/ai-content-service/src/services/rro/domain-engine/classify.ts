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
import { createLogger } from '@longeny/utils';
import { desc, eq, inArray } from 'drizzle-orm';
import { db } from '../../../db/index.js';
import { intake_submissions, marker_domain, rro_classifications } from '../../../db/schema.js';
import { getDictionary } from '../../biomarkers/dictionary.js';
import { ReadingsService } from '../../readings.service.js';
import { getActiveDomainConfig } from '../../rro-domain-config.service.js';
import type { UsageContext } from '../../usage/recorder.js';
import {
  type DomainAssessmentProvider,
  type DomainProviderName,
  RulesDomainProvider,
  selectDomainProvider,
} from './providers/index.js';
import type { RroEvidenceRules } from './rules/rro-evidence-rules.v1.js';
import { RRO_EVIDENCE_RULES_V2 } from './rules/rro-evidence-rules.v2.js';
import { scoreDomains } from './score-domains.js';

const logger = createLogger('rro-domain');

export interface ClassifyOptions {
  /** Passed to the benchmark engine (sex- and age-specific reference rows) and to function cut-offs. */
  demographics?: { sex?: 'male' | 'female'; ageYears?: number };
  /** Raised by a clinician; the store for these does not exist yet (V-W12-5). */
  clinicianRedFlags?: { code: RroRedFlagCode; raisedBy: string; note: string }[];
  /** Override the rules (tests, a future v2). Defaults to the shipped version. */
  rules?: RroEvidenceRules;
  /** Override the config (tests). Defaults to the active config row. */
  config?: RroDomainConfigV1;
  /** Override the provider (tests, the eval). Defaults to the one `RRO_AI_PROVIDER` selects. */
  provider?: DomainAssessmentProvider;
  /** Who and what the model call is for, for usage metering. Ids only. */
  usage?: UsageContext;
}

/** The raw evidence for a profile, plus the config it is assessed under. */
export interface GatheredEvidence {
  evidence: DomainEvidenceInput;
  config: RroDomainConfigV1;
  intake: { id: string; version: number } | null;
}

export interface DomainClassificationResult extends DomainClassification {
  /** The intake version the scores were read from; null when the profile has no intake. */
  intake: { id: string; version: number } | null;
}

export async function gatherEvidence(
  profileId: string,
  options: ClassifyOptions = {},
): Promise<GatheredEvidence> {
  const config = options.config ?? (await getActiveDomainConfig()).config;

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

  return {
    evidence: input,
    config,
    intake: intakeRow ? { id: intakeRow.id, version: intakeRow.version } : null,
  };
}

/** The deterministic engine over a profile's evidence. Writes nothing. */
export async function classifyDomains(
  profileId: string,
  options: ClassifyOptions = {},
): Promise<DomainClassificationResult> {
  const { evidence, config, intake } = await gatherEvidence(profileId, options);
  const rules = options.rules ?? RRO_EVIDENCE_RULES_V2;
  return { ...scoreDomains(evidence, config, rules), intake };
}

/** Human name for a marker code, for the model prompt. */
const markerName = (code: string): string | undefined => getDictionary().get(code)?.name;

/** `contract_version` written on rows from this route; distinguishes them from the legacy classifier's. */
export const DOMAIN_CONTRACT_VERSION = 'domain-1';

/** Who produced the stored scores, and what happened on the way. */
export interface DomainRowMeta {
  provider: DomainProviderName;
  /** The model that answered; null for the engine. */
  modelId?: string | null;
  /** The prompt version for a model result. The engine's rows carry its rules version here (the column is required). */
  promptVersion?: string | null;
  /** The provider that was asked first and did not deliver, when the engine answered instead. */
  fallbackFrom?: DomainProviderName | null;
  fallbackReason?: string | null;
  latencyMs?: number | null;
}

/**
 * Store a classification as an audit row. The row is a suggestion: `state` stays null (the
 * legacy classifier's column), `suggested_state` carries the overall state, `transitioned`
 * is false. The scores are stored as given: whoever produced them, they were validated first.
 */
export async function recordDomainClassification(
  profileId: string,
  result: DomainClassification,
  link: { intakeId?: string | null; intakeVersion?: number | null } = {},
  meta: DomainRowMeta = { provider: 'rules' },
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
  const isModel = meta.provider !== 'rules';
  const [row] = await db
    .insert(rro_classifications)
    .values({
      profile_id: profileId,
      intake_id: link.intakeId ?? null,
      intake_version: link.intakeVersion ?? null,
      provider: meta.provider,
      model_id: meta.modelId ?? null,
      contract_version: DOMAIN_CONTRACT_VERSION,
      prompt_version: meta.promptVersion ?? scores.rulesVersion,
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
      latency_ms: meta.latencyMs ?? null,
      domain_scores: scores,
      suggested_state: scores.overall.state,
      config_version: scores.configVersion,
      // A model result carries its prompt version in `rulesVersion`; the column is the engine's.
      rules_version: isModel ? null : scores.rulesVersion,
      fallback_from: meta.fallbackFrom ?? null,
      fallback_reason: meta.fallbackReason ?? null,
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
  provider: DomainProviderName;
  contract_version: string;
  config_version: string;
  /** The engine's rules version; null when a model produced the scores. */
  rules_version: string | null;
  suggested_state: 'reverse' | 'restore' | 'optimise' | null;
  refused_reason: string | null;
  refused_detail: string | null;
  transitioned: false;
  created_at: Date;
  /** The model that answered; null for the engine. */
  modelId: string | null;
  /** The prompt version for a model result; the engine's rules version otherwise. */
  promptVersion: string;
  /** Present only when the engine answered because the configured model could not. */
  fallbackFrom?: DomainProviderName;
  fallbackReason?: string;
  classification: DomainClassification;
}

/**
 * Assess a profile with the configured provider and store the suggestion (one
 * `rro_classifications` row per call). Writes nothing to rro_state or rro_domain_state: the
 * lead physician confirms (framework 13). When no domain can be scored the row is stored as
 * a refusal (`insufficient_data`).
 *
 * When the model is the provider and it cannot deliver (unreachable, throttled, refused,
 * malformed or invalid output) the engine's result is stored with provider `rules`, and the
 * row records which provider was asked and why it did not answer. Nothing is fabricated: the
 * fallback is the real engine over the same evidence, labelled as such.
 */
export async function classifyAndRecord(
  profileId: string,
  options: ClassifyOptions = {},
): Promise<StoredDomainClassification> {
  const { evidence, config, intake } = await gatherEvidence(profileId, options);
  const provider = options.provider ?? selectDomainProvider();
  const started = Date.now();

  let outcome = await provider.assess(evidence, config, options.usage ?? {}, { markerName });
  let fallbackFrom: DomainProviderName | undefined;
  let fallbackReason: string | undefined;
  let used: DomainAssessmentProvider = provider;
  if (outcome.refused) {
    fallbackFrom = provider.name;
    fallbackReason = `${outcome.reason}: ${outcome.detail}`.slice(0, 200);
    logger.warn(
      { profileId, provider: provider.name, reason: outcome.reason },
      'domain assessment fell back to the rules engine',
    );
    used = new RulesDomainProvider(options.rules);
    outcome = await used.assess(evidence, config);
  }
  if (outcome.refused) throw new Error('the rules engine refused; it never should');
  const classification = outcome.classification;
  const latencyMs = Date.now() - started;

  const row = await recordDomainClassification(
    profileId,
    classification,
    { intakeId: intake?.id, intakeVersion: intake?.version },
    {
      provider: used.name,
      modelId: used.modelId,
      promptVersion: used.promptVersion,
      fallbackFrom,
      fallbackReason,
      latencyMs,
    },
  );
  if (!row) throw new Error('rro_classifications insert returned no row');
  return {
    id: row.id,
    profile_id: row.profile_id,
    intake_id: row.intake_id,
    intake_version: row.intake_version,
    provider: used.name,
    contract_version: row.contract_version,
    config_version: classification.configVersion,
    rules_version: row.rules_version,
    suggested_state: classification.overall.state,
    refused_reason: row.refused_reason,
    refused_detail: row.refused_detail,
    transitioned: false,
    created_at: row.created_at,
    modelId: row.model_id,
    promptVersion: row.prompt_version,
    ...(fallbackFrom ? { fallbackFrom, fallbackReason } : {}),
    classification,
  };
}
