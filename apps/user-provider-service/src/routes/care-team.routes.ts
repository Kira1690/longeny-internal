import {
  auditLog,
  limit,
  permissionGuard,
  rateLimit,
  requireAuth,
  verifyHmac,
} from '@longeny/middleware';
import { careTeamChangeSchema } from '@longeny/validators';
import { Elysia } from 'elysia';
import { config } from '../config/index.js';
import type { CareTeamController } from '../controllers/care-team.controller.js';
import { writePhiAccessLog } from '../services/phi-audit.service.js';
import { addCareTeamMemberSchema, updateCareTeamMemberSchema } from '../validators/index.js';
import { type OpenApiFragment, bodyDoc, documented, errorDoc, okDoc } from './swagger-helpers.js';

const bearer = { security: [{ BearerAuth: [] }] };
const TAGS = ['Care Team'];

const ROLES = ['lead', 'doctor', 'physiotherapist', 'nutrition', 'coach', 'ancillary'];

// ── OpenAPI shapes ───────────────────────────────────────────────────────────

const MEMBER_ROW_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid', description: 'Membership id (the `:mid` in routes)' },
    profile_id: { type: 'string', format: 'uuid' },
    provider_user_id: { type: 'string', format: 'uuid' },
    role: { type: 'string', enum: ROLES },
    is_lead: { type: 'boolean' },
    status: { type: 'string', enum: ['pending_consent', 'active', 'removed'] },
    consent_id: { type: 'string', format: 'uuid', nullable: true },
    consent_basis: {
      type: 'string',
      enum: ['caregiver_consent', 'verified_consent'],
      description: 'What consent_id points at',
    },
    added_by: { type: 'string', format: 'uuid' },
    removed_by: { type: 'string', format: 'uuid', nullable: true },
    removed_at: { type: 'string', format: 'date-time', nullable: true },
    removed_reason: {
      type: 'string',
      nullable: true,
      enum: ['lead_removed', 'owner_removed', 'profile_deactivated', 'admin_removed'],
    },
    created_at: { type: 'string', format: 'date-time' },
    updated_at: { type: 'string', format: 'date-time' },
  },
};

const MEMBER_LIST_ITEM_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    profile_id: { type: 'string', format: 'uuid' },
    role: { type: 'string', enum: ROLES },
    is_lead: { type: 'boolean' },
    status: { type: 'string', enum: ['pending_consent', 'active'] },
    provider: {
      type: 'object',
      properties: {
        user_id: { type: 'string', format: 'uuid' },
        provider_id: { type: 'string', format: 'uuid', nullable: true },
        name: { type: 'string' },
      },
    },
    added_at: { type: 'string', format: 'date-time' },
    since: {
      type: 'string',
      format: 'date-time',
      nullable: true,
      description: 'When the account owner confirmed the member; null while pending',
    },
  },
};

const PATIENT_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    membership_id: { type: 'string', format: 'uuid' },
    profile_id: { type: 'string', format: 'uuid' },
    role: { type: 'string', enum: ROLES },
    is_lead: { type: 'boolean' },
    added_at: { type: 'string', format: 'date-time' },
    profile: {
      type: 'object',
      properties: {
        id: { type: 'string', format: 'uuid' },
        first_name: { type: 'string' },
        last_name: { type: 'string', nullable: true },
        relation: { type: 'string' },
        is_self: { type: 'boolean' },
        gender: { type: 'string', nullable: true },
      },
    },
    rro_state: {
      type: 'object',
      nullable: true,
      properties: {
        current_state: { type: 'string', enum: ['intake', 'reverse', 'restore', 'optimise'] },
        goal: { type: 'string', nullable: true },
        entered_at: { type: 'string', format: 'date-time' },
      },
    },
    stage: {
      type: 'string',
      nullable: true,
      enum: ['intake', 'reverse', 'restore', 'optimise'],
      description: 'The confirmed stage (same as rro_state.current_state); null with no RRO state',
    },
    review_required: {
      type: 'boolean',
      description:
        'An open red flag (or another review reason) needs a clinician before the stage can move',
    },
    red_flags: {
      type: 'object',
      properties: {
        open_count: { type: 'integer' },
        acute: {
          type: 'boolean',
          description: 'An open `acute` flag, or a confirmed domain whose status is acute',
        },
      },
    },
    reassessments: {
      type: 'object',
      properties: { pending_count: { type: 'integer' } },
    },
    check_in: {
      type: 'object',
      properties: {
        last_check_in_date: { type: 'string', format: 'date', nullable: true },
        overdue: {
          type: 'boolean',
          description:
            'Has an active care plan task and no check-in for CHECKIN_REMINDER_AFTER_DAYS (the reminder threshold)',
        },
      },
    },
    plan: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['none', 'draft', 'approved'] },
        current_version: { type: 'integer', nullable: true },
        has_draft: { type: 'boolean', description: 'The latest version is an unapproved draft' },
        pending_clinician_items: {
          type: 'integer',
          description:
            'Placeholders in the draft the lead still has to write (`clinician_to_complete`)',
        },
      },
    },
    last_classification_at: {
      type: 'string',
      format: 'date-time',
      nullable: true,
      description:
        'Latest domain classification; null if none, or ai-content was unreachable (see meta)',
    },
    last_activity_at: {
      type: 'string',
      format: 'date-time',
      description:
        'Latest of the seat start, the RRO state update, the last check-in and the last clinician note',
    },
  },
};

const PROFILE_ID = '66de1c77-160a-4ca4-b674-53275dc0b66e';
const MEMBER_ID = '0b7f3c52-5d0e-4a27-9a67-2d9a1f7b6c10';
const PROVIDER_USER_ID = '7a1d2e44-0c3b-4f58-8e6d-3b9c5a4d7e21';

const MEMBER_EXAMPLE = {
  id: MEMBER_ID,
  profile_id: PROFILE_ID,
  provider_user_id: PROVIDER_USER_ID,
  role: 'lead',
  is_lead: true,
  status: 'pending_consent',
  consent_id: null,
  added_by: '11111111-1111-1111-1111-111111111111',
  removed_by: null,
  removed_at: null,
  removed_reason: null,
  created_at: '2026-10-07T09:00:00.000Z',
  updated_at: '2026-10-07T09:00:00.000Z',
};

const profileIdParam: OpenApiFragment = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
  description: 'Profile id — the patient the team looks after',
};
const memberIdParam: OpenApiFragment = {
  name: 'mid',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
  description: 'Care team membership id (`id` from the list response)',
};
const profileParams: OpenApiFragment = { parameters: [profileIdParam] };
const memberParams: OpenApiFragment = { parameters: [profileIdParam, memberIdParam] };

const commonErrors: OpenApiFragment = {
  401: errorDoc('Missing or invalid token', 'UNAUTHORIZED'),
  403: errorDoc(
    'The token lacks the permission, or the caller can see the profile but is not allowed to do this (not the lead, not an admin, not the owner)',
    'FORBIDDEN',
  ),
  404: errorDoc(
    'Profile or member not found, deactivated, or the caller has no standing on it — deliberately indistinguishable',
    'NOT_FOUND',
  ),
};

export function createCareTeamRoutes(controller: CareTeamController) {
  const profileScoped = new Elysia({ prefix: '/profiles' })
    // Health data: a revoked token must not be honoured because Redis is down.
    .use(requireAuth({ onRevocationCheckFailure: 'closed' }))
    // Every request — including refusals — lands in phi_access_log.
    .use(
      auditLog({
        action: 'care_team.access',
        resourceType: 'care_team',
        purpose: 'care_delivery',
        sink: writePhiAccessLog,
      }),
    )
    .use(rateLimit(limit('care-team')))
    .use(rateLimit(limit('care-team.write')))

    .get('/:id/care-team', controller.list, {
      beforeHandle: permissionGuard('care_team:read'),
      detail: {
        tags: TAGS,
        summary: 'List the care team of a profile',
        description:
          'Visible to the account that owns the profile, any **active** member, and admins. The owner, an admin and the lead also see members still `pending_consent`; other members see only active ones. A member who has not been confirmed by the owner has no access to the profile and gets 404.',
        ...bearer,
        ...profileParams,
        responses: {
          200: okDoc(
            'Team members, oldest first',
            { type: 'array', items: MEMBER_LIST_ITEM_SHAPE },
            [
              {
                id: MEMBER_ID,
                profile_id: PROFILE_ID,
                role: 'lead',
                is_lead: true,
                status: 'active',
                provider: {
                  user_id: PROVIDER_USER_ID,
                  provider_id: '9d3e1f60-2b7a-4c85-a1d4-5e6f7a8b9c0d',
                  name: 'Dr. Asha Rao',
                },
                added_at: '2026-10-07T09:00:00.000Z',
                since: '2026-10-07T09:05:00.000Z',
              },
            ],
          ),
          ...commonErrors,
        },
      },
    })

    .post('/:id/care-team', controller.add, {
      beforeHandle: permissionGuard('care_team:manage'),
      body: documented(addCareTeamMemberSchema, {
        providerId: '9d3e1f60-2b7a-4c85-a1d4-5e6f7a8b9c0d',
        role: 'lead',
      }),
      detail: {
        tags: TAGS,
        summary: 'Propose a care team member',
        description:
          'Allowed for the **active lead** of this profile and for admins; holding `care_team:manage` alone is not enough. The new member lands as `pending_consent` and has **no access** until the account owner confirms them (`POST …/{mid}/consent`).\n\n`providerId` is the provider’s marketplace id (`providers.id`). The first member an admin adds must have `role: "lead"`. A profile has one lead: adding a second returns `409 LEAD_EXISTS`; use `transfer_lead` to change it.',
        ...bearer,
        ...profileParams,
        requestBody: bodyDoc(addCareTeamMemberSchema),
        responses: {
          201: okDoc('Member proposed', MEMBER_ROW_SHAPE, MEMBER_EXAMPLE),
          400: errorDoc('Body failed validation', 'VALIDATION_ERROR'),
          409: errorDoc(
            'Provider already on the team (ALREADY_ON_TEAM) or a lead exists (LEAD_EXISTS)',
            'ALREADY_ON_TEAM',
          ),
          422: errorDoc('An admin’s first member was not the lead', 'LEAD_REQUIRED'),
          ...commonErrors,
        },
      },
    })

    .post('/:id/care-team/change', controller.change, {
      beforeHandle: permissionGuard('care_team:manage'),
      body: documented(careTeamChangeSchema, {
        reason: 'Dr. Rao is going on leave; Dr. Iyer takes over and a physiotherapist joins.',
        changes: [
          {
            op: 'add',
            providerId: '9d3e1f60-2b7a-4c85-a1d4-5e6f7a8b9c0d',
            role: 'physiotherapist',
          },
          { op: 'transfer_lead', memberId: MEMBER_ID, previous_lead_role: 'doctor' },
        ],
      }),
      detail: {
        tags: TAGS,
        summary: 'Change the team in one auditable request',
        description:
          'Framework section 12 step 6 (care team assignment). The **active lead** or an admin (with `care_team:manage`) sends a required `reason` and an ordered list of 1-10 `changes`: `add` (`providerId`, `role`), `remove` (`memberId`), `change_role` (`memberId`, `role`) and `transfer_lead` (`memberId`, optional `previous_lead_role`). **All apply or none does**, in one transaction; each uses the same rules as the single-step routes below.\n\nThe consent flow is untouched: an added member is `pending_consent` and has no access until the account owner confirms; a new lead must already be a confirmed (`active`) member. A team that had an active lead has **exactly one** after the request, or the whole request is refused `409 LAST_LEAD`. An open red flag does not block a team change. Every row written to `care_team_audit` carries the `change_id`, the reason and the seat before and after, and a `team_change` summary row lists the operations.\n\nThe account holder and non-lead members get 403; a stranger 404.',
        ...bearer,
        ...profileParams,
        requestBody: bodyDoc(careTeamChangeSchema),
        responses: {
          200: okDoc(
            'What was applied, and the team afterwards',
            { type: 'object' },
            {
              change_id: '3a5c7e90-1b2d-4f68-9a0c-d1e2f3a4b5c6',
              reason: 'Dr. Rao is going on leave',
              applied: [],
              team: [],
            },
          ),
          400: errorDoc(
            'Body failed validation (reason missing, no changes, unknown op)',
            'VALIDATION_ERROR',
          ),
          409: errorDoc(
            'ALREADY_ON_TEAM, LEAD_EXISTS, MEMBER_NOT_ACTIVE, ALREADY_LEAD, LEAD_ROLE_FIXED, LEAD_HAS_TEAM or LAST_LEAD',
            'LAST_LEAD',
          ),
          422: errorDoc('LEAD_REQUIRED or USE_TRANSFER_LEAD', 'USE_TRANSFER_LEAD'),
          ...commonErrors,
        },
      },
    })

    .post('/:id/care-team/:mid/consent', controller.consent, {
      beforeHandle: permissionGuard('consent:grant'),
      detail: {
        tags: TAGS,
        summary: 'Confirm a proposed member (account owner)',
        description:
          'Only the account that owns the profile. Moves the member to `active`, stores the basis in `consent_id` and `consent_basis`. Where the patient’s consent is already `verified` (their own word by email, or a guardian attestation) the seat rests on that verification (`consent_basis: verified_consent`, `consent_id` = the verification id) and no new row is written; otherwise the owner’s own word is recorded as a `care_coordination` caregiver consent (`consent_basis: caregiver_consent`). Seats confirmed before this change are not re-pointed.',
        ...bearer,
        ...memberParams,
        responses: {
          200: okDoc('Member active', MEMBER_ROW_SHAPE, {
            ...MEMBER_EXAMPLE,
            status: 'active',
            consent_id: 'c1a2b3d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
          }),
          409: errorDoc('Already confirmed (ALREADY_ACTIVE)', 'ALREADY_ACTIVE'),
          ...commonErrors,
        },
      },
    })

    .patch('/:id/care-team/:mid', controller.update, {
      beforeHandle: permissionGuard('care_team:manage'),
      body: documented(updateCareTeamMemberSchema, { transfer_lead: true }),
      detail: {
        tags: TAGS,
        summary: 'Change a role, or transfer the lead',
        description:
          'Lead or admin. Send **either** `{ "role": "nutrition" }` **or** `{ "transfer_lead": true }`.\n\n`transfer_lead` makes this member the lead and demotes the current lead in one transaction, so there is always exactly one lead. The new lead must be `active`. The outgoing lead becomes `doctor` unless `previous_lead_role` says otherwise. The lead’s own role cannot be changed, and `role: "lead"` is refused — use `transfer_lead`.',
        ...bearer,
        ...memberParams,
        requestBody: bodyDoc(updateCareTeamMemberSchema),
        responses: {
          200: okDoc('The updated membership', MEMBER_ROW_SHAPE, {
            ...MEMBER_EXAMPLE,
            status: 'active',
          }),
          400: errorDoc('Body failed validation', 'VALIDATION_ERROR'),
          409: errorDoc('MEMBER_NOT_ACTIVE, ALREADY_LEAD or LEAD_ROLE_FIXED', 'MEMBER_NOT_ACTIVE'),
          422: errorDoc('A role change to lead (USE_TRANSFER_LEAD)', 'USE_TRANSFER_LEAD'),
          ...commonErrors,
        },
      },
    })

    .delete('/:id/care-team/:mid', controller.remove, {
      // No permissionGuard: the account owner removes anyone with no permission
      // at all. The service requires care_team:manage for everyone else.
      detail: {
        tags: TAGS,
        summary: 'Remove a care team member',
        description:
          'The **account owner** may always remove a member and needs no permission. Admins and the lead may too, with `care_team:manage`. The reason is recorded from who acted: `owner_removed`, `admin_removed` or `lead_removed`.\n\nRemoving the lead while other active members remain returns `409 LEAD_HAS_TEAM` — transfer the lead role first, or remove the others.',
        ...bearer,
        ...memberParams,
        responses: {
          200: okDoc('Member removed', MEMBER_ROW_SHAPE, {
            ...MEMBER_EXAMPLE,
            status: 'removed',
            removed_reason: 'owner_removed',
            removed_at: '2026-10-08T10:00:00.000Z',
          }),
          409: errorDoc('Lead still has a team (LEAD_HAS_TEAM)', 'LEAD_HAS_TEAM'),
          ...commonErrors,
        },
      },
    });

  const myPatients = new Elysia({ prefix: '/care-team' })
    .use(requireAuth({ onRevocationCheckFailure: 'closed' }))
    .use(
      auditLog({
        action: 'care_team.my_patients',
        resourceType: 'care_team',
        purpose: 'care_delivery',
        sink: writePhiAccessLog,
      }),
    )
    .use(rateLimit(limit('care-team-mine')))
    .get('/my-patients', controller.myPatients, {
      beforeHandle: permissionGuard('care_team:read'),
      detail: {
        tags: TAGS,
        summary: 'My patients: the provider queue',
        description:
          'The clinician worklist (V-W12-1). For a **provider**: every profile where the caller has an **active** seat on an **active** profile, and nothing else (pending-consent and removed seats, and deactivated profiles, are not listed; there is no ambient access). Each row carries the stage, `review_required`, open red flags and whether one is acute, pending reassessments, the last check-in and whether it is overdue, the care plan status and the clinician placeholders still to write, the last classification and the last activity. An account holder, and an admin, get **403**; a provider with no seats gets an empty list.\n\nFilters (all optional, combinable): `stage` (intake, reverse, restore, optimise), `flag` (`open`, `acute`, `none`), `review_required` (true/false), `lead_only=true`, `q` (name substring), `limit` (1-200, default 100) and `offset`. Order: acute first, then review required, then the longest-waiting patient (oldest last activity), then profile id. `meta.total` counts after filters. Every call is written to the PHI access log.',
        parameters: [
          {
            name: 'stage',
            in: 'query',
            schema: { type: 'string', enum: ['intake', 'reverse', 'restore', 'optimise'] },
          },
          {
            name: 'flag',
            in: 'query',
            schema: { type: 'string', enum: ['open', 'acute', 'none'] },
          },
          {
            name: 'review_required',
            in: 'query',
            schema: { type: 'string', enum: ['true', 'false'] },
          },
          { name: 'lead_only', in: 'query', schema: { type: 'string', enum: ['true', 'false'] } },
          { name: 'q', in: 'query', schema: { type: 'string', minLength: 1, maxLength: 100 } },
          {
            name: 'limit',
            in: 'query',
            schema: { type: 'integer', minimum: 1, maximum: 200, default: 100 },
          },
          { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } },
        ],
        ...bearer,
        responses: {
          200: {
            description: 'The page of patients and the total',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', example: true },
                    data: { type: 'array', items: PATIENT_SHAPE },
                    meta: {
                      type: 'object',
                      properties: {
                        total: {
                          type: 'integer',
                          description: 'After filters, before limit/offset',
                        },
                        limit: { type: 'integer' },
                        offset: { type: 'integer' },
                        classification_dates: {
                          type: 'string',
                          enum: ['ok', 'unavailable'],
                          description:
                            '`unavailable` when ai-content could not be asked; last_classification_at is then null on every row',
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          400: errorDoc(
            'A query parameter failed validation (unknown parameter included)',
            'VALIDATION_ERROR',
          ),
          401: errorDoc('Missing or invalid token', 'UNAUTHORIZED'),
          403: errorDoc(
            'Token lacks care_team:read, or the caller does not hold the provider role',
            'FORBIDDEN',
          ),
        },
      },
    });

  return new Elysia().use(profileScoped).use(myPatients);
}

/** Service-to-service access resolution. Mounted beside the other `/internal` routes. */
export function createCareTeamInternalRoutes(controller: CareTeamController) {
  return new Elysia({ prefix: '/internal' })
    .use(verifyHmac(config.HMAC_SECRET))
    .get('/profiles/:profileId/provider-access', controller.providerAccess, {
      detail: {
        tags: ['Internal'],
        summary: 'May this provider see this profile’s clinical record?',
        description:
          'Service-to-service only — HMAC-signed, never proxied by the gateway. The one place the question is answered. The profile must be active (re-checked on every call). An **active** care team membership grants access with its role; otherwise an engagement booking (asked of booking-service) grants access with basis `booking`; otherwise `hasAccess` is false. A pending or removed membership counts for nothing. If booking cannot be reached the membership still stands, and with no membership the answer is `hasAccess: false` — a refusal, never a 500.\n\n`providerId` is the provider’s auth id (the JWT `sub`), which is what the calling service holds. A missing or deactivated profile is **404**; callers must treat anything other than a 200 with `hasAccess: true` as a refusal.',
        parameters: [
          {
            name: 'X-Service-Name',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 'ai-content-service' },
          },
          { name: 'X-Timestamp', in: 'header', required: true, schema: { type: 'string' } },
          { name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' } },
          {
            name: 'profileId',
            in: 'path',
            required: true,
            schema: { type: 'string', format: 'uuid' },
          },
          {
            name: 'providerId',
            in: 'query',
            required: true,
            schema: { type: 'string', format: 'uuid' },
            description: 'The provider’s auth id (JWT `sub`)',
          },
        ],
        responses: {
          200: okDoc(
            'The decision and its basis',
            {
              type: 'object',
              properties: {
                hasAccess: { type: 'boolean' },
                basis: { type: 'string', nullable: true, enum: ['membership', 'booking'] },
                role: {
                  type: 'string',
                  nullable: true,
                  enum: ROLES,
                  description: 'Membership role; null for booking-derived access or no access',
                },
              },
            },
            { hasAccess: true, basis: 'membership', role: 'nutrition' },
          ),
          400: errorDoc('providerId is not a UUID', 'BAD_REQUEST'),
          401: errorDoc('Missing, expired, or invalid HMAC signature', 'UNAUTHORIZED'),
          404: errorDoc('Profile not found or deactivated', 'NOT_FOUND'),
        },
      },
    });
}
