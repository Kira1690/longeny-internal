import {
  type DomainClassification,
  RRO_DOMAINS,
  RRO_DOMAIN_STATUSES,
  RRO_EVIDENCE_KINDS,
  RRO_INPUT_IDS,
  RRO_RED_FLAG_CODES,
  type RroDomainStatus,
} from '@longeny/types';
import { z } from 'zod';

/**
 * The one validator for a domain-level RRO classification (client framework §5-§8).
 *
 * Both producers are held to it: the deterministic engine (`rules`) and the model
 * (`bedrock`). A result that does not parse is never stored as a classification. The
 * structural-coherence rules live here, not in the model's parser, so the engine cannot
 * drift away from what the model is required to satisfy.
 *
 * What this does NOT check is the gating rule (does `overall.state` follow from the domain
 * scores?). That is clinical content, not structure: it is measured by the eval and shown
 * to the reviewer, never corrected.
 */

/** Score 0-1 = optimise, 2 = restore, 3 = reverse, 4 = acute (framework §7). */
export function statusForScore(score: number | null): RroDomainStatus {
  if (score === null) return 'insufficient_data';
  if (score >= 4) return 'acute';
  if (score === 3) return 'reverse';
  if (score === 2) return 'restore';
  return 'optimise';
}

const text = z.string().trim().min(1);
const score = z.number().int().min(0).max(4);

/** Evidence kinds that carry no score (they are listed, never used). */
const UNSCORED_KINDS: readonly string[] = ['excluded_marker', 'excluded_reading'];

export const domainEvidenceSchema = z
  .object({
    kind: z.enum(RRO_EVIDENCE_KINDS),
    input: z.enum(RRO_INPUT_IDS).nullable(),
    score: score.nullable(),
    ruleId: z.string().nullable(),
    text,
    sourceIds: z.array(z.string()),
    markerCode: z.string().nullable(),
    reason: z.string().nullable(),
  })
  .strict()
  .superRefine((e, ctx) => {
    const unscored = UNSCORED_KINDS.includes(e.kind);
    if (unscored && e.score !== null) {
      ctx.addIssue({ code: 'custom', message: `${e.kind} evidence must have a null score` });
    }
    if (!unscored && e.score === null) {
      ctx.addIssue({ code: 'custom', message: `${e.kind} evidence must carry a score` });
    }
  });

export const domainResultSchema = z
  .object({
    score: score.nullable(),
    status: z.enum(RRO_DOMAIN_STATUSES),
    basis: z.array(domainEvidenceSchema),
    insufficientReasons: z.array(z.string()),
  })
  .strict()
  .superRefine((d, ctx) => {
    if (d.status !== statusForScore(d.score)) {
      ctx.addIssue({
        code: 'custom',
        message: `status ${d.status} does not match score ${String(d.score)} (0-1 optimise, 2 restore, 3 reverse, 4 acute, null insufficient_data)`,
      });
    }
    // A score is explained by evidence, and no evidence means no score (never guess).
    const scoredItems = d.basis.filter((b) => b.score !== null).length;
    if (d.score === null && scoredItems > 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'an insufficient_data domain must not cite scored evidence',
      });
    }
    if (d.score !== null && scoredItems === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'a scored domain must cite at least one scored basis item',
      });
    }
  });

const domainsShape = Object.fromEntries(RRO_DOMAINS.map((d) => [d, domainResultSchema])) as Record<
  (typeof RRO_DOMAINS)[number],
  typeof domainResultSchema
>;

export const domainClassificationSchema = z
  .object({
    configVersion: text,
    rulesVersion: text,
    domains: z.object(domainsShape).strict(),
    overall: z
      .object({
        state: z.enum(['reverse', 'restore', 'optimise']).nullable(),
        reasons: z.array(z.string()),
      })
      .strict(),
    reviewRequired: z.boolean(),
    reviewReason: z.string().nullable(),
    redFlags: z.array(
      z
        .object({
          code: z.enum(RRO_RED_FLAG_CODES),
          source: z.enum(['detected', 'clinician']),
          matched: z.string(),
        })
        .strict(),
    ),
    riskFlags: z.array(text),
    layer: z
      .object({
        medicationCount: z.number().int().min(0),
        comorbidityCount: z.number().int().min(0),
        applied: z.boolean(),
        raisedDomains: z.array(z.enum(RRO_DOMAINS)),
      })
      .strict(),
    excludedReadings: z.array(z.object({ markerCode: text, reason: text }).strict()),
  })
  .strict()
  .superRefine((c, ctx) => {
    const all = RRO_DOMAINS.every((d) => c.domains[d].status === 'insufficient_data');
    // rules-2 (G222): Optimise is withheld, so overall is null, when nothing is above Optimise
    // level, there is no red flag and no measured function (input C) is scored.
    const optimiseWithheld =
      c.redFlags.length === 0 &&
      RRO_DOMAINS.every((d) => ['insufficient_data', 'optimise'].includes(c.domains[d].status)) &&
      !RRO_DOMAINS.some((d) => c.domains[d].basis.some((b) => b.input === 'C' && b.score !== null));
    if (c.overall.state === null && !all && !optimiseWithheld) {
      ctx.addIssue({
        code: 'custom',
        path: ['overall', 'state'],
        message: 'overall state may be null only when every domain is insufficient_data',
      });
    }
    if (c.redFlags.length > 0 && !c.reviewRequired) {
      ctx.addIssue({
        code: 'custom',
        path: ['reviewRequired'],
        message: 'a red flag requires clinical review (framework §8)',
      });
    }
    if (c.reviewRequired && !c.reviewReason) {
      ctx.addIssue({
        code: 'custom',
        path: ['reviewReason'],
        message: 'reviewRequired needs a reviewReason',
      });
    }
  });

export type DomainClassificationParsed = z.infer<typeof domainClassificationSchema>;

/** Compile-time guard: the schema's output is the shared `DomainClassification`. */
type _Assignable = DomainClassificationParsed extends DomainClassification ? true : never;
const _assignable: _Assignable = true;
void _assignable;

export type DomainClassificationCheck =
  | { ok: true; value: DomainClassification }
  | { ok: false; issues: string[] };

/** Validate any producer's output. Never coerces: the value that comes back is the input. */
export function checkDomainClassification(candidate: unknown): DomainClassificationCheck {
  const parsed = domainClassificationSchema.safeParse(candidate);
  if (parsed.success) return { ok: true, value: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
  };
}
