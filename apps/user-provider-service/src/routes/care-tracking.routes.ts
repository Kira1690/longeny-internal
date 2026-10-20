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
import { Elysia } from 'elysia';
import { config } from '../config/index.js';
import type { CareTrackingController } from '../controllers/care-tracking.controller.js';
import { writePhiAccessLog } from '../services/phi-audit.service.js';
import {
  checkInSchema,
  clinicianNoteSchema,
  computeOutcomesSchema,
  runRemindersSchema,
} from '../validators/index.js';
import { type OpenApiFragment, bodyDoc, documented, errorDoc, okDoc } from './swagger-helpers.js';

const bearer = { security: [{ BearerAuth: [] }] };
const PROFILE_ID = '66de1c77-160a-4ca4-b674-53275dc0b66e';
const PLAN_ID = '5b1f3c52-7d0e-4a1b-9a53-0c1c9f6a2e11';
const USER_ID = '8a3a0d0e-5d2b-4c44-8d7e-0f4a7c4b1d22';

const profileParam: OpenApiFragment = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
  description: 'The patient profile',
};
const pageParams: OpenApiFragment[] = [
  { name: 'page', in: 'query', schema: { type: 'integer', minimum: 1, default: 1 } },
  {
    name: 'limit',
    in: 'query',
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  },
];
const dateParam = (name: string, description: string): OpenApiFragment => ({
  name,
  in: 'query',
  schema: { type: 'string', format: 'date' },
  description,
});

const hmacParams: OpenApiFragment[] = [
  {
    name: 'X-Service-Name',
    in: 'header',
    required: true,
    schema: { type: 'string', example: 'scheduler' },
  },
  { name: 'X-Timestamp', in: 'header', required: true, schema: { type: 'string' } },
  { name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' } },
];

const common = (extra: OpenApiFragment = {}): OpenApiFragment => ({
  401: errorDoc('Missing or invalid token', 'UNAUTHORIZED'),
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

// ── Shapes and examples ──

const TASK_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    profile_id: { type: 'string', format: 'uuid' },
    care_plan_id: { type: 'string', format: 'uuid' },
    plan_version_id: { type: 'string', format: 'uuid' },
    version: { type: 'integer', description: 'The care plan version this task came from' },
    item_key: { type: 'string', description: 'What a check-in entry refers to' },
    label: { type: 'string' },
    category: { type: 'string', nullable: true },
    frequency: { type: 'string', enum: ['daily', 'weekly', 'custom'] },
    target_count: { type: 'integer' },
    instructions: { type: 'string', nullable: true },
    status: { type: 'string', enum: ['active', 'superseded'] },
    active_from: { type: 'string', format: 'date-time' },
    superseded_at: { type: 'string', format: 'date-time', nullable: true },
  },
};
const TASK_EXAMPLE = {
  id: '3f6b1c1e-8a52-4b9a-9d4e-0a1c2b3d4e5f',
  profile_id: PROFILE_ID,
  care_plan_id: PLAN_ID,
  plan_version_id: '0c7b3f43-6a1e-4d0b-8a52-6f7a9a4f3d10',
  version: 2,
  item_key: 'morning_walk',
  label: 'Morning walk',
  category: 'movement',
  frequency: 'daily',
  target_count: 1,
  instructions: '20 minutes, flat ground.',
  status: 'active',
  active_from: '2026-10-20T09:00:00.000Z',
  superseded_at: null,
};

const NOTE_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    profile_id: { type: 'string', format: 'uuid' },
    author_user_id: { type: 'string', format: 'uuid' },
    author_role: {
      type: 'string',
      enum: ['lead', 'doctor', 'physiotherapist', 'nutrition', 'coach', 'ancillary'],
      description: 'The author’s care team role when the note was written',
    },
    body: { type: 'string' },
    created_at: { type: 'string', format: 'date-time' },
  },
};
const NOTE_EXAMPLE = {
  id: '9d2c7e10-4b8a-4c3f-8e21-5a6b7c8d9e0f',
  profile_id: PROFILE_ID,
  author_user_id: USER_ID,
  author_role: 'doctor',
  body: 'Knee swelling reduced since last week. Continue phase 1; review in two weeks.',
  created_at: '2026-10-21T10:15:00.000Z',
};

const CHECK_IN_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    profile_id: { type: 'string', format: 'uuid' },
    care_plan_id: { type: 'string', format: 'uuid' },
    checked_in_by_user_id: { type: 'string', format: 'uuid' },
    check_in_date: { type: 'string', format: 'date' },
    entries: {
      type: 'array',
      items: {
        type: 'object',
        properties: { item_key: { type: 'string' }, done_count: { type: 'integer', minimum: 0 } },
      },
    },
    wellbeing_score: { type: 'integer', minimum: 1, maximum: 5, nullable: true },
    note: { type: 'string', nullable: true },
    source: {
      type: 'string',
      enum: ['patient', 'caregiver', 'clinician'],
      description: 'Derived from who submitted it; never taken from the request',
    },
    created_at: { type: 'string', format: 'date-time' },
  },
};
const CHECK_IN_BODY_EXAMPLE = {
  check_in_date: '2026-10-21',
  entries: [
    { item_key: 'morning_walk', done_count: 1 },
    { item_key: 'quad_strength_set', done_count: 2 },
  ],
  wellbeing_score: 4,
  note: 'Knee felt stiff in the morning, fine by noon.',
};
const CHECK_IN_EXAMPLE = {
  id: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
  profile_id: PROFILE_ID,
  care_plan_id: PLAN_ID,
  checked_in_by_user_id: USER_ID,
  ...CHECK_IN_BODY_EXAMPLE,
  source: 'patient',
  created_at: '2026-10-21T18:00:00.000Z',
};

const ADHERENCE_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    profile_id: { type: 'string', format: 'uuid' },
    from: { type: 'string', format: 'date' },
    to: { type: 'string', format: 'date' },
    days: { type: 'integer' },
    check_in_count: { type: 'integer' },
    overall_pct: {
      type: 'number',
      nullable: true,
      description: '0-100; null when nothing was expected (no tasks in effect) — never 0',
    },
    expected_total: { type: 'integer' },
    done_total: { type: 'integer' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          item_key: { type: 'string' },
          label: { type: 'string' },
          frequency: { type: 'string' },
          target_count: { type: 'integer' },
          expected: { type: 'integer' },
          done: { type: 'integer', description: 'Capped at expected' },
          pct: { type: 'number', nullable: true },
        },
      },
    },
    excluded: {
      type: 'array',
      items: {
        type: 'object',
        properties: { item_key: { type: 'string' }, reason: { type: 'string' } },
      },
      description: 'Tasks left out of the maths (unrecognised frequency)',
    },
  },
};
const ADHERENCE_EXAMPLE = {
  profile_id: PROFILE_ID,
  from: '2026-09-24',
  to: '2026-10-21',
  days: 28,
  check_in_count: 20,
  overall_pct: 71.43,
  expected_total: 28,
  done_total: 20,
  items: [
    {
      item_key: 'morning_walk',
      label: 'Morning walk',
      frequency: 'daily',
      target_count: 1,
      expected: 28,
      done: 20,
      pct: 71.43,
    },
  ],
  excluded: [],
};

const OUTCOME_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    profile_id: { type: 'string', format: 'uuid' },
    period_start: { type: 'string', format: 'date' },
    period_end: { type: 'string', format: 'date' },
    adherence_pct: { type: 'number', nullable: true },
    check_in_count: { type: 'integer' },
    rro_state: { type: 'string', enum: ['intake', 'reverse', 'restore', 'optimise'] },
    domain_statuses: {
      type: 'object',
      additionalProperties: { type: 'string' },
      description: 'Domain to status at compute time; empty before any domain classification',
    },
    plan_version: { type: 'integer', nullable: true },
    computed_at: { type: 'string', format: 'date-time' },
  },
};
const OUTCOME_EXAMPLE = {
  id: '7e8f9a0b-1c2d-4e3f-8a4b-5c6d7e8f9a0b',
  profile_id: PROFILE_ID,
  period_start: '2026-10-01',
  period_end: '2026-10-28',
  adherence_pct: 71.43,
  check_in_count: 20,
  rro_state: 'reverse',
  domain_statuses: { liver: 'reverse', metabolic: 'restore' },
  plan_version: 2,
  computed_at: '2026-10-29T02:00:00.000Z',
};

const PAGINATION: OpenApiFragment = {
  type: 'object',
  properties: {
    page: { type: 'integer' },
    limit: { type: 'integer' },
    total: { type: 'integer' },
    totalPages: { type: 'integer' },
  },
};

/** A paged list envelope: `{ success, data: [...], pagination }`. */
const pagedDoc = (
  description: string,
  item: OpenApiFragment,
  example: unknown,
): OpenApiFragment => ({
  description,
  content: {
    'application/json': {
      schema: {
        type: 'object',
        properties: {
          success: { type: 'boolean', example: true },
          data: { type: 'array', items: item },
          pagination: PAGINATION,
        },
      },
      example: {
        success: true,
        data: [example],
        pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
      },
    },
  },
});

/**
 * One route group of the care-tracking feature: JWT, a PHI audit row for every
 * request including each refusal, and a per-account rate limit. Elysia needs one
 * parameter name per path position and the profile routes call it `id`, so the
 * audit row is told which profile it concerns explicitly.
 */
function group(prefix: string, action: string, resourceType: string, limiterPrefix: LimitName) {
  return (
    new Elysia({ prefix })
      // Local, not scoped: a scoped hook would also run on every route registered after this
      // group, including the parameterless internal routes.
      .onBeforeHandle(({ request, params }) => {
        requestCtx(request).auditProfileId = (params as { id: string }).id;
      })
      .use(requireAuth({ onRevocationCheckFailure: 'closed' }))
      .use(auditLog({ action, resourceType, purpose: 'care_delivery', sink: writePhiAccessLog }))
      .use(rateLimit(limit(limiterPrefix)))
      // Writes only, one budget for tasks, notes and check-ins (V-W13-7).
      .use(rateLimit(limit('care-tracking.write')))
  );
}

export function createCareTrackingRoutes(controller: CareTrackingController) {
  const tasks = group(
    '/profiles/:id/care-plan/tasks',
    'care_plan_task.access',
    'care_plan_task',
    'care-plan-tasks',
  ).get('', controller.listTasks, {
    beforeHandle: permissionGuard('care_plan_task:read'),
    detail: {
      tags: ['Care Plan Tasks'],
      summary: 'Tasks of the active care plan',
      description:
        'The trackable lines of the approved care plan, one row per `item_key`. They are created when the lead approves a version and superseded when the next version is approved, the plan is archived, or the profile is deactivated. **Account holder, active care team members and admins** may read the active tasks. `status=all` also returns superseded tasks and is **care team and admin only** (403 for the account holder).',
      ...bearer,
      parameters: [
        profileParam,
        {
          name: 'status',
          in: 'query',
          schema: { type: 'string', enum: ['active', 'all'], default: 'active' },
        },
      ],
      responses: {
        200: okDoc(
          'Tasks, newest version first, then by item_key',
          { type: 'array', items: TASK_SHAPE },
          [TASK_EXAMPLE],
        ),
        400: errorDoc('status is not active or all', 'VALIDATION_ERROR'),
        ...common(),
      },
    },
  });

  const notes = group(
    '/profiles/:id/clinician-notes',
    'clinician_note.access',
    'clinician_note',
    'clinician-notes',
  )
    .post('', controller.addNote, {
      beforeHandle: permissionGuard('clinician_note:write'),
      body: documented(clinicianNoteSchema, { body: NOTE_EXAMPLE.body }),
      detail: {
        tags: ['Clinician Notes'],
        summary: 'Add a clinician note',
        description:
          'Active care team members only. The author and the author’s care team role are taken from the token and the team seat, never from the body. **Append-only**: there is no edit or delete. The account holder and admins get **403**; a caller with no relationship to the profile gets **404**. PHI: every call is written to the access log.',
        ...bearer,
        parameters: [profileParam],
        requestBody: bodyDoc(clinicianNoteSchema),
        responses: {
          201: okDoc('The stored note', NOTE_SHAPE, NOTE_EXAMPLE),
          400: errorDoc('body is empty, whitespace, or over 5000 characters', 'VALIDATION_ERROR'),
          ...common(),
        },
      },
    })
    .get('', controller.listNotes, {
      beforeHandle: permissionGuard('clinician_note:read'),
      detail: {
        tags: ['Clinician Notes'],
        summary: 'List clinician notes, newest first',
        description:
          'Active care team members only (403 for the account holder and admins, 404 for strangers). Paged.',
        ...bearer,
        parameters: [profileParam, ...pageParams],
        responses: {
          200: pagedDoc('Notes with pagination', NOTE_SHAPE, NOTE_EXAMPLE),
          ...common(),
        },
      },
    });

  const checkIns = group('/profiles/:id/check-ins', 'check_in.access', 'check_in', 'check-ins')
    .post('', controller.createCheckIn, {
      beforeHandle: permissionGuard('check_in:write'),
      body: documented(checkInSchema, CHECK_IN_BODY_EXAMPLE),
      detail: {
        tags: ['Check-ins'],
        summary: 'Record a check-in',
        description:
          'What was done against the active care plan on one day. **Who:** the account holder of the profile or an active care team member (admins get 403). **`source`** is derived from the caller and cannot be sent: the owner of their own profile is `patient`, the owner of a dependent is `caregiver`, a team member is `clinician`. **Date:** omit it for today (UTC); it may not be in the future or more than 14 days ago (400 `INVALID_CHECK_IN_DATE`). **Entries:** every `item_key` must belong to an *active* task (400 `UNKNOWN_ITEM_KEYS`, listing them — a key from a superseded version is unknown). One check-in per profile per day (409 `CHECK_IN_EXISTS`). A profile with no active tasks answers 409 `NO_ACTIVE_CARE_PLAN`. Check-ins are append-only.',
        ...bearer,
        parameters: [profileParam],
        requestBody: bodyDoc(checkInSchema),
        responses: {
          201: okDoc('The stored check-in', CHECK_IN_SHAPE, CHECK_IN_EXAMPLE),
          400: errorDoc(
            'Validation failed, unknown item_key, or date out of range',
            'UNKNOWN_ITEM_KEYS',
          ),
          409: errorDoc(
            'A check-in already exists for the date, or no active tasks',
            'CHECK_IN_EXISTS',
          ),
          ...common(),
        },
      },
    })
    .get('', controller.listCheckIns, {
      beforeHandle: permissionGuard('check_in:read'),
      detail: {
        tags: ['Check-ins'],
        summary: 'List check-ins, newest date first',
        description:
          'Account holder and active care team members (admins get 403). Optional `from`/`to` (inclusive dates); `from` after `to` is 400. Paged.',
        ...bearer,
        parameters: [
          profileParam,
          dateParam('from', 'First date, inclusive (YYYY-MM-DD)'),
          dateParam('to', 'Last date, inclusive (YYYY-MM-DD)'),
          ...pageParams,
        ],
        responses: {
          200: pagedDoc('Check-ins with pagination', CHECK_IN_SHAPE, CHECK_IN_EXAMPLE),
          400: errorDoc('Malformed date or from after to', 'INVALID_RANGE'),
          ...common(),
        },
      },
    });

  const adherence = group(
    '/profiles/:id/adherence',
    'adherence.access',
    'adherence',
    'adherence',
  ).get('', controller.getAdherence, {
    beforeHandle: permissionGuard('adherence:read'),
    detail: {
      tags: ['Adherence'],
      summary: 'How much of the care plan was done',
      description:
        'Per task and overall, over a window (default: the last 28 days ending today, UTC; at most 366 days; `to` not in the future). **Definition:** over the *active* tasks of the care plan (a line from a superseded version no longer counts). `daily` expects `target_count x days`; `weekly` expects `target_count x ceil(days/7)`; `custom` expects `target_count` in total. Done is the sum of `done_count` over those days, capped at what was expected. `overall_pct` is total done over total expected, and **null — not 0 — when nothing was expected**. Account holder and active care team members (admins get 403).',
      ...bearer,
      parameters: [
        profileParam,
        dateParam('from', 'First date, inclusive (default: 27 days before `to`)'),
        dateParam('to', 'Last date, inclusive (default: today, UTC)'),
      ],
      responses: {
        200: okDoc('Adherence for the window', ADHERENCE_SHAPE, ADHERENCE_EXAMPLE),
        400: errorDoc('from after to, to in the future, or window over 366 days', 'INVALID_RANGE'),
        ...common(),
      },
    },
  });

  const outcomes = group(
    '/profiles/:id/outcomes',
    'profile_outcome.access',
    'profile_outcome',
    'outcomes',
  ).get('', controller.listOutcomes, {
    beforeHandle: permissionGuard('adherence:read'),
    detail: {
      tags: ['Adherence'],
      summary: 'Stored outcome rows, newest period first',
      description:
        'One row per measured period: adherence, check-in count, RRO state, per-domain statuses and the care plan version in effect. Rows are computed by the internal `POST /internal/outcomes/compute` and never recomputed. Account holder and active care team members (admins get 403). Paged.',
      ...bearer,
      parameters: [profileParam, ...pageParams],
      responses: {
        200: pagedDoc('Outcomes with pagination', OUTCOME_SHAPE, OUTCOME_EXAMPLE),
        ...common(),
      },
    },
  });

  return new Elysia().use(tasks).use(notes).use(checkIns).use(adherence).use(outcomes);
}

/** Service-to-service triggers. Mounted beside the other `/internal` routes. */
export function createCareTrackingInternalRoutes(controller: CareTrackingController) {
  return new Elysia({ prefix: '/internal' })
    .use(verifyHmac(config.HMAC_SECRET))
    .post('/check-ins/run-reminders', controller.runReminders, {
      detail: {
        tags: ['Internal'],
        summary: 'Send missed check-in reminders',
        description:
          'Service-to-service only — HMAC-signed, never proxied by the gateway. Sends one plain email (through the profile’s notification targets) to every active profile that has an active care plan task and no check-in for `CHECKIN_REMINDER_AFTER_DAYS` days (default 2; a plan with no check-in yet counts from the day it took effect). At most one reminder per profile per day, so running it again sends nothing new. Deactivated profiles are skipped. The in-process job (`CHECKIN_REMINDER_POLL_MS`, default hourly, 0 disables) runs the same code. The optional body `{ "now": "<ISO instant>" }` evaluates the job as of another time.',
        parameters: hmacParams,
        requestBody: bodyDoc(runRemindersSchema),
        responses: {
          200: okDoc(
            'Counts for this run',
            { type: 'object' },
            {
              as_of: '2026-10-23T09:00:00.000Z',
              reminder_date: '2026-10-23',
              after_days: 2,
              evaluated: 14,
              due: 3,
              sent: 3,
              failed: 0,
              already_reminded: 0,
              not_due: 11,
              skipped_inactive: 0,
            },
          ),
          400: errorDoc('Body failed validation', 'VALIDATION_ERROR'),
          401: errorDoc('Missing, expired, or invalid HMAC signature', 'UNAUTHORIZED'),
        },
      },
    })
    .post('/outcomes/compute', controller.computeOutcomes, {
      body: documented(computeOutcomesSchema, {
        periodStart: '2026-10-01',
        periodEnd: '2026-10-28',
        profileId: PROFILE_ID,
      }),
      detail: {
        tags: ['Internal'],
        summary: 'Compute outcome rows for a period',
        description:
          'Service-to-service only — HMAC-signed. Computes one `profile_outcome` row for every active profile that has an active care plan task or a check-in in the period (or only `profileId`, even with nothing to measure; 404 if it is missing or deactivated) for `periodStart`..`periodEnd` (at most 366 days, not in the future). **Idempotent:** a row that already exists is left exactly as stored and counted under `existing`. The Week 13 outcomes report reads these rows.',
        parameters: hmacParams,
        requestBody: bodyDoc(computeOutcomesSchema),
        responses: {
          200: okDoc(
            'Counts, and the row when profileId was given',
            { type: 'object' },
            {
              period_start: '2026-10-01',
              period_end: '2026-10-28',
              profiles_considered: 1,
              created: 1,
              existing: 0,
              outcome: OUTCOME_EXAMPLE,
            },
          ),
          400: errorDoc('Invalid period', 'INVALID_RANGE'),
          401: errorDoc('Missing, expired, or invalid HMAC signature', 'UNAUTHORIZED'),
          404: errorDoc('profileId is missing or deactivated', 'NOT_FOUND'),
        },
      },
    });
}
