import { limit, rateLimit, requireAuth, requireRole, verifyHmac } from '@longeny/middleware';
import { UserRole } from '@longeny/types';
import { Elysia } from 'elysia';
import { config } from '../config/index.js';
import type { GdprController } from '../controllers/gdpr.controller.js';
import { type OpenApiFragment, errorDoc, okDoc } from './swagger-helpers.js';

const bearer = { security: [{ BearerAuth: [] }] };
const TAGS = ['Users'];

const userIdParam: OpenApiFragment = {
  name: 'userId',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
  description: 'Internal `users.id` of the account',
};
const hmacHeaders: OpenApiFragment[] = [
  {
    name: 'X-Service-Name',
    in: 'header',
    required: true,
    schema: { type: 'string', example: 'gateway' },
    description: 'Calling service',
  },
  {
    name: 'X-Timestamp',
    in: 'header',
    required: true,
    schema: { type: 'string', example: '1787308893341' },
    description: 'Epoch milliseconds, within 30 s of server time',
  },
  { name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' } },
];

/** Account holder: the complete export across services. */
export function createGdprUserRoutes(controller: GdprController) {
  const sensitive = rateLimit(limit('users.sensitive'));
  return new Elysia({ prefix: '/users' })
    .use(requireAuth())
    .post('/me/data-export/complete', controller.completeExport, {
      beforeHandle: sensitive.guard,
      detail: {
        tags: TAGS,
        summary: 'Complete data export across every service (GDPR Art. 15 and 20)',
        description:
          'Returns, inline, every row of every table that holds the account’s personal data in user-provider, ai-content, booking, payment and auth: profiles, reports and readings, care plans and tasks, notes (author redacted), check-ins, outcomes, classifications, red flags, narratives, goals, consent records (never token hashes), notifications, bookings, payments. Encrypted columns are decrypted for the data subject. `completeness` lists what was counted but not listed and why. If any service cannot answer, the whole call fails (502): an export must not silently omit a service.',
        ...bearer,
        responses: {
          200: okDoc('The export', { type: 'object' }),
          401: errorDoc('Missing or invalid token', 'UNAUTHORIZED'),
          404: errorDoc('No user record for this token', 'NOT_FOUND'),
          429: errorDoc('Rate limit exceeded', 'RATE_LIMITED'),
        },
      },
    });
}

/** Admin: erase another account, now or after the grace period. */
export function createGdprAdminRoutes(controller: GdprController) {
  const sensitive = rateLimit(limit('users.sensitive'));
  return new Elysia({ prefix: '/users' })
    .use(requireAuth())
    .use(requireRole(UserRole.ADMIN, UserRole.SUPER_ADMIN))
    .post('/:id/gdpr-erase', controller.adminErase, {
      beforeHandle: sensitive.guard,
      detail: {
        tags: ['Admin'],
        summary: 'Erase an account (admin)',
        description:
          'Body `{ "immediate": false, "reason": "..." }`. By default this schedules the erasure like the account holder’s own request (201, 30 day grace period, executed by the erasure scan). With `immediate: true` the erasure runs now across every service and answers 200 with the erasure certificate (ids hashed, counts only); it is recorded in `admin_actions` as `delete_user`. Idempotent: an account that was already erased answers 200 with `already_erased: true` and the original certificate. Requires the `admin` or `super_admin` role.',
        ...bearer,
        responses: {
          200: okDoc('Erased now, or already erased', { type: 'object' }),
          201: okDoc('Scheduled', { type: 'object' }),
          400: errorDoc('Body failed validation or the id is not a UUID', 'VALIDATION_ERROR'),
          401: errorDoc('Missing or invalid token', 'UNAUTHORIZED'),
          403: errorDoc('Caller is not an admin', 'FORBIDDEN'),
          404: errorDoc('No such account', 'NOT_FOUND'),
          429: errorDoc('Rate limit exceeded', 'RATE_LIMITED'),
        },
      },
    });
}

/** Service to service (HMAC): subject lookup, complete export, complete erase, the scan. */
export function createGdprInternalRoutes(controller: GdprController) {
  const S2S = 'Service-to-service only: HMAC-signed, never proxied by the gateway.';
  return new Elysia({ prefix: '/internal' })
    .use(verifyHmac(config.HMAC_SECRET))
    .get('/gdpr/subject/:userId', controller.subject, {
      detail: {
        tags: ['Internal'],
        summary: 'Who an account is across the platform (profile ids, ids, emails)',
        description: `${S2S} Used by ai-content, booking and payment so their single-id GDPR routes can find an account’s profile-keyed rows.`,
        parameters: [...hmacHeaders, userIdParam],
        responses: {
          200: okDoc('The subject', { type: 'object' }),
          400: errorDoc('Not a UUID', 'BAD_REQUEST'),
          401: errorDoc('Bad signature', 'UNAUTHORIZED'),
          404: errorDoc('No such account', 'NOT_FOUND'),
        },
      },
    })
    .get('/gdpr/accounts/:userId/export', controller.exportAccount, {
      detail: {
        tags: ['Internal'],
        summary: 'Complete export of an account across every service',
        description: `${S2S} Same payload as POST /users/me/data-export/complete.`,
        parameters: [...hmacHeaders, userIdParam],
        responses: {
          200: okDoc('The export', { type: 'object' }),
          401: errorDoc('Bad signature', 'UNAUTHORIZED'),
          404: errorDoc('No such account', 'NOT_FOUND'),
        },
      },
    })
    .post('/gdpr/accounts/:userId/erase', controller.eraseAccount, {
      detail: {
        tags: ['Internal'],
        summary: 'Erase an account across every service, now',
        description: `${S2S} **Irreversible.** Runs ai-content, booking, payment, auth and then this service, writes the erasure certificate and answers it. Idempotent. Body \`{ "executed_by": "subject" | "admin" | "system" }\` (default system).`,
        parameters: [...hmacHeaders, userIdParam],
        responses: {
          200: okDoc('Certificate', { type: 'object' }),
          400: errorDoc('Body failed validation', 'VALIDATION_ERROR'),
          401: errorDoc('Bad signature', 'UNAUTHORIZED'),
          404: errorDoc('No such account', 'NOT_FOUND'),
        },
      },
    })
    .post('/gdpr/retention-purge', controller.retentionPurge, {
      detail: {
        tags: ['Internal'],
        summary: 'Delete clinical records whose retention period has ended',
        description: `${S2S} Deletes the clinician notes and outcome reviews of erased patients (patient link already replaced by a random token) that were written more than \`CLINICAL_RECORD_RETENTION_YEARS\` before \`asOf\`. The daily erasure scan runs it too; this route exists to run it alone. Body (optional) \`{ "asOf": "<ISO instant>" }\`. Idempotent. Counts only in the answer.`,
        responses: {
          200: okDoc('Counts', { type: 'object' }),
          400: errorDoc('Body failed validation', 'VALIDATION_ERROR'),
          401: errorDoc('Bad signature', 'UNAUTHORIZED'),
        },
      },
    })
    .post('/gdpr/erasure-scan', controller.scan, {
      detail: {
        tags: ['Internal'],
        summary: 'Execute the erasure requests whose grace period has ended',
        description: `${S2S} **There is no scheduler in this repository: an operator job must call this daily** (docs/37 runbook). Body (optional) \`{ "asOf": "<ISO instant>", "userId": "<uuid>" }\` evaluates the scan as of another time and/or for one account; both exist for tests and operator replays. Idempotent. Without \`userId\` the scan also deletes clinical records past their retention period (\`retention_purged\` in the answer).`,
        responses: {
          200: okDoc('Counts', { type: 'object' }),
          400: errorDoc('Body failed validation', 'VALIDATION_ERROR'),
          401: errorDoc('Bad signature', 'UNAUTHORIZED'),
        },
      },
    });
}
