import { TooManyRequestsError } from '@longeny/errors';
import Elysia from 'elysia';
import Redis from 'ioredis';
import { requestCtx } from './request-context.js';

export interface RateLimitConfig {
  windowMs: number;
  max: number;
  keyPrefix?: string;
  /**
   * What the limit counts.
   * `'ip'` (default) suits public routes. `'account'` suits authenticated
   * routes that are expensive or abusable — one office behind a single NAT
   * address should not exhaust everyone's budget, and one account should not
   * escape its own by changing address. Falls back to IP when the request is
   * not authenticated.
   */
  by?: 'ip' | 'account';
  /**
   * Which requests count. `'all'` (default) counts every request; `'writes'` counts only
   * POST / PUT / PATCH / DELETE, so one router can carry a read budget and a (smaller) write
   * budget side by side without the writes starving the reads.
   */
  methods?: 'all' | 'writes';
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Where a request came from, for the limiter's `ip` key.
 *
 * THE ONE PLACE the client address is decided (V-W14-2 / G42): it currently trusts the first
 * `X-Forwarded-For`, then `X-Real-IP`, with no trusted-proxy check, so a client can pick a new
 * address per request. The fix (trust the header only behind the gateway or the load balancer,
 * otherwise the socket address) changes this function and nothing else. See docs/33.
 */
export function clientAddress(request: Request): string {
  return (
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    request.headers.get('X-Real-IP') ||
    'unknown'
  );
}

/**
 * The Redis key a request is counted under. `account` falls back to the address when the request
 * carries no identity (a limiter placed before authentication, or an unauthenticated caller).
 * Exported so the key rule has one definition and a test can state it.
 */
export function rateLimitKey(request: Request, keyPrefix: string, by: 'ip' | 'account'): string {
  const accountId = by === 'account' ? requestCtx(request).userId || undefined : undefined;
  return `ratelimit:${keyPrefix}:${accountId ? `account:${accountId}` : `ip:${clientAddress(request)}`}`;
}

/** Marker on a limiter hook, read by the route audit (docs/33, rate-limits.e2e.ts). */
export const RATE_LIMIT_META = Symbol.for('longeny.rateLimit');
export interface RateLimitMeta {
  keyPrefix: string;
  max: number;
  windowMs: number;
  by: 'ip' | 'account';
  methods: 'all' | 'writes';
}

/**
 * Elysia plugin: Redis-based fixed-window rate limiter.
 * Counts with INCR + EXPIRE per key.
 */
export const rateLimit = (config: RateLimitConfig) => {
  const { windowMs, max, keyPrefix = 'global', by = 'ip', methods = 'all' } = config;
  const windowSeconds = Math.ceil(windowMs / 1000);

  const redis = new Redis({
    host: Bun.env.REDIS_HOST || 'localhost',
    port: Number(Bun.env.REDIS_PORT) || 6379,
    password: Bun.env.REDIS_PASSWORD || undefined,
    lazyConnect: true,
  });

  // Concurrent first requests must share one connect attempt: calling connect()
  // twice on the same client throws.
  let connecting: Promise<void> | null = null;
  const ensureConnected = async () => {
    if (redis.status === 'ready') return;
    if (!connecting) {
      connecting = (async () => {
        if (redis.status === 'wait') {
          await redis.connect();
          return;
        }
        if (redis.status === 'connecting' || redis.status === 'connect') {
          await new Promise<void>((resolve, reject) => {
            redis.once('ready', resolve);
            redis.once('error', reject);
          });
        }
      })().finally(() => {
        connecting = null;
      });
    }
    await connecting;
  };

  /**
   * The same check as a bare handler, for a route that needs the limit without
   * imposing it on its neighbours.
   *
   * A plugin's `{ as: 'scoped' }` hook propagates to every route declared after
   * the `.use()`. On a route file that mixes public and authenticated endpoints
   * that means one endpoint's login budget silently governs all of them — six
   * requests to `/auth/sessions` were enough to trip the login limiter. A route
   * opts in explicitly with `beforeHandle: limiter.guard`. One implementation
   * backs both forms.
   */
  const guard = async ({
    request,
    set,
  }: {
    request: Request;
    set: { headers: Record<string, string>; status?: number | string };
  }) => {
    if (methods === 'writes' && SAFE_METHODS.has(request.method)) return;

    await ensureConnected();

    const key = rateLimitKey(request, keyPrefix, by);

    const current = await redis.incr(key);

    if (current === 1) {
      await redis.expire(key, windowSeconds);
    }

    let ttl = await redis.ttl(key);
    if (ttl < 0) {
      // The key exists without an expiry (the process died between INCR and EXPIRE): without
      // this it would count for ever.
      await redis.expire(key, windowSeconds);
      ttl = windowSeconds;
    }

    const remaining = Math.max(0, max - current);

    // Several limiters can guard one route (a read budget and a write budget, an address budget and an
    // account budget). The headers describe the TIGHTEST of them, so a client reading Remaining
    // sees the budget that will refuse it first, not whichever limiter happened to run last.
    const shown = Number(set.headers['X-RateLimit-Remaining']);
    if (Number.isNaN(shown) || remaining < shown) {
      set.headers['X-RateLimit-Limit'] = max.toString();
      set.headers['X-RateLimit-Remaining'] = remaining.toString();
      set.headers['X-RateLimit-Reset'] = (Date.now() + ttl * 1000).toString();
    }

    if (current > max) {
      set.headers['Retry-After'] = String(Math.max(1, ttl));
      throw new TooManyRequestsError('Too many requests', ttl);
    }
  };

  const meta: RateLimitMeta = { keyPrefix, max, windowMs, by, methods };
  Object.defineProperty(guard, RATE_LIMIT_META, { value: meta });

  const hook = async ({ request, set }: { request: Request; set: unknown }) => {
    await guard({ request, set: set as { headers: Record<string, string> } });
  };
  Object.defineProperty(hook, RATE_LIMIT_META, { value: meta });

  const plugin = new Elysia({ name: `rate-limit-${keyPrefix}-${by}-${methods}` }).onBeforeHandle(
    { as: 'scoped' },
    hook,
  );

  return Object.assign(plugin, { guard });
};
