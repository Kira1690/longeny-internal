import { AppError } from '@longeny/errors';
import { createLogger, hmacSign, hmacVerify } from '@longeny/utils';
import Elysia from 'elysia';
import { tagGuard } from './guard-audit.js';
import { requestCtx } from './request-context.js';

const HMAC_MAX_AGE_MS = 30_000; // 30 seconds

const logger = createLogger('hmac');

/**
 * A refused internal call is either a bug (clock skew, a signing mistake) or
 * someone probing, and both need a person to look. The line is stable so an
 * alert can match it; it names the reason and the route, never a signature.
 */
function rejected(
  reason: 'missing_headers' | 'stale_timestamp' | 'bad_signature',
  request: Request,
  serviceName: string | null,
) {
  logger.warn(
    { reason, serviceName, method: request.method, path: new URL(request.url).pathname },
    'HMAC rejected',
  );
}

/**
 * Elysia plugin: verify HMAC signature on incoming inter-service requests.
 * Checks X-Service-Name, X-Timestamp, X-Signature headers.
 * Rejects requests with timestamps older than 30 seconds.
 */
export const verifyHmac = (secret: string) =>
  new Elysia({ name: `verify-hmac-${secret.slice(0, 8)}` })
    // Capture the raw request body exactly once, in the parse phase (before
    // Elysia's default body parser runs). The signature is computed over the
    // raw bytes the caller signed, so we must read them here — reading the
    // stream again in beforeHandle would throw ERR_BODY_ALREADY_USED. We stash
    // the raw string on the store and return the parsed value so downstream
    // body validation still works. 'scoped' keeps this bound to the instance
    // that .use()s the plugin (its /internal routes), not the whole app.
    .onParse({ as: 'scoped' }, async ({ request }) => {
      const raw = await request.text();
      requestCtx(request).rawBody = raw;
      if (!raw) return '';
      const contentType = request.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        try {
          return JSON.parse(raw);
        } catch {
          return raw;
        }
      }
      return raw;
    })
    // 'scoped' so the guard propagates to the routes of the instance that
    // .use()s this plugin. Without it the hook stays local to this (route-less)
    // plugin and the parent's /internal/* routes run unauthenticated.
    // onTransform: the signature is checked BEFORE the body is validated, so an unsigned caller
    // learns nothing about a route's schema (V-W14-2).
    .onTransform(
      { as: 'scoped' },
      tagGuard(
        async ({ request }: { request: Request }) => {
          const ctx = requestCtx(request);
          const serviceName = request.headers.get('X-Service-Name');
          const timestamp = request.headers.get('X-Timestamp');
          const signature = request.headers.get('X-Signature');

          if (!serviceName || !timestamp || !signature) {
            rejected('missing_headers', request, serviceName);
            throw new AppError('Missing HMAC authentication headers', 401, 'UNAUTHORIZED');
          }

          // Replay attack prevention
          // `Number.isFinite`: a non-numeric timestamp made `age` NaN, and `NaN > MAX` is false, so it
          // used to skip this check and rely on the signature alone (V-W14-2).
          const age = Date.now() - Number.parseInt(timestamp, 10);
          if (!Number.isFinite(age) || Math.abs(age) > HMAC_MAX_AGE_MS) {
            rejected('stale_timestamp', request, serviceName);
            throw new AppError('Request timestamp outside acceptable window', 401, 'UNAUTHORIZED');
          }

          const method = request.method.toUpperCase();
          // Path AND query. The signing clients (`createServiceClient`, the gateway
          // proxy) build one string containing both, so verifying over the pathname
          // alone rejected every internal call that carried query parameters — and,
          // worse, would have left those parameters outside the signature on the
          // calls it did accept. `?providerId=` deciding who may read a patient's
          // records is exactly the value that has to be covered.
          const url = new URL(request.url);
          const path = `${url.pathname}${url.search}`;
          // store is a shared singleton and onParse only runs for bodied requests;
          // bodiless methods are always signed over an empty body, so pin them to ''
          // rather than risk reading a previous request's stale rawBody.
          const hasBody = method !== 'GET' && method !== 'HEAD' && method !== 'DELETE';
          const body = hasBody ? (ctx.rawBody ?? '') : '';

          const isValid = hmacVerify(signature, method, path, timestamp, body, secret);

          if (!isValid) {
            rejected('bad_signature', request, serviceName);
            throw new AppError('Invalid HMAC signature', 401, 'UNAUTHORIZED');
          }

          ctx.serviceName = serviceName;
        },
        { kind: 'hmac' },
      ),
    );

/**
 * Utility to create HMAC headers for outbound inter-service requests.
 */
/**
 * Sign an outbound internal request.
 *
 * `path` must be the same string the receiver reconstructs: pathname plus query
 * string, with no origin. Signing less than was sent leaves the rest tamperable.
 */
export function signRequest(
  serviceName: string,
  secret: string,
  method: string,
  path: string,
  body: string,
): Record<string, string> {
  const timestamp = Date.now().toString();
  const signature = hmacSign(method.toUpperCase(), path, timestamp, body, secret);

  return {
    'X-Service-Name': serviceName,
    'X-Timestamp': timestamp,
    'X-Signature': signature,
  };
}
