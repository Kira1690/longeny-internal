import { type LimitName, type RateLimitConfig, limit, requestCtx } from '@longeny/middleware';
import { createLogger } from '@longeny/utils';
import { db } from '../db/index.js';
import { phi_access_log } from '../db/schema.js';

const logger = createLogger('service-rate-limit');

export const RATE_LIMITED_ACTION = 'rate_limited';

/**
 * G157: a per-service limit on an HMAC-only route, with every refusal made visible.
 *
 * Use it AFTER `verifyHmac` on the same router: the limiter keys on the service name the
 * signature check established, so an unsigned request is a 401 before it gets here.
 *
 * A refusal is logged at warn (service, route, count) and written as one append-only
 * `phi_access_log` row (`rate_limited`, actor `system:<service>`, status 429): no body, no profile,
 * no content. Same shape as the G74 trigger-failure audit. Neither can fail the 429.
 */
export function serviceLimit(name: LimitName): RateLimitConfig {
  return {
    ...limit(name),
    async onLimited({ request, keyPrefix, count, max }) {
      const service = requestCtx(request).serviceName || 'unknown-service';
      const path = new URL(request.url).pathname;
      logger.warn(
        { service, route: path, limiter: keyPrefix, count, max },
        'Service rate limit hit',
      );
      try {
        await db.insert(phi_access_log).values({
          actor_id: `system:${service}`.slice(0, 64),
          actor_role: 'system',
          action: RATE_LIMITED_ACTION,
          resource_type: 'rate_limit',
          resource_id: keyPrefix,
          purpose: `rate_limit:${keyPrefix}`,
          method: request.method,
          path,
          status_code: 429,
          success: false,
          duration_ms: 0,
          correlation_id: requestCtx(request).correlationId || null,
          occurred_at: new Date(),
        });
      } catch (auditError) {
        logger.error({ auditError, service, route: path }, 'Rate limit audit write failed');
      }
    },
  };
}
