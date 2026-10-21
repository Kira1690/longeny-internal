import {
  type DomainClassification,
  type DomainEvidenceInput,
  RRO_DOMAINS,
  RRO_DOMAIN_STATUSES,
  RRO_INPUT_IDS,
  RRO_RED_FLAG_CODES,
  type RroDomainConfigV1,
} from '@longeny/types';
import { checkDomainClassification } from '@longeny/validators';
import { z } from 'zod';
import { parseJsonObject } from '../../bedrock-provider.js';
import { computeDiagnostics } from './domain-assessment-checks.js';
import { PROMPT_VERSION, distinctEntries, partitionReadings } from './domain-assessment-prompt.js';
import type { DomainAssessmentDiagnostics } from './types.js';

/**
 * Turn the model's reply into a `DomainClassification`, or say why it cannot be one.
 *
 * Three stages, each of which can only accept or reject:
 *  1. Extract the JSON object (code fence or a sentence around it is tolerated, exactly as
 *     the legacy RRO parser does; nothing inside the object is repaired).
 *  2. Check the object has the shape the prompt asked for.
 *  3. Add the fields that are facts about the INPUT rather than judgements (versions,
 *     medication and condition counts, the excluded-readings list), then run the shared
 *     validator, which holds the engine and the model to the same coherence rules.
 *
 * A model that scored, labelled or flagged something wrongly is not corrected: its output is
 * invalid and the caller falls back to the engine.
 */

const text = z.string().trim().min(1);
const modelBasisSchema = z.object({
  kind: z.enum(['biomarker', 'keyword', 'functional', 'behaviour', 'layer']),
  input: z.enum(RRO_INPUT_IDS).nullable().optional(),
  score: z.number().int().min(0).max(4),
  text,
  sourceIds: z.array(z.string()).optional(),
  markerCode: z.string().nullable().optional(),
});

const modelDomainSchema = z.object({
  score: z.number().int().min(0).max(4).nullable(),
  status: z.enum(RRO_DOMAIN_STATUSES),
  basis: z.array(modelBasisSchema),
  insufficientReasons: z.array(z.string()),
});

export const modelAssessmentSchema = z.object({
  domains: z.record(z.string(), z.unknown()),
  overall: z.object({
    state: z.enum(['reverse', 'restore', 'optimise']).nullable(),
    reasons: z.array(z.string()),
  }),
  reviewRequired: z.boolean(),
  reviewReason: z.string().nullable(),
  redFlags: z.array(
    z.object({
      code: z.enum(RRO_RED_FLAG_CODES),
      source: z.enum(['detected', 'clinician']),
      matched: z.string(),
    }),
  ),
  riskFlags: z.array(z.string().trim().min(1).max(80)),
  layer: z.object({
    applied: z.boolean(),
    raisedDomains: z.array(z.enum(RRO_DOMAINS)),
  }),
});

export type ParseOutcome =
  | {
      ok: true;
      classification: DomainClassification;
      diagnostics: DomainAssessmentDiagnostics;
    }
  | { ok: false; reason: 'malformed_output' | 'invalid_output'; detail: string };

/** Contains the validator's sentence on purpose: `decideRetry` keys on it (domain-assessment-retry.ts). */
const NULL_OVERALL_WITH_FUNCTION =
  'overall.state: overall state may be null only when every domain is insufficient_data (measured function was supplied, so Optimise is not withheld)';

const invalid = (detail: string): ParseOutcome => ({
  ok: false,
  reason: 'invalid_output',
  detail: detail.slice(0, 180),
});

export function parseDomainAssessment(
  replyText: string,
  evidence: DomainEvidenceInput,
  config: RroDomainConfigV1,
): ParseOutcome {
  let raw: unknown;
  try {
    raw = parseJsonObject(replyText);
  } catch (error) {
    return {
      ok: false,
      reason: 'malformed_output',
      detail: error instanceof Error ? error.message.slice(0, 180) : 'unparseable reply',
    };
  }

  const top = modelAssessmentSchema.safeParse(raw);
  if (!top.success) {
    const i = top.error.issues[0];
    return invalid(`shape: ${i?.path.join('.') ?? ''}: ${i?.message ?? 'does not match'}`);
  }
  const m = top.data;

  // All eight domains, and only those.
  const keys = Object.keys(m.domains).sort();
  const want = [...RRO_DOMAINS].sort();
  if (keys.join() !== want.join()) {
    const missing = want.filter((d) => !keys.includes(d));
    const extra = keys.filter((k) => !want.includes(k as (typeof RRO_DOMAINS)[number]));
    return invalid(`domains: missing [${missing.join(', ')}] unknown [${extra.join(', ')}]`);
  }
  const domains = {} as DomainClassification['domains'];
  for (const d of RRO_DOMAINS) {
    const parsed = modelDomainSchema.safeParse(m.domains[d]);
    if (!parsed.success) {
      const i = parsed.error.issues[0];
      return invalid(`domain ${d}: ${i?.path.join('.') ?? ''}: ${i?.message ?? 'does not match'}`);
    }
    domains[d] = {
      score: parsed.data.score,
      status: parsed.data.status,
      basis: parsed.data.basis.map((b) => ({
        kind: b.kind,
        input: b.input ?? null,
        score: b.score,
        ruleId: null,
        text: b.text,
        sourceIds: b.sourceIds ?? [],
        markerCode: b.markerCode ?? null,
        reason: null,
      })),
      insufficientReasons: parsed.data.insufficientReasons,
    };
  }

  // A clinician-raised red flag is an input fact. Dropping one is a safety defect.
  const reported = new Set(m.redFlags.map((f) => f.code));
  const dropped = (evidence.clinicianRedFlags ?? []).filter((f) => !reported.has(f.code));
  if (dropped.length > 0) {
    return invalid(`clinician red flag omitted: ${dropped.map((f) => f.code).join(', ')}`);
  }

  const intake = evidence.intake;
  const classification: DomainClassification = {
    configVersion: config.version,
    // For a model result this field carries the prompt version: it names what produced the scores.
    rulesVersion: PROMPT_VERSION,
    domains,
    overall: m.overall,
    reviewRequired: m.reviewRequired,
    reviewReason: m.reviewReason,
    redFlags: m.redFlags,
    riskFlags: m.riskFlags,
    layer: {
      medicationCount: intake ? distinctEntries(intake.medications).length : 0,
      comorbidityCount: intake ? distinctEntries(intake.conditions).length : 0,
      applied: m.layer.applied,
      raisedDomains: m.layer.raisedDomains,
    },
    excludedReadings: partitionReadings(evidence).excluded.map((e) => ({
      markerCode: e.code,
      reason: e.reason,
    })),
  };

  const checked = checkDomainClassification(classification);
  if (!checked.ok) return invalid(checked.issues.slice(0, 3).join('; '));
  // rules-2 (G222): the shared validator lets overall be null when Optimise is withheld for lack of
  // measured function. That is only true when none was supplied; a model that ignores supplied
  // function and answers null breaks the same contract as before (and earns the same one retry).
  if (
    checked.value.overall.state === null &&
    evidence.intake?.functional &&
    Object.keys(evidence.intake.functional).length > 0 &&
    !RRO_DOMAINS.every((d) => checked.value.domains[d].status === 'insufficient_data')
  ) {
    return invalid(NULL_OVERALL_WITH_FUNCTION);
  }
  return {
    ok: true,
    classification: checked.value,
    diagnostics: computeDiagnostics(checked.value, evidence, config),
  };
}
