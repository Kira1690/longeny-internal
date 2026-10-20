import { auditLog, permissionGuard, rateLimit, requireAuth } from '@longeny/middleware';
import { CASE_LIMITS, CASE_SECTIONS } from '@longeny/types';
import { Elysia } from 'elysia';
import type { CaseDetailController } from '../controllers/case-detail.controller.js';
import { writePhiAccessLog } from '../services/phi-audit.service.js';
import { type OpenApiFragment, errorDoc } from './swagger-helpers.js';

const bearer = { security: [{ BearerAuth: [] }] };
const TAGS = ['Case Detail'];

const profileParam: OpenApiFragment = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
  description: 'The patient profile',
};

const limitParam = (
  name: string,
  c: { default: number; max: number },
  what: string,
): OpenApiFragment => ({
  name,
  in: 'query',
  required: false,
  schema: { type: 'integer', minimum: 1, maximum: c.max, default: c.default },
  description: what,
});

const CASE_SHAPE: OpenApiFragment = {
  type: 'object',
  description:
    'One property per section (see `sections_status`), plus `profile` and `caller`. A section that could not be read is `null` and `unavailable` in `sections_status`; a section that was read and is empty is an empty list / null content and `ok`.',
  properties: {
    profile: { type: 'object' },
    caller: {
      type: 'object',
      properties: {
        membership_id: { type: 'string', format: 'uuid' },
        role: { type: 'string' },
        is_lead: { type: 'boolean' },
      },
    },
    ...Object.fromEntries(CASE_SECTIONS.map((s) => [s, { type: 'object', nullable: true }])),
    sections_status: {
      type: 'object',
      description: 'Per section: `ok` or `unavailable`',
      properties: Object.fromEntries(
        CASE_SECTIONS.map((s) => [s, { type: 'string', enum: ['ok', 'unavailable'] }]),
      ),
    },
    unavailable_reasons: {
      type: 'object',
      description:
        'A short code per unavailable section (for example AI_CONTENT_UNAVAILABLE, TIMEOUT, UPSTREAM_503)',
      additionalProperties: { type: 'string' },
    },
  },
};

/**
 * The clinician case detail (V-W12-2). JWT with the revocation check closed, a PHI audit row for
 * every request including each refusal, a per-account rate limit. The service adds a second row
 * naming the sections a successful read returned.
 */
export function createCaseDetailRoutes(controller: CaseDetailController) {
  return new Elysia({ prefix: '/profiles' })
    .use(requireAuth({ onRevocationCheckFailure: 'closed' }))
    .use(
      auditLog({
        action: 'case.access',
        resourceType: 'case',
        purpose: 'care_delivery',
        sink: writePhiAccessLog,
      }),
    )
    .use(rateLimit({ windowMs: 60_000, max: 60, keyPrefix: 'case-detail', by: 'account' }))
    .get('/:id/case', controller.get, {
      beforeHandle: permissionGuard('case:read'),
      detail: {
        tags: TAGS,
        summary: 'Case detail: everything a clinician needs on one patient',
        description: [
          'The clinician workspace read (V-W12-2). One aggregated answer for an **active member of the patient’s care team**: profile and consent, RRO stage and history, intake, readings with tiers, recent reports with their narrative sections, the care plan in effect and the **draft** (the team’s working copy), tasks, clinician notes, check-ins and adherence, the domain map, the transition review, open red flags, pending reassessments, recent outcome reviews and the care team.',
          '',
          '**Who.** Active care team members only. The account holder gets **403** (their own routes serve them; drafts, notes, flags and reassessments are the team’s record); so does an admin with no seat. A caller with no standing on the profile, an unknown or a deactivated profile all get **404**, indistinguishable. A pending or removed seat has no standing.',
          '',
          '**Degrading.** Every section is read on its own. If ai-content is down, intake, readings, reports, the classification half of the domain map and the transition review come back `null` / `unavailable` and the response is still **200**. `sections_status` names each section `ok` (read, possibly empty) or `unavailable`.',
          '',
          'Lists are capped (see the query parameters). Every request is written to the PHI access log, and a successful one adds a row listing the sections returned.',
        ].join('\n'),
        ...bearer,
        parameters: [
          profileParam,
          limitParam('notes_limit', CASE_LIMITS.notes, 'Newest clinician notes to include'),
          limitParam('check_ins_limit', CASE_LIMITS.check_ins, 'Newest check-ins to include'),
          limitParam(
            'outcome_reviews_limit',
            CASE_LIMITS.outcome_reviews,
            'Newest outcome review decisions to include',
          ),
          limitParam(
            'reports_limit',
            CASE_LIMITS.reports,
            'Newest reports to include, each with its sections',
          ),
        ],
        responses: {
          200: {
            description: 'The case',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { success: { type: 'boolean', example: true }, data: CASE_SHAPE },
                },
              },
            },
          },
          400: errorDoc(
            'The profile id is not a UUID, or a query parameter is invalid',
            'VALIDATION_ERROR',
          ),
          401: errorDoc('Missing, invalid or revoked token', 'UNAUTHORIZED'),
          403: errorDoc(
            'Token lacks case:read, or the caller is the account holder or an admin without a seat',
            'FORBIDDEN',
          ),
          404: errorDoc(
            'Unknown or deactivated profile, or the caller has no active seat on its team',
            'NOT_FOUND',
          ),
          429: errorDoc('Too many requests from this account', 'RATE_LIMITED'),
        },
      },
    });
}
