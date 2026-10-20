import {
  auditLog,
  limit,
  permissionGuard,
  rateLimit,
  requestCtx,
  requireAuth,
  verifyHmac,
} from '@longeny/middleware';
import type { LimitName } from '@longeny/middleware';
import { OUTCOME_REVIEW_DECISIONS, REASSESSMENT_REASONS } from '@longeny/types';
import {
  outcomeReviewCreateSchema,
  reassessmentDoneSchema,
  reassessmentScanSchema,
  reassessmentTriggerSchema,
} from '@longeny/validators';
import { Elysia } from 'elysia';
import { config } from '../config/index.js';
import type { CareReviewController } from '../controllers/care-review.controller.js';
import { writePhiAccessLog } from '../services/phi-audit.service.js';
import { type OpenApiFragment, bodyDoc, documented, errorDoc, okDoc } from './swagger-helpers.js';

const bearer = { security: [{ BearerAuth: [] }] };
const PROFILE_ID = '66de1c77-160a-4ca4-b674-53275dc0b66e';
const REASSESSMENT_ID = '4c1d7a3e-9b52-4f60-8e21-6a7b8c9d0e1f';

const profileParam: OpenApiFragment = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
  description: 'The patient profile',
};
const hmacParams: OpenApiFragment[] = [
  {
    name: 'X-Service-Name',
    in: 'header',
    required: true,
    schema: { type: 'string', example: 'ai-content-service' },
  },
  { name: 'X-Timestamp', in: 'header', required: true, schema: { type: 'string' } },
  { name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' } },
];

const common = (extra: OpenApiFragment = {}): OpenApiFragment => ({
  401: errorDoc('Missing, invalid or revoked token', 'UNAUTHORIZED'),
  403: errorDoc(
    'Token lacks the permission, or the caller’s relationship does not allow it (account holder, non-lead)',
    'FORBIDDEN',
  ),
  404: errorDoc(
    'Profile not found, deactivated, or the caller has no relationship to it — deliberately indistinguishable',
    'NOT_FOUND',
  ),
  429: errorDoc('Rate limit exceeded (120 requests per minute per account)', 'RATE_LIMITED'),
  ...extra,
});

const REASSESSMENT_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    profile_id: { type: 'string', format: 'uuid' },
    reason: { type: 'string', enum: [...REASSESSMENT_REASONS] },
    source_ref: {
      type: 'string',
      description:
        'The report id, the check-in id, or `period:<ISO instant>` for the observation period',
    },
    status: { type: 'string', enum: ['pending', 'done'] },
    created_at: { type: 'string', format: 'date-time' },
    done_at: { type: 'string', format: 'date-time', nullable: true },
    done_by_user_id: { type: 'string', format: 'uuid', nullable: true },
    done_note: { type: 'string', nullable: true },
    resolved_by_review_id: { type: 'string', format: 'uuid', nullable: true },
  },
};
const REASSESSMENT_EXAMPLE = {
  id: REASSESSMENT_ID,
  profile_id: PROFILE_ID,
  reason: 'new_report',
  source_ref: '9b2f6c1e-5a47-4d3b-8e10-2c3d4e5f6a7b',
  status: 'pending',
  created_at: '2026-11-03T09:14:22.000Z',
  done_at: null,
  done_by_user_id: null,
  done_note: null,
  resolved_by_review_id: null,
};
const REVIEW_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    profile_id: { type: 'string', format: 'uuid' },
    decision: { type: 'string', enum: [...OUTCOME_REVIEW_DECISIONS] },
    note: { type: 'string' },
    reviewed_by_user_id: { type: 'string', format: 'uuid' },
    rro_state: { type: 'string', enum: ['intake', 'reverse', 'restore', 'optimise'] },
    plan_version: { type: 'integer', nullable: true },
    review_point: { type: 'object', description: 'What the lead was shown when deciding' },
    resolved_reassessment_id: { type: 'string', format: 'uuid', nullable: true },
    created_at: { type: 'string', format: 'date-time' },
  },
};

function group(prefix: string, action: string, resourceType: string, limiterPrefix: LimitName) {
  return new Elysia({ prefix })
    .onBeforeHandle(({ request, params }) => {
      requestCtx(request).auditProfileId = (params as { id: string }).id;
    })
    .use(requireAuth({ onRevocationCheckFailure: 'closed' }))
    .use(auditLog({ action, resourceType, purpose: 'care_delivery', sink: writePhiAccessLog }))
    .use(rateLimit(limit(limiterPrefix)))
    .use(rateLimit(limit('care-review.write')));
}

export function createCareReviewRoutes(controller: CareReviewController) {
  const review = group(
    '/profiles/:id/outcome-review',
    'outcome_review.access',
    'outcome_review',
    'outcome-review',
  )
    .get('', controller.getOutcomeReview, {
      beforeHandle: permissionGuard('outcome_review:read'),
      detail: {
        tags: ['Outcome Review'],
        summary: 'What the physician looks at to review outcomes',
        description:
          "Framework section 12 step 9. One read for a review point: the recorded outcome rows, adherence over the last 28 days, the check-in streak, each domain's latest classification against its baseline (`trend_vs_baseline`: improved, unchanged, worse), the transition review summary, the open red flags, the pending reassessments and the most recent decisions (`?history=` 0-50, default 5). If ai-content cannot be reached the rest is still returned and `classification` / `transition_review` say `unavailable`. **Active care team members and admins** only: the account holder gets 403, a stranger 404. Every call is written to the access log.",
        ...bearer,
        parameters: [
          profileParam,
          {
            name: 'history',
            in: 'query',
            schema: { type: 'integer', minimum: 0, maximum: 50, default: 5 },
          },
        ],
        responses: {
          200: okDoc('The review point', { type: 'object' }, {}),
          400: errorDoc('history is not 0-50', 'VALIDATION_ERROR'),
          ...common(),
        },
      },
    })
    .post('', controller.createOutcomeReview, {
      beforeHandle: permissionGuard('outcome_review:write'),
      body: documented(outcomeReviewCreateSchema, {
        decision: 'adjust_plan',
        note: 'Adherence 60%; reduce the evening walk and review in two weeks.',
      }),
      detail: {
        tags: ['Outcome Review'],
        summary: 'Record the review decision (active lead)',
        description: `The **active lead** records a decision: one of ${OUTCOME_REVIEW_DECISIONS.map((d) => `\`${d}\``).join(', ')}, with a required note. The decision is **append-only** and stores what the lead was shown (\`review_point\`). It never moves the RRO stage (use \`POST /profiles/{id}/rro-state/confirm\`) and is not blocked by an open red flag. \`reassessment_id\` optionally closes a pending reassessment in the same step. Everyone else who can see the profile gets 403; a stranger 404.`,
        ...bearer,
        parameters: [profileParam],
        requestBody: bodyDoc(outcomeReviewCreateSchema),
        responses: {
          201: okDoc('The stored decision', REVIEW_SHAPE, {}),
          400: errorDoc('Unknown decision, missing or blank note', 'VALIDATION_ERROR'),
          404: errorDoc('Profile, or the named reassessment, not found', 'NOT_FOUND'),
          409: errorDoc('The named reassessment is already done', 'ALREADY_DONE'),
          ...common(),
        },
      },
    });

  const reassessments = group(
    '/profiles/:id/reassessments',
    'reassessment.access',
    'reassessment',
    'reassessments',
  )
    .get('', controller.listReassessments, {
      beforeHandle: permissionGuard('reassessment:read'),
      detail: {
        tags: ['Outcome Review'],
        summary: 'Reassessments queued for the care team',
        description:
          'Framework section 12 step 9. Queued at the end of the observation period and on every new report or check-in; at most one is pending per reason. `?status=pending|done|all` (default all), newest first. Care team and admins only (403 for the account holder, 404 for strangers).',
        ...bearer,
        parameters: [
          profileParam,
          {
            name: 'status',
            in: 'query',
            schema: { type: 'string', enum: ['pending', 'done', 'all'], default: 'all' },
          },
        ],
        responses: {
          200: okDoc('Reassessments', { type: 'array', items: REASSESSMENT_SHAPE }, [
            REASSESSMENT_EXAMPLE,
          ]),
          400: errorDoc('status is not pending, done or all', 'VALIDATION_ERROR'),
          ...common(),
        },
      },
    })
    .post('/:rid/done', controller.doneReassessment, {
      beforeHandle: permissionGuard('reassessment:resolve'),
      body: documented(reassessmentDoneSchema, { note: 'Reviewed with the new report.' }),
      detail: {
        tags: ['Outcome Review'],
        summary: 'Close a reassessment (active lead)',
        description:
          'The active lead marks a pending reassessment done, optionally with a note. Closing it does not record a review decision: use `POST /profiles/{id}/outcome-review` with `reassessment_id` to do both. A later event queues a new one.',
        ...bearer,
        parameters: [
          profileParam,
          { name: 'rid', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
        ],
        requestBody: bodyDoc(reassessmentDoneSchema),
        responses: {
          200: okDoc('The closed reassessment', REASSESSMENT_SHAPE, {
            ...REASSESSMENT_EXAMPLE,
            status: 'done',
          }),
          400: errorDoc('Invalid body or id', 'VALIDATION_ERROR'),
          409: errorDoc('Already done', 'ALREADY_DONE'),
          ...common(),
        },
      },
    });

  return new Elysia().use(review).use(reassessments);
}

/** Service-to-service triggers. Mounted beside the other `/internal` routes. */
export function createCareReviewInternalRoutes(controller: CareReviewController) {
  return new Elysia({ prefix: '/internal' })
    .use(verifyHmac(config.HMAC_SECRET))
    .post('/profiles/:profileId/reassessment-trigger', controller.queueTrigger, {
      body: documented(reassessmentTriggerSchema, {
        reason: 'new_report',
        sourceRef: '9b2f6c1e-5a47-4d3b-8e10-2c3d4e5f6a7b',
      }),
      detail: {
        tags: ['Internal'],
        summary: 'Queue a reassessment (new report or check-in)',
        description:
          'Service-to-service only — HMAC-signed. ai-content calls it when a report finishes reading. Idempotent: while a reassessment of the same reason is pending, nothing new is queued (`queued: false`). The profile must be active (404 otherwise). `observation_period` cannot be queued here: only the scan does that.',
        parameters: [
          ...hmacParams,
          {
            name: 'profileId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
        ],
        requestBody: bodyDoc(reassessmentTriggerSchema),
        responses: {
          200: okDoc(
            'Whether a reassessment was queued',
            { type: 'object' },
            { queued: true, id: REASSESSMENT_ID },
          ),
          400: errorDoc('Invalid body or profile id', 'VALIDATION_ERROR'),
          401: errorDoc('Missing, expired, or invalid HMAC signature', 'UNAUTHORIZED'),
          404: errorDoc('Profile not found or deactivated', 'NOT_FOUND'),
        },
      },
    })
    .post('/reassessment-scan', controller.scan, {
      detail: {
        tags: ['Internal'],
        summary: 'Queue observation-period reassessments',
        description:
          'Service-to-service only — HMAC-signed. For every active profile past intake whose observation period (`observation_period_days` of ai-content\'s active `rro_domain_config`, 90 by default) has elapsed since its last confirmed stage change or outcome review (or, with neither, its first baseline), queues one `observation_period` reassessment. Idempotent per profile and period. **There is no scheduler in this repository: an operator job (cron) must call this route daily.** The optional body `{ "asOf": "<ISO instant>" }` evaluates the scan as of another time; it exists for tests and operator replays and is not reachable by users.',
        parameters: hmacParams,
        requestBody: bodyDoc(reassessmentScanSchema),
        responses: {
          200: okDoc(
            'Counts for this run',
            { type: 'object' },
            {
              as_of: '2027-02-01T02:00:00.000Z',
              observation_period_days: 90,
              evaluated: 12,
              due: 2,
              queued: 2,
              already_queued: 0,
              not_due: 9,
              no_reference: 1,
            },
          ),
          400: errorDoc('Body failed validation', 'VALIDATION_ERROR'),
          401: errorDoc('Missing, expired, or invalid HMAC signature', 'UNAUTHORIZED'),
          502: errorDoc(
            'ai-content could not be reached for the observation period',
            'AI_CONTENT_UNAVAILABLE',
          ),
        },
      },
    });
}
