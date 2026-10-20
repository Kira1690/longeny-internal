import {
  RRO_CONFIG_STATUSES,
  RRO_DOMAINS,
  RRO_INPUT_IDS,
  RRO_RED_FLAG_ACTIONS,
  RRO_RED_FLAG_CODES,
  type RroDomainConfigV1,
} from '@longeny/types';
import { z } from 'zod';

/**
 * Validates an RRO domain configuration (client framework §5-§8). The engine
 * refuses a config that does not parse: a missing domain or a red flag without
 * keywords must fail loudly, not score a patient on a half-config.
 */

const text = z.string().trim().min(1);
const inputId = z.enum(RRO_INPUT_IDS);
const score = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);

const indicatorsSchema = z
  .object({
    reverse: z.array(text),
    restore: z.array(text),
    optimise: z.array(text),
    acute: z.array(text),
  })
  .strict();

const domainConfigSchema = z
  .object({
    label: text,
    indicators: indicatorsSchema,
    critical: z.boolean(),
    inputs: z.array(inputId).min(1),
  })
  .strict();

const gatingConditionSchema = z.discriminatedUnion('rule', [
  z.object({ rule: z.literal('any_critical_domain_score_gte'), value: score }).strict(),
  z.object({ rule: z.literal('any_domain_score_eq'), value: score }).strict(),
  z.object({ rule: z.literal('any_noncritical_domain_score_eq'), value: score }).strict(),
  z.object({ rule: z.literal('red_flag') }).strict(),
]);

const redFlagSchema = z
  .object({
    code: z.enum(RRO_RED_FLAG_CODES),
    label: text,
    keywords: z.array(z.string().trim().min(2).toLowerCase()).min(1),
  })
  .strict();

export const rroDomainConfigSchema = z
  .object({
    version: z.string().trim().min(1).max(40),
    source: text,
    domains: z.record(z.enum(RRO_DOMAINS), domainConfigSchema),
    inputs: z
      .array(z.object({ id: inputId, label: text, items: z.array(text).min(1) }).strict())
      .length(RRO_INPUT_IDS.length),
    scoring: z
      .object({
        scores: z.array(z.object({ score, label: text, interpretation: text }).strict()).length(5),
      })
      .strict(),
    gating: z
      .object({
        model: z.literal('gating'),
        overall_reverse_if: z.array(gatingConditionSchema).min(1),
        overall_restore_if: z.array(gatingConditionSchema).min(1),
        overall_optimise_otherwise: z.literal(true),
        acute_score_forces_overall: z.literal('reverse'),
        acute_score_forces_review: z.literal(true),
        insufficient_data_excluded: z.literal(true),
      })
      .strict(),
    red_flags: z.array(redFlagSchema).length(RRO_RED_FLAG_CODES.length),
    red_flag_handling: z
      .object({
        action: z.enum(RRO_RED_FLAG_ACTIONS),
        raised_by: z.array(z.enum(['detected', 'clinician'])).min(1),
        routing: z.literal('location_based'),
        human_intervention_channels: z.array(z.enum(['call', 'message', 'email'])).min(1),
        mvp_behaviour: text,
      })
      .strict(),
    medication_layer: z
      .object({
        status: z.literal('proposed'),
        pending_decision_from: text,
        creates_domain: z.literal(false),
        rule: z
          .object({
            polypharmacy_min_regular_medications: z.number().int().positive(),
            chronic_comorbidities_min: z.number().int().positive(),
            applies_to_score: score,
            raises_to_score: score,
            flag: z.literal('layer_raised'),
            surfaced_as_risk_flag: z.literal(true),
          })
          .strict()
          .refine((r) => r.raises_to_score > r.applies_to_score, 'the layer must raise a score'),
        note: text,
      })
      .strict(),
    observation_period_days: z.number().int().positive(),
    proposed_items: z.array(
      z
        .object({
          key: text,
          description: text,
          value: text,
          pending_decision_from: text,
        })
        .strict(),
    ),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    for (const d of RRO_DOMAINS) {
      if (!cfg.domains[d]) {
        ctx.addIssue({ code: 'custom', path: ['domains', d], message: `domain ${d} is missing` });
      }
    }
    const flagCodes = new Set(cfg.red_flags.map((f) => f.code));
    if (flagCodes.size !== cfg.red_flags.length) {
      ctx.addIssue({ code: 'custom', path: ['red_flags'], message: 'duplicate red flag code' });
    }
    const inputIds = new Set(cfg.inputs.map((i) => i.id));
    if (inputIds.size !== cfg.inputs.length) {
      ctx.addIssue({ code: 'custom', path: ['inputs'], message: 'duplicate input id' });
    }
    const scores = new Set(cfg.scoring.scores.map((s) => s.score));
    if (scores.size !== 5) {
      ctx.addIssue({
        code: 'custom',
        path: ['scoring', 'scores'],
        message: 'scores 0-4 must each appear once',
      });
    }
  });

/** Parse an untrusted value into a config; throws a ZodError naming the field. */
export function parseRroDomainConfig(value: unknown): RroDomainConfigV1 {
  return rroDomainConfigSchema.parse(value) as RroDomainConfigV1;
}

export const rroConfigStatusSchema = z.enum(RRO_CONFIG_STATUSES);
