import { type UserProviderConfig, loadConfig, userProviderConfigSchema } from '@longeny/config';
import { z } from 'zod';
import {
  DEFAULT_EXPIRY_DAYS,
  DEFAULT_JURISDICTION,
  DEFAULT_REMINDER_DAYS,
  JURISDICTION_THRESHOLDS,
} from './consent-policy.js';

const parsed = loadConfig(userProviderConfigSchema) as UserProviderConfig;

/**
 * Settings owned by this service's own features, read beside the shared schema so
 * they stay out of the other services' config.
 *
 *  - CHECKIN_REMINDER_AFTER_DAYS: days without a check-in before one reminder is sent.
 *  - CHECKIN_REMINDER_POLL_MS: how often the in-process reminder job runs; 0 disables it.
 *    It is always off under NODE_ENV=test, where the HMAC route triggers the job.
 */
const checkInSettings = z
  .object({
    CHECKIN_REMINDER_AFTER_DAYS: z.coerce.number().int().min(1).max(60).default(2),
    CHECKIN_REMINDER_POLL_MS: z.coerce.number().int().min(0).default(3_600_000),
  })
  .parse(Bun.env);

/**
 * Verified consent (V-W13-4). Policy numbers live in consent-policy.ts; these are the knobs.
 *
 *  - CONSENT_JURISDICTION: key into JURISDICTION_THRESHOLDS; written onto every request row.
 *  - CONSENT_EXPIRY_DAYS: an unanswered request expires this many days after it was made.
 *  - CONSENT_REMINDER_DAYS: comma list of days after the request at which a reminder goes out.
 *  - CONSENT_LINK_BASE_URL: the frontend page the email links to; the token is added as ?token=.
 *  - CONSENT_PUBLIC_RATE_MAX / CONSENT_RESEND_RATE_MAX: per minute, per IP (public routes) and per
 *    account (re-send).
 */
const consentSettings = z
  .object({
    CONSENT_JURISDICTION: z
      .string()
      .default(DEFAULT_JURISDICTION)
      .refine((k) => k in JURISDICTION_THRESHOLDS, 'unknown CONSENT_JURISDICTION'),
    CONSENT_EXPIRY_DAYS: z.coerce.number().int().min(1).max(90).default(DEFAULT_EXPIRY_DAYS),
    CONSENT_REMINDER_DAYS: z
      .string()
      .default(DEFAULT_REMINDER_DAYS.join(','))
      .transform((v) =>
        v
          .split(',')
          .map((d) => Number(d.trim()))
          .filter((d) => Number.isInteger(d) && d > 0),
      ),
    CONSENT_LINK_BASE_URL: z.string().url().default('http://localhost:5173/consent'),
    CONSENT_PUBLIC_RATE_MAX: z.coerce.number().int().min(1).default(20),
    CONSENT_RESEND_RATE_MAX: z.coerce.number().int().min(1).default(5),
    /**
     * V-W14-1 (G141): request verified consent automatically when a dependent profile is created.
     * Default on; "false" or "0" turns it off (existing profiles are never backfilled either way).
     */
    CONSENT_AUTO_REQUEST: z
      .string()
      .default('true')
      .transform((v) => !['false', '0', 'off'].includes(v.toLowerCase())),
  })
  .parse(Bun.env);

/**
 * GDPR clinical-record retention (V-W14-1, G210).
 *
 *  - CLINICAL_RECORD_RETENTION_YEARS: how long clinician notes and outcome reviews are kept after a
 *    patient's erasure (patient link replaced by a random token; text kept). Counted from the day the
 *    note was written; the daily erasure scan deletes older ones. Default 10: a placeholder until
 *    Vijay sets the period for the jurisdiction (G232).
 */
const gdprSettings = z
  .object({
    CLINICAL_RECORD_RETENTION_YEARS: z.coerce.number().int().min(1).max(50).default(10),
  })
  .parse(Bun.env);

/**
 * Account-holder notifications (V-W13-8, docs/34-parent-notifications.md).
 *
 *  - APP_LINK_BASE_URL: the address the "open Longeny" line of those emails points at. One generic
 *    address, never a deep link: the message carries no profile or event identifier.
 */
const parentNotificationSettings = z
  .object({
    APP_LINK_BASE_URL: z.string().url().default('http://localhost:5173'),
  })
  .parse(Bun.env);

/**
 * BOOKING_SERVICE_URL is optional in the schema so that development needs no
 * setup, and required by the schema when deployed — so the fallback below is
 * only ever reachable on a developer machine.
 */
export const config = {
  ...parsed,
  ...checkInSettings,
  ...consentSettings,
  ...gdprSettings,
  ...parentNotificationSettings,
  BOOKING_SERVICE_URL: parsed.BOOKING_SERVICE_URL ?? 'http://localhost:3003',
};

export const redisUrl = `redis://${config.REDIS_PASSWORD ? `:${config.REDIS_PASSWORD}@` : ''}${config.REDIS_HOST}:${config.REDIS_PORT}`;
