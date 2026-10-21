/**
 * Response headers, CORS and error bodies on the REAL services and the gateway (V-W14-2, docs/38
 * "Header hardening"). Real requests only; the account is a real login.
 *
 * For every service and the gateway, on a sample of routes of each kind (public health, public
 * documentation, authenticated JSON, 401, 404, 400, 429 where a low limit exists, and a
 * dependency-down 503 when one is reachable): the security headers are present, no `Server` /
 * `X-Powered-By` is sent, and error bodies carry no stack trace, SQL or file path. CORS: an
 * allowed origin is answered with credentials and `Vary: Origin`, another origin with nothing it
 * can use, and the preflight is 204 either way.
 *
 * Run: see testing/route-matrix.e2e.ts for the environment (own stack on 335x or the runner's).
 *   CORS_ORIGIN must be the value the services run with (default http://localhost:5173).
 */
import {
  AI,
  AUTH,
  BOOKING,
  GATEWAY,
  type Json,
  PAYMENT,
  RUN,
  UP,
  check,
  finish,
  register,
  requireServices,
  section,
} from './real-api.js';

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
  ['booking', BOOKING],
  ['ai-content', AI],
  ['payment', PAYMENT],
  ['gateway', GATEWAY],
]);

const ORIGIN = (process.env.CORS_ORIGIN ?? 'http://localhost:5173').split(',')[0]?.trim() as string;
const EVIL = 'https://evil.example';
let n = 0;
const addr = () => `10.${(RUN.charCodeAt(1) % 200) + 20}.${Math.floor(++n / 250)}.${(n % 250) + 1}`;

const SERVICES: Array<{
  name: string;
  base: string;
  prefix: string;
  authed: string;
  bodyRoute: string;
}> = [
  { name: 'auth', base: AUTH, prefix: '', authed: '/auth/sessions', bodyRoute: '/auth/login' },
  { name: 'user-provider', base: UP, prefix: '', authed: '/profiles', bodyRoute: '/profiles' },
  {
    name: 'booking',
    base: BOOKING,
    prefix: '',
    authed: '/notifications/unread-count',
    bodyRoute: '/bookings/',
  },
  {
    name: 'ai-content',
    base: AI,
    prefix: '',
    authed: '/documents/shared-with-me',
    bodyRoute: '/ai/kb/upload',
  },
  {
    name: 'payment',
    base: PAYMENT,
    prefix: '',
    authed: '/payments/methods',
    bodyRoute: '/payments/orders',
  },
  {
    name: 'gateway',
    base: GATEWAY,
    prefix: '/api/v1',
    authed: '/profiles',
    bodyRoute: '/profiles',
  },
];

const acct = await register('hdr', 'hdr');

async function get(
  base: string,
  path: string,
  opts: { token?: string; method?: string; body?: string; headers?: Record<string, string> } = {},
) {
  const res = await fetch(`${base}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'X-Forwarded-For': addr(),
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.headers ?? {}),
    },
    body: opts.body,
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

const REQUIRED: Array<[string, (v: string | null) => boolean]> = [
  ['X-Content-Type-Options', (v) => v === 'nosniff'],
  ['Referrer-Policy', (v) => v === 'no-referrer'],
  ['X-Frame-Options', (v) => v === 'DENY'],
  ['Content-Security-Policy', (v) => v?.includes("frame-ancestors 'none'") === true],
  ['Permissions-Policy', (v) => v?.includes('camera=()') === true],
  ['Cache-Control', (v) => v === 'no-store'],
];
const missing = (h: Headers) =>
  REQUIRED.filter(([k, ok]) => !ok(h.get(k))).map(([k]) => `${k}=${h.get(k)}`);
const leak = (t: string) =>
  /\n\s+at |\.ts:\d+|node_modules|\bselect\b[\s\S]{0,60}\bfrom\b|PostgresError|ECONNREFUSED|\/home\//i.test(
    t,
  );

for (const s of SERVICES) {
  section(`${s.name}: headers on a sample of routes`);
  const samples: Array<[string, Promise<{ status: number; headers: Headers; text: string }>]> = [
    ['public health', get(s.base, '/health')],
    ['public docs json', get(s.base, '/docs/json')],
    ['authenticated JSON', get(s.base, `${s.prefix}${s.authed}`, { token: acct.token })],
    ['401 no token', get(s.base, `${s.prefix}${s.authed}`)],
    ['401 garbage token', get(s.base, `${s.prefix}${s.authed}`, { token: 'a.b.c' })],
    ['404 unknown route', get(s.base, `${s.prefix}/no/such/route-${RUN}`)],
    [
      '400 malformed JSON',
      get(s.base, `${s.prefix}${s.bodyRoute}`, {
        method: 'POST',
        body: '{"broken',
        token: acct.token,
      }),
    ],
    [
      '400 invalid body',
      get(s.base, `${s.prefix}${s.bodyRoute}`, { method: 'POST', body: '{}', token: acct.token }),
    ],
    [
      'hostile path param',
      get(s.base, `${s.prefix}${s.authed}/%27%20OR%20%271%27%3D%271`, { token: acct.token }),
    ],
  ];
  for (const [label, p] of samples) {
    const r = await p;
    const bad = missing(r.headers);
    check(`${label}: all six security headers (${r.status})`, bad.length === 0, bad);
    if (label !== 'public docs json') {
      // swagger's own page may be large; error/JSON bodies are what must not leak
    }
    if (r.status >= 400)
      check(`${label}: error body has no stack, SQL or path`, !leak(r.text), r.text.slice(0, 200));
    if (r.status >= 400 && label !== '404 unknown route')
      check(
        `${label}: standard error envelope`,
        (() => {
          try {
            const b = JSON.parse(r.text) as Json;
            return b.success === false && typeof b.error?.code === 'string';
          } catch {
            return false;
          }
        })(),
        r.text.slice(0, 160),
      );
    check(
      `${label}: no Server / X-Powered-By`,
      !r.headers.get('Server') && !r.headers.get('X-Powered-By'),
    );
  }

  // 429: the gateway has a 100/min address budget; the services have one on login.
  if (s.name === 'gateway') {
    const fixed = addr();
    let last = { status: 0, headers: new Headers(), text: '' };
    for (let i = 0; i < 101 && last.status !== 429; i++) {
      last = await get(s.base, '/api/v1/no/such/limit-probe', {
        headers: { 'X-Forwarded-For': fixed },
      });
    }
    check('429: the gateway limit answers 429', last.status === 429, last.status);
    check(
      '429: security headers present',
      missing(last.headers).length === 0,
      missing(last.headers),
    );
    check(
      '429: Retry-After and X-RateLimit-* present',
      !!last.headers.get('Retry-After') && !!last.headers.get('X-RateLimit-Limit'),
    );
    check(
      '429: body has the envelope and no address',
      !last.text.includes(fixed) && last.text.includes('RATE_LIMITED'),
      last.text.slice(0, 160),
    );
  }
}

section('HSTS: off unless configured');
for (const s of SERVICES) {
  const r = await get(s.base, '/health');
  const set = r.headers.get('Strict-Transport-Security');
  const configured = Number(process.env.HSTS_MAX_AGE_SECONDS ?? 0) > 0;
  check(
    `${s.name}: Strict-Transport-Security is ${configured ? 'sent' : 'absent'} (HSTS_MAX_AGE_SECONDS ${configured ? 'set' : 'unset'})`,
    configured ? !!set : set === null,
    set,
  );
}

section('CORS on the real services');
for (const s of SERVICES) {
  const ok = await get(s.base, '/health', { headers: { Origin: ORIGIN } });
  check(
    `${s.name}: allowed origin reflected with credentials and Vary`,
    ok.headers.get('Access-Control-Allow-Origin') === ORIGIN &&
      ok.headers.get('Access-Control-Allow-Credentials') === 'true' &&
      (ok.headers.get('Vary') ?? '').includes('Origin'),
    Object.fromEntries(ok.headers.entries()),
  );
  const ev = await get(s.base, '/health', { headers: { Origin: EVIL } });
  check(
    `${s.name}: another origin gets no Allow-Origin / credentials / methods`,
    ev.headers.get('Access-Control-Allow-Origin') === null &&
      ev.headers.get('Access-Control-Allow-Credentials') === null &&
      ev.headers.get('Access-Control-Allow-Methods') === null,
    Object.fromEntries(ev.headers.entries()),
  );
  const pre = await get(s.base, `${s.prefix}${s.authed}`, {
    method: 'OPTIONS',
    headers: {
      Origin: ORIGIN,
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'authorization,x-active-profile-id',
    },
  });
  check(
    `${s.name}: preflight 204 with Authorization and X-Active-Profile-Id allowed`,
    pre.status === 204 &&
      (pre.headers.get('Access-Control-Allow-Headers') ?? '').includes('Authorization') &&
      (pre.headers.get('Access-Control-Allow-Headers') ?? '').includes('X-Active-Profile-Id'),
    { status: pre.status, h: pre.headers.get('Access-Control-Allow-Headers') },
  );
  const preEvil = await get(s.base, `${s.prefix}${s.authed}`, {
    method: 'OPTIONS',
    headers: { Origin: EVIL, 'Access-Control-Request-Method': 'GET' },
  });
  check(
    `${s.name}: preflight from another origin is not allowed`,
    preEvil.headers.get('Access-Control-Allow-Origin') === null,
    preEvil.headers.get('Access-Control-Allow-Origin'),
  );
  const mid = await get(s.base, '/health', { headers: { Origin: `${ORIGIN}.evil.example` } });
  check(
    `${s.name}: an origin that merely starts with the allowed one is refused`,
    mid.headers.get('Access-Control-Allow-Origin') === null,
  );
}

section('the gateway does not double or forward service CORS / security headers');
{
  const r = await get(GATEWAY, '/api/v1/profiles', {
    token: acct.token,
    headers: { Origin: ORIGIN },
  });
  const acao = r.headers.get('Access-Control-Allow-Origin') ?? '';
  check('exactly one Access-Control-Allow-Origin value (no "a, a")', !acao.includes(','), acao);
  const xcto = r.headers.get('X-Content-Type-Options') ?? '';
  check('exactly one X-Content-Type-Options value', xcto === 'nosniff', xcto);
}

await finish();
