import {
  auditLog,
  limit,
  permissionGuard,
  rateLimit,
  requestCtx,
  requireAuth,
} from '@longeny/middleware';
import { RED_FLAG_KEYS } from '@longeny/types';
import { redFlagClearSchema, redFlagRaiseSchema } from '@longeny/validators';
import { Elysia } from 'elysia';
import type { RedFlagController } from '../controllers/red-flag.controller.js';
import { writePhiAccessLog } from '../services/phi-audit.service.js';
import { type OpenApiFragment, bodyDoc, documented, errorDoc, okDoc } from './swagger-helpers.js';

const bearer = { security: [{ BearerAuth: [] }] };
const TAGS = ['Red Flags'];
const PROFILE_ID = '66de1c77-160a-4ca4-b674-53275dc0b66e';
const FLAG_ID = '0b6f6a4e-35a2-4f55-8b38-2a9c5f6d7e10';
const AUTH_ID = '8a3a0d0e-5d2b-4c44-8d7e-0f4a7c4b1d22';

const profileParam: OpenApiFragment = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
  description: 'The patient profile',
};
const flagParam: OpenApiFragment = {
  name: 'flagId',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
  description: 'The red flag',
};

const FLAG_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    profile_id: { type: 'string', format: 'uuid' },
    flag_key: {
      type: 'string',
      enum: [...RED_FLAG_KEYS],
      description:
        'One of the nine framework section 8 terms, `other` (clinician, with a note) or `acute` (the classifier scored a domain 4)',
    },
    source: { type: 'string', enum: ['classifier', 'clinician'] },
    raised_by_auth_id: {
      type: 'string',
      format: 'uuid',
      nullable: true,
      description: 'The clinician’s account id; null for a classifier flag',
    },
    raised_at: { type: 'string', format: 'date-time' },
    note: { type: 'string', nullable: true },
    classification_id: {
      type: 'string',
      format: 'uuid',
      nullable: true,
      description: 'The classification that raised it; null for a clinician flag',
    },
    status: { type: 'string', enum: ['open', 'cleared'] },
    cleared_by_auth_id: { type: 'string', format: 'uuid', nullable: true },
    cleared_at: { type: 'string', format: 'date-time', nullable: true },
    clear_note: { type: 'string', nullable: true },
  },
};
const FLAG_EXAMPLE = {
  id: FLAG_ID,
  profile_id: PROFILE_ID,
  flag_key: 'severe_hypertension',
  source: 'clinician',
  raised_by_auth_id: AUTH_ID,
  raised_at: '2026-11-03T09:14:22.000Z',
  note: 'BP 190/120 at the clinic visit, repeated after rest.',
  classification_id: null,
  status: 'open',
  cleared_by_auth_id: null,
  cleared_at: null,
  clear_note: null,
};

const common = (extra: OpenApiFragment = {}): OpenApiFragment => ({
  401: errorDoc('Missing, invalid or revoked token', 'UNAUTHORIZED'),
  403: errorDoc(
    'Token lacks the permission, or the caller’s relationship does not allow it',
    'FORBIDDEN',
  ),
  404: errorDoc(
    'Profile not found, deactivated, or the caller has no relationship to it — deliberately indistinguishable',
    'NOT_FOUND',
  ),
  429: errorDoc('Rate limit exceeded (120 requests per minute per account)', 'RATE_LIMITED'),
  ...extra,
});

/**
 * Red flags (framework section 8, V-W12-5). JWT, a PHI audit row for every request including each
 * refusal, a per-account rate limit. The audit row is told which profile it concerns explicitly:
 * Elysia needs one parameter name per path position and the profile routes call it `id`.
 */
export function createRedFlagRoutes(controller: RedFlagController) {
  return new Elysia({ prefix: '/profiles/:id/red-flags' })
    .onBeforeHandle(({ request, params }) => {
      requestCtx(request).auditProfileId = (params as { id: string }).id;
    })
    .use(requireAuth({ onRevocationCheckFailure: 'closed' }))
    .use(
      auditLog({
        action: 'red_flag.access',
        resourceType: 'red_flag',
        resourceParam: 'flagId',
        purpose: 'care_delivery',
        sink: writePhiAccessLog,
      }),
    )
    .use(rateLimit(limit('red-flags')))
    .use(rateLimit(limit('red-flags.write')))

    .post('', controller.raise, {
      beforeHandle: permissionGuard('red_flag:raise'),
      body: documented(redFlagRaiseSchema, {
        flag: 'severe_hypertension',
        note: FLAG_EXAMPLE.note,
      }),
      detail: {
        tags: TAGS,
        summary: 'Raise a red flag on a patient',
        description: [
          'Any **active care team member** of the profile may raise a red flag (framework section 8): one of the nine section 8 terms (`very_abnormal_glucose`, `severe_hypertension`, `acute_neurological_symptoms`, `unexplained_weight_loss`, `gi_bleeding`, `major_deterioration`, `severe_depression_or_suicidality`, `suspected_serious_disease`, `significant_medication_complication`) or `other`, always with a `note`. The account holder and admins get **403**; a caller with no relationship to the profile gets **404**.',
          '',
          'Effects, in one transaction: the flag is stored `open`; the profile is marked `review_required` (see `GET /profiles/{id}/rro-state`); Reverse becomes the pending suggestion where the taxonomy can reach it (the stage itself moves only when the lead confirms); a `red_flag_raised` row is written to the care team audit. Afterwards the lead is emailed (not when the lead raised it).',
          '',
          '**While any flag is open** `POST /profiles/{id}/care-plans/{planId}/approve`, `POST /profiles/{id}/rro-state/confirm` and every RRO stage transition answer **409 `CLINICAL_REVIEW_REQUIRED`** with the open flags in `error.details.openFlags`. Reading, notes, tasks, check-ins and care plan drafts stay open. The lead clears a flag with `POST /profiles/{id}/red-flags/{flagId}/clear`.',
        ].join('\n'),
        ...bearer,
        parameters: [profileParam],
        requestBody: bodyDoc(redFlagRaiseSchema),
        responses: {
          201: okDoc('The stored flag', FLAG_SHAPE, FLAG_EXAMPLE),
          400: errorDoc(
            'Body failed validation (unknown flag, missing or empty note) or the profile id is not a UUID',
            'VALIDATION_ERROR',
          ),
          ...common(),
        },
      },
    })

    .get('', controller.list, {
      beforeHandle: permissionGuard('red_flag:read'),
      detail: {
        tags: TAGS,
        summary: 'List the red flags of a patient',
        description:
          'Open and cleared flags, newest first (at most 200), with whether the profile is currently in clinical review. **Active care team members and admins** only: the account holder gets **403** (`GET /profiles/{id}/rro-state` tells them `review_required` and how many flags are open, not what they say); a stranger gets **404**. `status` is `open`, `cleared` or `all` (default). Every call is written to the access log.',
        ...bearer,
        parameters: [
          profileParam,
          {
            name: 'status',
            in: 'query',
            schema: { type: 'string', enum: ['open', 'cleared', 'all'], default: 'all' },
          },
        ],
        responses: {
          200: okDoc(
            'Flags and the review state',
            {
              type: 'object',
              properties: {
                review_required: { type: 'boolean' },
                review_reason: { type: 'string', nullable: true },
                open_count: { type: 'integer', description: 'Open flags, whatever the filter' },
                flags: { type: 'array', items: FLAG_SHAPE },
              },
            },
            {
              review_required: true,
              review_reason: 'Open red flag (1): severe_hypertension',
              open_count: 1,
              flags: [FLAG_EXAMPLE],
            },
          ),
          400: errorDoc('status is not open, cleared or all', 'VALIDATION_ERROR'),
          ...common(),
        },
      },
    })

    .post('/:flagId/clear', controller.clear, {
      beforeHandle: permissionGuard('red_flag:clear'),
      body: documented(redFlagClearSchema, {
        note: 'Seen in clinic; BP 128/80 on a repeat reading, medication adjusted.',
      }),
      detail: {
        tags: TAGS,
        summary: 'Clear a red flag (lead only)',
        description: [
          'Only the **active lead** of the profile’s care team clears a flag, and says why in `note`. Other members, the account holder and admins get **403**; a stranger gets **404**; a flag of another profile is **404**. A flag that is already cleared answers **409 `RED_FLAG_ALREADY_CLEARED`**.',
          '',
          'The flag becomes `cleared` (who, when and why recorded, never edited again) and a `red_flag_cleared` row is written to the care team audit. When the last open flag is cleared `review_required` goes back to false and plan approval and RRO stage changes work again. A pending Reverse suggestion is left for the lead to confirm or answer.',
        ].join('\n'),
        ...bearer,
        parameters: [profileParam, flagParam],
        requestBody: bodyDoc(redFlagClearSchema),
        responses: {
          200: okDoc('The cleared flag', FLAG_SHAPE, {
            ...FLAG_EXAMPLE,
            status: 'cleared',
            cleared_by_auth_id: AUTH_ID,
            cleared_at: '2026-11-04T08:30:00.000Z',
            clear_note: 'Seen in clinic; BP 128/80 on a repeat reading, medication adjusted.',
          }),
          400: errorDoc('Missing or empty note, or an id is not a UUID', 'VALIDATION_ERROR'),
          409: errorDoc('The flag is already cleared', 'RED_FLAG_ALREADY_CLEARED'),
          ...common(),
        },
      },
    });
}
