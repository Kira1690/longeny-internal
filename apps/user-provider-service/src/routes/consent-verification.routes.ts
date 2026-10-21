import {
  auditLog,
  limit,
  permissionGuard,
  rateLimit,
  requireAuth,
  verifyHmac,
} from '@longeny/middleware';
import { Elysia } from 'elysia';
import { config } from '../config/index.js';
import type { ConsentVerificationController } from '../controllers/consent-verification.controller.js';
import { writePhiAccessLog } from '../services/phi-audit.service.js';
import { consentAttestSchema, consentVerificationRequestSchema } from '../validators/index.js';
import { type OpenApiFragment, bodyDoc, documented, errorDoc, okDoc } from './swagger-helpers.js';

const bearer = { security: [{ BearerAuth: [] }] };
const OWNER_TAGS = ['Verified Consent'];
const PUBLIC_TAGS = ['Verified Consent (public link)'];

const profileParam: OpenApiFragment = {
  parameters: [
    {
      name: 'id',
      in: 'path',
      required: true,
      schema: { type: 'string', format: 'uuid' },
      description: 'Profile id (must belong to the authenticated account)',
    },
  ],
};
const tokenParam: OpenApiFragment = {
  name: 'token',
  in: 'query',
  required: true,
  schema: { type: 'string' },
  description: 'The token from the emailed link. A POST may send `{ "token": "..." }` instead.',
};

const ownerErrors: OpenApiFragment = {
  401: errorDoc('Missing or invalid token', 'UNAUTHORIZED'),
  403: errorDoc('Token lacks the permission this route requires', 'FORBIDDEN'),
  404: errorDoc(
    'Profile not found, deactivated, or owned by another account — indistinguishable',
    'NOT_FOUND',
  ),
  429: errorDoc('Rate limit exceeded', 'RATE_LIMITED'),
};
const linkErrors: OpenApiFragment = {
  404: errorDoc(
    'The link is forged, edited, already used, withdrawn, expired or unknown — one answer for all of them',
    'CONSENT_LINK_INVALID',
  ),
  429: errorDoc('Too many requests from this address', 'RATE_LIMITED'),
};

const REQUEST_EXAMPLE = {
  id: '5b2c9e1a-3d4f-4a6b-8c7d-1e2f3a4b5c6d',
  profile_id: '66de1c77-160a-4ca4-b674-53275dc0b66e',
  status: 'pending',
  respondent: 'subject',
  recipient_email_masked: 'as***@example.com',
  jurisdiction: 'IN-DPDP',
  threshold_age: 18,
  age_band: 'adult',
  scope: ['care_coordination', 'health_data', 'ai_analysis', 'notifications'],
  expires_at: '2026-11-03T09:00:00.000Z',
  reminders_sent: 0,
  resend_available: true,
  email_delivered: true,
};

/** Account holder: ask a person for their own word, read where it stands, re-send once. */
export function createConsentVerificationRoutes(controller: ConsentVerificationController) {
  // CONSENT_RESEND_RATE_MAX is the older, narrower knob for this one budget; unset, it is the
  // registry's own number.
  const resendLimiter = rateLimit({
    ...limit('consent-resend'),
    max: Bun.env.CONSENT_RESEND_RATE_MAX
      ? config.CONSENT_RESEND_RATE_MAX
      : limit('consent-resend').max,
  });
  // Each request sends an email to a person who did not ask for one.
  const requestLimiter = rateLimit(limit('consent-request'));
  return new Elysia({ prefix: '/profiles' })
    .use(requireAuth({ onRevocationCheckFailure: 'closed' }))
    .use(
      auditLog({
        action: 'consent_verification.access',
        resourceType: 'consent_verification',
        purpose: 'consent_management',
        sink: writePhiAccessLog,
      }),
    )
    .use(rateLimit(limit('consent-owner')))

    .post('/:id/consent-verification', controller.request, {
      beforeHandle: [permissionGuard('consent:grant'), requestLimiter.guard],
      body: documented(consentVerificationRequestSchema, { email: 'asha.rao@example.com' }),
      detail: {
        tags: OWNER_TAGS,
        summary: 'Ask the person (or their guardian) to confirm consent by email',
        description:
          'Sends a single-use link to the person the profile describes, or to a guardian when the date of birth is under the jurisdiction threshold (`IN-DPDP`: 18). `email` overrides the profile address; for a guardian it defaults to the account holder’s own address. An adult must answer from an address that is NOT the account holder’s (422 `RECIPIENT_IS_REQUESTER`). While the request is `pending` the profile is usable and labelled, but AI analysis and every provider surface are refused (403 `CONSENT_PENDING`). The link expires after 14 days; reminders go out on day 3 and day 10. One open request per profile (409 `CONSENT_REQUEST_PENDING`); after `expired` a new one is allowed, after `declined` or `revoked` it is not (409).',
        ...bearer,
        ...profileParam,
        requestBody: bodyDoc(consentVerificationRequestSchema),
        responses: {
          201: okDoc('Request made and the email sent', { type: 'object' }, REQUEST_EXAMPLE),
          400: errorDoc('Body failed validation', 'VALIDATION_ERROR'),
          409: errorDoc(
            'A request is pending, consent is already verified, or the person declined / withdrew',
            'CONSENT_REQUEST_PENDING',
          ),
          422: errorDoc(
            'Own profile, no address to send to, or the address is the account holder’s',
            'RECIPIENT_EMAIL_REQUIRED',
          ),
          ...ownerErrors,
        },
      },
    })

    .get('/:id/consent-verification', controller.get, {
      beforeHandle: permissionGuard('profiles:read'),
      detail: {
        tags: OWNER_TAGS,
        summary: 'Where verified consent stands for a profile',
        description:
          'Returns `consent_status` (`not_required`, `not_requested`, `self_attested`, `pending`, `verified`, `declined`, `expired`, `revoked`), whether it currently blocks AI and providers, the newest request and the history. Never returns a token or a full address.',
        ...bearer,
        ...profileParam,
        responses: { 200: okDoc('Consent state', { type: 'object' }), ...ownerErrors },
      },
    })

    .post('/:id/consent-verification/attest', controller.attest, {
      // Same budget as a request: both write a consent record about a person who did not ask.
      beforeHandle: [permissionGuard('consent:grant'), requestLimiter.guard],
      body: documented(consentAttestSchema, {
        category: 'incapacity',
        reason: 'My father has advanced dementia and cannot read or answer email.',
        declaration: true,
      }),
      detail: {
        tags: OWNER_TAGS,
        summary: 'Attest that the person can never answer (guardian attestation)',
        description:
          'The fallback for a person who cannot answer an email. Account holder only; never for their own profile. Body: `category` (`minor_no_email`, `incapacity`, `deceased_guardian`, `other_cannot_respond`; the first and third only for a minor, else 422 `ATTESTATION_CATEGORY_NOT_APPLICABLE`), `reason` (20 to 1000 characters) and `declaration: true` (the wording is returned by `GET /profiles/{id}/consent-verification` as `attestation_options`). Result: consent is `verified` with `verification_method: "guardian_attestation"`; the care team sees the method, category and reason beside the status. A waiting request is converted (its link stops working). Refused with 409 when consent is already verified, or the person declined or withdrew: an attestation cannot override a refusal. Audited as `attested`.',
        ...bearer,
        ...profileParam,
        requestBody: bodyDoc(consentAttestSchema),
        responses: {
          201: okDoc('Attested', { type: 'object' }),
          400: errorDoc('Body failed validation', 'VALIDATION_ERROR'),
          409: errorDoc('Already verified, declined or withdrawn', 'CONSENT_ALREADY_VERIFIED'),
          422: errorDoc(
            'Own profile, or a category that does not fit this person',
            'ATTESTATION_CATEGORY_NOT_APPLICABLE',
          ),
          ...ownerErrors,
        },
      },
    })

    .post('/:id/consent-verification/resend', controller.resend, {
      beforeHandle: [permissionGuard('consent:grant'), resendLimiter.guard],
      detail: {
        tags: OWNER_TAGS,
        summary: 'Send the link again (once per request)',
        description:
          'Exactly one manual re-send per request; the second is 409 `CONSENT_RESEND_LIMIT`. The new link replaces the old one. 409 `CONSENT_NOT_PENDING` when nothing is waiting for an answer. Limited to a few calls a minute per account.',
        ...bearer,
        ...profileParam,
        responses: {
          200: okDoc(
            'Re-sent',
            { type: 'object' },
            { ...REQUEST_EXAMPLE, resend_available: false },
          ),
          409: errorDoc('Already re-sent once, or nothing is pending', 'CONSENT_RESEND_LIMIT'),
          ...ownerErrors,
        },
      },
    });
}

/** The person answering. No login: the signed token in the link is the credential. Rate limited by address. */
export function createConsentPublicRoutes(controller: ConsentVerificationController) {
  return new Elysia({ prefix: '/consent' })
    .use(
      rateLimit({
        ...limit('consent-public'),
        max: Bun.env.CONSENT_PUBLIC_RATE_MAX
          ? config.CONSENT_PUBLIC_RATE_MAX
          : limit('consent-public').max,
      }),
    )
    .get('/verify', controller.info, {
      detail: {
        tags: PUBLIC_TAGS,
        summary: 'What the link is asking (no login)',
        description:
          'Shows the landing page content for a link: who is asking (first name only), what is being consented to, the wording and the button labels. **Contains no health data and no patient name.** Reading it does not use the link up. `purpose` is `answer` (a request) or `withdraw` (the link from the confirmation email). Wording is PROPOSED and lives in one file (`consent-wording.ts`).',
        parameters: [tokenParam],
        responses: { 200: okDoc('Landing page content', { type: 'object' }), ...linkErrors },
      },
    })
    .post('/verify', controller.verify, {
      detail: {
        tags: PUBLIC_TAGS,
        summary: 'Agree (no login)',
        description:
          'The person agrees. Single use: the same link afterwards answers like any invalid link. Records `verified`, lifts the block on AI analysis and provider surfaces, and emails a link to withdraw later.',
        parameters: [tokenParam],
        responses: {
          200: okDoc('Recorded', { type: 'object' }, { status: 'verified' }),
          ...linkErrors,
        },
      },
    })
    .post('/decline', controller.decline, {
      detail: {
        tags: PUBLIC_TAGS,
        summary: 'Decline, or withdraw an earlier agreement (no login)',
        description:
          'With the request link: records `declined`. With the withdraw link from the confirmation email: records `revoked`. Single use.',
        parameters: [tokenParam],
        responses: {
          200: okDoc('Recorded', { type: 'object' }, { status: 'declined' }),
          ...linkErrors,
        },
      },
    });
}

export function createConsentInternalRoutes(controller: ConsentVerificationController) {
  return new Elysia({ prefix: '/internal' })
    .use(verifyHmac(config.HMAC_SECRET))
    .post('/consent-scan', controller.scan, {
      detail: {
        tags: ['Internal'],
        summary: 'Send due consent reminders and expire stale requests',
        description:
          'Service-to-service only — HMAC-signed. Expires every pending request past its 14 days and sends the reminder due to the rest (day 3 and day 10). Idempotent. **There is no scheduler in this repository: an operator job (the systemd timer, M-W13-1) must call this daily.** The optional body `{ "asOf": "<ISO instant>" }` evaluates the scan as of another time; it exists for tests and operator replays and is not reachable by users.',
        responses: {
          200: okDoc(
            'Counts for this run',
            { type: 'object' },
            {
              as_of: '2026-11-03T02:00:00.000Z',
              evaluated: 4,
              reminded: 1,
              expired: 1,
              failed: 0,
              skipped_inactive: 0,
              not_due: 2,
            },
          ),
          400: errorDoc('Body failed validation', 'VALIDATION_ERROR'),
          401: errorDoc('Missing, expired, or invalid HMAC signature', 'UNAUTHORIZED'),
        },
      },
    })
    .get('/profiles/:profileId/consent-gate', controller.gate, {
      detail: {
        tags: ['Internal'],
        summary: 'Does verified consent block AI analysis for this profile?',
        description:
          'Service-to-service only — HMAC-signed. ai-content asks before any AI analysis of a profile. `blocks` is true for `pending`, `declined`, `expired` and `revoked`. A missing or deactivated profile is 404; a caller must treat anything other than a 200 with `blocks: false` as a refusal.',
        responses: {
          200: okDoc('State', { type: 'object' }, { consentStatus: 'verified', blocks: false }),
          401: errorDoc('Missing, expired, or invalid HMAC signature', 'UNAUTHORIZED'),
          404: errorDoc('Profile not found or deactivated', 'NOT_FOUND'),
        },
      },
    });
}
