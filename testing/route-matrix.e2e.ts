/**
 * Cross-service negative matrix (V-W14-2, docs/38). ZERO MOCK / ZERO STUB / ZERO SEEDING.
 *
 * The route list is NOT written here: it is read from the COMPILED route table of every service
 * (`scripts/security-routes.ts`, one process per service), with the guards that protect each route
 * (`auditGuards`: auth, role, permission, HMAC). A route added tomorrow is tested tomorrow.
 *
 * Every actor is real: accounts register and log in through auth-service; the revoked token is a
 * real login followed by the real POST /auth/logout; the expired token is a real login on a
 * short-lived auth instance (JWT_ACCESS_EXPIRY=1s) that is allowed to age. The only hand-made
 * tokens are the forgeries (wrong secret, edited payload, alg none), which exist to be refused.
 *
 * For EVERY route (not /health, /docs, not HMAC /internal, those have their own section):
 *   A. no token                          -> 401 (public routes, declared below, are not 5xx)
 *   B. garbage / malformed Authorization -> 401
 *   C. forged tokens x4                  -> 401 (wrong secret, edited payload, alg none, expired)
 *   D. revoked token (real logout)       -> 401 TOKEN_REVOKED
 *   E. a real account that lacks the guard's role/permission (the oracle is the route's own guard
 *      list against the claims of the real token)           -> 403
 *   F. every response for a real user: never 5xx, no stack trace, no SQL, standard envelope
 *   G. wrong method                      -> 404/405, never 2xx/5xx
 *   H. malformed JSON body               -> 400 (never 5xx) on POST/PUT/PATCH
 *   I. non-uuid / hostile path params    -> never 5xx
 * HMAC /internal routes: unsigned, bad signature, stale and non-numeric timestamp -> 401; a valid
 * signature on a non-existent target of a read route -> not 5xx; never reachable through the gateway.
 * The same battery runs through the GATEWAY for every route it exposes (and the gateway's own
 * forged identity headers are shown to change nothing).
 *
 * Run (own stack: scripts/security-stack.sh up; or the runner's ports):
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3351 TEST_BASE_URL=http://localhost:3352 BOOKING_URL=http://localhost:3353 \
 *   AI_CONTENT_URL=http://localhost:3354 PAYMENT_URL=http://localhost:3355 GATEWAY_URL=http://localhost:3350 \
 *   bun run testing/route-matrix.e2e.ts
 * Needs TRUSTED_PROXY_CIDRS=127.0.0.1/32,::1/128 on the gateway and services (the suite gives each
 * request its own X-Forwarded-For so no address budget is spent; docs/38).
 */
import { createHmac } from 'node:crypto';
import { resolve } from 'node:path';
import jwt from 'jsonwebtoken';
import {
  http,
  AI,
  AUTH,
  BOOKING,
  GATEWAY,
  HMAC_SECRET,
  type Json,
  PASSWORD,
  PAYMENT,
  RUN,
  UP,
  check,
  claims,
  finish,
  hmac,
  loginFull,
  loginSuperAdmin,
  logout,
  onCleanup,
  register,
  requireServices,
  section,
  sha256,
  skip,
  withPermissions,
} from './real-api.js';

const REPO = resolve(import.meta.dir, '..');

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
  ['booking', BOOKING],
  ['ai-content', AI],
  ['payment', PAYMENT],
  ['gateway', GATEWAY],
]);

// ── what is public on purpose ────────────────────────────────────────────────

/** Routes that answer without a token ON PURPOSE. Anything else without a token must be 401. */
const PUBLIC: Record<string, RegExp[]> = {
  auth: [
    /^POST \/auth\/(register|login|refresh|logout|google|oauth\/google|verify-email|forgot-password|reset-password|verify-token)$/,
  ],
  payment: [/^POST \/payments\/webhooks\/(stripe|razorpay)$/],
  'user-provider': [
    /^GET \/providers(\/categories|\/:id|\/:id\/(slots|programs|products|availability))?$/,
    /^GET \/marketplace\//,
    /^(GET|POST) \/consent\/verify$/,
    /^POST \/consent\/decline$/,
  ],
  booking: [],
  'ai-content': [],
};
/** Why each public family is public (printed, and the reviewer's checklist). */
const PUBLIC_WHY: Record<string, string> = {
  auth: 'credentials in, tokens out; each is limited (login 5/15min) and answers 4xx to bad input',
  payment: 'provider webhooks: authenticated by the provider signature, not a bearer token',
  'user-provider':
    'public provider directory + marketplace browse; verified-consent links (token in the link)',
};
/**
 * Routes that end the caller's session or account. They run with a throwaway account made for the
 * call (a shared one would be signed out, and the rest of the matrix with it).
 */
const DESTRUCTIVE =
  /^(POST \/auth\/logout(-all)?|DELETE \/users\/me|DELETE \/users\/me\/gdpr-erase|DELETE \/auth\/sessions\/:id)$/;
/** Routes that read no JSON body at all (so a malformed one cannot be a 400). */
const NO_JSON_BODY =
  /^(POST \/auth\/logout(-all)?|PATCH \/notifications\/read-all|POST \/users\/me\/(avatar|data-export\/(portable|complete)|onboarding\/complete))$/;
const isPublic = (service: string, method: string, path: string) =>
  (PUBLIC[service] ?? []).some((re) => re.test(`${method} ${path}`));

/**
 * Write routes that legitimately answer 2xx to a real user sending an empty body / unknown id
 * (nothing is created or changed, or only the caller's own state). Anything else that answers 2xx
 * to a write with nothing to act on is a finding.
 */
const WRITE_2XX_OK: RegExp[] = [
  /^POST \/auth\/logout(-all)?$/,
  /^POST \/auth\/verify-token$/,
  /^POST \/auth\/forgot-password$/, // always 200: it must not reveal whether the account exists
  /^POST \/users\/me\/data-export\/complete$/,
  /^PATCH \/notifications\/read-all$/,
  /^POST \/notifications\/push-token$/,
  /^PUT \/notifications\/preferences$/,
  /^DELETE \/notifications\/(:id|push-token\/:deviceId)$/,
  /^PATCH \/notifications\/:id\/read$/,
  // optional-fields-only self updates: an empty body changes nothing
  /^PUT \/users\/me(\/health-profile|\/preferences)?$/,
];
/**
 * KNOWN, recorded in docs/38 and plan/rro/week-10-gaps.md: self-service destructive routes that
 * act on a bare access token with no confirmation. Pinned here so a new one cannot appear unseen.
 */
const KNOWN_DESTRUCTIVE_2XX = [
  /^POST \/users\/me\/(avatar|onboarding\/complete) -> 200$/, // G-row: accepted with nothing to act on
  /^POST \/users\/me\/data-export\/(portable|complete) -> 200$/, // a read / a no-op, by design

  /^DELETE \/users\/me -> 200$/,
  /^DELETE \/users\/me\/gdpr-erase -> 201$/,
  /^DELETE \/auth\/sessions\/:id -> 200$/,
];

// ── routes ───────────────────────────────────────────────────────────────────

interface Route {
  service: string;
  method: string;
  path: string;
  auth: boolean;
  optionalAuth: boolean;
  roles: string[][];
  permissions: string[][];
  hmac: boolean;
}
const SERVICES: Array<[string, string]> = [
  ['auth', AUTH],
  ['user-provider', UP],
  ['booking', BOOKING],
  ['ai-content', AI],
  ['payment', PAYMENT],
];
const urlOf = Object.fromEntries(SERVICES);

async function dump(service: string): Promise<Route[]> {
  const proc = Bun.spawn(['bun', 'run', 'scripts/security-routes.ts', service], {
    cwd: REPO,
    env: process.env,
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const out = await new Response(proc.stdout).text();
  const line = out
    .split('\n')
    .reverse()
    .find((l) => l.startsWith('['));
  if (!line) throw new Error(`no route table from ${service}`);
  return JSON.parse(line) as Route[];
}

section('0. the route tables (compiled, per service)');
const tables = new Map<string, Route[]>();
await Promise.all(
  SERVICES.map(async ([s]) => {
    tables.set(s, await dump(s));
  }),
);
const skipRoute = (r: Route) =>
  /^\/(health|docs)(\/|$)/.test(r.path) || r.path.startsWith('/internal/');
const matrixRoutes = new Map<string, Route[]>();
const internalRoutes = new Map<string, Route[]>();
for (const [s] of SERVICES) {
  const all = tables.get(s) as Route[];
  matrixRoutes.set(
    s,
    all.filter((r) => !skipRoute(r) && !r.hmac),
  );
  internalRoutes.set(
    s,
    all.filter((r) => r.path.startsWith('/internal/') || r.hmac),
  );
  console.log(
    `  ${s.padEnd(14)} ${all.length} routes: ${matrixRoutes.get(s)?.length} in the matrix, ${internalRoutes.get(s)?.length} HMAC internal, ${all.length - (matrixRoutes.get(s)?.length ?? 0) - (internalRoutes.get(s)?.length ?? 0)} health/docs`,
  );
}
check(
  'every service produced a route table',
  SERVICES.every(([s]) => (matrixRoutes.get(s)?.length ?? 0) > 5),
);
// A route outside /internal that carries an HMAC guard would be tested in the wrong section.
check(
  'no non-/internal route is HMAC-guarded (the matrix would skip it)',
  SERVICES.every(([s]) =>
    (tables.get(s) as Route[]).every((r) => !r.hmac || r.path.startsWith('/internal/')),
  ),
);

// ── OpenAPI request bodies: a schema-valid body lets a guard be exercised past validation ──────

const specs = new Map<string, Json>();
await Promise.all(
  SERVICES.map(async ([s, base]) => {
    try {
      specs.set(s, await (await fetch(`${base}/docs/json`)).json());
    } catch {
      specs.set(s, { paths: {} });
    }
  }),
);
function sample(schema: Json, spec: Json, depth = 0): unknown {
  if (!schema || depth > 5) return {};
  if (schema.$ref) {
    const name = String(schema.$ref).split('/').pop() as string;
    return sample(spec.components?.schemas?.[name], spec, depth + 1);
  }
  if (schema.enum?.length) return schema.enum[0];
  if (schema.anyOf?.length) return sample(schema.anyOf[0], spec, depth + 1);
  if (schema.oneOf?.length) return sample(schema.oneOf[0], spec, depth + 1);
  if (schema.allOf?.length) {
    return Object.assign({}, ...schema.allOf.map((x: Json) => sample(x, spec, depth + 1)));
  }
  switch (schema.type) {
    case 'string':
      if (schema.format === 'uuid') return crypto.randomUUID();
      if (schema.format === 'email') return `rmx-${RUN}@longeny.test`;
      if (schema.format === 'date-time') return new Date().toISOString();
      if (schema.format === 'date') return new Date().toISOString().slice(0, 10);
      return 'x'.repeat(Math.max(schema.minLength ?? 1, 1));
    case 'integer':
    case 'number':
      return schema.minimum ?? 1;
    case 'boolean':
      return true;
    case 'array':
      return schema.minItems ? [sample(schema.items, spec, depth + 1)] : [];
    default: {
      const out: Record<string, unknown> = {};
      const required: string[] = schema.required ?? [];
      for (const [k, v] of Object.entries<Json>(schema.properties ?? {})) {
        if (required.includes(k)) out[k] = sample(v, spec, depth + 1);
      }
      return out;
    }
  }
}
/** A body the route's documented schema accepts, or undefined when the route documents none. */
function validBody(route: { service: string; method: string; path: string }): unknown {
  const spec = specs.get(route.service);
  const op =
    spec?.paths?.[route.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}')]?.[route.method.toLowerCase()];
  const schema = op?.requestBody?.content?.['application/json']?.schema;
  return schema ? sample(schema, spec) : undefined;
}

// ── plumbing ─────────────────────────────────────────────────────────────────

const uuid = () => crypto.randomUUID();
const fillPath = (p: string, value: () => string = uuid) =>
  p.replace(/:[A-Za-z0-9_]+/g, () => value()).replace(/\*/g, 'x');
let sent = 0;
// Per-run second octet: addresses are keyed in Redis for 15 minutes (login budget), so a re-run
// within the window must not reuse the previous run's addresses.
const RUN_OCTET = Math.floor(Math.random() * 190) + 20;
const RUN_OCTET3 = Math.floor(Math.random() * 40);
/** A fresh forwarded address every request: no address budget is ever the thing under test. */
const nextAddress = () => {
  sent++;
  return `10.${RUN_OCTET}.${(RUN_OCTET3 + Math.floor(sent / 250)) % 250}.${(sent % 250) + 1}`;
};

/** A dependency that is down (e.g. the Python agent) is a clean 503, not a bug: not a "5xx finding". */
const serverFault = (r: { status: number; body: Json }) =>
  r.status >= 500 && r.body?.error?.code !== 'UPSTREAM_UNAVAILABLE';

interface Out {
  status: number;
  text: string;
  body: Json;
  headers: Headers;
}
async function send(
  base: string,
  method: string,
  path: string,
  opts: {
    token?: string | null;
    body?: unknown;
    raw?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<Out> {
  for (let attempt = 0; ; attempt++) {
    const r = await http(
      method,
      path,
      opts.token,
      opts.raw !== undefined ? opts.raw : opts.body,
      base,
      { 'X-Forwarded-For': nextAddress(), ...(opts.headers ?? {}) },
    );
    // An account budget (120/min on the older limiters) is not what this suite measures: wait it out.
    if (r.status === 429 && attempt < 3) {
      const wait = Math.min(Number(r.headers.get('Retry-After') ?? 5), 30);
      await Bun.sleep(wait * 1000 + 200);
      continue;
    }
    return r;
  }
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (i < items.length) {
        const item = items[i++] as T;
        await fn(item);
      }
    }),
  );
}

// ── actors ───────────────────────────────────────────────────────────────────

const sharedTokens = new Set<string>();
const lastUse = new Map<string, string>();
const history = new Map<string, string[]>();
const sharedRevokedBy = new Map<string, string>();
section('1. actors (all real logins)');
const sup = await loginSuperAdmin();
// A pool of plain users: the older per-account limiters (120/min) do not scale with the runner's
// multiplier, and one account would spend them long before the matrix ends.
const POOL = 10;
const plains = await Promise.all(
  Array.from({ length: POOL }, (_, i) => register(`plain${i}`, 'rmx')),
);
for (const p of plains) sharedTokens.add(p.token);
let rr = 0;
const plainToken = () => (plains[rr++ % POOL] as (typeof plains)[number]).token;
async function disposableToken(): Promise<string> {
  const a = await register(`tmp${Math.random().toString(36).slice(2, 8)}`, 'rmx');
  return a.token;
}
const lowercaseAccount = await register('lowercase', 'rmx');
const plainClaims = claims(plains[0]?.token as string);
check(
  'a plain registered user holds role user and a small permission set',
  (plainClaims.roles ?? [plainClaims.role]).join() === 'user' &&
    Array.isArray(plainClaims.permissions),
  { roles: plainClaims.roles, perms: plainClaims.permissions },
);

// bare: a custom role holding NO permission at all.
const bareAccount = await register('bare', 'rmx');
let bareToken: string | null = null;
try {
  bareToken = await withPermissions(sup, bareAccount, [], 'bare');
} catch (e) {
  console.log(`  (bare account not available: ${String(e).slice(0, 120)})`);
}
check('a role with no permissions can be built through the real RBAC routes', bareToken !== null);
if (bareToken) sharedTokens.add(bareToken);
const bareClaims = bareToken ? claims(bareToken) : null;

// revoked: real login, real logout.
const revokedAccount = await register('revoked', 'rmx');
const revokedLogin = await loginFull(revokedAccount.email, PASSWORD);
const out1 = await logout(revokedLogin.accessToken);
check('a token is revoked through the real POST /auth/logout', out1.status === 200, out1.body);
const revokedToken = revokedLogin.accessToken;

// expired: real login on a short-lived auth instance, then wait.
const SHORT_PORT = Number(process.env.RM_SHORT_AUTH_PORT ?? 3356);
const shortProc = Bun.spawn(['bun', 'src/index.ts'], {
  cwd: resolve(REPO, 'apps/auth-service'),
  env: {
    ...process.env,
    AUTH_SERVICE_PORT: String(SHORT_PORT),
    JWT_ACCESS_EXPIRY: '1s',
    LOGIN_RATE_LIMIT_MAX: '1000',
  },
  stdout: 'ignore',
  stderr: 'ignore',
});
onCleanup(async () => {
  shortProc.kill();
});
let shortUp = false;
for (let i = 0; i < 40 && !shortUp; i++) {
  await Bun.sleep(500);
  shortUp = (await fetch(`http://localhost:${SHORT_PORT}/health`).catch(() => null))?.ok ?? false;
}
check('a short-lived auth instance (JWT_ACCESS_EXPIRY=1s) is up', shortUp);
const expiredAccount = await register('expired', 'rmx');
const shortLogin = await http(
  'POST',
  '/auth/login',
  null,
  { email: expiredAccount.email, password: PASSWORD },
  `http://localhost:${SHORT_PORT}`,
  { 'X-Forwarded-For': nextAddress() },
);
const expiredToken: string = shortLogin.body?.data?.accessToken;
check(
  'the short-lived instance issued a real token',
  typeof expiredToken === 'string',
  shortLogin.body,
);
await Bun.sleep(2500);
const expiredProbe = await http('GET', '/auth/sessions', expiredToken, undefined, AUTH, {
  'X-Forwarded-For': nextAddress(),
});
check(
  'that token is now EXPIRED (401 TOKEN_EXPIRED), the case auth-rbac cannot reach',
  expiredProbe.status === 401 && expiredProbe.body?.error?.code === 'TOKEN_EXPIRED',
  expiredProbe.body,
);

// forgeries (hand-built to be refused).
const real = claims(plains[0]?.token as string);
const [h64, , s64] = (plains[0]?.token as string).split('.') as [string, string, string];
const evil = { ...real, role: 'super_admin', roles: ['super_admin'], permissions: ['*'] };
const evilPayload = Buffer.from(JSON.stringify(evil)).toString('base64url');
const forgeries: Array<[string, string]> = [
  ['wrong secret', jwt.sign(evil, `not-the-real-secret-${RUN}`)],
  ['payload edited after signing', `${h64}.${evilPayload}.${s64}`],
  [
    'alg none',
    `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${evilPayload}.`,
  ],
  ['alg HS512 with a guessed secret', jwt.sign(evil, 'secret', { algorithm: 'HS512' })],
  ['expired (real, aged)', expiredToken],
];

// ── the battery ──────────────────────────────────────────────────────────────

type Fail = string[];
const mk = () => [] as Fail;
/**
 * Findings that are OPEN, each with its G row in plan/rro/week-10-gaps.md and a patch proposal in
 * docs/38, in files this card does not own. They are reported on every run, never silently
 * dropped; an entry that stops matching prints "FIXED: remove it" so the list cannot rot.
 */
// Empty since G182 (progress review/reminder bodies) was fixed; add an entry here for the next open finding.
const KNOWN_OPEN: Array<{ re: RegExp; g: string; why: string }> = [];
const openUsed = new Set<number>();
const sum = (name: string, f: Fail, n: number) => {
  const fresh: Fail = [];
  const open: Fail = [];
  for (const line of f) {
    const hit = KNOWN_OPEN.findIndex((o) => o.re.test(line));
    if (hit >= 0) {
      openUsed.add(hit);
      open.push(line);
    } else fresh.push(line);
  }
  check(`${name} (${n} routes)`, fresh.length === 0, fresh.slice(0, 8));
  for (const line of open.slice(0, 3)) {
    const o = KNOWN_OPEN.find((x) => x.re.test(line));
    skip(`OPEN ${o?.g}: ${line.slice(0, 60)}`, o?.why ?? '');
  }
};

const STACK = /\n\s+at |\.ts:\d+|node_modules|bun:|ECONNREFUSED|stack"/;
const SQLISH =
  /\b(select|insert into|update)\b[\s\S]{0,80}\b(from|where|set)\b|relation "|syntax error at|pg_catalog|DrizzleError|PostgresError/i;
const leaks = (text: string) => (STACK.test(text) ? 'stack' : SQLISH.test(text) ? 'sql' : '');
const envelopeOk = (r: Out) =>
  r.status < 400 ||
  (r.body && typeof r.body === 'object' && r.body.success === false && r.body.error?.code) ||
  r.status === 404; // a bare framework 404 is acceptable only if it carries no leak

interface Counters {
  routes: number;
  requests: number;
  unmetGuard: number;
  validationFirst: number;
  guarded: number;
  writes2xx: string[];
  statusMix: Record<string, number>;
}

async function battery(
  label: string,
  base: string,
  routes: Route[],
  prefix: string,
  gatewayMode: boolean,
) {
  section(`${label}: ${routes.length} routes${gatewayMode ? ' through the gateway' : ''}`);
  const A = mk();
  const B = mk();
  const C = mk();
  const D = mk();
  const E = mk();
  const F = mk();
  const G = mk();
  const H = mk();
  const I = mk();
  const W = mk();
  const cnt: Counters = {
    routes: 0,
    requests: 0,
    unmetGuard: 0,
    guarded: 0,
    writes2xx: [],
    statusMix: {},
  };
  const mix = (s: number) => {
    const k = `${Math.floor(s / 100)}xx`;
    cnt.statusMix[k] = (cnt.statusMix[k] ?? 0) + 1;
  };
  const go = async (...args: Parameters<typeof send>) => {
    cnt.requests++;
    const [b, m, pth, o] = args;
    const tok = o?.token;
    const r = await send(...args);
    mix(r.status);
    // Diagnostics: the shared actors must stay logged in for the whole matrix. When one is signed
    // out, the previous request that used it is the culprit.
    if (tok && sharedTokens.has(tok)) {
      if (
        r.status === 401 &&
        r.body?.error?.code === 'TOKEN_REVOKED' &&
        !sharedRevokedBy.has(tok)
      ) {
        sharedRevokedBy.set(tok, `${m} ${pth} after: ${(history.get(tok) ?? []).join(' | ')}`);
      }
      lastUse.set(tok, `${m} ${pth}`);
      history.set(
        tok,
        [...(history.get(tok) ?? []), `${m} ${pth.slice(0, 40)}=${r.status}`].slice(-4),
      );
    }
    void b;
    return r;
  };
  const registered = new Map<string, Set<string>>();
  for (const r of routes) {
    const set = registered.get(r.path) ?? new Set<string>();
    set.add(r.method);
    registered.set(r.path, set);
  }
  const WILD = routes.some((r) => r.method === 'ALL');

  await pool(routes, process.env.RM_SERIAL ? 1 : 8, async (r) => {
    if (process.env.RM_SERIAL) {
      for (const t of sharedTokens) {
        const pr = await http('GET', '/auth/sessions', t, undefined, AUTH, {
          'X-Forwarded-For': nextAddress(),
        });
        if (pr.status === 401 && !sharedRevokedBy.has(t)) {
          sharedRevokedBy.set(
            t,
            `signed out before ${r.method} ${r.path} (previous route is the cause)`,
          );
        }
      }
    }
    const service = r.service;
    const methods = r.method === 'ALL' ? ['GET'] : [r.method];
    const method = methods[0] as string;
    const tag = `${r.method} ${r.path}`;
    const url = `${prefix}${fillPath(r.path)}`;
    const pub = isPublic(service, method, r.path);
    const body = ['POST', 'PUT', 'PATCH'].includes(method) ? {} : undefined;
    cnt.routes++;

    // gateway: an unrouted path is answered by the catch-all; that is not a route to test.
    if (gatewayMode) {
      const probe = await go(base, method, url, { body });
      if (
        probe.status === 404 &&
        /^Route [A-Z]+ \/api\/v1/.test(probe.body?.error?.message ?? '')
      ) {
        cnt.routes--;
        return;
      }
    }

    // A. no token
    const a = await go(base, method, url, { body });
    if (pub) {
      if (serverFault(a)) A.push(`${tag} public -> ${a.status}`);
    } else if (a.status !== 401) A.push(`${tag} no token -> ${a.status} ${a.text.slice(0, 80)}`);
    if (leaks(a.text)) F.push(`${tag} no token leaks ${leaks(a.text)}`);

    // B. garbage authorisation
    for (const [name, headers] of [
      ['garbage bearer', { Authorization: 'Bearer not.a.token' }],
      ['bearer with no token', { Authorization: 'Bearer ' }],
      ['basic scheme', { Authorization: 'Basic dXNlcjpwYXNz' }],
      ...(/^POST \/auth\/logout(-all)?$/.test(`${method} ${r.path}`)
        ? []
        : [
            ['lowercase scheme', { Authorization: `bearer ${lowercaseAccount.token}` }] as [
              string,
              Record<string, string>,
            ],
          ]),
    ] as Array<[string, Record<string, string>]>) {
      const b = await go(base, method, url, { body, headers });
      if (pub) {
        if (serverFault(b)) B.push(`${tag} public + ${name} -> ${b.status}`);
      } else if (b.status !== 401) B.push(`${tag} ${name} -> ${b.status}`);
    }

    // C. forged tokens
    if (!pub) {
      for (const [name, token] of forgeries) {
        const c = await go(base, method, url, { token, body });
        if (c.status !== 401) C.push(`${tag} ${name} -> ${c.status}`);
      }
    } else {
      // public + optional auth: a forged token must change nothing and break nothing
      for (const [name, token] of forgeries.slice(0, 3)) {
        const c = await go(base, method, url, { token, body });
        if (serverFault(c)) C.push(`${tag} public + ${name} -> ${c.status}`);
      }
    }

    // D. revoked token
    if (!pub) {
      const d = await go(base, method, url, { token: revokedToken, body });
      if (d.status !== 401 || d.body?.error?.code !== 'TOKEN_REVOKED')
        D.push(`${tag} revoked -> ${d.status} ${d.body?.error?.code}`);
    }

    // E. a real account without the guard's role / permission
    const destructive = DESTRUCTIVE.test(`${method} ${r.path}`);
    const actors: Array<[string, string, Json]> = [
      ['plain', destructive ? await disposableToken() : plainToken(), plainClaims],
    ];
    if (bareToken && !destructive) actors.push(['bare', bareToken, bareClaims]);
    for (const [who, token, c] of actors) {
      let e = await go(base, method, url, { token, body });
      const emptyBodyStatus = e.status;
      // A route's own body schema is checked before its permission guard (route-level
      // `beforeHandle`): with `{}` the answer is 400. Retry with a schema-valid body so the guard
      // itself is what answers.
      let validated = false;
      if (e.status === 400 && body !== undefined) {
        const vb = validBody(r);
        if (vb !== undefined) {
          e = await go(base, method, url, { token, body: vb });
          validated = true;
        }
      }
      const roles: string[] = c.roles ?? [c.role];
      const perms = new Set<string>(c.permissions ?? []);
      const unmet =
        r.roles.some((list) => !list.some((x) => roles.includes(x))) ||
        r.permissions.some((list) => !list.every((p) => perms.has(p)));
      if (r.roles.length || r.permissions.length) {
        cnt.guarded++;
        if (unmet) {
          cnt.unmetGuard++;
          if (e.status === 400 && e.body?.error?.code === 'VALIDATION_ERROR') {
            // authenticated caller, body invalid for a route they may not use: field names only
            cnt.validationFirst++;
          } else if (e.status !== 403)
            E.push(
              `${tag} ${who} lacks guard -> ${e.status} ${validated ? '(valid body) ' : ''}${e.text.slice(0, 80)}`,
            );
        } else if (e.status === 401) E.push(`${tag} ${who} meets guard -> 401`);
      }
      // F. never 5xx, never a leak, always the envelope
      if (serverFault(e)) F.push(`${tag} ${who} -> ${e.status} ${e.text.slice(0, 100)}`);
      if (leaks(e.text)) F.push(`${tag} ${who} leaks ${leaks(e.text)}: ${e.text.slice(0, 100)}`);
      if (!envelopeOk(e)) F.push(`${tag} ${who} ${e.status} not the standard envelope`);
      // writes that answer 2xx with nothing to act on
      if (
        who === 'plain' &&
        ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) &&
        emptyBodyStatus < 300
      ) {
        if (!WRITE_2XX_OK.some((re) => re.test(`${method} ${r.path}`)))
          cnt.writes2xx.push(`${tag} -> ${emptyBodyStatus}`);
      }
    }

    // H. malformed JSON
    if (['POST', 'PUT', 'PATCH'].includes(method)) {
      const h = await go(base, method, url, {
        token: DESTRUCTIVE.test(`${method} ${r.path}`) ? await disposableToken() : plainToken(),
        raw: '{"not json',
      });
      if (NO_JSON_BODY.test(`${method} ${r.path}`)) {
        // logout takes no body: a body it does not read cannot be malformed
      } else if (serverFault(h) || h.status < 400) H.push(`${tag} malformed JSON -> ${h.status}`);
      else if (
        !pub &&
        ![400, 401, 403, 404, 413, 415, 422].includes(h.status) &&
        h.body?.error?.code !== 'UPSTREAM_UNAVAILABLE'
      )
        H.push(`${tag} malformed JSON -> ${h.status}`);
      if (leaks(h.text)) H.push(`${tag} malformed JSON leaks ${leaks(h.text)}`);
    }

    // I. hostile path params
    if (r.path.includes(':')) {
      for (const value of [
        'not-a-uuid',
        `' OR '1'='1`,
        '../../etc/passwd',
        '%00',
        'a'.repeat(400),
      ]) {
        const i = await go(
          base,
          method,
          `${prefix}${fillPath(r.path, () => encodeURIComponent(value))}`,
          {
            token: plainToken(),
            body,
          },
        );
        if (serverFault(i))
          I.push(
            `${tag} param ${JSON.stringify(value).slice(0, 20)} -> ${i.status} ${i.text.slice(0, 80)}`,
          );
        if (leaks(i.text))
          I.push(`${tag} param ${JSON.stringify(value).slice(0, 20)} leaks ${leaks(i.text)}`);
      }
    }

    // G. wrong method (once per path, from the first route that owns it)
    if (
      !WILD &&
      r.method !== 'ALL' &&
      (registered.get(r.path) as Set<string>).values().next().value === r.method
    ) {
      const owned = registered.get(r.path) as Set<string>;
      const wrong = ['PATCH', 'PUT', 'DELETE', 'POST', 'GET'].find((m) => !owned.has(m));
      if (wrong) {
        // the path must not exist for this method under a sibling route either (:id vs literal)
        const g = await go(base, wrong, url, {
          token: plainToken(),
          body: wrong === 'GET' ? undefined : {},
        });
        const sibling = routes.some(
          (o) =>
            o.method === wrong &&
            new RegExp(`^${o.path.replace(/:[^/]+/g, '[^/]+')}$`).test(fillPath(r.path)),
        );
        if (!sibling && !(gatewayMode ? [401, 403, 404, 405] : [404, 405]).includes(g.status))
          G.push(`${wrong} ${r.path} -> ${g.status}`);
        if (leaks(g.text)) G.push(`${wrong} ${r.path} leaks ${leaks(g.text)}`);
      }
    }
  });

  sum('A. no token -> 401 (public routes never 5xx)', A, cnt.routes);
  sum('B. garbage / wrong-scheme / empty bearer -> 401', B, cnt.routes);
  sum(
    'C. forged tokens (wrong secret, edited payload, alg none, HS512, expired) -> 401',
    C,
    cnt.routes,
  );
  sum('D. a revoked token (real logout) -> 401 TOKEN_REVOKED', D, cnt.routes);
  sum(
    `E. an account lacking the guard's role/permission -> 403 (${cnt.unmetGuard} unmet of ${cnt.guarded} guarded checks; ${cnt.validationFirst} still answered 400 for an unusable body)`,
    E,
    cnt.routes,
  );
  sum('F. no 5xx, no stack trace, no SQL, standard error envelope', F, cnt.routes);
  sum('G. a method the path does not own -> 404/405', G, cnt.routes);
  sum('H. malformed JSON -> 4xx (never 5xx)', H, cnt.routes);
  sum(
    'I. non-uuid / injection / traversal / 400-char path params -> never 5xx, no leak',
    I,
    cnt.routes,
  );
  check(
    `the shared actors stayed logged in for ${label} (no matrix request signed one out)`,
    sharedRevokedBy.size === 0,
    [...sharedRevokedBy.values()],
  );
  const unknown2xx = cnt.writes2xx.filter(
    (w) =>
      !KNOWN_DESTRUCTIVE_2XX.some((re) => re.test(w.replace(/^\S+ /, (m) => m))) &&
      !KNOWN_DESTRUCTIVE_2XX.some((re) => re.test(w)),
  );
  const known2xx = cnt.writes2xx.length - unknown2xx.length;
  check(
    `W. a write answering 2xx to a plain user with an empty body is a known, recorded self-service action (${known2xx} known, ${unknown2xx.length} new)`,
    unknown2xx.length === 0,
    unknown2xx.slice(0, 12),
  );
  console.log(
    `  coverage ${label}: ${cnt.routes} routes, ${cnt.requests} requests, statuses ${JSON.stringify(cnt.statusMix)}`,
  );
  return cnt;
}

// ── per service, direct ──────────────────────────────────────────────────────

const coverage: Record<string, Counters> = {};
for (const [s, base] of SERVICES) {
  coverage[s] = await battery(`direct ${s}`, base, matrixRoutes.get(s) as Route[], '', false);
}

// ── the same routes through the gateway ──────────────────────────────────────

const gatewayRoutes: Route[] = [];
for (const [s] of SERVICES) {
  for (const r of matrixRoutes.get(s) as Route[]) gatewayRoutes.push(r);
}
coverage.gateway = await battery('gateway', GATEWAY, gatewayRoutes, '/api/v1', true);

// ── gateway-specific ─────────────────────────────────────────────────────────

section('G. the gateway itself');
{
  // identity headers a caller sets by hand never become an identity
  const forged = {
    'X-User-ID': uuid(),
    'X-User-Email': 'root@longeny.com',
    'X-User-Role': 'super_admin',
  };
  const anon = await send(GATEWAY, 'GET', '/api/v1/admin/users', { headers: forged });
  check('forged X-User-* headers without a token -> 401', anon.status === 401, anon.status);
  const asPlain = await send(GATEWAY, 'GET', '/api/v1/admin/users', {
    token: plainToken(),
    headers: forged,
  });
  check(
    'forged X-User-Role: super_admin with a plain token -> 403',
    asPlain.status === 403,
    asPlain.body,
  );
  const asBadService = await send(GATEWAY, 'GET', '/api/v1/users/me', {
    headers: {
      'X-Service-Name': 'gateway',
      'X-Timestamp': `${Date.now()}`,
      'X-Signature': 'a'.repeat(64),
    },
  });
  check(
    'forged HMAC headers on a public edge call -> 401 (never trusted at the edge)',
    asBadService.status === 401,
    asBadService.status,
  );

  // dot segments / encodings never reach /internal through the gateway's own HMAC signature
  const targets = [
    '/api/v1/auth/../internal/auth/verify',
    '/api/v1/auth/%2e%2e/internal/auth/verify',
    '/api/v1/auth/..%2finternal/auth/verify',
    '/api/v1/auth/%2e%2e%2finternal/auth/verify',
    '/api/v1/auth/%252e%252e/internal/auth/verify',
    '/api/v1/payments/webhooks/../../internal/gdpr/user-data/00000000-0000-4000-8000-000000000001',
    '/api/v1/auth//internal/auth/verify',
    '/api/v1/internal/auth/verify',
    '/internal/auth/verify',
    '/api/v1/auth/login/../../../internal/auth/verify',
  ];
  const bad: string[] = [];
  for (const t of targets) {
    const p = Bun.spawn(
      [
        'curl',
        '-s',
        '--path-as-is',
        '--max-time',
        '8',
        '-o',
        '-',
        '-w',
        '\n%{http_code}',
        '-H',
        `X-Forwarded-For: ${nextAddress()}`,
        `${GATEWAY}${t}`,
      ],
      { stdout: 'pipe' },
    );
    const out = await new Response(p.stdout).text();
    const code = Number(out.trim().split('\n').pop());
    // a 401/404 from anything is fine; what must never happen is the internal route answering
    if (code === 200 || code >= 500 || /"granted"|"valid":true|"userId"/.test(out))
      bad.push(`${t} -> ${code}`);
  }
  check('path tricks cannot reach an /internal route through the gateway', bad.length === 0, bad);
}

// ── HMAC /internal routes ────────────────────────────────────────────────────

section('H. HMAC /internal routes (separate from the bearer matrix)');
{
  const A = mk();
  const B = mk();
  const C = mk();
  const D = mk();
  const E = mk();
  const F = mk();
  let n = 0;
  const gateway: string[] = [];
  for (const [s, base] of SERVICES) {
    for (const r of internalRoutes.get(s) as Route[]) {
      n++;
      const tag = `${s}: ${r.method} ${r.path}`;
      const path = fillPath(r.path);
      const method = r.method;
      const payload = ['POST', 'PUT', 'PATCH'].includes(method) ? {} : undefined;
      const u = await hmac(method, path, payload, { omitHeaders: true }, base);
      if (u.status !== 401) A.push(`${tag} unsigned -> ${u.status}`);
      const b = await hmac(method, path, payload, { signature: 'f'.repeat(64) }, base);
      if (b.status !== 401) B.push(`${tag} bad signature -> ${b.status}`);
      const stale = await hmac(method, path, payload, { timestamp: Date.now() - 120_000 }, base);
      if (stale.status !== 401) C.push(`${tag} stale -> ${stale.status}`);
      const future = await hmac(method, path, payload, { timestamp: Date.now() + 120_000 }, base);
      if (future.status !== 401) C.push(`${tag} future-dated -> ${future.status}`);
      // a numeric-looking-but-not-numeric timestamp, validly "signed" over that exact string
      const ts = 'not-a-number';
      const sig = createHmac('sha256', HMAC_SECRET)
        .update(
          `${method}\n${path}\n${ts}\n${sha256(payload === undefined ? '' : JSON.stringify(payload))}`,
        )
        .digest('hex');
      const nan = await fetch(`${base}${path}`, {
        method,
        headers: {
          'X-Service-Name': 'rmx',
          'X-Timestamp': ts,
          'X-Signature': sig,
          'Content-Type': 'application/json',
        },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
      if (nan.status !== 401)
        D.push(`${tag} non-numeric timestamp with a matching signature -> ${nan.status}`);
      // a signature made for a DIFFERENT path must not authorise this one
      const nowTs = Date.now().toString();
      const emptyBody = payload === undefined ? '' : JSON.stringify(payload);
      const otherSig = createHmac('sha256', HMAC_SECRET)
        .update(`${method}\n${path}x\n${nowTs}\n${sha256(emptyBody)}`)
        .digest('hex');
      const replay = await fetch(`${base}${path}`, {
        method,
        headers: {
          'X-Service-Name': 'rmx',
          'X-Timestamp': nowTs,
          'X-Signature': otherSig,
          'Content-Type': 'application/json',
        },
        body: payload === undefined ? undefined : emptyBody,
      });
      if (replay.status !== 401) E.push(`${tag} wrong-path signature -> ${replay.status}`);
      // a valid signature, a read, a target that does not exist: an answer, not a crash
      if (method === 'GET') {
        const ok = await hmac(method, path, undefined, {}, base);
        if (serverFault(ok))
          F.push(`${tag} signed read of a missing target -> ${ok.status} ${ok.text.slice(0, 80)}`);
        if (leaks(ok.text)) F.push(`${tag} signed read leaks ${leaks(ok.text)}`);
      }
      // never exposed at the edge
      const edge = await send(GATEWAY, method, `/api/v1${path}`, { body: payload });
      if (edge.status === 200 || edge.status >= 500)
        gateway.push(`${tag} via gateway -> ${edge.status}`);
    }
  }
  sum('unsigned -> 401', A, n);
  sum('bad signature -> 401', B, n);
  sum('stale or future-dated timestamp -> 401', C, n);
  sum('non-numeric timestamp (matching signature) -> 401', D, n);
  sum('a signature does not transfer to another path', E, n);
  sum('a valid signature on a non-existent target is not 5xx and leaks nothing (reads)', F, n);
  check(
    `none of the ${n} internal routes answers 200/5xx through the gateway`,
    gateway.length === 0,
    gateway.slice(0, 5),
  );
  coverage.internal = {
    routes: n,
    requests: n * 7,
    unmetGuard: 0,
    guarded: 0,
    writes2xx: [],
    statusMix: {},
  };
}

// ── account lifecycle across every service ───────────────────────────────────

section('J. token lifecycle: one session ended in auth is ended in every service');
{
  /** A route per service that answers a valid token with something other than 401. */
  const probes: Array<[string, string, string]> = [
    ['auth', AUTH, '/auth/sessions'],
    ['user-provider', UP, '/profiles'],
    ['booking', BOOKING, '/notifications/unread-count'],
    ['ai-content', AI, '/profiles/00000000-0000-4000-8000-000000000001/reports'],
    ['payment', PAYMENT, '/payments/methods'],
    ['gateway', GATEWAY, '/api/v1/profiles'],
  ];
  const everywhere = async (token: string) => {
    const out: Record<string, number> = {};
    for (const [name, base, path] of probes) {
      out[name] = (await send(base, 'GET', path, { token })).status;
    }
    return out;
  };
  const allRevoked = async (token: string) => {
    const bad: string[] = [];
    for (const [name, base, path] of probes) {
      const r = await send(base, 'GET', path, { token });
      if (r.status !== 401 || r.body?.error?.code !== 'TOKEN_REVOKED')
        bad.push(`${name}: ${r.status} ${r.body?.error?.code ?? ''}`);
    }
    return bad;
  };

  // J1 logout-all
  {
    const a = await register('life-all', 'rmx');
    const before = await everywhere(a.token);
    check(
      'a live token is accepted (not 401) by every service and the gateway',
      Object.values(before).every((s) => s !== 401),
      before,
    );
    const out = await send(AUTH, 'POST', '/auth/logout-all', { token: a.token });
    check('logout-all -> 200', out.status === 200, out.body);
    const bad = await allRevoked(a.token);
    check(
      'after logout-all the token is refused by every service and the gateway',
      bad.length === 0,
      bad,
    );
  }

  // J2 password change
  {
    const a = await register('life-pw', 'rmx');
    const r = await send(AUTH, 'POST', '/auth/change-password', {
      token: a.token,
      body: { currentPassword: PASSWORD, newPassword: `${PASSWORD}-new1A!` },
    });
    check('password change -> 200', r.status === 200, r.body);
    const bad = await allRevoked(a.token);
    check('after a password change the old token is refused everywhere', bad.length === 0, bad);
    const refresh = await send(AUTH, 'POST', '/auth/refresh', {
      body: { refreshToken: a.refreshToken },
    });
    check('and its refresh token is refused', refresh.status === 401, refresh.body);
  }

  // J3 role change
  {
    const a = await register('life-role', 'rmx');
    const { assignRoles } = await import('./real-api.js');
    await assignRoles(sup, a, ['provider']);
    check(
      'a role change returns a fresh token carrying the new role',
      (claims(a.token).roles ?? []).includes('provider'),
      claims(a.token).roles,
    );
  }

  // J4 deactivation / suspension through the internal status route (what the admin console must call)
  {
    const a = await register('life-off', 'rmx');
    const path = `/internal/auth/credentials/${a.credentialId}/status`;
    const none = await hmac('PUT', path, { status: 'suspended' }, { omitHeaders: true }, AUTH);
    check('status route unsigned -> 401', none.status === 401, none.status);
    const badBody = await hmac('PUT', path, { status: 'banana' }, {}, AUTH);
    check('unknown status value -> 400', badBody.status === 400, badBody.body);
    const badId = await hmac(
      'PUT',
      '/internal/auth/credentials/not-a-uuid/status',
      { status: 'suspended' },
      {},
      AUTH,
    );
    check('malformed credential id -> 400', badId.status === 400, badId.body);
    const missing = await hmac(
      'PUT',
      `/internal/auth/credentials/${uuid()}/status`,
      { status: 'suspended' },
      {},
      AUTH,
    );
    check('unknown credential -> 404', missing.status === 404, missing.body);

    for (const status of ['suspended', 'deactivated'] as const) {
      const b = await register(`life-${status}`, 'rmx');
      const p = `/internal/auth/credentials/${b.credentialId}/status`;
      const live = await everywhere(b.token);
      const set = await hmac('PUT', p, { status, reason: 'route matrix' }, {}, AUTH);
      check(
        `${status}: signed status change -> 200`,
        set.status === 200 && set.body?.data?.status === status,
        set.body,
      );
      const bad = await allRevoked(b.token);
      check(
        `${status}: the token already in hand is refused by every service at once`,
        bad.length === 0 && Object.values(live).every((x) => x !== 401),
        bad,
      );
      const login = await send(AUTH, 'POST', '/auth/login', {
        body: { email: b.email, password: PASSWORD },
      });
      check(`${status}: login is refused`, login.status === 401, login.body);
      const refresh = await send(AUTH, 'POST', '/auth/refresh', {
        body: { refreshToken: b.refreshToken },
      });
      check(`${status}: the refresh token is refused`, refresh.status === 401, refresh.body);
      const again = await hmac('PUT', p, { status }, {}, AUTH);
      check(`${status}: repeating the call is idempotent`, again.status === 200, again.body);
      // tokens carry whole-second `iat`; a login in the second of the cut is (rightly) cut too
      await Bun.sleep(1100);
      const on = await hmac('PUT', p, { status: 'active' }, {}, AUTH);
      check(`${status}: re-enabling -> 200`, on.status === 200, on.body);
      const relog = await send(AUTH, 'POST', '/auth/login', {
        body: { email: b.email, password: PASSWORD },
      });
      check(`${status}: after re-enabling, login works`, relog.status === 200, relog.body);
      const stale = await send(UP, 'GET', '/profiles', { token: b.token });
      check(`${status}: …and the OLD token stays dead`, stale.status === 401, stale.status);
      const fresh = await send(UP, 'GET', '/profiles', { token: relog.body?.data?.accessToken });
      check(`${status}: …while the new one works`, fresh.status === 200, fresh.status);
    }
  }

  // J5 the admin console path: does "suspend user" end the account for real?
  {
    const { makeAdmin, userRowId } = await import('./real-api.js');
    const a = await register('life-admin', 'rmx');
    const adm = await makeAdmin('life-admin-by', 'rmx');
    const rowId = await userRowId(a.credentialId);
    const r = await send(UP, 'PATCH', `/admin/users/${rowId}/status`, {
      token: adm.token,
      body: { status: 'suspended', reason: 'route matrix' },
    });
    check(
      'admin console: PATCH /admin/users/:id/status suspended -> 200',
      r.status === 200,
      r.body,
    );
    const still = await send(UP, 'GET', '/profiles', { token: a.token });
    const login = await send(AUTH, 'POST', '/auth/login', {
      body: { email: a.email, password: PASSWORD },
    });
    // G181 closed (V-W14-2): admin.service.updateUserStatus calls the auth status route, so the old
    // token and a fresh login are both refused.
    check(
      'admin console suspension ends the account (token refused, login refused)',
      still.status === 401 && login.status === 401,
      { token: still.status, login: login.status },
    );
    // restore so the account is not left disabled
    await hmac(
      'PUT',
      `/internal/auth/credentials/${a.credentialId}/status`,
      { status: 'active' },
      {},
      AUTH,
    );
  }
}

section('known-open register');
for (const [i, o] of KNOWN_OPEN.entries()) {
  if (openUsed.has(i)) console.log(`  OPEN ${o.g}: ${o.why}`);
  else console.log(`  FIXED ${o.g}: no route matches any more, remove the entry from KNOWN_OPEN`);
}

// ── summary ──────────────────────────────────────────────────────────────────

section('coverage');
console.log(
  JSON.stringify(
    Object.fromEntries(
      Object.entries(coverage).map(([k, v]) => [k, { routes: v.routes, requests: v.requests }]),
    ),
  ),
);
for (const [k, why] of Object.entries(PUBLIC_WHY)) console.log(`  public (${k}): ${why}`);

await finish();
