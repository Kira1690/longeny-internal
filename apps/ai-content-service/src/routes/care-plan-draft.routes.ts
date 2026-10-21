import { auditLog, limit, permissionGuard, rateLimit, requireAuth } from '@longeny/middleware';
import { Elysia, t } from 'elysia';
import type { CarePlanDraftController } from '../controllers/care-plan-draft.controller.js';
import { writePhiAccessLog } from '../services/phi-audit.service.js';
import { type OpenApiFragment, errorDoc, okDoc } from './swagger-helpers.js';

const bearer = { security: [{ BearerAuth: [] }] };
const TAGS = ['care-plans'];

const ITEM_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    item_key: { type: 'string', example: 'metabolic_limit_refined_sugar' },
    label: { type: 'string', example: 'Limit refined sugar' },
    category: {
      type: 'string',
      enum: ['nutrition', 'training', 'lifestyle', 'monitoring', 'prescription', 'safety'],
      description:
        '`prescription` and `safety` each appear once, as the two clinician placeholders (the prescription line and the urgent-care line).',
    },
    frequency: { type: 'string', enum: ['daily', 'weekly', 'custom'] },
    target_count: { type: 'integer', minimum: 1 },
    instructions: { type: 'string' },
    clinician_to_complete: {
      type: 'boolean',
      description:
        'True only on the two clinician placeholders (prescription line, urgent-care line): it blocks approval until the lead completes it. The urgent-care line must be completed, not removed (user-provider patch pending, see G232).',
    },
  },
};

const RESPONSE_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    care_plan_id: { type: 'string', format: 'uuid' },
    plan_status: { type: 'string', enum: ['draft', 'active'] },
    version: {
      type: 'object',
      description: 'The stored draft version, as the care team reads it from the care plan routes.',
      properties: {
        id: { type: 'string', format: 'uuid' },
        version: { type: 'integer' },
        status: { type: 'string', enum: ['draft'] },
        title: { type: 'string' },
        summary: { type: 'string', nullable: true },
        items: { type: 'array', items: ITEM_SHAPE },
        created_by: { type: 'string', format: 'uuid' },
        generation: {
          type: 'object',
          description:
            'Provenance: provider, model, promptVersion, sourceIds (classification id first, then report section ids), generatedAt, fallbackFrom, fallbackReason.',
          additionalProperties: true,
        },
        created_at: { type: 'string', format: 'date-time' },
      },
    },
    provider: {
      type: 'string',
      enum: ['rules', 'bedrock'],
      description: 'Who wrote the items (`rules` after a fallback).',
    },
    modelId: { type: 'string', nullable: true },
    promptVersion: { type: 'string', example: 'care-plan-rules-1' },
    sourceSectionIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
    domainClassificationId: { type: 'string', format: 'uuid' },
    fallbackFrom: {
      type: 'string',
      enum: ['bedrock'],
      description:
        'Present only when the configured model could not deliver a valid draft and the rules drafter answered.',
    },
    fallbackReason: {
      type: 'string',
      description:
        'Present with `fallbackFrom`: a reason code and short detail, never patient text.',
    },
    logId: {
      type: 'string',
      format: 'uuid',
      description: 'The care_plan_drafts_log row for this generation.',
    },
  },
};

/**
 * Care plan draft generation. Clinician-only: a provider with an ACTIVE care team membership
 * on the profile. The account holder and admins are refused 403 (no `care_plan:write` /
 * not a clinician); a provider without a membership, another account's profile, an unknown
 * profile and a deactivated one all answer 404.
 */
export function createCarePlanDraftRoutes(controller: CarePlanDraftController) {
  return new Elysia({ prefix: '/profiles' })
    .use(requireAuth({ onRevocationCheckFailure: 'closed' }))
    .use(
      auditLog({
        action: 'care_plan.draft_generate',
        resourceType: 'care_plan_draft',
        purpose: 'care_delivery',
        sink: writePhiAccessLog,
      }),
    )
    .use(rateLimit(limit('care_plan.draft')))
    .post('/:profileId/care-plan/draft', controller.generate, {
      beforeHandle: permissionGuard('care_plan:write'),
      params: t.Object({ profileId: t.String({ format: 'uuid' }) }),
      detail: {
        tags: TAGS,
        summary: 'Generate a draft care plan version',
        description:
          'Drafts a care plan from the latest domain classification, the report sections (suggestion, next step and flag) of confirmed readings, the confirmed RRO stage and the intake, with the configured provider (`RRO_AI_PROVIDER`): the deterministic template drafter (`rules`) or the model (`bedrock`, falling back to `rules` when it cannot deliver a valid draft: see `fallbackFrom`). Items use categories nutrition, training, lifestyle and monitoring; the AI never writes a prescription, so the draft carries a placeholder item (category `prescription`, `clinician_to_complete: true`) for the lead clinician. The same holds for the patient-facing "when to seek urgent care" line (key `general_urgent_care_clinician_line`, category `safety`): only the lead clinician writes it, no model text is accepted for it, and urgent or emergency wording from the model rejects its answer. Medication names, doses and diagnosis wording are rejected.\n\nThe result is a **draft** in user-provider: it is never approved, creates no tasks and is invisible to the account holder. The lead edits it with `PUT /profiles/{id}/care-plans/{planId}` and approves it with `POST …/approve`; approval is refused (`CARE_PLAN_CLINICIAN_ITEMS_PENDING`) while either placeholder remains.\n\nRefused with **422 `INSUFFICIENT_DATA`** when there is no domain classification, the latest one was a refusal, or no domain scored: nothing is invented. **409 `CARE_PLAN_DRAFT_EXISTS`** when the plan already has a draft.',
        ...bearer,
        responses: {
          201: okDoc('Draft stored', RESPONSE_SHAPE),
          400: errorDoc('The profile id is not a UUID', 'VALIDATION_ERROR'),
          401: errorDoc('Missing or invalid token', 'UNAUTHORIZED'),
          403: errorDoc(
            'Not a care team clinician, or the role cannot draft, or the token lacks care_plan:write',
            'FORBIDDEN',
          ),
          404: errorDoc(
            'No such profile, deactivated, or the caller has no active care team membership on it (indistinguishable)',
            'NOT_FOUND',
          ),
          409: errorDoc('The plan already has a draft', 'CARE_PLAN_DRAFT_EXISTS'),
          422: errorDoc('No evidence to draft from', 'INSUFFICIENT_DATA'),
          429: errorDoc('Too many requests from this account', 'RATE_LIMITED'),
          503: errorDoc('user-provider could not be reached', 'SERVICE_UNAVAILABLE'),
        },
      },
    });
}
