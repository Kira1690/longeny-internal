import { auditLog, permissionGuard, rateLimit, requestCtx, requireAuth } from '@longeny/middleware';
import { DASHBOARD_ACCOUNT_SECTIONS, DASHBOARD_SECTIONS } from '@longeny/types';
import { Elysia } from 'elysia';
import type { DashboardController } from '../controllers/dashboard.controller.js';
import { writePhiAccessLog } from '../services/phi-audit.service.js';
import { type OpenApiFragment, errorDoc, okDoc } from './swagger-helpers.js';

const bearer = { security: [{ BearerAuth: [] }] };
const TAGS = ['Dashboard'];
const PROFILE_ID = '66de1c77-160a-4ca4-b674-53275dc0b66e';

const profileParam: OpenApiFragment = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
  description: 'The profile (yours or a dependent of your account)',
};

const sectionStatus = (names: readonly string[]): OpenApiFragment => ({
  type: 'object',
  description: 'Per section: `ok` (possibly empty) or `unavailable`',
  properties: Object.fromEntries(
    names.map((s) => [s, { type: 'string', enum: ['ok', 'unavailable'] }]),
  ),
});

const DASHBOARD_SHAPE: OpenApiFragment = {
  type: 'object',
  description:
    'One property per section (see `sections_status`), plus `view`, `profile` and `generated_at`. A section that could not be read is `null` and `unavailable`; one that was read and is empty is `ok`.',
  properties: {
    view: { type: 'string', enum: ['owner'] },
    generated_at: { type: 'string', format: 'date-time' },
    profile: { type: 'object' },
    ...Object.fromEntries(DASHBOARD_SECTIONS.map((s) => [s, { type: 'object', nullable: true }])),
    sections_status: sectionStatus(DASHBOARD_SECTIONS),
    unavailable_reasons: { type: 'object', additionalProperties: { type: 'string' } },
  },
};

const ACCOUNT_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    generated_at: { type: 'string', format: 'date-time' },
    profiles: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          profile_id: { type: 'string', format: 'uuid' },
          display_name: { type: 'string' },
          relation: { type: 'string' },
          is_self: { type: 'boolean' },
          stage: { type: 'object', nullable: true },
          review_pending: { type: 'boolean', nullable: true },
          next_task: { type: 'object', nullable: true },
          task_counts: { type: 'object', nullable: true },
          last_check_in_date: { type: 'string', nullable: true },
          check_in_overdue: { type: 'boolean', nullable: true },
        },
      },
    },
    sections_status: sectionStatus(DASHBOARD_ACCOUNT_SECTIONS),
    unavailable_reasons: { type: 'object', additionalProperties: { type: 'string' } },
  },
};

/**
 * The user dashboard (V-W13-1). JWT with the revocation check closed, `dashboard:read`, a PHI audit
 * row for every request including each refusal, and ONE rate limit of 60 a minute per account shared
 * by both routes. The service adds a row naming the sections a successful read returned.
 */
export function createDashboardRoutes(controller: DashboardController) {
  const errors = {
    400: errorDoc(
      'The profile id is not a UUID, or a query parameter was sent',
      'VALIDATION_ERROR',
    ),
    401: errorDoc('Missing, invalid or revoked token', 'UNAUTHORIZED'),
    403: errorDoc(
      'Token lacks dashboard:read, or the caller is not the account holder',
      'FORBIDDEN',
    ),
    429: errorDoc('Too many requests from this account (60 a minute)', 'RATE_LIMITED'),
  };

  const rateOpts = { windowMs: 60_000, max: 60, keyPrefix: 'dashboard', by: 'account' } as const;
  const auditOpts = {
    action: 'dashboard.access',
    resourceType: 'dashboard',
    purpose: 'care_delivery',
    sink: writePhiAccessLog,
  };

  return new Elysia()
    .onBeforeHandle(({ request, params }) => {
      const id = (params as { id?: string } | undefined)?.id;
      if (id) requestCtx(request).auditProfileId = id;
    })
    .use(requireAuth({ onRevocationCheckFailure: 'closed' }))
    .use(auditLog(auditOpts))
    .use(rateLimit(rateOpts))
    .get('/dashboard', controller.forAccount, {
      beforeHandle: permissionGuard('dashboard:read'),
      detail: {
        tags: TAGS,
        summary: 'Profile switcher: every profile of the account with a one-line status',
        description:
          "The active profiles of the caller's account, yourself first, each with its stage in plain words, whether a review is pending (a boolean, no reason), the next task, task counts (overdue / due today / upcoming), the last check-in and whether one is overdue. Read with a fixed number of queries however many profiles there are. Another account's profiles are never listed. Each section is read on its own (`sections_status`).",
        ...bearer,
        responses: {
          200: okDoc("The account's profiles", ACCOUNT_SHAPE, { profiles: [] }),
          ...errors,
        },
      },
    })
    .get('/profiles/:id/dashboard', controller.forProfile, {
      beforeHandle: permissionGuard('dashboard:read'),
      detail: {
        tags: TAGS,
        summary: 'The home screen of one profile, in one call',
        description: [
          'For the **account holder** of the profile only: stage in plain words and whether a review is pending, the care team (names and roles), the health map (the owner view of `GET /profiles/{id}/health-map`), the active care plan, tasks (overdue / due today / upcoming and the next five), check-ins (last, streak, next due, 28-day adherence), the three latest reports, the latest five flagged confirmed readings, upcoming bookings, notification counts and consent.',
          '',
          '**Owner view only.** No flag keys or notes, no clinician notes, no draft plan lines, no reassessment or outcome review, no AI result a physician has not confirmed. The care team and admins get **403** (they have the case detail and the health map); a stranger, an unknown or deactivated profile, or a pending or removed seat gets **404**.',
          '',
          '**Degrading.** Each section is read on its own. If ai-content or booking-service is down, only its sections are `unavailable` (with a reason) and the call is still **200**.',
          '',
          'Every request is written to the PHI access log; a successful one adds a row naming the sections.',
        ].join('\n'),
        ...bearer,
        parameters: [profileParam],
        responses: {
          200: okDoc('The dashboard', DASHBOARD_SHAPE, {
            view: 'owner',
            profile: { id: PROFILE_ID },
          }),
          ...errors,
          404: errorDoc('Unknown or deactivated profile, or no standing on it', 'NOT_FOUND'),
        },
      },
    });
}
