import { auditLog, permissionGuard, rateLimit, requestCtx, requireAuth } from '@longeny/middleware';
import { RRO_STATES } from '@longeny/types';
import { Elysia } from 'elysia';
import type { TransitionReviewController } from '../controllers/transition-review.controller.js';
import { writePhiAccessLog } from '../services/phi-audit.service.js';
import { type OpenApiFragment, errorDoc, okDoc } from './swagger-helpers.js';

const bearer = { security: [{ BearerAuth: [] }] };
const PROFILE_ID = '66de1c77-160a-4ca4-b674-53275dc0b66e';
const CLS_ID = '3b0f7a52-9d3e-4f0e-9c64-0f4f1d6b9a11';

const CRITERION: OpenApiFragment = {
  type: 'object',
  properties: {
    key: { type: 'string', example: 'observation_period_elapsed' },
    met: { type: 'boolean' },
    detail: { type: 'string' },
  },
};
const FLAG: OpenApiFragment = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    flag_key: { type: 'string' },
    source: { type: 'string', enum: ['classifier', 'clinician'] },
    raised_at: { type: 'string', format: 'date-time' },
  },
};

const REVIEW_SHAPE: OpenApiFragment = {
  description:
    'Care team and admins: the full review. The account holder: only `current_state`, `evaluated_at` and `review_pending`.',
  type: 'object',
  properties: {
    current_state: { type: 'string', enum: [...RRO_STATES] },
    evaluated_at: { type: 'string', format: 'date-time' },
    outcome: {
      type: 'string',
      enum: [
        'not_applicable',
        'insufficient_data',
        'step_back_suggested',
        'meets_suggested_criteria',
        'criteria_not_met',
        'no_change',
      ],
    },
    forward: {
      type: 'object',
      nullable: true,
      properties: {
        target: { type: 'string', enum: ['restore', 'optimise'] },
        meets_suggested_criteria: { type: 'boolean' },
        criteria: { type: 'array', items: CRITERION },
      },
    },
    step_back: {
      type: 'object',
      nullable: true,
      properties: {
        target: { type: 'string', enum: ['restore', 'reverse'] },
        supported_stage: { type: 'string', enum: ['restore', 'reverse'] },
        reasons: {
          type: 'array',
          items: {
            type: 'object',
            properties: { key: { type: 'string' }, detail: { type: 'string' } },
          },
        },
      },
    },
    blocked_by: { type: 'array', items: FLAG },
    basis: {
      type: 'object',
      properties: {
        classification_id: { type: 'string', format: 'uuid', nullable: true },
        classification_created_at: { type: 'string', format: 'date-time', nullable: true },
        classifications_considered: { type: 'integer' },
        config_version: { type: 'string', nullable: true },
        criteria_version: { type: 'string', example: 'tc-1' },
      },
    },
  },
};

/**
 * Transition review (framework sections 9-11, 12 steps 9-10). Read-only. JWT, a PHI audit row for
 * every request including each refusal, a per-account rate limit. The audit row is told which
 * profile it concerns explicitly: the profile routes call the parameter `id`.
 */
export function createTransitionReviewRoutes(controller: TransitionReviewController) {
  return new Elysia({ prefix: '/profiles/:id/rro-state/transition-review' })
    .onBeforeHandle(({ request, params }) => {
      requestCtx(request).auditProfileId = (params as { id: string }).id;
    })
    .use(requireAuth({ onRevocationCheckFailure: 'closed' }))
    .use(
      auditLog({
        action: 'rro.transition_review',
        resourceType: 'rro_transition_review',
        purpose: 'care_delivery',
        sink: writePhiAccessLog,
      }),
    )
    .use(rateLimit({ windowMs: 60_000, max: 60, keyPrefix: 'transition-review', by: 'account' }))
    .get('', controller.get, {
      beforeHandle: permissionGuard('rro:read'),
      detail: {
        tags: ['RRO Gate'],
        summary: 'Transition review: meets suggested criteria / step-back suggested',
        description: [
          'Evaluates the profile against the framework\'s transition criteria (sections 9, 10, 11) from data already in the system: the confirmed stage and domains, the open red flags and ai-content\'s stored domain classifications. **No AI is involved and nothing is moved**: the result says "meets suggested criteria" or "step-back suggested", and the lead physician approves through `POST /profiles/{id}/rro-state/confirm` (section 13).',
          '',
          '`forward` is the next stage up with every criterion and whether it is met (Reverse to Restore: section 9, exit criteria not elapsed time; Restore to Optimise: section 10, four areas plus the observation period). `step_back` is present when the latest classification or an open red flag points to a worse stage (section 11). `blocked_by` lists the open red flags. `basis` names the classification and config version used.',
          '',
          '**Care team members and admins** see everything. **The account holder** sees only `current_state`, `evaluated_at` and `review_pending`. A caller with no relationship to the profile gets 404. If ai-content cannot be reached the answer is 502 rather than a review without evidence. Every call is written to the access log.',
        ].join('\n'),
        ...bearer,
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
            description: 'The patient profile',
          },
        ],
        responses: {
          200: okDoc('The review', REVIEW_SHAPE, {
            current_state: 'reverse',
            evaluated_at: '2026-11-03T09:14:22.000Z',
            outcome: 'meets_suggested_criteria',
            forward: {
              target: 'restore',
              meets_suggested_criteria: true,
              criteria: [{ key: 'no_open_red_flag', met: true, detail: 'No open red flag' }],
            },
            step_back: null,
            blocked_by: [],
            basis: {
              classification_id: CLS_ID,
              classification_created_at: '2026-11-03T09:00:00.000Z',
              classifications_considered: 3,
              config_version: 'v1',
              criteria_version: 'tc-1',
            },
          }),
          400: errorDoc('The profile id is not a UUID', 'VALIDATION_ERROR'),
          401: errorDoc('Missing, invalid or revoked token', 'UNAUTHORIZED'),
          403: errorDoc('Token lacks `rro:read`', 'FORBIDDEN'),
          404: errorDoc(
            `Profile ${PROFILE_ID} not found, deactivated, or the caller has no relationship to it`,
            'NOT_FOUND',
          ),
          429: errorDoc('Rate limit exceeded (60 requests per minute per account)', 'RATE_LIMITED'),
          502: errorDoc('ai-content unreachable; no review produced', 'AI_CONTENT_UNAVAILABLE'),
        },
      },
    });
}
