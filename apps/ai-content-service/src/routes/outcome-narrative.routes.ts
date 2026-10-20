import { auditLog, permissionGuard, rateLimit, requireAuth } from '@longeny/middleware';
import { Elysia, t } from 'elysia';
import type { OutcomeNarrativeController } from '../controllers/outcome-narrative.controller.js';
import { MAX_LIST } from '../services/outcome-narrative/service.js';
import { writePhiAccessLog } from '../services/phi-audit.service.js';
import { type OpenApiFragment, errorDoc, okDoc } from './swagger-helpers.js';

const bearer = { security: [{ BearerAuth: [] }] };
const TAGS = ['care-review'];

export const NARRATIVE_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid', description: 'The outcome_narratives_log row.' },
    profile_id: { type: 'string', format: 'uuid' },
    provider: {
      type: 'string',
      enum: ['rules', 'bedrock'],
      description: 'Who wrote it (`rules` after a fallback).',
    },
    modelId: { type: 'string', nullable: true },
    promptVersion: { type: 'string', example: 'outcome-narrative-rules-1' },
    fallbackFrom: {
      type: 'string',
      enum: ['bedrock'],
      description: 'Present only when the model could not deliver a valid narrative.',
    },
    fallbackReason: {
      type: 'string',
      description:
        'Present with `fallbackFrom`: a reason code and short detail, never patient text.',
    },
    narrative: {
      type: 'object',
      description: 'Contract `outcome-narrative-v1`.',
      properties: {
        contract: { type: 'string', enum: ['outcome-narrative-v1'] },
        summary: { type: 'string', maxLength: 700 },
        domain_notes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              domain: { type: 'string', example: 'metabolic' },
              change: { type: 'string', enum: ['improved', 'unchanged', 'worse', 'unknown'] },
              text: { type: 'string', maxLength: 300 },
            },
          },
        },
        discussion_points: {
          type: 'array',
          items: { type: 'string', maxLength: 260 },
          maxItems: 6,
        },
      },
    },
    notice: { type: 'string', description: 'Fixed reminder: not a decision, not a diagnosis.' },
    created_at: { type: 'string', format: 'date-time' },
  },
};

/**
 * Outcome-review narrative (P-W13-1). Access is whatever user-provider's outcome review allows,
 * because the review is read with the caller's own bearer: active care team members and admins.
 * The account holder gets 403; a stranger, an unknown profile and a deactivated one get 404.
 */
export function createOutcomeNarrativeRoutes(controller: OutcomeNarrativeController) {
  const generateLimit = rateLimit({
    windowMs: 60_000,
    max: 6,
    keyPrefix: 'outcome.narrative',
    by: 'account',
  });
  const listLimit = rateLimit({
    windowMs: 60_000,
    max: 60,
    keyPrefix: 'outcome.narrative.list',
    by: 'account',
  });
  const permission = permissionGuard('outcome_review:read');

  return new Elysia({ prefix: '/profiles' })
    .use(requireAuth({ onRevocationCheckFailure: 'closed' }))
    .use(
      auditLog({
        action: 'outcome_narrative.access',
        resourceType: 'outcome_narrative',
        purpose: 'care_delivery',
        sink: writePhiAccessLog,
      }),
    )
    .post('/:profileId/outcome-review/narrative', controller.generate, {
      beforeHandle: [generateLimit.guard, permission],
      params: t.Object({ profileId: t.String({ format: 'uuid' }) }),
      detail: {
        tags: TAGS,
        summary: 'Write a narrative of the outcome review',
        description:
          "A short plain-language briefing for the care team before a review: what improved or worsened per domain against baseline, adherence, open red flags, what the transition review says and points to discuss. It is **not a decision and not a diagnosis, and never names a medicine**: the physician decides, and the narrative changes no stage, plan or team.\n\nIt is written from `GET /profiles/{id}/outcome-review` of user-provider, read with the caller's own bearer, so access is exactly that route's (active care team members and admins; the account holder never sees a narrative). The writer follows `RRO_AI_PROVIDER`: a deterministic template (`rules`) or the model (`bedrock`, prompt `outcome-narrative-1`), which falls back to `rules` when it cannot deliver a valid narrative (see `fallbackFrom`). Every narrative is stored (append-only) and metered under purpose `outcome_narrative` when a model answered.\n\nRefused with **422 `INSUFFICIENT_DATA`** when no domain has a status to review.",
        ...bearer,
        responses: {
          201: okDoc('Narrative stored', NARRATIVE_SHAPE),
          400: errorDoc('The profile id is not a UUID', 'VALIDATION_ERROR'),
          401: errorDoc('Missing, invalid or revoked token', 'UNAUTHORIZED'),
          403: errorDoc('Account holder, or the token lacks outcome_review:read', 'FORBIDDEN'),
          404: errorDoc(
            'No such profile, deactivated, or no care team seat (indistinguishable)',
            'NOT_FOUND',
          ),
          422: errorDoc('No domain to review', 'INSUFFICIENT_DATA'),
          429: errorDoc('Too many requests from this account (6 per minute)', 'RATE_LIMITED'),
          503: errorDoc('user-provider could not be reached', 'SERVICE_UNAVAILABLE'),
        },
      },
    })
    .get('/:profileId/outcome-review/narratives', controller.list, {
      beforeHandle: [listLimit.guard, permission],
      params: t.Object({ profileId: t.String({ format: 'uuid' }) }),
      query: t.Object({ limit: t.Optional(t.Numeric({ minimum: 1, maximum: MAX_LIST })) }),
      detail: {
        tags: TAGS,
        summary: 'Latest outcome-review narratives of a profile',
        description: `The latest narratives written for the profile, newest first (\`?limit=\` 1-${MAX_LIST}, default 10). Same access as generating one.`,
        ...bearer,
        responses: {
          200: okDoc('Narratives', { type: 'array', items: NARRATIVE_SHAPE }),
          400: errorDoc('Bad profile id or limit', 'VALIDATION_ERROR'),
          401: errorDoc('Missing, invalid or revoked token', 'UNAUTHORIZED'),
          403: errorDoc('Account holder, or the token lacks outcome_review:read', 'FORBIDDEN'),
          404: errorDoc('No such profile, deactivated, or no care team seat', 'NOT_FOUND'),
          429: errorDoc('Too many requests (60 per minute)', 'RATE_LIMITED'),
          503: errorDoc('user-provider could not be reached', 'SERVICE_UNAVAILABLE'),
        },
      },
    });
}
