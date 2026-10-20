import {
  auditLog,
  permissionGuard,
  rateLimit,
  requireAuth,
  requireRole,
} from '@longeny/middleware';
import { CONSOLE_AUDIT_TYPES, CONSOLE_PROVIDER_STATES, RRO_STATES, UserRole } from '@longeny/types';
import { Elysia } from 'elysia';
import type { AdminConsoleController } from '../controllers/admin-console.controller.js';
import { writePhiAccessLog } from '../services/phi-audit.service.js';
import { type OpenApiFragment, errorDoc, okDoc } from './swagger-helpers.js';

const bearer = { security: [{ BearerAuth: [] }] };
const TAGS = ['Admin console'];

const masked: OpenApiFragment = {
  oneOf: [{ type: 'integer' }, { type: 'string', enum: ['<5'] }],
  description: 'An integer, or the string `<5` for a count of 1 to 4',
};
const maskedKeys = (keys: readonly string[]): OpenApiFragment => ({
  type: 'object',
  description: 'Each value is an integer, or the string `<5` for a count of 1 to 4',
  properties: Object.fromEntries(keys.map((k) => [k, masked])),
});

const SUMMARY_SHAPE: OpenApiFragment = {
  type: 'object',
  description: 'Aggregates only. Every count is an integer or `<5`.',
  properties: {
    generated_at: { type: 'string', format: 'date-time' },
    suppression: { type: 'object' },
    accounts: masked,
    profiles_by_stage: maskedKeys(RRO_STATES),
    providers_by_state: maskedKeys(CONSOLE_PROVIDER_STATES),
    open_red_flags: masked,
    pending_reassessments: masked,
    pending_care_team_proposals: masked,
    notification_failures_last_7d: maskedKeys(['sms', 'email', 'calendar']),
    sensitive_events_last_7d: {
      type: 'object',
      properties: {
        since: { type: 'string', format: 'date-time' },
        admin_actions_by_type: { type: 'object' },
        access_denied: masked,
      },
    },
  },
};

const PROVIDERS_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    state: { type: 'string', enum: [...CONSOLE_PROVIDER_STATES] },
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          provider_id: { type: 'string', format: 'uuid' },
          name: { type: 'string', description: 'The business name the provider registered' },
          display_name: { type: 'string', nullable: true },
          state: { type: 'string', enum: [...CONSOLE_PROVIDER_STATES] },
          registered_at: { type: 'string', format: 'date-time' },
          submitted_at: {
            type: 'string',
            format: 'date-time',
            nullable: true,
            description: 'First verification document uploaded; null when none yet',
          },
          last_reviewed_at: { type: 'string', format: 'date-time', nullable: true },
          documents: {
            type: 'object',
            properties: {
              pending: { type: 'integer' },
              approved: { type: 'integer' },
              rejected: { type: 'integer' },
            },
          },
        },
      },
    },
  },
};

const AUDIT_SHAPE: OpenApiFragment = {
  type: 'object',
  properties: {
    range: { type: 'object' },
    type: { type: 'string', nullable: true, enum: [...CONSOLE_AUDIT_TYPES] },
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          type: { type: 'string', enum: [...CONSOLE_AUDIT_TYPES] },
          at: { type: 'string', format: 'date-time' },
          actor_id: { type: 'string' },
          actor_role: { type: 'string', nullable: true },
          action: { type: 'string' },
          target_type: { type: 'string', nullable: true },
          target_id: { type: 'string', nullable: true },
          outcome: { type: 'string', enum: ['success', 'denied'] },
          status_code: { type: 'integer', nullable: true },
        },
      },
    },
  },
};

const errors = {
  401: errorDoc('Missing, invalid or revoked token', 'UNAUTHORIZED'),
  403: errorDoc('Not an admin or super_admin, or the token lacks admin_console:read', 'FORBIDDEN'),
  429: errorDoc('More than 60 requests a minute from this account', 'RATE_LIMITED'),
};
const badParams = errorDoc(
  'A parameter is malformed or unknown (`VALIDATION_ERROR`), or the range is reversed or wider than 366 days (`INVALID_RANGE`)',
  'VALIDATION_ERROR',
);

const pageParams: OpenApiFragment[] = [
  { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1 } },
  { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } },
];

/**
 * Admin console (V-W13-3). JWT with the revocation check closed, a PHI/access audit row for every
 * request (denials from the middleware, the success row from the service with the counts it
 * covered), a 60 a minute limit per account, role admin or super_admin and the admin_console:read
 * permission.
 */
export function createAdminConsoleRoutes(controller: AdminConsoleController) {
  return new Elysia({ prefix: '/admin/console' })
    .use(requireAuth({ onRevocationCheckFailure: 'closed' }))
    .use(
      auditLog({
        action: 'admin.console.denied',
        resourceType: 'admin_console',
        purpose: 'platform_administration',
        sink: writePhiAccessLog,
        recordSuccess: false,
      }),
    )
    .use(rateLimit({ windowMs: 60_000, max: 60, keyPrefix: 'admin-console', by: 'account' }))
    .use(requireRole(UserRole.ADMIN, UserRole.SUPER_ADMIN))
    .get('/summary', controller.summary, {
      beforeHandle: permissionGuard('admin_console:read'),
      detail: {
        tags: TAGS,
        summary: 'Console cards: platform summary (aggregates only)',
        description:
          'The numbers behind the admin console cards: accounts, active profiles by RRO stage, providers by state, open red flags, pending reassessments, pending care team proposals (seats waiting for the account holder consent), notification failures in the last 7 days by channel, and the last 7 days of admin actions by type and denied access attempts. **Small-cell suppression:** a count of 1 to 4 is the string `<5`; 0 stays 0; no total is published beside a breakdown. No profile id or name is ever returned. Takes no parameter (an unknown one is 400). Every read is written to the access log with counts and no data.',
        ...bearer,
        responses: {
          200: okDoc('The summary', SUMMARY_SHAPE, { accounts: 120, open_red_flags: '<5' }),
          400: badParams,
          ...errors,
        },
      },
    })
    .get('/providers', controller.providers, {
      beforeHandle: permissionGuard('admin_console:read'),
      detail: {
        tags: TAGS,
        summary: 'Console cards: provider verification queue',
        description:
          'Providers in one state (`state`, default `pending`), oldest registration first. Per provider: id, the business name as registered, state, when it registered, when the first verification document was submitted (null when none), when it was last reviewed and the count of its documents by review state. No email, no owner account, no patient data. Approve or reject with the existing `POST /admin/providers/{id}/verify` and `PUT /admin/providers/{id}/suspend`.',
        ...bearer,
        parameters: [
          {
            name: 'state',
            in: 'query',
            schema: { type: 'string', enum: [...CONSOLE_PROVIDER_STATES], default: 'pending' },
          },
          ...pageParams,
        ],
        responses: {
          200: okDoc('One page of the queue', PROVIDERS_SHAPE, { state: 'pending', items: [] }),
          400: badParams,
          ...errors,
        },
      },
    })
    .get('/audit', controller.audit, {
      beforeHandle: permissionGuard('admin_console:read'),
      detail: {
        tags: TAGS,
        summary: 'Console cards: security audit trail (no payloads)',
        description:
          'A page of the security-relevant audit rows, newest first: `admin_action` (a privileged action from `admin_actions`: provider verification, suspension, settings), `access_denied` (a refused request recorded in the access log) and `admin_read` (a successful admin report or console read). Each row has the actor id, the action, the target kind, the outcome and the HTTP status where there is one. It never carries a request path, a payload, a profile id or any patient data. `from`/`to` are UTC dates, both inclusive, default the last 90 days, at most 366 days.',
        ...bearer,
        parameters: [
          { name: 'type', in: 'query', schema: { type: 'string', enum: [...CONSOLE_AUDIT_TYPES] } },
          { name: 'from', in: 'query', schema: { type: 'string', format: 'date' } },
          { name: 'to', in: 'query', schema: { type: 'string', format: 'date' } },
          ...pageParams,
        ],
        responses: {
          200: okDoc('One page of the audit trail', AUDIT_SHAPE, { type: null, items: [] }),
          400: badParams,
          ...errors,
        },
      },
    });
}
