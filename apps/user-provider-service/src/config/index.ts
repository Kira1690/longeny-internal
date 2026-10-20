import { type UserProviderConfig, loadConfig, userProviderConfigSchema } from '@longeny/config';

const parsed = loadConfig(userProviderConfigSchema) as UserProviderConfig;

/**
 * BOOKING_SERVICE_URL is optional in the schema so that development needs no
 * setup, and required by the schema when deployed — so the fallback below is
 * only ever reachable on a developer machine.
 */
export const config = {
  ...parsed,
  BOOKING_SERVICE_URL: parsed.BOOKING_SERVICE_URL ?? 'http://localhost:3003',
};

export const redisUrl = `redis://${config.REDIS_PASSWORD ? `:${config.REDIS_PASSWORD}@` : ''}${config.REDIS_HOST}:${config.REDIS_PORT}`;
