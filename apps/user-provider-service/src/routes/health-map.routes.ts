import {
  auditLog,
  limit,
  permissionGuard,
  rateLimit,
  requestCtx,
  requireAuth,
} from '@longeny/middleware';
import { HEALTH_MAP_GOAL_TARGETS, HEALTH_MAP_VIEWS, RRO_DOMAINS } from '@longeny/types';
import { healthMapGoalSchema } from '@longeny/validators';
import { Elysia } from 'elysia';
import type { HealthMapController } from '../controllers/health-map.controller.js';
import { writePhiAccessLog } from '../services/phi-audit.service.js';
import { type OpenApiFragment, bodyDoc, documented, errorDoc, okDoc } from './swagger-helpers.js';

const bearer = { security: [{ BearerAuth: [] }] };
const TAGS = ['Health Map'];
const PROFILE_ID = '66de1c77-160a-4ca4-b674-53275dc0b66e';

const profileParam: OpenApiFragment = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
  description: 'The patient profile',
};
const domainParam: OpenApiFragment = {
  name: 'domain',
  in: 'path',
  required: true,
  schema: { type: 'string', enum: [...RRO_DOMAINS] },
  description: 'One of the eight RRO domains',
};

const status = {
  type: 'string',
  enum: ['reverse', 'restore', 'optimise', 'acute', 'insufficient_data'],
};
const ts = { type: 'string', format: 'date-time', nullable: true };

const DOMAIN_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    domain: { type: 'string', enum: [...RRO_DOMAINS] },
    label: { type: 'string' },
    baseline: {
      type: 'object',
      nullable: true,
      description:
        'Fixed once, at the first physician-confirmed status of the domain; null before that',
      properties: {
        status,
        score: { type: 'integer', nullable: true },
        at: ts,
        classification_id: { type: 'string', format: 'uuid', nullable: true },
      },
    },
    current: {
      type: 'object',
      description: 'The latest classification, and whether a physician has confirmed a state',
      properties: {
        available: { type: 'boolean' },
        reason: { type: 'string', nullable: true },
        status: { ...status, nullable: true },
        score: { type: 'integer', nullable: true },
        at: ts,
        classification_id: { type: 'string', format: 'uuid', nullable: true },
        confirmed: { type: 'boolean' },
        confirmed_state: { type: 'object', nullable: true },
        awaiting_confirmation: { type: 'boolean' },
      },
    },
    ninety_day: {
      type: 'object',
      description:
        'The newest classification made at least 90 days ago; `reason` says why there is none',
      properties: {
        status: { ...status, nullable: true },
        score: { type: 'integer', nullable: true },
        at: ts,
        classification_id: { type: 'string', format: 'uuid', nullable: true },
        reason: {
          type: 'string',
          nullable: true,
          enum: ['not_enough_history', 'history_truncated', 'unavailable'],
        },
      },
    },
    trend_vs_baseline: { type: 'string', nullable: true, enum: ['improved', 'unchanged', 'worse'] },
    goal: { type: 'object', nullable: true },
    why: { type: 'object' },
    working_on: { type: 'object' },
    next: { type: 'object' },
  },
};

const HEALTH_MAP_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    view: { type: 'string', enum: [...HEALTH_MAP_VIEWS] },
    profile_id: { type: 'string', format: 'uuid' },
    generated_at: { type: 'string', format: 'date-time' },
    overall: { type: 'object' },
    domains: { type: 'array', items: DOMAIN_SHAPE },
    sections_status: {
      type: 'object',
      additionalProperties: { type: 'string', enum: ['ok', 'unavailable'] },
    },
    unavailable_reasons: { type: 'object', additionalProperties: { type: 'string' } },
  },
};

const GOAL_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    recorded: {
      type: 'boolean',
      description: 'False when the goal in force was repeated unchanged',
    },
    goal: {
      type: 'object',
      properties: {
        id: { type: 'string', format: 'uuid' },
        profile_id: { type: 'string', format: 'uuid' },
        domain: { type: 'string', enum: [...RRO_DOMAINS] },
        target: { type: 'string', enum: [...HEALTH_MAP_GOAL_TARGETS] },
        note: { type: 'string', nullable: true },
        set_by: { type: 'string', format: 'uuid' },
        set_at: { type: 'string', format: 'date-time' },
      },
    },
    previous: { type: 'object', nullable: true },
  },
};

/**
 * The RRO Health Map (V-W13-5). JWT with the revocation check closed, a PHI audit row for every
 * request including each refusal, a per-account rate limit of 60 a minute shared by both routes.
 * The service adds a second row naming the view and the sections a successful read returned.
 */
export function createHealthMapRoutes(controller: HealthMapController) {
  return new Elysia({ prefix: '/profiles/:id/health-map' })
    .onBeforeHandle(({ request, params }) => {
      requestCtx(request).auditProfileId = (params as { id: string }).id;
    })
    .use(requireAuth({ onRevocationCheckFailure: 'closed' }))
    .use(
      auditLog({
        action: 'health_map.access',
        resourceType: 'health_map',
        purpose: 'care_delivery',
        sink: writePhiAccessLog,
      }),
    )
    .use(rateLimit(limit('health-map')))
    .use(rateLimit(limit('health-map.write')))
    .get('', controller.get, {
      beforeHandle: permissionGuard('health_map:read'),
      detail: {
        tags: TAGS,
        summary: 'RRO Health Map: baseline, current, 90 days and goal for each domain',
        description: [
          'Framework section 14. One call per profile: for each of the eight domains the **baseline** (fixed at the first physician-confirmed status), the **current** status (the latest classification, with whether a physician has confirmed a state), the **90-day** status (the newest classification made at least 90 days ago) and the **goal** (set by the lead), with **why**, **working on** and **next**, plus an `overall` block.',
          '',
          '**Two audiences, one route.** `view` says which. The account holder gets `owner`: plain-language text, no evidence lines, no red-flag keys or text, no clinician notes, no draft plan lines, no goal note, no review-required or reassessment fields. The active care team gets `care_team`: the full answer including the evidence behind each score. A caller who is both gets `care_team`.',
          '',
          '**Who.** An admin with no seat gets **403** (same rule as the case detail). A caller with no standing, an unknown profile or a deactivated one gets **404**, indistinguishable.',
          '',
          '**Degrading.** If ai-content is down, `current`, `ninety_day` and `why` are marked unavailable (with a reason) and everything held by this service (baseline, goal, plan, check-ins, flags) is still returned with **200**. `sections_status` names each section `ok` or `unavailable`.',
          '',
          'Every request is written to the PHI access log; a successful one adds a row naming the view and sections.',
        ].join('\n'),
        ...bearer,
        parameters: [profileParam],
        responses: {
          200: okDoc('The health map', HEALTH_MAP_SHAPE, { view: 'owner', profile_id: PROFILE_ID }),
          400: errorDoc(
            'The profile id is not a UUID, or a query parameter was sent',
            'VALIDATION_ERROR',
          ),
          401: errorDoc('Missing, invalid or revoked token', 'UNAUTHORIZED'),
          403: errorDoc(
            'Token lacks health_map:read, or the caller is an admin without a seat',
            'FORBIDDEN',
          ),
          404: errorDoc(
            'Unknown or deactivated profile, or the caller has no standing on it',
            'NOT_FOUND',
          ),
          429: errorDoc('Too many requests from this account (60 a minute)', 'RATE_LIMITED'),
        },
      },
    })
    .put('/goals/:domain', controller.setGoal, {
      beforeHandle: permissionGuard('health_map:write'),
      body: documented(healthMapGoalSchema, {
        target: 'optimise',
        note: 'Aim for optimise by the next review.',
      }),
      detail: {
        tags: TAGS,
        summary: 'Set the goal for one domain (active lead)',
        description: `The **active lead** sets where a domain should get to: ${HEALTH_MAP_GOAL_TARGETS.map((t) => `\`${t}\``).join(' or ')}, with an optional note. Goals are **append-only**: a change is a new row and the newest wins. Repeating the goal already in force records nothing (\`recorded: false\`). Everyone else who can see the profile (the account holder, other team members, an admin) gets 403; a stranger 404. Writes an audit row in the care team audit trail.`,
        ...bearer,
        parameters: [profileParam, domainParam],
        requestBody: bodyDoc(healthMapGoalSchema),
        responses: {
          200: okDoc('The goal in force', GOAL_SHAPE, {}),
          400: errorDoc(
            'Unknown domain, target not restore or optimise, or a bad note',
            'VALIDATION_ERROR',
          ),
          401: errorDoc('Missing, invalid or revoked token', 'UNAUTHORIZED'),
          403: errorDoc(
            'Token lacks health_map:write, or the caller is not the active lead',
            'FORBIDDEN',
          ),
          404: errorDoc('Unknown or deactivated profile, or no standing on it', 'NOT_FOUND'),
          429: errorDoc('Too many requests from this account (60 a minute)', 'RATE_LIMITED'),
        },
      },
    });
}
