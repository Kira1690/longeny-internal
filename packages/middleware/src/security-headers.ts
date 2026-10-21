import Elysia from 'elysia';

/**
 * Response headers every service and the gateway send (V-W14-2, docs/38 section "Header hardening").
 *
 * All of these are for a JSON API that no browser should render, frame, sniff, cache or leak the
 * address of. They are set in `onRequest`, so they are present on every answer: handler results,
 * 4xx/5xx envelopes, 404s, 429s, and CORS preflights.
 *
 * - `X-Content-Type-Options: nosniff`   a JSON body is never reinterpreted as script or HTML.
 * - `Referrer-Policy: no-referrer`      links followed from a page that shows API output leak no URL.
 * - `X-Frame-Options: DENY` and CSP `frame-ancestors 'none'`   nothing here is meant to be framed.
 *   Only `frame-ancestors` is sent as CSP: the gateway serves Swagger UI, which a stricter policy breaks.
 * - `Permissions-Policy`                the minimum: no camera, microphone, geolocation or payment API.
 * - `Cache-Control: no-store`           responses carry personal health data; no browser, proxy or CDN
 *   keeps a copy. A handler that sets its own Cache-Control (an event stream) overrides it.
 * - `Strict-Transport-Security`         ONLY when `HSTS_MAX_AGE_SECONDS` > 0. TLS ends at the load
 *   balancer, so the service cannot tell; the operator turns it on once the HTTPS listener serves the
 *   real domain. Sent over plain HTTP it is ignored by browsers, but an HSTS header on a hostname that
 *   cannot serve TLS locks users out, hence off by default.
 *
 * Nothing here names the framework or version: Elysia sends no `Server`/`X-Powered-By`.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Cache-Control': 'no-store',
};

/** `Strict-Transport-Security` value for the configured max-age, or null when HSTS is off. */
export function hstsHeader(raw: string | undefined = Bun.env.HSTS_MAX_AGE_SECONDS): string | null {
  const seconds = Number(raw ?? 0);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return `max-age=${Math.floor(seconds)}; includeSubDomains`;
}

export const securityHeaders = () =>
  new Elysia({ name: 'security-headers' }).onRequest(({ set }) => {
    Object.assign(set.headers, SECURITY_HEADERS);
    const hsts = hstsHeader();
    if (hsts) set.headers['Strict-Transport-Security'] = hsts;
  });
