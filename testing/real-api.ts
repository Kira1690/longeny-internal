/**
 * testing/real-api.ts — the shared toolkit for suites written under the testing improvement
 * principle (prep/testing/README.md): ZERO MOCK, ZERO STUB, ZERO SEEDING.
 *
 * Plain TypeScript, imported by relative path from any service's tests:
 *
 *   import { check, section, http, register, makeProvider, finish } from '../../../testing/real-api.js';
 *
 * Every actor a suite uses is created through the same API calls a client would make; every token
 * comes from a real login through auth-service. Nothing here signs a JWT. The only committed
 * credential a test may use is the seeded `superadmin@longeny.com` (see loginSuperAdmin).
 *
 * ── Environment (all optional except the databases; `set -a; source .env; set +a` first) ─────────
 *   AUTH_URL        auth-service            default http://localhost:3001
 *   TEST_BASE_URL   the service under test  default http://localhost:3002  (exported as UP)
 *   BOOKING_URL     booking-service         default http://localhost:3003
 *   AI_CONTENT_URL  ai-content-service      default http://localhost:3004
 *   PAYMENT_URL     payment-service         default http://localhost:3005
 *   GATEWAY_URL     gateway                 default http://localhost:3000
 *   TEST_MAILPIT_URL                        default http://localhost:8026
 *   CORE_DATABASE_URL, AUTH_DATABASE_URL, HMAC_SECRET are required; other *_DATABASE_URLs on demand.
 *
 * ── API (kept small and stable; add, do not change) ──────────────────────────────────────────────
 * Counters   check(name, ok, detail?)  section(title)  finish(...closers) -> exits 0/1
 *            counts()  onCleanup(fn)  skip(name, why)  requireServices([[name, baseUrl], ...])
 * HTTP       http(method, path, token?, body?, base?, headers?) -> {status, body, text, headers}
 *            authHttp(method, path, token?, body?)       same, against auth-service
 *            hmac(method, path, payload?, opts?, base?)  HMAC-signed internal call -> Res
 *              opts: {signature?, timestamp?, omitHeaders?, service?}  (path is signed as given, query included)
 *            malformedJson(method, path, token?, base?)  sends an unparseable body
 * Database   db(envName = 'CORE_DATABASE_URL') -> postgres.Sql (cached, closed by finish)
 *            core -> db('CORE_DATABASE_URL')   waitFor(probe, done, ms?)   userRowId(credentialId)
 * Naming     RUN (unique per run)  PASSWORD  claims(token)  uniq(label)  sha256(s)
 * Accounts   register(label, tag?) -> Account          (auth register -> login)
 *            login(email, password) -> accessToken     loginFull(email, password) -> {accessToken, refreshToken}
 *            loginSuperAdmin() -> token                relogin(account) -> token (refreshes account.token)
 *            assignRoles(superToken, account, roleNames) -> token   (PUT /auth/users/:id/roles + relogin)
 *            withPermissions(superToken, account, permNames, tag?) -> token   (a custom role with EXACTLY
 *                these permissions, created through POST /auth/roles + PUT /auth/roles/:id/permissions)
 *            makeAdmin(label, tag?) -> Account
 *            makeProvider(label, tag?, {superToken?, specialization?}) -> Provider
 *              {providerId (providers.id), userId (users.id), credentialId (JWT sub), token, account}
 * Profiles   selfProfileId(token)  createProfile(token, body|label) -> {id, data}
 *            deactivateProfile(token, profileId)
 *            addTeamMember(profileId, who, role, byToken, ownerToken) -> membershipId (propose + owner consent)
 * Config     setUserProviderUrl(url)  setAuthHeaders(fn | null)   (see their comments)
 * Sessions   logout(token)  expectRevoked(account, method, path, body?, base?) -> response
 *            (logs in a fresh session, logs it out through POST /auth/logout, reuses the dead token,
 *             asserts 401 TOKEN_REVOKED)
 * Redis      clearRateLimit(prefix, credentialId)
 * Mailpit    mailSearch(query) -> messages[]   mailCount(query)
 *
 * Gotchas
 *  - assignRoles / withPermissions REPLACE the account's roles and sign it out everywhere
 *    (auth-service revokes every earlier token): always use the token they return.
 *  - expectRevoked(account, method, path, body?, base?, headers?) logs in a fresh session, so it
 *    never invalidates account.token.
 *  - The user-provider limiters allow 120 requests per minute per ACCOUNT (prefixes: profiles,
 *    care-plans, care-team, care-team-mine, ...): call clearRateLimit(prefix, credentialId) before a
 *    request-heavy section, and after a 429 test.
 *  - Custom roles from withPermissions are deleted from the auth database by finish(); there is no
 *    route to delete a role or an account, so test accounts stay (unique per RUN).
 *
 * Direct SQL in a suite is limited to read-only SELECTs, reference data the product never creates
 * through an API (comment it), constraint/trigger probes (comment it), and cleanup of the run's own rows.
 */
import crypto from 'node:crypto';
import postgres from 'postgres';

// ── configuration ──────────────────────────────────────────────────────────────

export const AUTH = process.env.AUTH_URL ?? 'http://localhost:3001';
/**
 * user-provider-service. A live binding: suites whose own service is NOT user-provider (the booking,
 * payment and gateway suites get TEST_BASE_URL = their own service from run-e2e.sh) call
 * setUserProviderUrl() once at the top so makeProvider/createProfile/... reach user-provider.
 */
export let UP = process.env.TEST_BASE_URL ?? 'http://localhost:3002';
export function setUserProviderUrl(url: string) {
  UP = url;
}
export const BOOKING = process.env.BOOKING_URL ?? 'http://localhost:3003';
export const AI = process.env.AI_CONTENT_URL ?? 'http://localhost:3004';
export const PAYMENT = process.env.PAYMENT_URL ?? 'http://localhost:3005';
export const GATEWAY = process.env.GATEWAY_URL ?? 'http://localhost:3000';
export const MAILPIT = process.env.TEST_MAILPIT_URL ?? 'http://localhost:8026';
export const HMAC_SECRET = process.env.HMAC_SECRET as string;

if (!process.env.CORE_DATABASE_URL || !process.env.AUTH_DATABASE_URL || !HMAC_SECRET) {
  console.error(
    'env missing (CORE_DATABASE_URL / AUTH_DATABASE_URL / HMAC_SECRET) — `source .env`?',
  );
  process.exit(1);
}

// biome-ignore lint/suspicious/noExplicitAny: parsed JSON of unknown shape in a test helper
export type Json = any;

export const RUN = Date.now().toString(36);
export const PASSWORD = 'RealApi123!@#x';
export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
/** A run-unique name: `label-<RUN>`. */
export const uniq = (label: string) => `${label}-${RUN}`;
/** Decoded (NOT verified) JWT payload, for asserting what a real login put in a token. */
export const claims = (t: string): Json =>
  JSON.parse(Buffer.from(t.split('.')[1] as string, 'base64').toString());

// ── counters ───────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
let skipped = 0;
export function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(
      `  ✗ ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)?.slice(0, 900)}`}`,
    );
  }
}
export function skip(name: string, why: string) {
  skipped++;
  console.log(`  - SKIPPED ${name} — ${why}`);
}
export function section(title: string) {
  console.log(`\n[ ${title} ]`);
}
export const counts = () => ({ passed, failed, skipped });

const cleanups: Array<() => Promise<unknown>> = [];
/** Register work to run (in reverse order) when finish() is called. Errors are swallowed. */
export function onCleanup(fn: () => Promise<unknown>) {
  cleanups.push(fn);
}

// ── databases ──────────────────────────────────────────────────────────────────

const handles = new Map<string, postgres.Sql>();
/** A cached postgres handle for the database named by an env var; closed by finish(). */
export function db(envName = 'CORE_DATABASE_URL'): postgres.Sql {
  let h = handles.get(envName);
  if (!h) {
    const url = process.env[envName];
    if (!url) throw new Error(`${envName} missing — did you \`source .env\`?`);
    h = postgres(url);
    handles.set(envName, h);
  }
  return h;
}
export const core = db('CORE_DATABASE_URL');

/** Audit rows and similar are written after the response; poll instead of racing. */
export async function waitFor<T>(
  probe: () => Promise<T>,
  done: (v: T) => boolean,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await probe();
  while (!done(last) && Date.now() < deadline) {
    await Bun.sleep(100);
    last = await probe();
  }
  return last;
}

/** users.id for an auth credential id (the row user-provider creates for a registered account). */
export async function userRowId(credentialId: string): Promise<string> {
  const rows = await waitFor(
    () => core`SELECT id FROM users WHERE auth_id = ${credentialId}::uuid`,
    (r) => r.length > 0,
    3000,
  );
  return rows[0]?.id as string;
}

// ── HTTP ───────────────────────────────────────────────────────────────────────

export interface Res {
  status: number;
  body: Json;
  text: string;
  headers: Headers;
}

export async function http(
  method: string,
  path: string,
  token?: string | null,
  body?: unknown,
  base: string = UP,
  headers: Record<string, string> = {},
): Promise<Res> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: Json = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, body: parsed, text, headers: res.headers };
}
/**
 * Extra headers added to every authHttp() call (and so to register/login/logout/assignRoles/...).
 * auth-rbac uses it to give each call its own X-Forwarded-For, because auth-service's login limiter
 * (5 per 15 minutes) is keyed on the caller address and that suite runs against the production limit.
 */
let authHeaderProvider: (() => Record<string, string>) | null = null;
export function setAuthHeaders(fn: (() => Record<string, string>) | null) {
  authHeaderProvider = fn;
}
export const authHttp = (method: string, path: string, token?: string | null, body?: unknown) =>
  http(method, path, token, body, AUTH, authHeaderProvider?.() ?? {});

/** A request whose body is not JSON at all (the 400 case for body-taking routes). */
export const malformedJson = (method: string, path: string, token?: string | null, base = UP) =>
  http(method, path, token, '{"not json', base);

/** An HMAC-signed service call, signed the way another service would (over the raw body string). */
export async function hmac(
  method: string,
  path: string,
  payload?: unknown,
  opts: {
    signature?: string;
    timestamp?: number;
    omitHeaders?: boolean;
    service?: string;
  } = {},
  base: string = UP,
): Promise<Res> {
  const body = payload === undefined ? '' : JSON.stringify(payload);
  const ts = (opts.timestamp ?? Date.now()).toString();
  const sig = crypto
    .createHmac('sha256', HMAC_SECRET)
    .update(`${method.toUpperCase()}\n${path}\n${ts}\n${sha256(body)}`)
    .digest('hex');
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(opts.omitHeaders
        ? {}
        : {
            'X-Service-Name': opts.service ?? 'real-api-suite',
            'X-Timestamp': ts,
            'X-Signature': opts.signature ?? sig,
          }),
    },
    body: body || undefined,
  });
  const text = await res.text();
  let parsed: Json = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, body: parsed, text, headers: res.headers };
}

// ── accounts ───────────────────────────────────────────────────────────────────

export interface Account {
  label: string;
  email: string;
  /** auth-service credential id (the JWT `sub`). */
  credentialId: string;
  /** Latest access token from a real login. */
  token: string;
  refreshToken: string;
}

export async function loginFull(email: string, password: string) {
  const r = await authHttp('POST', '/auth/login', null, { email, password });
  if (r.status !== 200)
    throw new Error(`login ${email} failed: ${r.status} ${JSON.stringify(r.body)}`);
  return {
    accessToken: r.body.data.accessToken as string,
    refreshToken: r.body.data.refreshToken as string,
  };
}
export async function login(email: string, password: string): Promise<string> {
  return (await loginFull(email, password)).accessToken;
}
/** The seeded super admin — the one committed credential tests may use. */
export const loginSuperAdmin = () => login('superadmin@longeny.com', 'SuperAdmin123!@#');

export async function register(label: string, tag = 'rapi'): Promise<Account> {
  const email = `${tag}-${label}-${RUN}@longeny.test`.toLowerCase();
  const r = await authHttp('POST', '/auth/register', null, {
    email,
    password: PASSWORD,
    firstName: label,
    lastName: 'Suite',
  });
  if (r.status !== 201)
    throw new Error(`register ${label} failed: ${r.status} ${JSON.stringify(r.body)}`);
  const t = await loginFull(email, PASSWORD);
  return {
    label,
    email,
    credentialId: r.body.data.user.id,
    token: t.accessToken,
    refreshToken: t.refreshToken,
  };
}
/** Log in again (new session); refreshes and returns account.token. */
export async function relogin(a: Account): Promise<string> {
  const t = await loginFull(a.email, PASSWORD);
  a.token = t.accessToken;
  a.refreshToken = t.refreshToken;
  return a.token;
}

const roleCache = new Map<string, string>();
async function roleId(superToken: string, name: string): Promise<string> {
  const hit = roleCache.get(name);
  if (hit) return hit;
  const roles = await authHttp('GET', '/auth/roles', superToken);
  for (const r of roles.body?.data ?? []) roleCache.set(r.name, r.id);
  const id = roleCache.get(name);
  if (!id) throw new Error(`role ${name} does not exist`);
  return id;
}

/**
 * PUT /auth/users/:id/roles with the named roles (REPLACES the set), then log the account in again
 * so its token carries the new roles. Returns the new token (also stored on the account).
 */
export async function assignRoles(superToken: string, a: Account, roleNames: string[]) {
  const ids = await Promise.all(roleNames.map((n) => roleId(superToken, n)));
  const r = await authHttp('PUT', `/auth/users/${a.credentialId}/roles`, superToken, {
    roleIds: ids,
  });
  if (r.status !== 200)
    throw new Error(`assign ${roleNames} to ${a.label}: ${r.status} ${JSON.stringify(r.body)}`);
  return relogin(a);
}

let allPermissionIds: Map<string, string> | null = null;
/**
 * Give the account a custom role holding EXACTLY `permNames` (through the real RBAC routes) and
 * log in again. The role is deleted from the auth database at finish(). Calling it again with
 * another set re-points the account.
 */
export async function withPermissions(
  superToken: string,
  a: Account,
  permNames: string[],
  tag = 'perm',
): Promise<string> {
  if (!allPermissionIds) {
    const adminRole = await roleId(superToken, 'admin');
    const r = await authHttp('GET', `/auth/roles/${adminRole}/permissions`, superToken);
    allPermissionIds = new Map<string, string>(
      (r.body?.data?.permissions ?? []).map((p: Json) => [p.name as string, p.id as string]),
    );
  }
  const permissionIds = permNames.map((n) => {
    const id = allPermissionIds?.get(n);
    if (!id) throw new Error(`permission ${n} does not exist`);
    return id;
  });
  const name = `${tag}-${RUN}-${crypto.randomUUID().slice(0, 6)}`;
  const created = await authHttp('POST', '/auth/roles', superToken, {
    name,
    description: 'real-api suite role',
  });
  const rid: string = created.body?.data?.id;
  if (created.status !== 201 || !rid)
    throw new Error(`create role: ${created.status} ${JSON.stringify(created.body)}`);
  roleCache.set(name, rid);
  onCleanup(async () => {
    const authDb = db('AUTH_DATABASE_URL');
    await authDb`DELETE FROM user_roles WHERE role_id = ${rid}::uuid`;
    await authDb`DELETE FROM role_permissions WHERE role_id = ${rid}::uuid`;
    await authDb`DELETE FROM roles WHERE id = ${rid}::uuid`;
  });
  const put = await authHttp('PUT', `/auth/roles/${rid}/permissions`, superToken, {
    permissionIds,
  });
  if (put.status !== 200)
    throw new Error(`set role permissions: ${put.status} ${JSON.stringify(put.body)}`);
  return assignRoles(superToken, a, [name]);
}

export async function makeAdmin(label: string, tag = 'rapi'): Promise<Account> {
  const a = await register(label, tag);
  const sup = await loginSuperAdmin();
  await assignRoles(sup, a, ['admin']);
  return a;
}

export interface Provider {
  /** providers.id */
  providerId: string;
  /** users.id (what care-team stores as provider_user_id) */
  userId: string;
  /** auth-service credential id (the JWT `sub`), same as account.credentialId */
  credentialId: string;
  token: string;
  account: Account;
}
/**
 * register -> POST /providers/register -> admin verifies -> super admin assigns role `provider`
 * -> login again. Returns the provider with a token carrying the provider role.
 */
export async function makeProvider(
  label: string,
  tag = 'rapi',
  opts: { superToken?: string; specialization?: string } = {},
): Promise<Provider> {
  const a = await register(label, tag);
  const sup = opts.superToken ?? (await loginSuperAdmin());
  const reg = await http('POST', '/providers/register', a.token, {
    businessName: `${tag} Clinic ${label} ${RUN}`,
    specializations: [opts.specialization ?? 'functional medicine'],
    qualifications: ['MD'],
    phone: '+919800000000',
    address: {
      line1: '1 Test Street',
      city: 'Pune',
      state: 'MH',
      country: 'IN',
      postalCode: '411001',
    },
  });
  if (reg.status !== 201)
    throw new Error(`providers/register ${label}: ${reg.status} ${JSON.stringify(reg.body)}`);
  const providerId = reg.body.data.id as string;
  const ver = await http('POST', `/admin/providers/${providerId}/verify`, sup, {});
  if (ver.status !== 200)
    throw new Error(`verify ${label}: ${ver.status} ${JSON.stringify(ver.body)}`);
  const token = await assignRoles(sup, a, ['provider']);
  const [u] = await core`SELECT id FROM users WHERE auth_id = ${a.credentialId}::uuid`;
  return { providerId, userId: u?.id as string, credentialId: a.credentialId, token, account: a };
}

// ── profiles / care team ───────────────────────────────────────────────────────

export async function selfProfileId(token: string): Promise<string> {
  const r = await http('GET', '/profiles', token);
  if (r.status !== 200) throw new Error(`GET /profiles: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data.find((p: Json) => p.is_self).id as string;
}

/** POST /profiles. `spec` is a full body or just a first-name label (father). */
export async function createProfile(token: string, spec: string | Record<string, unknown>) {
  const body =
    typeof spec === 'string'
      ? { relation: 'father', firstName: `${spec}${RUN.replace(/[^a-z]/g, 'x')}` }
      : spec;
  const r = await http('POST', '/profiles', token, body);
  if (r.status !== 201) throw new Error(`create profile: ${r.status} ${JSON.stringify(r.body)}`);
  return { id: r.body.data.id as string, data: r.body.data as Json };
}
/**
 * Since V-W14-1 a dependent MINOR (or a profile with its own email) is asked for verified consent
 * when it is created, and while the request is pending AI and providers are blocked. A suite that is
 * not about consent but needs clinical work on such a profile settles the question the way a
 * guardian would: a real attestation through the real endpoint. Returns the response.
 */
export async function attestConsent(token: string, profileId: string, category = 'minor_no_email') {
  return http('POST', `/profiles/${profileId}/consent-verification/attest`, token, {
    category,
    reason: 'Test fixture: this child has no guardian address of its own and cannot reply.',
    declaration: true,
  });
}

export const deactivateProfile = (token: string, profileId: string) =>
  http('DELETE', `/profiles/${profileId}`, token);

/** A lead (or lead-approved) proposes `who`; the account holder confirms. Returns the membership id. */
export async function addTeamMember(
  profileId: string,
  who: Provider,
  role: string,
  byToken: string,
  ownerToken: string,
): Promise<string> {
  const add = await http('POST', `/profiles/${profileId}/care-team`, byToken, {
    providerId: who.providerId,
    role,
  });
  check(`care team: ${role} proposed (201)`, add.status === 201, add.body);
  const consent = await http(
    'POST',
    `/profiles/${profileId}/care-team/${add.body?.data?.id}/consent`,
    ownerToken,
  );
  check(`care team: owner confirms ${role}`, consent.body?.data?.status === 'active', consent.body);
  return add.body?.data?.id as string;
}

// ── sessions ───────────────────────────────────────────────────────────────────

export const logout = (token: string) => authHttp('POST', '/auth/logout', token);

/**
 * The revoked-token case, with only real mechanisms: a fresh login, POST /auth/logout, then the
 * dead token against `path`. Asserts 401 TOKEN_REVOKED and returns the response.
 */
export async function expectRevoked(
  a: Account,
  method: string,
  path: string,
  body?: unknown,
  base: string = UP,
  headers: Record<string, string> = {},
) {
  const dead = (await loginFull(a.email, PASSWORD)).accessToken;
  const out = await logout(dead);
  const r = await http(method, path, dead, body, base, headers);
  check(
    `revoked token (logged out via the real route) -> 401 TOKEN_REVOKED: ${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')}`,
    out.status === 200 && r.status === 401 && r.body?.error?.code === 'TOKEN_REVOKED',
    { logout: out.status, status: r.status, body: r.body },
  );
  return r;
}

// ── redis / mailpit ────────────────────────────────────────────────────────────

/** Remove an account's rate-limit window for a limiter prefix (cleanup of this run's own key). */
export async function clearRateLimit(prefix: string, credentialId: string) {
  await Bun.$`docker exec w7redis redis-cli DEL ratelimit:${prefix}:account:${credentialId}`.quiet();
}

export async function mailSearch(query: string): Promise<Json[]> {
  const res = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(query)}`);
  const j = (await res.json()) as Json;
  return j.messages ?? [];
}
export const mailCount = async (query: string) => (await mailSearch(query)).length;

// ── row cross-checks ───────────────────────────────────────────────────────────

const norm = (v: unknown): unknown => {
  if (v === undefined || v === null) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') return JSON.stringify(v);
  return v;
};
/**
 * Compare a response object with the database row it claims to describe, EVERY column: dates are
 * compared as ISO strings, numerics numerically, null == absent. Returns the list of mismatches
 * (empty = identical). `ignore` skips columns the response legitimately omits; keys present in the
 * response but not in the row are reported unless named in `allowExtra` (e.g. a joined `reminders`).
 *   check('response == row', rowDiff(res.body.data, row).length === 0, rowDiff(res.body.data, row))
 */
export function rowDiff(
  api: Json,
  row: Json,
  opts: { ignore?: string[]; allowExtra?: string[] } = {},
): string[] {
  const out: string[] = [];
  // anonymised_at is GDPR retention bookkeeping (migration 0021); no response carries it.
  const skip = new Set([...(opts.ignore ?? []), 'anonymised_at']);
  for (const [k, dbv] of Object.entries(row)) {
    if (skip.has(k)) continue;
    if (!(k in (api ?? {}))) {
      out.push(`${k}: missing from response`);
      continue;
    }
    const a = norm(api[k]);
    const b = norm(dbv);
    const same =
      a === b ||
      (a !== null && b !== null && !Number.isNaN(Number(a)) && Number(a) === Number(b)) ||
      (typeof a === 'string' &&
        typeof b === 'string' &&
        Date.parse(a) === Date.parse(b) &&
        /T/.test(a));
    if (!same) out.push(`${k}: response=${JSON.stringify(a)} row=${JSON.stringify(b)}`);
  }
  const extra = new Set(opts.allowExtra ?? []);
  for (const k of Object.keys(api ?? {}))
    if (!(k in row) && !extra.has(k) && !skip.has(k)) out.push(`${k}: in response, not a column`);
  return out;
}

// ── finish ─────────────────────────────────────────────────────────────────────

/**
 * Run registered cleanups (reverse order), close extra closers and every db() handle, print the
 * count and exit non-zero on any failure. `closers` are optional extra async functions.
 */
export async function finish(...closers: Array<(() => Promise<unknown>) | undefined | null>) {
  for (const fn of [...cleanups].reverse()) await fn().catch(() => {});
  for (const c of closers) if (c) await c().catch(() => {});
  for (const h of handles.values()) await h.end().catch(() => {});
  console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`);
  process.exit(failed === 0 ? 0 : 1);
}

/** Fail fast when a service the suite needs is not up. */
export async function requireServices(services: Array<[string, string]>) {
  for (const [n, base] of services) {
    try {
      if (!(await fetch(`${base}/health`)).ok) throw new Error('not ok');
    } catch (e) {
      console.error(`${n} not reachable at ${base}: ${e}`);
      process.exit(1);
    }
  }
}

// ── Care plan: the clinician-written urgent-care line (G252) ──────────────────────────────
/** Key of the item every approved care plan must carry, written by the lead clinician. */
export const URGENT_LINE_KEY = 'general_urgent_care_clinician_line';
/** The text a lead writes for it in the fixtures (a real sentence, over the minimum length). */
export const URGENT_LINE_TEXT =
  'Contact the care team the same day if symptoms worsen; use local emergency services for anything severe.';
/** The line as the lead writes it: an item that is no longer a placeholder and holds text. */
export const urgentLineItem = (instructions: string = URGENT_LINE_TEXT) => ({
  item_key: URGENT_LINE_KEY,
  label: 'When to seek urgent care',
  category: 'safety',
  frequency: 'daily',
  target_count: 1,
  instructions,
});
/**
 * Plan content as the lead submits it through POST/PUT /profiles/:id/care-plans: the given
 * content plus the urgent-care line (added when the content does not already hold one).
 * Approval is refused without it, so every fixture that approves a plan uses this.
 */
export function withUrgentLine<T extends { items?: Json[] }>(content: T, instructions?: string): T {
  const items = content.items ?? [];
  if (items.some((i) => i.item_key === URGENT_LINE_KEY)) return content;
  return { ...content, items: [...items, urgentLineItem(instructions)] };
}
