import { auditLog, limit, permissionGuard, rateLimit, requireAuth } from '@longeny/middleware';
import { RRO_DOMAINS, RRO_DOMAIN_STATUSES } from '@longeny/types';
import { rroConfirmSchema } from '@longeny/validators';
import { Elysia } from 'elysia';
import type { RroConfirmController } from '../controllers/rro-confirm.controller.js';
import { writePhiAccessLog } from '../services/phi-audit.service.js';
import { type OpenApiFragment, bodyDoc, documented, errorDoc, okDoc } from './swagger-helpers.js';

const bearer = { security: [{ BearerAuth: [] }] };
const TAGS = ['RRO Gate'];

const STATE = ['intake', 'reverse', 'restore', 'optimise'];

const RRO_STATE_ROW: OpenApiFragment = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    profile_id: { type: 'string', format: 'uuid' },
    current_state: { type: 'string', enum: STATE },
    goal: { type: 'string', nullable: true },
    entered_at: { type: 'string', format: 'date-time' },
    review_required: { type: 'boolean' },
    review_reason: { type: 'string', nullable: true },
    suggested_state: {
      type: 'string',
      enum: STATE,
      nullable: true,
      description: 'Always null after a confirm',
    },
    suggested_by: { type: 'string', nullable: true },
    suggested_at: { type: 'string', format: 'date-time', nullable: true },
    suggested_classification_id: { type: 'string', format: 'uuid', nullable: true },
    suggested_rationale: { type: 'string', nullable: true },
    created_at: { type: 'string', format: 'date-time' },
    updated_at: { type: 'string', format: 'date-time' },
  },
};

const DOMAIN_ROW: OpenApiFragment = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    profile_id: { type: 'string', format: 'uuid' },
    domain: { type: 'string', enum: [...RRO_DOMAINS] },
    score: { type: 'integer', minimum: 0, maximum: 4, nullable: true },
    status: { type: 'string', enum: [...RRO_DOMAIN_STATUSES] },
    baseline_status: {
      type: 'string',
      enum: [...RRO_DOMAIN_STATUSES],
      nullable: true,
      description:
        'Set once, by the first confirm that gives the domain a real status. Never overwritten.',
    },
    status_90d: { type: 'string', enum: [...RRO_DOMAIN_STATUSES], nullable: true },
    goal_status: { type: 'string', enum: [...RRO_DOMAIN_STATUSES], nullable: true },
    set_by: { type: 'string', example: 'clinician' },
    set_at: { type: 'string', format: 'date-time' },
  },
};

const PROFILE_ID = '66de1c77-160a-4ca4-b674-53275dc0b66e';

/**
 * The physician-confirm gate (framework section 13). Separate from the profile routes because
 * its authority is different: not the account owner, but the active lead of the care team.
 */
export function createRroConfirmRoutes(controller: RroConfirmController) {
  return (
    new Elysia({ prefix: '/profiles' })
      // Health data: a revoked token must not be honoured because Redis is down.
      .use(requireAuth({ onRevocationCheckFailure: 'closed' }))
      // Success and every refusal land in phi_access_log under the profile.
      .use(
        auditLog({
          action: 'rro.confirm',
          resourceType: 'rro_state',
          purpose: 'care_delivery',
          sink: writePhiAccessLog,
        }),
      )
      .use(rateLimit(limit('rro-confirm')))
      .use(rateLimit(limit('rro-confirm.write')))

      .post('/:id/rro-state/confirm', controller.confirm, {
        beforeHandle: permissionGuard('rro:write'),
        body: documented(rroConfirmSchema, {
          state: 'reverse',
          classificationId: '3b0f7a52-9d3e-4f0e-9c64-0f4f1d6b9a11',
          domains: [{ domain: 'liver', status: 'restore', score: 2 }],
          reason: 'Agree with the engine except the liver, which I score as restore.',
        }),
        detail: {
          tags: TAGS,
          summary: 'Confirm (or modify) the suggested RRO state, as the lead physician',
          description: [
            "The AI and the rules engine only **suggest** an RRO stage; this is the one route that moves it (framework section 13). Only the **active lead** of the profile's care team may call it. The account owner, an admin and a non-lead member are refused with 403; a caller with no relationship to the profile gets 404.",
            '',
            '`state` is the final decision, whether or not it matches the suggestion. When `classificationId` is given, the classification (an `rro_classifications` row in ai-content for **this** profile) supplies the eight domain statuses; every entry in `domains` overrides that domain. With neither, only the stage is confirmed.',
            '',
            'Everything happens in one transaction: the stage and a `rro_transition` row (`source: clinician`, with the lead, the classification and whether the suggestion was modified in its metadata), one `rro_domain_state` row and `rro_domain_transition` row per domain whose status or score changed, and the pending suggestion is cleared. `baseline_status` is set for each domain that has none yet and is never overwritten later; a domain that is `insufficient_data` gets no baseline.',
            '',
            'Confirming the stage the profile is already in is allowed when it changes something (a domain, the baseline, or it answers a pending suggestion); then no stage transition is written and `transitionId` is null. If it would change nothing, the answer is 409 `NOTHING_TO_CONFIRM`.',
            '',
            'If ai-content cannot be reached to read the classification, the answer is 502 and nothing is changed.',
          ].join('\n'),
          ...bearer,
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
              description: 'Profile id (the patient)',
            },
          ],
          requestBody: bodyDoc(rroConfirmSchema),
          responses: {
            200: okDoc(
              'Confirmed',
              {
                type: 'object',
                properties: {
                  rroState: RRO_STATE_ROW,
                  domains: { type: 'array', items: DOMAIN_ROW },
                  transitionId: { type: 'string', format: 'uuid', nullable: true },
                  previousState: { type: 'string', enum: STATE },
                  stateChanged: { type: 'boolean' },
                },
              },
              {
                rroState: {
                  profile_id: PROFILE_ID,
                  current_state: 'reverse',
                  suggested_state: null,
                },
                domains: [],
                transitionId: '301a33f8-e890-4e29-a418-be8c691c17c1',
                previousState: 'intake',
                stateChanged: true,
              },
            ),
            400: errorDoc(
              'Body failed validation, or the profile id is not a UUID',
              'VALIDATION_ERROR',
            ),
            401: errorDoc('Missing or invalid token', 'UNAUTHORIZED'),
            403: errorDoc(
              'Token lacks `rro:write`, or the caller is not the active lead (owner, admin, non-lead member, removed or pending member)',
              'FORBIDDEN',
            ),
            404: errorDoc(
              "Profile not found, deactivated or not the caller's patient; or the `classificationId` does not exist for this profile",
              'NOT_FOUND',
            ),
            409: errorDoc('Nothing would change', 'NOTHING_TO_CONFIRM'),
            422: errorDoc(
              'The taxonomy does not allow this move (e.g. intake to restore)',
              'INVALID_TRANSITION',
            ),
            502: errorDoc(
              'ai-content unreachable or returned an unreadable classification; nothing changed',
              'AI_CONTENT_UNAVAILABLE',
            ),
          },
        },
      })
  );
}
