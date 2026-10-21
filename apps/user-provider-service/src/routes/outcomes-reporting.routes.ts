import {
  auditLog,
  limit,
  permissionGuard,
  rateLimit,
  requireAuth,
  requireRole,
} from '@longeny/middleware';
import {
  ADHERENCE_BUCKETS,
  REPORT_GRANULARITIES,
  RRO_STATES,
  TRANSITION_DIRECTIONS,
  UserRole,
} from '@longeny/types';
import { Elysia } from 'elysia';
import type { OutcomesReportingController } from '../controllers/outcomes-reporting.controller.js';
import { writePhiAccessLog } from '../services/phi-audit.service.js';
import { type OpenApiFragment, errorDoc, okDoc } from './swagger-helpers.js';

const bearer = { security: [{ BearerAuth: [] }] };

const intKeys = (keys: readonly string[]): OpenApiFragment => ({
  type: 'object',
  properties: Object.fromEntries(keys.map((k) => [k, { type: 'integer' }])),
});
const maskedKeys = (keys: readonly string[]): OpenApiFragment => ({
  type: 'object',
  description: 'Each value is an integer, or the string `<5` for a count of 1 to 4',
  properties: Object.fromEntries(
    keys.map((k) => [k, { oneOf: [{ type: 'integer' }, { type: 'string', enum: ['<5'] }] }]),
  ),
});

const dateParam = (name: string, description: string): OpenApiFragment => ({
  name,
  in: 'query',
  required: false,
  schema: { type: 'string', format: 'date' },
  description,
});
const granularityParam: OpenApiFragment = {
  name: 'granularity',
  in: 'query',
  required: false,
  schema: { type: 'string', enum: [...REPORT_GRANULARITIES], default: 'week' },
  description: 'Size of a period: `week` (Monday to Sunday, UTC) or `month` (UTC)',
};

const TRANSITIONS_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    generated_at: { type: 'string', format: 'date-time' },
    range: {
      type: 'object',
      properties: { from: { type: 'string' }, to: { type: 'string' }, days: { type: 'integer' } },
    },
    granularity: { type: 'string', enum: [...REPORT_GRANULARITIES] },
    profiles_in_scope: {
      type: 'integer',
      description: 'Active seats the caller holds on active profiles',
    },
    totals: {
      type: 'object',
      properties: {
        transitions: { type: 'integer' },
        by_direction: intKeys(TRANSITION_DIRECTIONS),
        by_stage_entered: intKeys(RRO_STATES),
      },
    },
    periods: {
      type: 'array',
      description: 'Dense: every period that touches the range, zeros included',
      items: {
        type: 'object',
        properties: {
          period_start: { type: 'string', format: 'date' },
          period_end: { type: 'string', format: 'date' },
          total: { type: 'integer' },
          by_direction: intKeys(TRANSITION_DIRECTIONS),
          by_stage_entered: intKeys(RRO_STATES),
        },
      },
    },
    median_days_in_stage: {
      type: 'object',
      description:
        'Per stage LEFT in the range: median days spent in it before leaving; null with no data',
      properties: Object.fromEntries(
        RRO_STATES.map((s) => [
          s,
          {
            type: 'object',
            properties: {
              median_days: { type: 'number', nullable: true },
              transitions: { type: 'integer' },
            },
          },
        ]),
      ),
    },
    transitions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          profile: {
            type: 'object',
            properties: { id: { type: 'string', format: 'uuid' }, first_name: { type: 'string' } },
          },
          from_state: { type: 'string', enum: [...RRO_STATES] },
          to_state: { type: 'string', enum: [...RRO_STATES] },
          direction: { type: 'string', enum: [...TRANSITION_DIRECTIONS] },
          at: { type: 'string', format: 'date-time' },
          reason_class: { type: 'string' },
          actor_role: { type: 'string' },
          override_of_review: { type: 'boolean' },
        },
      },
    },
  },
};

const ADHERENCE_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    generated_at: { type: 'string', format: 'date-time' },
    window: {
      type: 'object',
      properties: { days: { type: 'integer' }, from: { type: 'string' }, to: { type: 'string' } },
    },
    filters: {
      type: 'object',
      properties: { stage: { type: 'string', nullable: true }, lead_only: { type: 'boolean' } },
    },
    cohort: {
      type: 'object',
      properties: {
        profiles: { type: 'integer' },
        with_data: { type: 'integer' },
        no_data: { type: 'integer' },
        mean_pct: { type: 'number', nullable: true },
        median_pct: { type: 'number', nullable: true },
        distribution: intKeys(ADHERENCE_BUCKETS),
        overdue: { type: 'integer' },
      },
    },
    profiles: {
      type: 'array',
      description: 'Worst first: lowest adherence, profiles with no data last, then profile id',
      items: {
        type: 'object',
        properties: {
          profile_id: { type: 'string', format: 'uuid' },
          first_name: { type: 'string' },
          is_lead: { type: 'boolean' },
          stage: { type: 'string', nullable: true },
          adherence_pct: { type: 'number', nullable: true },
          check_in_count: { type: 'integer' },
          check_in_streak_days: { type: 'integer' },
          last_check_in_date: { type: 'string', format: 'date', nullable: true },
          overdue: { type: 'boolean' },
          tasks: {
            type: 'object',
            properties: {
              total: { type: 'integer' },
              completed: { type: 'integer' },
              expected_total: { type: 'integer' },
              done_total: { type: 'integer' },
            },
          },
        },
      },
    },
  },
};

const ADMIN_SHAPE: OpenApiFragment = {
  type: 'object',
  description: 'Aggregates only. Every count is an integer or `<5`.',
  properties: {
    generated_at: { type: 'string', format: 'date-time' },
    range: { type: 'object' },
    granularity: { type: 'string', enum: [...REPORT_GRANULARITIES] },
    suppression: { type: 'object' },
    profiles_by_stage: maskedKeys(RRO_STATES),
    transitions: {
      type: 'object',
      properties: {
        periods: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              period_start: { type: 'string', format: 'date' },
              period_end: { type: 'string', format: 'date' },
              by_direction: maskedKeys(TRANSITION_DIRECTIONS),
            },
          },
        },
      },
    },
    adherence: {
      type: 'object',
      properties: {
        source: { type: 'string', example: 'profile_outcome' },
        computed_at: {
          type: 'string',
          format: 'date-time',
          nullable: true,
          description:
            'Newest compute time among the stored outcome rows this block was built from (null when it used none). The block is only as fresh as the daily outcomes compute job: compare with now to see staleness.',
        },
        distribution: maskedKeys(ADHERENCE_BUCKETS),
        no_data: { oneOf: [{ type: 'integer' }, { type: 'string', enum: ['<5'] }] },
      },
    },
    reassessments_pending: { type: 'object' },
    open_red_flags: { type: 'object' },
    outcome_review_decisions: { type: 'object' },
  },
};

const rangeErrors = {
  400: errorDoc(
    'A parameter is malformed or unknown (`VALIDATION_ERROR`), or the range is reversed or wider than 366 days (`INVALID_RANGE`)',
    'VALIDATION_ERROR',
  ),
  401: errorDoc('Missing, invalid or revoked token', 'UNAUTHORIZED'),
  429: errorDoc('More than 60 requests a minute from this account', 'RATE_LIMITED'),
};

/**
 * Outcomes and reporting (V-W13-2). JWT with the revocation check closed, a PHI/access audit row for
 * every request (denials from the middleware, the success row from the service with what it
 * covered), and a 60 a minute limit per account per report family.
 */
export function createOutcomesReportingRoutes(controller: OutcomesReportingController) {
  const audited = (action: string, resourceType: string, purpose: string) =>
    auditLog({ action, resourceType, purpose, sink: writePhiAccessLog, recordSuccess: false });

  const provider = new Elysia({ prefix: '/providers/me/reports' })
    .use(requireAuth({ onRevocationCheckFailure: 'closed' }))
    .use(audited('reports.provider.denied', 'provider_report', 'care_delivery'))
    .use(rateLimit(limit('reports')))
    .get('/transitions', controller.transitions, {
      beforeHandle: permissionGuard('reports:read'),
      detail: {
        tags: ['Reports'],
        summary: 'Transitions over time across my patients',
        description:
          "Provider only (admins and account holders get **403**). Covers the caller's **active** care team seats on **active** profiles (lead or member), the rule of the provider queue. Per period (`granularity`, default `week`): the moves by direction (`forward`, `step_back`, `override_of_review`, `red_flag_step_back`, `hold`; mutually exclusive, first match wins in that order of precedence: red flag step back, override, hold, forward, step back) and by stage entered; per stage left, the median days spent in it; and the moves themselves (newest first, `limit`/`offset`). A profile's creation row is not a move. A move carries the class of its reason, never the clinician's text, and the profile id with its first name only. Range: `from`/`to` UTC dates, both inclusive, default the last 90 days, at most 366 days. A provider with no seats gets zeros and an empty list. Every call is written to the PHI access log.",
        ...bearer,
        parameters: [
          dateParam('from', 'First day (YYYY-MM-DD, UTC). Default: 89 days before `to`.'),
          dateParam('to', 'Last day (YYYY-MM-DD, UTC), inclusive. Default: today.'),
          granularityParam,
          {
            name: 'limit',
            in: 'query',
            schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
          },
          { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } },
        ],
        responses: {
          200: okDoc('The report', TRANSITIONS_SHAPE, {
            granularity: 'week',
            profiles_in_scope: 3,
          }),
          ...rangeErrors,
          403: errorDoc('Not a provider, or the token lacks reports:read', 'FORBIDDEN'),
        },
      },
    })
    .get('/adherence', controller.adherence, {
      beforeHandle: permissionGuard('reports:read'),
      detail: {
        tags: ['Reports'],
        summary: 'Adherence across my patients',
        description:
          "Provider only. For the caller's active seats on active profiles: per profile the adherence percentage (the definition of `GET /profiles/{id}/adherence`, over the last `window` days ending today), the check-in streak, the last check-in, whether a check-in is overdue (the provider queue's rule) and tasks done/total; and the cohort: mean, median, distribution (0-25, 25-50, 50-75, 75-100) and how many have no data. A profile with no active task has no adherence (`null`), never 0. Sorted worst first, no data last. Filters: `stage`, `lead_only=true`; the cohort covers the filtered profiles. Every call is written to the PHI access log.",
        ...bearer,
        parameters: [
          {
            name: 'window',
            in: 'query',
            schema: { type: 'integer', minimum: 1, maximum: 366, default: 28 },
          },
          { name: 'stage', in: 'query', schema: { type: 'string', enum: [...RRO_STATES] } },
          { name: 'lead_only', in: 'query', schema: { type: 'string', enum: ['true', 'false'] } },
        ],
        responses: {
          200: okDoc('The report', ADHERENCE_SHAPE, { window: { days: 28 } }),
          400: errorDoc('A parameter is malformed or unknown', 'VALIDATION_ERROR'),
          401: rangeErrors[401],
          403: errorDoc('Not a provider, or the token lacks reports:read', 'FORBIDDEN'),
          429: rangeErrors[429],
        },
      },
    });

  const admin = new Elysia({ prefix: '/admin/reports' })
    .use(requireAuth({ onRevocationCheckFailure: 'closed' }))
    .use(audited('admin.reports.outcomes.denied', 'admin_report', 'platform_reporting'))
    .use(rateLimit(limit('admin-reports')))
    .use(requireRole(UserRole.ADMIN, UserRole.SUPER_ADMIN))
    .get('/outcomes', controller.adminOutcomes, {
      beforeHandle: permissionGuard('admin_reports:read'),
      detail: {
        tags: ['Reports'],
        summary: 'Platform outcomes: aggregates only',
        description:
          'Admin only. Platform-wide aggregates, never a profile id or name: active profiles by stage (now), moves per period by direction (`from`..`to`), the adherence distribution (the newest stored outcome row of each active profile whose period ended in the range, from `profile_outcome`), reassessments pending by reason (now), open red flags by key (now) and outcome review decisions by type (`from`..`to`). **Small-cell suppression:** a count of 1 to 4 is returned as the string `<5`; 0 stays 0; no total is published beside a breakdown, so a masked cell cannot be found by subtraction. The read is written to the access log with the range and no data.',
        ...bearer,
        parameters: [
          dateParam('from', 'First day (YYYY-MM-DD, UTC). Default: 89 days before `to`.'),
          dateParam('to', 'Last day (YYYY-MM-DD, UTC), inclusive. Default: today.'),
          granularityParam,
        ],
        responses: {
          200: okDoc('The aggregates', ADMIN_SHAPE, { granularity: 'week' }),
          ...rangeErrors,
          403: errorDoc('Not an admin, or the token lacks admin_reports:read', 'FORBIDDEN'),
        },
      },
    });

  return new Elysia().use(provider).use(admin);
}
