import { auditLog, permissionGuard, rateLimit, requireAuth } from '@longeny/middleware';
import { RRO_DOMAINS } from '@longeny/types';
import { Elysia, t } from 'elysia';
import type { RroDomainController } from '../controllers/rro-domain.controller.js';
import { writePhiAccessLog } from '../services/phi-audit.service.js';
import { type OpenApiFragment, errorDoc, okDoc } from './swagger-helpers.js';

const bearer = { security: [{ BearerAuth: [] }] };
const TAGS = ['rro-ai'];

const EVIDENCE_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    kind: {
      type: 'string',
      enum: [
        'biomarker',
        'keyword',
        'functional',
        'behaviour',
        'layer',
        'excluded_marker',
        'excluded_reading',
      ],
    },
    input: { type: 'string', enum: ['A', 'B', 'C', 'D'], nullable: true },
    score: { type: 'integer', minimum: 0, maximum: 4, nullable: true },
    ruleId: { type: 'string', nullable: true, example: 'kw.gut.2.ab' },
    text: { type: 'string' },
    sourceIds: { type: 'array', items: { type: 'string' } },
    markerCode: { type: 'string', nullable: true },
    reason: { type: 'string', nullable: true },
  },
};

const DOMAIN_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    score: { type: 'integer', minimum: 0, maximum: 4, nullable: true },
    status: {
      type: 'string',
      enum: ['reverse', 'restore', 'optimise', 'acute', 'insufficient_data'],
    },
    basis: { type: 'array', items: EVIDENCE_SHAPE },
    insufficientReasons: { type: 'array', items: { type: 'string' } },
  },
};

const CLASSIFICATION_SHAPE: OpenApiFragment = {
  type: 'object',
  description:
    'The full deterministic result. Each domain scores as its highest-severity evidence, never an average.',
  properties: {
    configVersion: { type: 'string', example: 'v1' },
    rulesVersion: { type: 'string', example: 'rules-1' },
    domains: {
      type: 'object',
      description: `One entry per domain: ${RRO_DOMAINS.join(', ')}`,
      additionalProperties: DOMAIN_SHAPE,
    },
    overall: {
      type: 'object',
      properties: {
        state: { type: 'string', enum: ['reverse', 'restore', 'optimise'], nullable: true },
        reasons: { type: 'array', items: { type: 'string' } },
      },
    },
    reviewRequired: { type: 'boolean' },
    reviewReason: { type: 'string', nullable: true },
    redFlags: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          code: { type: 'string' },
          source: { type: 'string', enum: ['detected', 'clinician'] },
          matched: { type: 'string' },
        },
      },
    },
    riskFlags: { type: 'array', items: { type: 'string' }, example: ['layer_raised'] },
    layer: {
      type: 'object',
      properties: {
        medicationCount: { type: 'integer' },
        comorbidityCount: { type: 'integer' },
        applied: { type: 'boolean' },
        raisedDomains: { type: 'array', items: { type: 'string' } },
      },
    },
    excludedReadings: {
      type: 'array',
      items: {
        type: 'object',
        properties: { markerCode: { type: 'string' }, reason: { type: 'string' } },
      },
    },
  },
};

const STORED_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid', description: 'The stored rro_classifications row' },
    profile_id: { type: 'string', format: 'uuid' },
    intake_id: { type: 'string', format: 'uuid', nullable: true },
    intake_version: { type: 'integer', nullable: true },
    provider: {
      type: 'string',
      enum: ['rules', 'bedrock'],
      description:
        'Who produced the scores. `bedrock` = the AI assessor; `rules` = the deterministic engine (the configured provider, or the fallback: see `fallbackFrom`).',
    },
    modelId: {
      type: 'string',
      nullable: true,
      description: 'The model that produced the scores; null when the engine did.',
    },
    promptVersion: {
      type: 'string',
      example: 'domain-assess-1',
      description:
        'The AI assessor’s prompt version; for an engine result, the engine’s rules version.',
    },
    fallbackFrom: {
      type: 'string',
      enum: ['bedrock'],
      description:
        'Present only when the engine answered because the configured AI assessor could not (unreachable, throttled, refused, malformed or invalid output, or nothing to assess). The stored row has provider `rules`.',
    },
    fallbackReason: {
      type: 'string',
      example: 'model_unreachable: model call failed: ThrottlingException',
      description:
        'Present with `fallbackFrom`: a reason code and a short detail. Never patient text.',
    },
    contract_version: { type: 'string', example: 'domain-1' },
    config_version: { type: 'string', example: 'v1' },
    rules_version: {
      type: 'string',
      nullable: true,
      example: 'rules-1',
      description: 'The engine’s rules version; null when the AI assessor produced the scores.',
    },
    suggested_state: {
      type: 'string',
      enum: ['reverse', 'restore', 'optimise'],
      nullable: true,
      description: 'A suggestion for the lead physician. It is never applied to the profile.',
    },
    refused_reason: {
      type: 'string',
      enum: ['insufficient_data'],
      nullable: true,
      description:
        'Set when no domain has scored evidence (and no red flag): a refusal, stored as evidence of the attempt. Never render it as a finding.',
    },
    refused_detail: { type: 'string', nullable: true },
    transitioned: { type: 'boolean', example: false },
    suggestionDelivered: {
      type: 'boolean',
      example: true,
      description:
        'True when user-provider accepted the suggestion (it records nothing if the profile is already in that state). False when there is no suggestion, or delivery failed (unreachable, or the taxonomy cannot reach that state from the current one); the classification is stored either way.',
    },
    created_at: { type: 'string', format: 'date-time' },
    classification: CLASSIFICATION_SHAPE,
  },
};

const EXAMPLE = {
  id: '3b0f7a52-9d3e-4f0e-9c64-0f4f1d6b9a11',
  profile_id: 'df864dbd-4eb5-4785-8299-28bb09a69246',
  intake_id: '7c2a4d61-2f2e-4a09-8f3f-9d1a1c6c1f11',
  intake_version: 2,
  provider: 'rules',
  modelId: null,
  promptVersion: 'rules-1',
  contract_version: 'domain-1',
  config_version: 'v1',
  rules_version: 'rules-1',
  suggested_state: 'reverse',
  refused_reason: null,
  refused_detail: null,
  transitioned: false,
  suggestionDelivered: true,
  created_at: '2026-10-20T09:14:22.000Z',
  classification: {
    configVersion: 'v1',
    rulesVersion: 'rules-1',
    domains: {
      metabolic: {
        score: 3,
        status: 'reverse',
        basis: [
          {
            kind: 'biomarker',
            input: 'A',
            score: 3,
            ruleId: 'bm.tier.high.primary',
            text: 'hba1c 7.2 % is high (primary domain of this marker)',
            sourceIds: ['6f1c2a40-0000-4000-8000-000000000001'],
            markerCode: 'hba1c',
            reason: null,
          },
        ],
        insufficientReasons: [],
      },
      liver: {
        score: null,
        status: 'insufficient_data',
        basis: [],
        insufficientReasons: ['no scored evidence for this domain'],
      },
    },
    overall: { state: 'reverse', reasons: ['Reverse: critical domain at 3 or above: metabolic 3'] },
    reviewRequired: false,
    reviewReason: null,
    redFlags: [],
    riskFlags: [],
    layer: { medicationCount: 0, comorbidityCount: 0, applied: false, raisedDomains: [] },
    excludedReadings: [],
  },
};

/**
 * Domain-level RRO classification. Same access as the profile's clinical record: the owning
 * account, or a provider with an active care-team membership or booking. Another account's
 * profile, an unknown one and a deactivated one all answer 404.
 */
export function createRroDomainRoutes(controller: RroDomainController) {
  return new Elysia({ prefix: '/profiles' })
    .use(requireAuth({ onRevocationCheckFailure: 'closed' }))
    .use(
      auditLog({
        action: 'rro.domain_classification',
        resourceType: 'rro_classification',
        purpose: 'care_delivery',
        sink: writePhiAccessLog,
      }),
    )
    .use(
      rateLimit({
        windowMs: 60_000,
        max: 30,
        keyPrefix: 'rro.domain_classification',
        by: 'account',
      }),
    )
    .post('/:profileId/rro/domain-classification', controller.classify, {
      beforeHandle: permissionGuard('rro:read'),
      params: t.Object({ profileId: t.String({ format: 'uuid' }) }),
      detail: {
        tags: TAGS,
        summary: 'Score a profile on the eight RRO domains',
        description:
          'Reads the latest intake, the confirmed biomarker readings (with their benchmark tiers) and the marker-to-domain map, and has the configured provider assess them: the AI assessor (`RRO_AI_PROVIDER=bedrock`) works from the raw evidence and the client framework, the deterministic engine (`rules`) scores every domain 0-4 by its highest-severity evidence and derives the overall suggestion by the active config gating rule. If the AI assessor cannot deliver a valid answer, the engine answers instead and the response says so (`fallbackFrom`, `fallbackReason`). Stores one `rro_classifications` row and returns it with the full classification.\n\nThe result is a **suggestion** for the lead physician. This route never writes the profile’s RRO state or domain state. A domain with no evidence is `insufficient_data` and excluded from gating. A marker mapping awaiting clinical review does not feed a score. When no domain can be scored (and no red flag exists) the attempt is stored and returned as a refusal: `refused_reason: insufficient_data`, `suggested_state: null`.\n\nA red flag or an acute score sets `classification.reviewRequired`.',
        ...bearer,
        responses: {
          200: okDoc('Classification stored', STORED_SHAPE, EXAMPLE),
          400: errorDoc('The profile id is not a UUID', 'VALIDATION_ERROR'),
          401: errorDoc('Missing or invalid token', 'UNAUTHORIZED'),
          403: errorDoc('Token lacks the rro:read permission', 'FORBIDDEN'),
          404: errorDoc(
            'No such profile, deactivated, or the profile belongs to another account (indistinguishable)',
            'NOT_FOUND',
          ),
          429: errorDoc('Too many requests from this account', 'RATE_LIMITED'),
          503: errorDoc('Profile access could not be verified', 'SERVICE_UNAVAILABLE'),
        },
      },
    });
}
