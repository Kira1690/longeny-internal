/**
 * V-W14-2: response headers, CORS, and the error envelope, on an in-process app (no network).
 * The same headers on the REAL services are asserted by testing/security-headers.e2e.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { AppError } from '@longeny/errors';
import Elysia, { t } from 'elysia';
import {
  SECURITY_HEADERS,
  corsMiddleware,
  errorHandler,
  hstsHeader,
  parseAllowedOrigins,
  requestContext,
  requireAuth,
  requireRole,
} from '../src/index.js';

const ORIGIN = 'https://app.longeny.test';
const app = () =>
  new Elysia()
    .use(errorHandler())
    .use(requestContext())
    .use(corsMiddleware([ORIGIN]))
    .get('/ok', () => ({ ok: true }))
    .post('/body', ({ body }) => body, { body: t.Object({ a: t.String() }) })
    .get('/boom', () => {
      throw new Error('SELECT * FROM users WHERE password = hunter2 at /srv/app/secret.ts:12');
    })
    .get('/pg-uuid', () => {
      throw Object.assign(new Error('invalid input syntax for type uuid: "x"'), {
        name: 'PostgresError',
        code: '22P02',
      });
    })
    .get('/pg-wrapped', () => {
      throw Object.assign(new Error('Failed query: select ...'), {
        cause: Object.assign(new Error('value too long'), { name: 'PostgresError', code: '22001' }),
      });
    })
    .get('/pg-constraint', () => {
      throw Object.assign(new Error('duplicate key'), { name: 'PostgresError', code: '23505' });
    })
    .get('/down', () => {
      throw Object.assign(new Error('Unable to connect. Is the computer able to access the url?'), {
        code: 'ConnectionRefused',
      });
    })
    .get('/app-error', () => {
      throw new AppError('nope', 409, 'CONFLICT');
    });

const call = (path: string, init: RequestInit = {}) =>
  app().handle(new Request(`http://localhost${path}`, init));

describe('security headers', () => {
  test('present on a normal answer', async () => {
    const r = await call('/ok');
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) expect(r.headers.get(k)).toBe(v);
    expect(r.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(r.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(r.headers.get('X-Frame-Options')).toBe('DENY');
    expect(r.headers.get('Content-Security-Policy')).toBe("frame-ancestors 'none'");
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    expect(r.headers.get('Permissions-Policy')).toContain('camera=()');
  });
  test('present on a 404, a 400, a 500 and a thrown AppError', async () => {
    for (const [path, init] of [
      ['/nope', {}],
      ['/body', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }],
      ['/boom', {}],
      ['/app-error', {}],
    ] as Array<[string, RequestInit]>) {
      const r = await call(path, init);
      expect(r.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(r.headers.get('Cache-Control')).toBe('no-store');
      expect(r.headers.get('X-Frame-Options')).toBe('DENY');
    }
  });
  test('no framework or version is announced', async () => {
    const r = await call('/ok');
    expect(r.headers.get('Server')).toBeNull();
    expect(r.headers.get('X-Powered-By')).toBeNull();
  });
  test('HSTS only when configured', () => {
    expect(hstsHeader(undefined)).toBeNull();
    expect(hstsHeader('0')).toBeNull();
    expect(hstsHeader('abc')).toBeNull();
    expect(hstsHeader('-5')).toBeNull();
    expect(hstsHeader('31536000')).toBe('max-age=31536000; includeSubDomains');
  });
});

describe('CORS', () => {
  test('an allowed origin gets the policy, credentials and Vary', async () => {
    const r = await call('/ok', { headers: { Origin: ORIGIN } });
    expect(r.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
    expect(r.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    expect(r.headers.get('Vary')).toBe('Origin');
    expect(r.headers.get('Access-Control-Allow-Headers')).toContain('X-Active-Profile-Id');
    expect(r.headers.get('Access-Control-Allow-Headers')).not.toContain('X-Signature');
    expect(r.headers.get('Access-Control-Expose-Headers')).toContain('Retry-After');
  });
  test('another origin gets nothing it could use, but still Vary', async () => {
    const r = await call('/ok', { headers: { Origin: 'https://evil.test' } });
    expect(r.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(r.headers.get('Access-Control-Allow-Credentials')).toBeNull();
    expect(r.headers.get('Access-Control-Allow-Methods')).toBeNull();
    expect(r.headers.get('Vary')).toBe('Origin');
  });
  test('no Origin header: no CORS headers at all', async () => {
    const r = await call('/ok');
    expect(r.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(r.headers.get('Access-Control-Allow-Credentials')).toBeNull();
  });
  test('a prefix or suffix of an allowed origin is not allowed', async () => {
    for (const o of [
      `${ORIGIN}.evil.test`,
      `x${ORIGIN}`,
      ORIGIN.replace('https', 'http'),
      `${ORIGIN}/`,
    ]) {
      const r = await call('/ok', { headers: { Origin: o } });
      expect(r.headers.get('Access-Control-Allow-Origin')).toBeNull();
    }
  });
  test('preflight: allowed origin 204 with the policy, other origin 204 with none', async () => {
    const ok = await call('/anything', { method: 'OPTIONS', headers: { Origin: ORIGIN } });
    expect(ok.status).toBe(204);
    expect(ok.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
    const bad = await call('/anything', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.test' },
    });
    expect(bad.status).toBe(204);
    expect(bad.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
  test('wildcard and null origins are refused at start-up (credentials are on)', () => {
    expect(() => parseAllowedOrigins(['*'])).toThrow();
    expect(() => parseAllowedOrigins(['https://a.test', ' * '])).toThrow();
    expect(() => parseAllowedOrigins(['null'])).toThrow();
    expect(() => corsMiddleware(['*'])).toThrow();
    expect(parseAllowedOrigins([' https://a.test ', ''])).toEqual(['https://a.test']);
  });
});

describe('error envelope', () => {
  const envelope = (b: Record<string, unknown>) => {
    expect(b.success).toBe(false);
    expect(typeof (b.error as { code: string }).code).toBe('string');
    expect(b.meta).toBeDefined();
  };

  test('an unexpected error is a generic 500 with no message, stack, SQL or path', async () => {
    const r = await call('/boom');
    const text = await r.text();
    expect(r.status).toBe(500);
    envelope(JSON.parse(text));
    for (const leak of ['SELECT', 'hunter2', 'secret.ts', 'at ', '/srv', 'Error:']) {
      expect(text).not.toContain(leak);
    }
    expect(JSON.parse(text).error.code).toBe('INTERNAL_ERROR');
  });
  test('Postgres data exceptions (class 22) are the caller’s mistake: 400, nothing leaked', async () => {
    for (const path of ['/pg-uuid', '/pg-wrapped']) {
      const r = await call(path);
      const text = await r.text();
      expect(r.status).toBe(400);
      expect(JSON.parse(text).error.code).toBe('VALIDATION_ERROR');
      expect(text).not.toContain('uuid');
      expect(text).not.toContain('Failed query');
    }
  });
  test('other database errors stay 500: a constraint violation is not blamed on the caller', async () => {
    const r = await call('/pg-constraint');
    expect(r.status).toBe(500);
    expect(await r.text()).not.toContain('duplicate');
  });
  test('an unreachable dependency is a clean 503 naming no host', async () => {
    const r = await call('/down');
    const text = await r.text();
    expect(r.status).toBe(503);
    expect(JSON.parse(text).error.code).toBe('UPSTREAM_UNAVAILABLE');
    expect(text).not.toContain('connect');
  });
  test('AppError keeps its status and code', async () => {
    const r = await call('/app-error');
    expect(r.status).toBe(409);
    expect((await r.json()).error.code).toBe('CONFLICT');
  });
  test('malformed JSON is 400, a schema miss is 400 with field names only', async () => {
    const bad = await call('/body', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"a": ',
    });
    expect(bad.status).toBe(400);
    const miss = await call('/body', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: 5, secret: 'do-not-echo' }),
    });
    const text = await miss.text();
    expect(miss.status).toBe(400);
    expect(text).not.toContain('do-not-echo');
  });
});

describe('guards run before body validation', () => {
  const guarded = () =>
    new Elysia()
      .use(errorHandler())
      .use(requestContext())
      .use(
        new Elysia()
          .use(requireAuth())
          .use(requireRole('admin' as never))
          .post('/x', ({ body }) => body, { body: t.Object({ a: t.String() }) }),
      );
  test('no token + an invalid body is 401, not a 400 that describes the schema', async () => {
    const r = await guarded().handle(
      new Request('http://localhost/x', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    );
    expect(r.status).toBe(401);
    const text = await r.text();
    expect(text).not.toContain('"a"');
    expect(JSON.parse(text).error.code).toBe('UNAUTHORIZED');
  });
  test('a garbage token + an invalid body is 401 INVALID_TOKEN', async () => {
    process.env.JWT_ACCESS_SECRET ??= 'unit-test-secret';
    const r = await guarded().handle(
      new Request('http://localhost/x', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: 'Bearer not.a.token' },
        body: '{}',
      }),
    );
    expect(r.status).toBe(401);
    expect((await r.json()).error.code).toBe('INVALID_TOKEN');
  });
});

describe('preflight is answered before the route guards', () => {
  test('OPTIONS on an authenticated route is 204, not 401', async () => {
    const guarded = new Elysia()
      .use(errorHandler())
      .use(requestContext())
      .use(corsMiddleware([ORIGIN]))
      .use(new Elysia().use(requireAuth()).get('/secret', () => ({ secret: 1 })));
    const pre = await guarded.handle(
      new Request('http://localhost/secret', {
        method: 'OPTIONS',
        headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'GET' },
      }),
    );
    expect(pre.status).toBe(204);
    expect(pre.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
    expect(pre.headers.get('X-Content-Type-Options')).toBe('nosniff');
    const real = await guarded.handle(
      new Request('http://localhost/secret', { headers: { Origin: ORIGIN } }),
    );
    expect(real.status).toBe(401);
    expect(real.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
  });
});

afterEach(() => {});
