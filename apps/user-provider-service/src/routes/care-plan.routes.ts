import {
  auditLog,
  limit,
  permissionGuard,
  rateLimit,
  requestCtx,
  requireAuth,
  verifyHmac,
} from '@longeny/middleware';
import { Elysia } from 'elysia';
import { config } from '../config/index.js';
import type { CarePlanController } from '../controllers/care-plan.controller.js';
import { writePhiAccessLog } from '../services/phi-audit.service.js';
import { carePlanContentSchema, carePlanDraftSchema } from '../validators/index.js';
import { type OpenApiFragment, bodyDoc, documented, errorDoc, okDoc } from './swagger-helpers.js';

const bearer = { security: [{ BearerAuth: [] }] };
const TAGS = ['Care Plans'];
const PLAN_ID_EXAMPLE = '5b1f3c52-7d0e-4a1b-9a53-0c1c9f6a2e11';
const PROFILE_ID_EXAMPLE = '66de1c77-160a-4ca4-b674-53275dc0b66e';
const USER_ID_EXAMPLE = '8a3a0d0e-5d2b-4c44-8d7e-0f4a7c4b1d22';

const ITEM_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    item_key: { type: 'string', example: 'morning_walk', description: 'Stable snake_case key' },
    label: { type: 'string', example: 'Morning walk' },
    category: { type: 'string', example: 'movement' },
    frequency: { type: 'string', enum: ['daily', 'weekly', 'custom'] },
    target_count: { type: 'integer', minimum: 1, example: 1 },
    instructions: { type: 'string' },
    clinician_to_complete: {
      type: 'boolean',
      description:
        'Present and true on a placeholder the AI drafter left for the lead clinician (the prescription line). A version holding one cannot be approved (409 CARE_PLAN_CLINICIAN_ITEMS_PENDING) until it is completed or removed.',
    },
  },
};

const VERSION_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    version: { type: 'integer', example: 1 },
    status: { type: 'string', enum: ['draft', 'approved', 'superseded'] },
    title: { type: 'string' },
    summary: { type: 'string', nullable: true },
    items: { type: 'array', items: ITEM_SHAPE },
    notes_for_patient: { type: 'string', nullable: true },
    created_by: {
      type: 'string',
      format: 'uuid',
      description: 'Care team members and admins only; omitted for the account holder',
    },
    generation: {
      type: 'object',
      nullable: true,
      description:
        'Care team members and admins only. Provenance of an AI-drafted version (provider, model, promptVersion, sourceIds, generatedAt, fallbackFrom, fallbackReason); null for a version a clinician wrote.',
      additionalProperties: true,
    },
    approved_by: { type: 'string', format: 'uuid', nullable: true },
    approved_at: { type: 'string', format: 'date-time', nullable: true },
    created_at: { type: 'string', format: 'date-time' },
  },
};

const PLAN_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    profile_id: { type: 'string', format: 'uuid' },
    status: { type: 'string', enum: ['draft', 'active', 'archived'] },
    current_version: {
      type: 'integer',
      description: 'The version in effect: latest approved, or 1 before any approval',
    },
    created_at: { type: 'string', format: 'date-time' },
    updated_at: { type: 'string', format: 'date-time' },
    versions: { type: 'array', items: VERSION_SHAPE },
  },
};

const VERSION_EXAMPLE = {
  id: '0c7b3f43-6a1e-4d0b-8a52-6f7a9a4f3d10',
  version: 1,
  status: 'draft',
  title: 'Knee rehabilitation, phase 1',
  summary: 'Low-impact strengthening for six weeks.',
  items: [
    {
      item_key: 'morning_walk',
      label: 'Morning walk',
      category: 'movement',
      frequency: 'daily',
      target_count: 1,
      instructions: '20 minutes, flat ground.',
    },
  ],
  notes_for_patient: 'Stop and tell us if the knee swells.',
  created_by: USER_ID_EXAMPLE,
  approved_by: null,
  approved_at: null,
  created_at: '2026-10-07T09:00:00.000Z',
};

const PLAN_EXAMPLE = {
  id: PLAN_ID_EXAMPLE,
  profile_id: PROFILE_ID_EXAMPLE,
  status: 'draft',
  current_version: 1,
  created_at: '2026-10-07T09:00:00.000Z',
  updated_at: '2026-10-07T09:00:00.000Z',
  versions: [VERSION_EXAMPLE],
};

const CONTENT_EXAMPLE = {
  title: 'Knee rehabilitation, phase 1',
  summary: 'Low-impact strengthening for six weeks.',
  items: [
    {
      item_key: 'morning_walk',
      label: 'Morning walk',
      category: 'movement',
      frequency: 'daily',
      target_count: 1,
      instructions: '20 minutes, flat ground.',
    },
    {
      item_key: 'quad_strength_set',
      label: 'Quadriceps strengthening',
      category: 'movement',
      frequency: 'weekly',
      target_count: 3,
    },
  ],
  notes_for_patient: 'Stop and tell us if the knee swells.',
};

const profileParam: OpenApiFragment = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
  description: 'The patient profile',
};
const internalProfileParam: OpenApiFragment = { ...profileParam, name: 'profileId' };
const planParam: OpenApiFragment = {
  name: 'planId',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
};
const planParams = { parameters: [profileParam, planParam] };

const commonErrors: OpenApiFragment = {
  401: errorDoc('Missing or invalid token', 'UNAUTHORIZED'),
  403: errorDoc(
    'Token lacks the permission, or the caller’s place on this care team does not allow the action',
    'FORBIDDEN',
  ),
  404: errorDoc(
    'Profile or plan not found, or the caller has no relationship to the profile — deliberately indistinguishable',
    'NOT_FOUND',
  ),
};

const DRAFT_EXAMPLE = {
  title: 'Care plan draft',
  summary: 'Drafted from the confirmed reports and the intake. For the lead clinician to review.',
  items: [
    {
      item_key: 'metabolic_limit_refined_sugar',
      label: 'Limit refined sugar',
      category: 'nutrition',
      frequency: 'daily',
      target_count: 1,
      instructions: 'Choose whole foods in place of sweets and sugary drinks.',
    },
    {
      item_key: 'prescription_clinician_placeholder',
      label: 'Prescription — to be written by the lead clinician',
      category: 'prescription',
      frequency: 'custom',
      target_count: 1,
      clinician_to_complete: true,
    },
  ],
  generatedBy: {
    provider: 'rules',
    model: null,
    promptVersion: 'care-plan-rules-1',
    sourceIds: ['3b0f7a52-9d3e-4f0e-9c64-0f4f1d6b9a11'],
  },
  requestedByAuthId: '8a3a0d0e-5d2b-4c44-8d7e-0f4a7c4b1d22',
};

export function createCarePlanRoutes(controller: CarePlanController) {
  return (
    new Elysia({ prefix: '/profiles/:id/care-plans' })
      // Elysia requires one parameter name per path position, and the profile
      // routes call it `id`; the audit row still needs the profile, not the plan.
      .onTransform({ as: 'scoped' }, ({ request, params }) => {
        // `params` is undefined on a parameterless route this scoped hook also reaches.
        const profileId = (params as { id: string } | undefined)?.id;
        if (profileId) requestCtx(request).auditProfileId = profileId;
      })
      .use(requireAuth({ onRevocationCheckFailure: 'closed' }))
      // Every request, including each refusal, lands in phi_access_log under the profile.
      .use(
        auditLog({
          action: 'care_plan.access',
          resourceType: 'care_plan',
          resourceParam: 'planId',
          purpose: 'care_delivery',
          sink: writePhiAccessLog,
        }),
      )
      .use(rateLimit(limit('care-plans')))
      .use(rateLimit(limit('care-plans.write')))

      .get('', controller.listPlans, {
        beforeHandle: permissionGuard('care_plan:read'),
        detail: {
          tags: TAGS,
          summary: 'List the care plans of a profile',
          description:
            'What comes back depends on who asks. **Care team members and admins** get every plan with every version, drafts included. **The account holder** gets only the active plan and only its approved version — never a draft, never a superseded version.',
          ...bearer,
          parameters: [profileParam],
          responses: {
            200: okDoc(
              'Plans with the versions the caller may see',
              {
                type: 'array',
                items: PLAN_SHAPE,
              },
              [PLAN_EXAMPLE],
            ),
            ...commonErrors,
          },
        },
      })

      .post('', controller.createPlan, {
        beforeHandle: permissionGuard('care_plan:write'),
        body: documented(carePlanContentSchema, CONTENT_EXAMPLE),
        detail: {
          tags: TAGS,
          summary: 'Create a care plan (version 1, draft)',
          description:
            'Only an active care team member with role `lead`, `doctor` or `physiotherapist` may draft. `items[].item_key` must be unique within the version, snake_case, at most 120 characters. Answers **409 `CARE_PLAN_EXISTS`** while the profile already has a draft or active plan — revise that one with `PUT`.',
          ...bearer,
          parameters: [profileParam],
          requestBody: bodyDoc(carePlanContentSchema),
          responses: {
            201: okDoc('Plan created with version 1 as a draft', PLAN_SHAPE, PLAN_EXAMPLE),
            400: errorDoc('Request body failed validation', 'VALIDATION_ERROR'),
            409: errorDoc('A draft or active plan already exists', 'CARE_PLAN_EXISTS'),
            ...commonErrors,
          },
        },
      })

      .get('/:planId', controller.getPlan, {
        beforeHandle: permissionGuard('care_plan:read'),
        detail: {
          tags: TAGS,
          summary: 'Get one care plan with its versions',
          description:
            'Same visibility rules as the list: the account holder sees the approved version of an active plan only.',
          ...bearer,
          ...planParams,
          responses: {
            200: okDoc('The plan', PLAN_SHAPE, PLAN_EXAMPLE),
            ...commonErrors,
          },
        },
      })

      .get('/:planId/versions/:version', controller.getVersion, {
        beforeHandle: permissionGuard('care_plan:read'),
        detail: {
          tags: TAGS,
          summary: 'Get one version of a care plan',
          description:
            'The account holder gets 404 for any version that is not the approved one, so a draft is indistinguishable from a version that does not exist.',
          ...bearer,
          parameters: [
            profileParam,
            planParam,
            {
              name: 'version',
              in: 'path',
              required: true,
              schema: { type: 'integer', minimum: 1 },
            },
          ],
          responses: {
            200: okDoc('The version', VERSION_SHAPE, VERSION_EXAMPLE),
            400: errorDoc('version is not a positive integer', 'BAD_REQUEST'),
            ...commonErrors,
          },
        },
      })

      .put('/:planId', controller.updatePlan, {
        beforeHandle: permissionGuard('care_plan:write'),
        body: documented(carePlanContentSchema, CONTENT_EXAMPLE),
        detail: {
          tags: TAGS,
          summary: 'Revise a care plan',
          description:
            'Never changes an approved version. If the latest version is approved it opens **version n+1 as a draft**; if the latest version is already a draft, that draft’s content is **replaced** (there is never more than one draft). The body is the full content of the version, not a patch. Same drafting roles as create.',
          ...bearer,
          ...planParams,
          requestBody: bodyDoc(carePlanContentSchema),
          responses: {
            200: okDoc('The draft version', VERSION_SHAPE, VERSION_EXAMPLE),
            400: errorDoc('Request body failed validation', 'VALIDATION_ERROR'),
            409: errorDoc('The plan is archived', 'CARE_PLAN_ARCHIVED'),
            ...commonErrors,
          },
        },
      })

      .post('/:planId/approve', controller.approvePlan, {
        beforeHandle: permissionGuard('care_plan:approve'),
        detail: {
          tags: TAGS,
          summary: 'Approve the current draft',
          description:
            'Lead only: needs `care_plan:approve` **and** the active lead seat on this profile. The draft becomes `approved`, the previous approved version becomes `superseded`, the plan becomes `active`, and an audit row names the approver. Answers **409 `NO_DRAFT_VERSION`** when there is nothing to approve, **409 `CARE_PLAN_CLINICIAN_ITEMS_PENDING`** while a `clinician_to_complete` placeholder remains, and **409 `CARE_PLAN_URGENT_CARE_LINE_REQUIRED`** unless the version holds an item with `item_key` `general_urgent_care_clinician_line` whose `instructions` the lead clinician has written (at least 10 characters, not flagged `clinician_to_complete`). That item is shown to the patient but never becomes a task.',
          ...bearer,
          ...planParams,
          responses: {
            200: okDoc('The plan with all versions', PLAN_SHAPE),
            409: errorDoc(
              'No draft to approve, a clinician placeholder is unfilled, the urgent-care line is missing or unwritten (CARE_PLAN_URGENT_CARE_LINE_REQUIRED), or the plan is archived',
              'NO_DRAFT_VERSION',
            ),
            ...commonErrors,
          },
        },
      })

      .post('/:planId/archive', controller.archivePlan, {
        beforeHandle: permissionGuard('care_plan:approve'),
        detail: {
          tags: TAGS,
          summary: 'Archive a care plan',
          description:
            'The lead or an admin. Versions are left untouched. The account holder stops seeing the plan; care team members still read it.',
          ...bearer,
          ...planParams,
          responses: {
            200: okDoc('The archived plan', PLAN_SHAPE),
            409: errorDoc('Already archived', 'CARE_PLAN_ARCHIVED'),
            ...commonErrors,
          },
        },
      })
  );
}

/** Service-to-service reads of care plans. Mounted beside the other `/internal` routes. */
export function createCarePlanInternalRoutes(controller: CarePlanController) {
  return new Elysia({ prefix: '/internal' })
    .use(verifyHmac(config.HMAC_SECRET))
    .get('/profiles/:profileId/care-plan/active', controller.getActivePlanForService, {
      detail: {
        tags: ['Internal'],
        summary: 'Read a profile’s active care plan',
        description:
          'Service-to-service only — HMAC-signed, never proxied by the gateway. Returns the approved, in-effect version of the profile’s active plan, for the narrative and for Week 11 adherence (`items[].item_key`). **404** when the profile is missing or deactivated, or has no active plan.',
        parameters: [
          {
            name: 'X-Service-Name',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 'ai-content-service' },
          },
          {
            name: 'X-Timestamp',
            in: 'header',
            required: true,
            schema: { type: 'string' },
          },
          { name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' } },
          internalProfileParam,
        ],
        responses: {
          200: okDoc(
            'The approved version in effect',
            {
              type: 'object',
              properties: {
                care_plan_id: { type: 'string', format: 'uuid' },
                profile_id: { type: 'string', format: 'uuid' },
                version: { type: 'integer' },
                title: { type: 'string' },
                summary: { type: 'string', nullable: true },
                items: { type: 'array', items: ITEM_SHAPE },
                notes_for_patient: { type: 'string', nullable: true },
                approved_by: { type: 'string', format: 'uuid', nullable: true },
                approved_at: { type: 'string', format: 'date-time', nullable: true },
              },
            },
            {
              care_plan_id: PLAN_ID_EXAMPLE,
              profile_id: PROFILE_ID_EXAMPLE,
              version: 2,
              title: 'Knee rehabilitation, phase 1',
              summary: null,
              items: CONTENT_EXAMPLE.items,
              notes_for_patient: null,
              approved_by: USER_ID_EXAMPLE,
              approved_at: '2026-10-07T10:00:00.000Z',
            },
          ),
          401: errorDoc('Missing, expired, or invalid HMAC signature', 'UNAUTHORIZED'),
          404: errorDoc('Profile or active care plan not found', 'NOT_FOUND'),
        },
      },
    })
    .get('/profiles/:profileId/care-plan/draft-state', controller.getDraftStateForService, {
      detail: {
        tags: ['Internal'],
        summary: 'Does the profile’s open care plan already have a draft?',
        description:
          'Service-to-service only — HMAC-signed, never proxied by the gateway. Lets ai-content refuse a second AI draft before it spends a model call. Advisory: `POST /internal/profiles/{profileId}/care-plan/draft` still decides under a lock. **404** when the profile is missing or deactivated.',
        parameters: [
          {
            name: 'X-Service-Name',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 'ai-content-service' },
          },
          { name: 'X-Timestamp', in: 'header', required: true, schema: { type: 'string' } },
          { name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' } },
          internalProfileParam,
        ],
        responses: {
          200: okDoc('Draft state', {
            type: 'object',
            properties: {
              care_plan_id: { type: 'string', format: 'uuid', nullable: true },
              has_draft: { type: 'boolean' },
              latest_version: { type: 'integer', nullable: true },
            },
          }),
          401: errorDoc('Missing, expired, or invalid HMAC signature', 'UNAUTHORIZED'),
          404: errorDoc('Profile not found or deactivated', 'NOT_FOUND'),
        },
      },
    })
    .post('/profiles/:profileId/care-plan/draft', controller.createAiDraft, {
      body: documented(carePlanDraftSchema, DRAFT_EXAMPLE),
      detail: {
        tags: ['Internal'],
        summary: 'Store an AI-drafted care plan version',
        description:
          'Service-to-service only — HMAC-signed, never proxied by the gateway. Called by ai-content after it has generated a draft for a clinician. Always creates a **draft**: plan + version 1 when the profile has no open plan, or version n+1 when the plan’s latest version is approved. It never approves, never edits an approved version and generates no tasks. **409 `CARE_PLAN_DRAFT_EXISTS`** when the plan’s latest version is already a draft.\n\n`requestedByAuthId` (the clinician’s JWT `sub`) must belong to an ACTIVE care team member of the profile whose role may draft (lead, doctor, physiotherapist); a booking-only provider, a pending or removed member and an unknown account answer **404**, a non-drafting role **403**. The version is marked AI-drafted in `generation` and an `care_plan_draft_generated` row is written to `care_team_audit`. The profile must be active.',
        parameters: [
          {
            name: 'X-Service-Name',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 'ai-content-service' },
          },
          { name: 'X-Timestamp', in: 'header', required: true, schema: { type: 'string' } },
          { name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' } },
          internalProfileParam,
        ],
        requestBody: bodyDoc(carePlanDraftSchema),
        responses: {
          201: okDoc('The draft version', {
            type: 'object',
            properties: {
              care_plan_id: { type: 'string', format: 'uuid' },
              plan_status: { type: 'string', enum: ['draft', 'active'] },
              version: VERSION_SHAPE,
            },
          }),
          400: errorDoc('Request body failed validation', 'VALIDATION_ERROR'),
          401: errorDoc('Missing, expired, or invalid HMAC signature', 'UNAUTHORIZED'),
          403: errorDoc('The member’s role may not draft', 'FORBIDDEN'),
          404: errorDoc(
            'Profile missing or deactivated, or the requester is not an active member',
            'NOT_FOUND',
          ),
          409: errorDoc('The plan already has a draft', 'CARE_PLAN_DRAFT_EXISTS'),
        },
      },
    });
}
