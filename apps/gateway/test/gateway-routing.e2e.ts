/**
 * End-to-end tests for the API gateway's routing and edge-authentication rules — under the testing
 * improvement principle (prep/testing/README.md): ZERO MOCK, ZERO STUB, ZERO SEEDING.
 *
 * The gateway is the only process reachable from a browser, so it is the only place these
 * questions can be answered: which paths exist at all, who is allowed through them, and what
 * identity the request carries once it does. Every request below goes through the real gateway to
 * the real services behind it (auth, user-provider, booking, ai-content, payment), with tokens
 * from real logins (accounts registered through auth-service; the admin and the provider made
 * through the real role assignment). No token is signed here and nothing is INSERTed, UPDATEd or
 * DELETEd; database reads confirm what the services recorded.
 *
 * Every gateway call carries its own X-Forwarded-For from a pool private to this run, because the
 * gateway limiter (100 requests / minute) and the services' limiters are keyed on it; the 429 case
 * burns one dedicated address on purpose.
 *
 * One section (4) mounts the gateway's real optionalAuth middleware on a second port, because its
 * revocation decision is not observable from a proxied response (see there).
 *
 *   set -a; source .env; set +a
 *   GATEWAY_URL=... AUTH_URL=... USER_PROVIDER_URL=... bun run apps/gateway/test/gateway-routing.e2e.ts
 * (defaults: gateway :3000, auth :3001, user-provider :3002, booking :3003, ai-content :3004,
 * payment :3005 — what scripts/run-e2e.sh starts.)
 */
import crypto from 'node:crypto';
import { requestContext, requestCtx } from '@longeny/middleware';
import Elysia from 'elysia';
import {
  http,
  AI,
  AUTH,
  BOOKING,
  PASSWORD,
  PAYMENT,
  RUN,
  UP,
  check,
  core,
  createProfile,
  db,
  expectRevoked,
  finish,
  hmac,
  loginSuperAdmin,
  logout,
  mailSearch,
  makeAdmin,
  makeProvider,
  onCleanup,
  register,
  requireServices,
  rowDiff,
  section,
  selfProfileId,
  setUserProviderUrl,
  userRowId,
  waitFor,
} from '../../../testing/real-api.js';
import { optionalAuth } from '../src/middleware/optional-auth.js';

setUserProviderUrl(process.env.USER_PROVIDER_URL ?? 'http://localhost:3002');
const GATEWAY = process.env.GATEWAY_URL ?? process.env.TEST_BASE_URL ?? 'http://localhost:3000';
/** Where the optional-auth probe app below binds. Nothing else uses this port. */
const PROBE_PORT = Number(process.env.TEST_PROBE_PORT ?? 3025);

await requireServices([
  ['gateway', GATEWAY],
  ['auth', AUTH],
  ['user-provider', UP],
  ['booking', BOOKING],
  ['payment', PAYMENT],
  ['ai-content', AI],
]);

// ── per-run address pool for the gateway limiter ────────────────────────────

const octet = (Number.parseInt(RUN.slice(-3), 36) % 200) + 20;
let sent = 0;
const usedIps = new Set<string>();
/** One gateway call, from the current pool address (a fresh one every 40 calls). */
function gw(
  method: string,
  path: string,
  token?: string | null,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const ip = `10.${octet}.${Math.floor(sent / 40) % 250}.1`;
  sent++;
  usedIps.add(ip);
  return http(method, path, token, body, GATEWAY, { 'X-Forwarded-For': ip, ...headers });
}
onCleanup(async () => {
  // Cleanup of this run's own rate-limit counters.
  for (const ip of usedIps) {
    await Bun.$`docker exec w7redis redis-cli DEL ratelimit:gateway:ip:${ip}`.quiet().nothrow();
  }
  await Bun.$`docker exec w7redis redis-cli DEL ratelimit:gateway:ip:10.${octet}.251.1`
    .quiet()
    .nothrow();
});

const code = (r: { body: { error?: { code?: string } } }) => r.body?.error?.code ?? '';

// ── Setup: every actor through the API ───────────────────────────────────────

section('0. Setup through the API');
const sup = await loginSuperAdmin();
const caller = await register('caller', 'gw');
const victim = await register('victim', 'gw');
const admin = await makeAdmin('admin', 'gw');
const provider = await makeProvider('prov', 'gw', { superToken: sup });
check(
  'caller, victim, admin and provider exist with real tokens',
  !!caller.token && !!victim.token && !!admin.token && !!provider.token,
);
const callerUserId = await userRowId(caller.credentialId);
const victimUserId = await userRowId(victim.credentialId);
check(
  'both accounts have their users row (created by the register event)',
  !!callerUserId && !!victimUserId,
);
const GHOST = crypto.randomUUID();

// ── 1. The authenticated surface ─────────────────────────────────────────────

section('1. /api/v1/profiles is reachable with a token and refused without one');
let r = await gw('GET', '/api/v1/profiles', caller.token);
check('200 with a valid token', r.status === 200, r.status);
const dbProfiles =
  await core`SELECT * FROM profiles WHERE account_user_id = ${callerUserId}::uuid ORDER BY created_at`;
const projects = (p: Record<string, unknown>, row: Record<string, unknown>) =>
  rowDiff(p as never, Object.fromEntries(Object.entries(row).filter(([k]) => k in p)) as never, {
    allowExtra: ['has_phone', 'has_date_of_birth', 'consent_status'],
  }).length === 0;
check(
  'returns this account’s profiles — exactly the rows in the database, every returned field equal',
  r.body.data?.length === dbProfiles.length &&
    dbProfiles.length > 0 &&
    r.body.data.every((p: { id: string }) =>
      projects(p as never, dbProfiles.find((d) => d.id === p.id) as never),
    ),
  r.body.data,
);
check(
  'and the response never carries an encrypted column (has_phone / has_date_of_birth are flags only)',
  r.body.data.every(
    (p: Record<string, unknown>) =>
      !Object.keys(p).some((k) => k.endsWith('_encrypted')) &&
      p.has_phone === false &&
      p.has_date_of_birth === false,
  ),
  r.body.data,
);
const callerSelf = r.body.data?.find((p: { is_self: boolean }) => p.is_self)?.id;
check(
  'the account’s self profile came back',
  !!callerSelf && callerSelf === (await selfProfileId(caller.token)),
  r.body.data,
);
r = await gw('GET', '/api/v1/profiles');
check(
  '401 with no token, naming the reason',
  r.status === 401 && code(r) === 'UNAUTHORIZED',
  r.body,
);
r = await gw('GET', '/api/v1/profiles', 'not-a-jwt');
check('401 with a malformed token', r.status === 401, r.status);
await expectRevoked(caller, 'GET', '/api/v1/profiles', undefined, GATEWAY, {
  'X-Forwarded-For': `10.${octet}.0.2`,
});

// ── 2. /internal/* is not routed at all ──────────────────────────────────────
// Every internal route in the monorepo, spelled out. They authenticate with an HMAC signature, so a
// caller who reached one through the gateway would be on the trust boundary the signature exists to
// draw. The gateway has no /api/v1/internal route, so the catch-all answers 404 — also the right
// answer: an existence oracle is a disclosure of its own.

section('2. /api/v1/internal/* is not exposed through the gateway');
const INTERNAL_PATHS: Array<[string, string]> = [
  ['GET', '/api/v1/internal/auth/verify'],
  ['GET', `/api/v1/internal/auth/consents/${GHOST}`],
  ['GET', `/api/v1/internal/gdpr/user-data/${GHOST}`],
  ['DELETE', `/api/v1/internal/gdpr/user-data/${GHOST}`],
  ['GET', `/api/v1/internal/users/by-auth/${GHOST}`],
  ['GET', `/api/v1/internal/users/${GHOST}`],
  ['GET', `/api/v1/internal/users/${GHOST}/health-profile`],
  ['GET', '/api/v1/internal/providers'],
  ['GET', `/api/v1/internal/providers/${GHOST}`],
  ['GET', `/api/v1/internal/providers/${GHOST}/full`],
  ['GET', `/api/v1/internal/providers/${GHOST}/availability`],
  ['POST', '/api/v1/internal/rro-state/transition'],
  ['POST', '/api/v1/internal/notify/profile'],
  ['POST', '/api/v1/internal/embeddings/generate'],
  ['GET', '/api/v1/internal/bookings/access'],
  ['POST', '/api/v1/internal/profiles/resolve'],
];
const reached: Array<{ method: string; path: string; status: number }> = [];
for (const [method, path] of INTERNAL_PATHS) {
  const res = await gw(
    method,
    path,
    caller.token,
    method === 'POST' ? { profileId: GHOST } : undefined,
  );
  if (res.status !== 404) reached.push({ method, path, status: res.status });
}
check(
  `all ${INTERNAL_PATHS.length} internal paths answer 404 through the gateway (with a valid token)`,
  reached.length === 0,
  reached,
);
const anon = await gw('GET', '/api/v1/internal/providers');
check(
  'and with no token at all — 404, not 401, so the surface is not even acknowledged',
  anon.status === 404,
  anon.status,
);
// A signed request is what an attacker would forge with the secret; the path does not exist regardless.
r = await gw('GET', '/api/v1/internal/providers', null, undefined, {
  'X-Service-Name': 'gateway',
  'X-Timestamp': String(Date.now()),
  'X-Signature': 'deadbeef',
});
check('404 even when the request carries HMAC headers', r.status === 404, r.status);
r = await hmac('GET', '/api/v1/internal/providers', undefined, { service: 'gateway' }, GATEWAY);
check(
  'and when the HMAC signature is genuinely valid (signed with the shared secret)',
  r.status === 404,
  r.status,
);
const direct = await hmac('GET', '/internal/providers', undefined, { service: 'gateway' }, UP);
check(
  'control: the same signed call straight to user-provider is accepted — the gateway is what withholds it',
  direct.status === 200,
  direct.status,
);

// ── 3. Identity headers cannot be forged ─────────────────────────────────────

section('3. Hand-set identity headers are not honoured');
check(
  'the account named in the forged header is a real, registered one',
  (await core`SELECT 1 FROM users WHERE auth_id = ${victim.credentialId}::uuid`).length === 1,
);
const forged = {
  'X-User-ID': victim.credentialId,
  'X-User-Email': victim.email,
  'X-User-Role': 'admin',
};
r = await gw('GET', '/api/v1/profiles', null, undefined, forged);
check('401 with no token but a hand-set X-User-ID / X-User-Role: admin', r.status === 401, r.body);
r = await gw('GET', '/api/v1/admin/users', null, undefined, forged);
check('401 on an admin path with the same forged headers', r.status === 401, r.status);
r = await gw('POST', '/api/v1/bookings/x', null, {}, forged);
check('401 on a booking path with the same forged headers', r.status === 401, r.status);
const phiVictimBefore = (
  await core`SELECT COUNT(*)::int AS n FROM phi_access_log WHERE actor_id = ${victim.credentialId}`
)[0]?.n;
check(
  'no phi_access_log row was written for the forged account',
  phiVictimBefore === 0,
  phiVictimBefore,
);
// The stronger case: an authenticated request carrying someone else's id in the header.
const corr = `gw-forgery-${RUN}`;
r = await gw('GET', '/api/v1/profiles', caller.token, undefined, {
  ...forged,
  'X-Correlation-ID': corr,
});
check('200 — the token decides, not the header', r.status === 200, r.status);
check(
  'the response is the token holder’s own data, not the header’s',
  r.body.data.every((p: { account_user_id: string }) => p.account_user_id === callerUserId),
  r.body.data?.map((p: { account_user_id: string }) => p.account_user_id),
);
const forgeryRows = await waitFor(
  () => core`SELECT actor_id FROM phi_access_log WHERE correlation_id = ${corr}`,
  (x) => x.length >= 1,
);
check(
  'the access log attributes it to the token holder',
  forgeryRows.length >= 1 && forgeryRows.every((x) => x.actor_id === caller.credentialId),
  forgeryRows,
);
check(
  'and no access-log row anywhere names the header’s account',
  (
    await core`SELECT COUNT(*)::int AS n FROM phi_access_log WHERE actor_id = ${victim.credentialId}`
  )[0]?.n === 0,
);
r = await gw('GET', '/api/v1/profiles', caller.token, undefined, { 'X-User-ID': GHOST });
check(
  'a forged id that belongs to nobody changes nothing either',
  r.status === 200 &&
    r.body.data.every((p: { account_user_id: string }) => p.account_user_id === callerUserId),
);

// ── 4. optionalAuth checks revocation (M6) ───────────────────────────────────
// Signature verification alone accepts a token whose session has been logged out. These routes are
// public but personalised, so honouring a revoked token would serve one person's view to whoever
// holds their old token.
//
// The gateway's proxy exposes the decision only as headers it forwards downstream, and every
// service re-verifies the JWT itself — so the outcome is invisible from a proxied response. The
// gateway's real middleware is therefore also mounted on its own port and asked directly. Nothing
// is stubbed: the token comes from a real login, is revoked by the real POST /auth/logout, and the
// revocation is read from the same Redis every service uses. The proxied behaviour is checked too.

section('4. optionalAuth treats a revoked token as anonymous (M6)');
const probe = new Elysia()
  .use(requestContext())
  .use(optionalAuth())
  .get('/whoami', ({ request }) => ({ userId: requestCtx(request).userId }))
  .listen(PROBE_PORT);
onCleanup(async () => {
  probe.stop();
});
const who = async (token?: string) =>
  (
    (await (
      await fetch(`http://localhost:${PROBE_PORT}/whoami`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      })
    ).json()) as { userId?: string }
  ).userId ?? '';
const rev = await register('revoked', 'gw');
check('before logout the token names its user', (await who(rev.token)) === rev.credentialId);
check('logout succeeded', (await logout(rev.token)).status === 200);
const afterLogout = await who(rev.token);
check(
  'after logout the same token is anonymous, not that user',
  afterLogout === '' && afterLogout !== rev.credentialId,
  afterLogout,
);
check('an unauthenticated request is anonymous too', (await who()) === '');
check('a token that is not a JWT is anonymous', (await who('garbage')) === '');
r = await gw('GET', '/api/v1/providers', rev.token);
check(
  '/api/v1/providers still answers 200 for the revoked token (anonymous view)',
  r.status === 200,
  r.status,
);
r = await gw('GET', '/api/v1/marketplace/saved', rev.token);
check('/api/v1/marketplace/saved refuses the revoked token (401)', r.status === 401, r.status);
r = await gw('GET', '/api/v1/providers/me', provider.token);
check(
  'a live provider token reaches /api/v1/providers/me through the optional-auth path (200)',
  r.status === 200 && r.body.data?.user_id === provider.userId,
  r.body,
);
await expectRevoked(provider.account, 'GET', '/api/v1/providers/me', undefined, GATEWAY, {
  'X-Forwarded-For': `10.${octet}.0.3`,
});
r = await gw('GET', '/api/v1/providers/me');
check(
  'and /api/v1/providers/me with no token is refused by the service (401)',
  r.status === 401,
  r.status,
);

// ── 5. Admin-only proxy paths ────────────────────────────────────────────────

section('5. Admin proxy paths reject a patient token at the gateway');
for (const path of ['/api/v1/admin/users', '/api/v1/admin/dashboard', '/api/v1/admin/providers']) {
  r = await gw('GET', path, caller.token);
  check(`403 on ${path}`, r.status === 403 && code(r) === 'FORBIDDEN', r.body);
  r = await gw('GET', path, provider.token);
  check(`403 on ${path} for a provider too`, r.status === 403, r.status);
  r = await gw('GET', path);
  check(`401 on ${path} with no token`, r.status === 401, r.status);
  r = await gw('GET', path, admin.token);
  check(
    `an admin token gets through ${path} to the service (200 envelope)`,
    r.status === 200 && r.body.success === true,
    r.body,
  );
  r = await gw('GET', path, sup);
  check(`and so does the super admin on ${path}`, r.status === 200, r.status);
}
r = await gw('GET', '/api/v1/admin/users', caller.token);
check(
  'the refusal names the required roles',
  String(r.body.error?.message).includes('admin'),
  r.body,
);
await expectRevoked(admin, 'GET', '/api/v1/admin/users', undefined, GATEWAY, {
  'X-Forwarded-For': `10.${octet}.0.4`,
});

section('5b. /api/v1/care-team/my-patients is provider-only at the gateway');
const MY = '/api/v1/care-team/my-patients';
r = await gw('GET', MY);
check('401 with no token', r.status === 401, r.status);
r = await gw('GET', MY, caller.token);
check('403 for a patient token', r.status === 403, r.status);
r = await gw('GET', MY, admin.token);
check('403 for an admin token (provider-only)', r.status === 403, r.status);
r = await gw('GET', MY, provider.token);
const seats = (
  await core`SELECT COUNT(*)::int AS n FROM care_team_member WHERE provider_user_id = ${provider.userId}::uuid AND status = 'active'`
)[0]?.n;
check(
  'a provider reaches the service, which answers with that provider’s own (empty) patient list',
  r.status === 200 && Array.isArray(r.body.data) && r.body.data.length === seats && seats === 0,
  r.body,
);
r = await gw('GET', '/api/v1/care-team/anything-else', provider.token);
check('any other /care-team path is not routed (404)', r.status === 404, r.status);
await expectRevoked(provider.account, 'GET', MY, undefined, GATEWAY, {
  'X-Forwarded-For': `10.${octet}.0.5`,
});

// ── 5c. Every route family is routed to the right service and needs a token ──

section('5c. Each proxied family reaches its own service, and refuses anonymous callers');
r = await gw('GET', '/api/v1/bookings', caller.token);
check(
  'GET /bookings is booking-service: a bookings page for this account',
  r.status === 200 && Array.isArray(r.body.data) && !!r.body.pagination,
  r.body,
);
r = await gw('GET', '/api/v1/payments/orders', caller.token);
check(
  'GET /payments/orders is payment-service: an orders page for this account',
  r.status === 200 && Array.isArray(r.body.data) && !!r.body.pagination,
  r.body,
);
r = await gw('GET', `/api/v1/reports/${GHOST}`, caller.token);
check(
  'GET /reports/:id is ai-content: a missing report answers 404 NOT_FOUND',
  r.status === 404 && code(r) === 'NOT_FOUND',
  r.body,
);
r = await gw('GET', `/api/v1/profiles/${callerSelf}/reports`, caller.token);
check(
  'GET /profiles/:id/reports is ai-content (not user-provider): the account’s own timeline',
  r.status === 200,
  r.body,
);
r = await gw('GET', `/api/v1/profiles/${callerSelf}`, caller.token);
check(
  'GET /profiles/:id is user-provider: the profile row',
  r.status === 200 && r.body.data?.id === callerSelf,
  r.body,
);
r = await gw('GET', '/api/v1/notifications/preferences', caller.token);
check(
  'GET /notifications is booking-service (not the gateway’s 404)',
  r.status === 200 && r.body.success === true,
  r.body,
);
const families: Array<[string, string, unknown]> = [
  ['GET', '/api/v1/users/me', undefined],
  ['GET', '/api/v1/intake', undefined],
  ['GET', '/api/v1/rro/anything', undefined],
  ['GET', `/api/v1/profiles/${GHOST}/reports`, undefined],
  ['GET', `/api/v1/reports/${GHOST}`, undefined],
  ['GET', `/api/v1/profiles/${GHOST}/benchmarks`, undefined],
  ['GET', `/api/v1/profiles/${GHOST}/readings`, undefined],
  ['GET', `/api/v1/readings/${GHOST}`, undefined],
  ['GET', '/api/v1/biomarkers/x', undefined],
  ['GET', `/api/v1/profiles/${GHOST}`, undefined],
  ['GET', '/api/v1/progress/entries', undefined],
  ['GET', '/api/v1/bookings', undefined],
  ['POST', '/api/v1/bookings', {}],
  ['POST', '/api/v1/bookings/calendar/invite', {}],
  ['GET', '/api/v1/notifications', undefined],
  ['GET', '/api/v1/notifications/x', undefined],
  ['POST', '/api/v1/ai/onboarding', {}],
  ['GET', '/api/v1/ai/sessions/x', undefined],
  ['POST', `/api/v1/ai/patient-agent/${GHOST}/session`, {}],
  ['GET', '/api/v1/payments/orders', undefined],
  ['POST', '/api/v1/payments/refunds', {}],
];
const open: Array<{ m: string; p: string; s: number }> = [];
for (const [m, p, b] of families) {
  const res = await gw(m, p, null, b);
  if (res.status !== 401) open.push({ m, p, s: res.status });
}
check(
  `all ${families.length} authenticated families answer 401 to an anonymous caller`,
  open.length === 0,
  open,
);
const dead: Array<{ m: string; p: string; s: number }> = [];
for (const [m, p, b] of families.slice(0, 8)) {
  const res = await gw(m, p, rev.token, b);
  if (res.status !== 401) dead.push({ m, p, s: res.status });
}
check(
  'and a logged-out token is refused (401) on the first eight of them',
  dead.length === 0,
  dead,
);
for (const [m, p] of [
  ['GET', '/api/v1/bookings'],
  ['GET', '/api/v1/payments/orders'],
  ['GET', `/api/v1/reports/${GHOST}`],
] as const) {
  await expectRevoked(caller, m, p, undefined, GATEWAY, { 'X-Forwarded-For': `10.${octet}.0.6` });
}
r = await gw('POST', '/api/v1/payments/webhooks/stripe', null, '{}');
check(
  'the payment webhook is public (no token) and reaches payment-service, which refuses the missing signature (400)',
  r.status === 400,
  r.body,
);
r = await gw('GET', '/api/v1/definitely-not-a-route', caller.token);
check(
  'an unknown path answers the gateway’s own 404 envelope',
  r.status === 404 && code(r) === 'NOT_FOUND' && /not found/.test(r.body.error?.message),
  r.body,
);
r = await gw('GET', '/api/v1/ai/patient-agent/x/unknown', caller.token);
check('an ai path that is not on the allow-list is not routed (404)', r.status === 404, r.status);

section('5d. Auth through the gateway (public)');
const gwEmail = `gw-viagw-${RUN}@longeny.test`;
r = await gw('POST', '/api/v1/auth/register', null, {
  email: gwEmail,
  password: PASSWORD,
  firstName: 'Via',
  lastName: 'Gateway',
});
check(
  'POST /auth/register through the gateway → 201 with a token pair',
  r.status === 201 && !!r.body.data?.accessToken && !!r.body.data?.refreshToken,
  r.body,
);
const cred = (await db('AUTH_DATABASE_URL')`SELECT * FROM credentials WHERE email = ${gwEmail}`)[0];
check(
  'the credentials row exists and matches the response user',
  !!cred && cred.id === r.body.data.user.id,
  cred?.id,
);
r = await gw('POST', '/api/v1/auth/login', null, { email: gwEmail, password: PASSWORD });
const viaToken: string = r.body.data?.accessToken;
check('POST /auth/login through the gateway → 200', r.status === 200 && !!viaToken, r.body);
r = await gw('GET', '/api/v1/profiles', viaToken);
check(
  'and that token is accepted by the gateway’s authenticated routes',
  r.status === 200,
  r.status,
);
r = await gw('POST', '/api/v1/auth/login', null, {
  email: gwEmail,
  password: 'wrong-password-1A!',
});
check(
  'a wrong password through the gateway → 401 (the service’s answer passes through)',
  r.status === 401,
  r.body,
);
r = await gw('POST', '/api/v1/auth/logout', viaToken);
check('POST /auth/logout through the gateway → 200', r.status === 200, r.body);
r = await gw('GET', '/api/v1/profiles', viaToken);
check(
  'and the token is then dead at the gateway (401 TOKEN_REVOKED)',
  r.status === 401 && code(r) === 'TOKEN_REVOKED',
  r.body,
);

// ── 5e. Routes added for the frontend in Weeks 10-13 (M-W13-1, G99 / G121 / G144) ─────────

section('5e. ai-content routes under /profiles, /dashboard, public /consent/*, /users (admin)');
const AI_DB = db('AI_CONTENT_DATABASE_URL');
const notRouteMissing = (res: { body: { error?: { message?: string } } }) =>
  !/^Route .* not found$/.test(res.body?.error?.message ?? '');
const onAi = (m: string, p: string, token: string, b?: unknown) => http(m, p, token, b, AI);

// G99: the four ai-content paths nested under /profiles/:id, matched before the user-provider wildcard.
const nested: Array<[string, string, unknown]> = [
  ['POST', `/profiles/${callerSelf}/outcome-review/narrative`, {}],
  ['GET', `/profiles/${callerSelf}/outcome-review/narratives`, undefined],
  ['POST', `/profiles/${callerSelf}/care-plan/draft`, {}],
  ['POST', `/profiles/${callerSelf}/rro/domain-classification`, {}],
];
const anon401: number[] = [];
for (const [m, p, b] of nested) anon401.push((await gw(m, `/api/v1${p}`, null, b)).status);
check(
  'G99: all four ai-content profile paths answer 401 to an anonymous caller (routed, authenticated)',
  anon401.every((s) => s === 401),
  anon401,
);
for (const [m, p, b] of nested.slice(0, 3)) {
  const viaGw = await gw(m, `/api/v1${p}`, caller.token, b);
  const viaSvc = await onAi(m, p, caller.token, b);
  check(
    `G99: ${m} ${p.replace(callerSelf, ':id')} reaches ai-content (same status and code as the service port, not the gateway's or user-provider's route-not-found)`,
    viaGw.status === viaSvc.status &&
      code(viaGw) === code(viaSvc) &&
      notRouteMissing(viaGw) &&
      viaGw.status === 403,
    { viaGw: [viaGw.status, viaGw.body], viaSvc: [viaSvc.status, viaSvc.body] },
  );
}
r = await gw('POST', `/api/v1/profiles/${callerSelf}/rro/domain-classification`, caller.token, {});
const classRows =
  await AI_DB`SELECT id, profile_id FROM rro_classifications WHERE id = ${r.body.data?.id ?? GHOST}::uuid`;
check(
  'G99: domain-classification through the gateway → 200 and the stored row exists for that profile (ai-content database)',
  r.status === 200 && classRows.length === 1 && classRows[0]?.profile_id === callerSelf,
  { status: r.status, rows: classRows.length },
);
r = await gw('POST', `/api/v1/profiles/${callerSelf}/rro/domain-classification`, victim.token, {});
check(
  'cross-tenant: another account cannot classify this profile through the gateway (404, nothing stored)',
  r.status === 404 &&
    (
      await AI_DB`SELECT count(*)::int AS n FROM rro_classifications WHERE profile_id = ${callerSelf}::uuid`
    )[0]?.n === 1,
  r.body,
);
r = await gw('POST', `/api/v1/profiles/${callerSelf}/care-plan/draft`, provider.token, {});
check(
  'a provider with no seat on the profile is answered by ai-content (4xx envelope that is not route-not-found)',
  r.status >= 400 && r.status < 500 && notRouteMissing(r),
  r.body,
);
r = await gw('POST', `/api/v1/profiles/${callerSelf}/care-plan/draft`, caller.token, 'not json{');
check(
  'a malformed body is refused by the service (4xx), not by the gateway',
  r.status >= 400 && r.status < 500 && notRouteMissing(r),
  r.status,
);
// The neighbours that share a prefix keep going to user-provider.
for (const p of [
  `/profiles/${callerSelf}/outcome-review`,
  `/profiles/${callerSelf}/care-plan/tasks`,
]) {
  const viaGw = await gw('GET', `/api/v1${p}`, caller.token);
  const viaUp = await http('GET', p, caller.token);
  check(
    `GET ${p.replace(callerSelf, ':id')} still reaches user-provider (same status and code as its own port)`,
    viaGw.status === viaUp.status && code(viaGw) === code(viaUp) && notRouteMissing(viaGw),
    { viaGw: viaGw.status, viaUp: viaUp.status },
  );
}
r = await gw(
  'POST',
  `/api/v1/profiles/${callerSelf}/outcome-review/narrative/extra`,
  caller.token,
  {},
);
check(
  'a longer path under narrative is not routed to ai-content (404)',
  r.status === 404,
  r.status,
);

// G121: the account-level dashboard.
r = await gw('GET', '/api/v1/dashboard');
check('G121: GET /dashboard without a token → 401', r.status === 401, r.status);
r = await gw('GET', '/api/v1/dashboard', caller.token);
const dashProfiles = (r.body.data?.profiles ?? []) as Array<{ profile_id: string }>;
const ownedIds = (
  await core`SELECT id FROM profiles WHERE account_user_id = ${callerUserId}::uuid AND status = 'active' ORDER BY id`
).map((x) => x.id as string);
check(
  'G121: GET /dashboard with a token → 200, one card per active profile of the caller (database ids)',
  r.status === 200 &&
    Bun.deepEquals(dashProfiles.map((p) => p.profile_id).sort(), [...ownedIds].sort()) &&
    ownedIds.length >= 1,
  { status: r.status, got: dashProfiles.length, db: ownedIds.length },
);
r = await gw('GET', '/api/v1/dashboard', rev.token);
check('GET /dashboard with a logged-out token → 401', r.status === 401, r.status);
r = await gw('GET', `/api/v1/profiles/${callerSelf}/dashboard`, caller.token);
check(
  'GET /profiles/:id/dashboard (the per-profile view) still works (200)',
  r.status === 200,
  r.status,
);

// G144: the public verified-consent link routes.
const consentIp = `10.${octet}.251.9`;
const cgw = (m: string, p: string, b?: unknown, extra: Record<string, string> = {}) =>
  http(m, `/api/v1${p}`, null, b, GATEWAY, { 'X-Forwarded-For': consentIp, ...extra });
onCleanup(async () => {
  await Bun.$`docker exec w7redis redis-cli DEL ratelimit:consent-public:ip:${consentIp} ratelimit:gateway:ip:${consentIp} ratelimit:consent-public:ip:10.${octet}.252.1 ratelimit:gateway:ip:10.${octet}.252.1`
    .quiet()
    .nothrow();
});
r = await cgw('GET', '/consent/verify?token=not-a-real-link');
check(
  'G144: GET /consent/verify needs no token: the service answers 404 CONSENT_LINK_INVALID (not 401, not the gateway route-not-found)',
  r.status === 404 && code(r) === 'CONSENT_LINK_INVALID',
  r.body,
);
check(
  'and carries the consent-public budget headers (20 a minute per address, docs/33)',
  r.headers.get('x-ratelimit-limit') === '20' && !!r.headers.get('x-ratelimit-remaining'),
  Object.fromEntries(r.headers),
);
r = await cgw('POST', '/consent/decline?token=not-a-real-link', undefined, {
  Authorization: 'Bearer not-a-jwt',
});
check(
  'a garbage Authorization header does not matter on a public route (404 CONSENT_LINK_INVALID, never 401)',
  r.status === 404 && code(r) === 'CONSENT_LINK_INVALID',
  r.body,
);
r = await cgw('GET', '/consent/something-else');
check(
  'only verify and decline are routed: /consent/<other> → gateway 404',
  r.status === 404 && !notRouteMissing(r),
  r.body,
);

const consentEmail = (tag: string) => `gwconsent-${tag}-${RUN}@consent.test`;
const mkDependent = async (tag: string) => {
  const p = await createProfile(caller.token, {
    relation: 'father',
    firstName: `gw${tag}${RUN.replace(/[^a-z]/g, 'x')}`,
    lastName: 'Consentfile',
    email: consentEmail(tag),
    dateOfBirth: '1950-03-04',
  });
  return p.id as string;
};
const linkToken = async (tag: string): Promise<string> => {
  const msgs = await waitFor(
    () => mailSearch(`to:"${consentEmail(tag)}"`),
    (m) => m.length >= 1,
    10_000,
  );
  const full = (await (
    await fetch(
      `${process.env.TEST_MAILPIT_URL ?? 'http://localhost:8026'}/api/v1/message/${msgs[0]?.ID}`,
    )
  ).json()) as { Text?: string };
  const hit = /[?&]token=([A-Za-z0-9_%.\-]+)/.exec(full.Text ?? '');
  return hit ? decodeURIComponent(hit[1] as string) : '';
};

const depA = await mkDependent('a');
// V-W14-1: creating a dependent already asks for verified consent (CONSENT_AUTO_REQUEST, default on), so
// the request exists before anyone calls POST. The gateway must show it to the owner (GET), and the
// owner POST must REACH user-provider with the identity intact: it answers its own 409 for a second
// request, which only the service itself can say.
r = await gw('GET', `/api/v1/profiles/${depA}/consent-verification`, caller.token);
check(
  'the owner reads the consent request through the gateway (authenticated, 200, pending since creation)',
  r.status === 200 && r.body.data?.current?.status === 'pending',
  r.body,
);
const verifId: string = r.body.data?.current?.id;
r = await gw('POST', `/api/v1/profiles/${depA}/consent-verification`, caller.token, {});
check(
  'the owner POST reaches user-provider through the gateway (authenticated; 409 CONSENT_REQUEST_PENDING, one request at a time)',
  r.status === 409 && code(r) === 'CONSENT_REQUEST_PENDING',
  r.body,
);
r = await gw('GET', `/api/v1/profiles/${depA}/consent-verification`);
check(
  'the owner read stays authenticated at the gateway (401 without a token)',
  r.status === 401,
  r.status,
);
const tokA = await linkToken('a');
check('the emailed link carries a token', tokA.split('.').length === 4, tokA.slice(0, 12));
r = await cgw('GET', `/consent/verify?token=${encodeURIComponent(tokA)}`);
check(
  'G144: the person opens the link through the gateway with no login → 200 landing content, no patient name',
  r.status === 200 && !JSON.stringify(r.body).includes('Consentfile'),
  r.body,
);
let vrow = (await core`SELECT status FROM consent_verification WHERE id = ${verifId}::uuid`)[0];
check('DB: reading the link did not use it up (still pending)', vrow?.status === 'pending', vrow);
r = await cgw('POST', `/consent/verify?token=${encodeURIComponent(tokA)}`);
vrow = (await core`SELECT status FROM consent_verification WHERE id = ${verifId}::uuid`)[0];
check(
  'G144: agreeing through the gateway → 200 verified, and the database row says verified',
  r.status === 200 && r.body.data?.status === 'verified' && vrow?.status === 'verified',
  { body: r.body, row: vrow },
);
r = await cgw('POST', `/consent/verify?token=${encodeURIComponent(tokA)}`);
check(
  'the same link a second time → 404 CONSENT_LINK_INVALID (single use)',
  r.status === 404 && code(r) === 'CONSENT_LINK_INVALID',
  r.body,
);

const depB = await mkDependent('b');
r = await gw('GET', `/api/v1/profiles/${depB}/consent-verification`, caller.token);
const verifB: string = r.body.data?.current?.id;
const tokB = await linkToken('b');
r = await cgw('POST', `/consent/decline?token=${encodeURIComponent(tokB)}`);
vrow = (await core`SELECT status FROM consent_verification WHERE id = ${verifB}::uuid`)[0];
check(
  'G144: declining through the gateway → 200 declined, and the database row says declined',
  r.status === 200 && r.body.data?.status === 'declined' && vrow?.status === 'declined',
  { body: r.body, row: vrow },
);

// The per-address budget: the 21st request in a minute from one address is refused.
const burnIp = `10.${octet}.252.1`;
const burn: number[] = [];
let lastBurn = r;
for (let i = 0; i < 21; i++) {
  lastBurn = await http('GET', '/api/v1/consent/verify?token=burn', null, undefined, GATEWAY, {
    'X-Forwarded-For': burnIp,
  });
  burn.push(lastBurn.status);
}
check(
  'G144 / docs-33: 20 requests from one address are answered, the 21st → 429 RATE_LIMITED with Retry-After',
  burn.slice(0, 20).every((s) => s === 404) &&
    lastBurn.status === 429 &&
    code(lastBurn) === 'RATE_LIMITED' &&
    !!lastBurn.headers.get('retry-after') &&
    lastBurn.headers.get('x-ratelimit-remaining') === '0',
  { burn, headers: Object.fromEntries(lastBurn.headers) },
);
r = await cgw('GET', '/consent/verify?token=x');
check(
  'another address is unaffected by that budget',
  r.status === 404 && code(r) === 'CONSENT_LINK_INVALID',
  r.status,
);

// GET /users: the admin list, role-checked at the edge.
r = await gw('GET', '/api/v1/users');
check('GET /users without a token → 401', r.status === 401, r.status);
r = await gw('GET', '/api/v1/users', caller.token);
check('GET /users with a patient token → 403 at the gateway', r.status === 403, r.status);
r = await gw('GET', '/api/v1/users', admin.token);
check(
  'GET /users with an admin token → 200 (user-provider’s list)',
  r.status === 200 && Array.isArray(r.body.data),
  r.body,
);

// ── 6. The aggregated Swagger spec ───────────────────────────────────────────

section('6. /docs/json merges the downstream specs under /api/v1');
interface MergedSpec {
  openapi?: string;
  paths?: Record<string, unknown>;
  components?: { schemas?: Record<string, unknown>; securitySchemes?: Record<string, unknown> };
  tags?: Array<{ name: string; description?: string }>;
}
const specRes = await fetch(`${GATEWAY}/docs/json`, {
  headers: { 'X-Forwarded-For': `10.${octet}.0.7` },
});
check('200 OK', specRes.status === 200, specRes.status);
const spec = (await specRes.json()) as MergedSpec;
const specPaths = Object.keys(spec.paths ?? {});
check('the spec is OpenAPI 3', String(spec.openapi).startsWith('3.'), spec.openapi);
check('it merged a non-trivial number of paths', specPaths.length > 20, specPaths.length);
check(
  'every path carries the /api/v1 gateway prefix',
  specPaths.every((p) => p.startsWith('/api/v1')),
  specPaths.filter((p) => !p.startsWith('/api/v1')),
);
check('the profile collection is documented', specPaths.includes('/api/v1/profiles'), specPaths);
check(
  'so are the per-profile paths',
  [
    '/api/v1/profiles/{id}',
    '/api/v1/profiles/{id}/consent',
    '/api/v1/profiles/{id}/rro-state',
  ].every((p) => specPaths.includes(p)),
  specPaths.filter((p) => p.startsWith('/api/v1/profiles')),
);
check(
  'user-provider paths merged with the service’s own prefix rewritten',
  specPaths.some((p) => p.startsWith('/api/v1/users/')) &&
    specPaths.some((p) => p.startsWith('/api/v1/providers')),
  specPaths.slice(0, 5),
);
const specHas = (shape: RegExp) => specPaths.some((p) => shape.test(p));
check(
  'the care team and care plan paths are in the merged spec (user-provider)',
  specHas(/^\/api\/v1\/profiles\/\{[^}]+\}\/care-team$/) &&
    specHas(/^\/api\/v1\/profiles\/\{[^}]+\}\/care-plans$/) &&
    specPaths.includes('/api/v1/care-team/my-patients'),
  specPaths.filter((p) => p.includes('care-')),
);
check(
  'the report sections path is in the merged spec (ai-content)',
  specHas(/^\/api\/v1\/reports\/\{[^}]+\}\/sections$/),
  specPaths.filter((p) => p.includes('/reports/')),
);
check(
  'booking and payment paths are in the merged spec',
  specPaths.some((p) => p.startsWith('/api/v1/bookings')) &&
    specPaths.some((p) => p.startsWith('/api/v1/payments')),
  specPaths.length,
);
const authPaths = specPaths.filter((p) => p.startsWith('/api/v1/auth/'));
const authTag = (spec.tags ?? []).find((t) => t.name === 'auth');
check(
  authPaths.length > 0
    ? 'a second downstream service (auth) merged under its own prefix'
    : 'auth is unreachable and the spec records it rather than dropping it',
  authPaths.length > 0 || String(authTag?.description).includes('unreachable'),
  { authPaths: authPaths.length, authTag },
);
check(
  'the gateway injects its own BearerAuth security scheme into the merged spec',
  Object.keys(spec.components?.securitySchemes ?? {}).includes('BearerAuth'),
  Object.keys(spec.components?.securitySchemes ?? {}),
);
check(
  'downstream tags were carried over',
  (spec.tags ?? []).some((t) => t.name === 'Profiles'),
  (spec.tags ?? []).map((t) => t.name),
);
const leakedInternal = specPaths.filter((p) => p.startsWith('/api/v1/internal/'));
check(
  'the public spec does not advertise the internal (HMAC-only) surface',
  leakedInternal.length === 0,
  leakedInternal,
);
const ui = await fetch(`${GATEWAY}/docs`, { headers: { 'X-Forwarded-For': `10.${octet}.0.8` } });
check(
  '/docs serves the HTML UI',
  ui.status === 200 &&
    (ui.headers.get('content-type') ?? '').includes('text/html') &&
    (await ui.text()).includes('<html'),
  ui.status,
);

// ── 7. Correlation id ────────────────────────────────────────────────────────

section('7. X-Correlation-ID round-trips');
const correlationId = `gw-e2e-${RUN}-${crypto.randomUUID()}`;
r = await gw('GET', '/api/v1/profiles', caller.token, undefined, {
  'X-Correlation-ID': correlationId,
});
check('200 OK', r.status === 200, r.status);
check(
  'the response carries the id the caller sent',
  r.headers.get('X-Correlation-ID') === correlationId,
  r.headers.get('X-Correlation-ID'),
);
const rows = await waitFor(
  () => core`SELECT actor_id, path FROM phi_access_log WHERE correlation_id = ${correlationId}`,
  (x) => x.length >= 1,
);
check(
  'user-provider-service recorded the same id against the caller',
  rows.length >= 1 && rows.every((x) => x.actor_id === caller.credentialId),
  rows,
);
r = await gw('GET', '/api/v1/profiles', caller.token);
check(
  'a request with no id is still given one',
  !!r.headers.get('X-Correlation-ID'),
  r.headers.get('X-Correlation-ID'),
);
r = await gw('GET', '/api/v1/bookings', caller.token, undefined, {
  'X-Correlation-ID': correlationId,
});
check(
  'the id also survives a hop to booking-service',
  r.headers.get('X-Correlation-ID') === correlationId,
);
r = await gw('GET', '/api/v1/nope', null);
check('and is present on the gateway’s own 404', !!r.headers.get('X-Correlation-ID'));

// ── 8. The gateway's own rate limit (429) ────────────────────────────────────

section('8. The gateway limits each address to RATE_LIMIT_MAX_REQUESTS per window');
const limitIp = `10.${octet}.251.1`;
const max = Number(process.env.RATE_LIMIT_MAX_REQUESTS ?? 100);
await Bun.$`docker exec w7redis redis-cli DEL ratelimit:gateway:ip:${limitIp}`.quiet().nothrow();
const statuses: number[] = [];
let last = { status: 0, headers: new Headers(), body: {} as { error?: { code?: string } } };
for (let i = 0; i < max + 1; i++) {
  const res = await http('GET', '/health/live', null, undefined, GATEWAY, {
    'X-Forwarded-For': limitIp,
  });
  statuses.push(res.status);
  last = res;
}
check(
  `the first ${max} requests from one address are answered`,
  statuses.slice(0, max).every((s) => s === 200),
  statuses.filter((s) => s !== 200),
);
check(
  'request number 101 → 429 RATE_LIMITED with a Retry-After / reset',
  last.status === 429 &&
    !!(last.headers.get('retry-after') ?? last.headers.get('x-ratelimit-reset')),
  { status: last.status, body: last.body },
);
check(
  'the limit headers say 0 remaining',
  last.headers.get('x-ratelimit-remaining') === '0' &&
    last.headers.get('x-ratelimit-limit') === String(max),
  Object.fromEntries(last.headers),
);
r = await http('GET', '/api/v1/profiles', caller.token, undefined, GATEWAY, {
  'X-Forwarded-For': limitIp,
});
check(
  'while limited, even an authenticated route from that address is refused (429)',
  r.status === 429,
  r.status,
);
r = await gw('GET', '/api/v1/profiles', caller.token);
check('another address is unaffected', r.status === 200, r.status);

await finish();
