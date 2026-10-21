import Elysia from 'elysia';
import { ACTIVE_PROFILE_HEADER } from './request-context.js';
import { securityHeaders } from './security-headers.js';

/** Request headers a browser app may send cross-origin. HMAC headers are service-to-service only. */
const ALLOWED_REQUEST_HEADERS = [
  'Content-Type',
  'Authorization',
  'X-Correlation-ID',
  ACTIVE_PROFILE_HEADER,
].join(', ');

/** Response headers the browser app may read (rate limit state, correlation id for support). */
const EXPOSED_RESPONSE_HEADERS = [
  'X-Correlation-ID',
  'Retry-After',
  'X-RateLimit-Limit',
  'X-RateLimit-Remaining',
  'X-RateLimit-Reset',
].join(', ');

/**
 * The origins to allow, from the `CORS_ORIGIN` list. Credentials are allowed, and a wildcard origin
 * with credentials lets any website call the API as the signed-in user, so `*` (and `null`) are
 * refused at start-up rather than quietly ignored.
 */
export function parseAllowedOrigins(origins: string[]): string[] {
  const clean = origins.map((o) => o.trim()).filter(Boolean);
  for (const origin of clean) {
    if (origin === '*' || origin === 'null') {
      throw new Error(
        `CORS_ORIGIN must list explicit origins; "${origin}" is not allowed because credentials are enabled`,
      );
    }
  }
  return clean;
}

/**
 * CORS plus the shared security headers (every app already mounts this, so one place covers all of
 * them; see `security-headers.ts`).
 *
 * `Access-Control-Allow-*` are sent ONLY for an allowed `Origin`. Before V-W14-2 the methods,
 * headers and `Allow-Credentials: true` went out on every answer regardless; harmless without an
 * allowed origin, but it advertised the policy to every caller and read like a wildcard in a review.
 * `Vary: Origin` is sent whenever the request had an Origin, so a cache never serves one origin's
 * answer to another.
 */
export const corsMiddleware = (origins: string[]) => {
  const allowed = new Set(parseAllowedOrigins(origins));
  return new Elysia({ name: 'cors-middleware' })
    .use(securityHeaders())
    .onRequest(({ request, set }) => {
      const origin = request.headers.get('Origin');
      if (origin) {
        set.headers.Vary = 'Origin';
        if (allowed.has(origin)) {
          set.headers['Access-Control-Allow-Origin'] = origin;
          set.headers['Access-Control-Allow-Credentials'] = 'true';
          set.headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
          set.headers['Access-Control-Allow-Headers'] = ALLOWED_REQUEST_HEADERS;
          set.headers['Access-Control-Expose-Headers'] = EXPOSED_RESPONSE_HEADERS;
          set.headers['Access-Control-Max-Age'] = '86400';
        }
      }

      // A preflight carries no credentials by design, so it is answered HERE, before routing. It
      // used to fall through to the route's own guards: through the gateway, every authenticated
      // path answered a browser preflight with 401 and the browser then refused the real request
      // (found by testing/security-headers.e2e.ts, V-W14-2).
      if (request.method === 'OPTIONS') {
        set.status = 204;
        return new Response(null, { status: 204, headers: set.headers as HeadersInit });
      }
    })
    .options('/*', ({ set }) => {
      set.status = 204;
      return '';
    });
};
