import { type UserProviderConfig, loadConfig, userProviderConfigSchema } from '@longeny/config';
import { z } from 'zod';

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
 * BOOKING_SERVICE_URL is optional in the schema so that development needs no
 * setup, and required by the schema when deployed — so the fallback below is
 * only ever reachable on a developer machine.
 */
export const config = {
  ...parsed,
  ...checkInSettings,
  BOOKING_SERVICE_URL: parsed.BOOKING_SERVICE_URL ?? 'http://localhost:3003',
};

export const redisUrl = `redis://${config.REDIS_PASSWORD ? `:${config.REDIS_PASSWORD}@` : ''}${config.REDIS_HOST}:${config.REDIS_PORT}`;
