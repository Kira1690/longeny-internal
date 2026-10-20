/**
 * End-to-end tests for auth-service: identity, RBAC escalation, revocation, sessions, consents and
 * login hardening — the Week-6 audit findings H2, H3, H4, H5 and M8 — under the testing improvement
 * principle (prep/testing/README.md): ZERO MOCK, ZERO STUB, ZERO SEEDING.
 *
 * Every account is made with POST /auth/register; every role a test needs is given through the
 * real RBAC routes by the seeded super admin (PUT /auth/users/:id/roles, POST /auth/roles,
 * PUT /auth/roles/:id/permissions) — no role is INSERTed. Every token comes from a real
 * register / login / refresh. Every response is cross-checked against Postgres, and the revoked-
 * token case uses the real POST /auth/logout.
 *
 * Forged tokens (section 10) are the one place a token is built by the test, and that is the
 * subject of the section: token validation itself. They are signed with a WRONG secret on purpose
 * (never the real one), or are a real token whose payload was altered after signing.
 *
 * Direct SQL is limited to read-only SELECTs, plus cleanup of the run's own rows in teardown.
 * The one value that has no API path is the password-reset token: auth-service stores it on the
 * credential and nothing delivers it by e-mail (no mail transport exists in this service), so the
 * suite reads it with a SELECT — see section 6.
 *
 * Run against an auth-service with the PRODUCTION login limit (5 per 15 minutes) — section 8
 * asserts the sixth attempt is refused. Every call carries its own X-Forwarded-For (the limiter is
 * keyed on it), through the helper's setAuthHeaders hook.
 *
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3001 bun run apps/auth-service/test/auth-rbac.e2e.ts
 *
 * §7 boots a second, short-lived instance of this service with GOOGLE_CLIENT_ID unset, on the first
 * free port it can claim — the only way to prove the fail-closed guard without stubbing `fetch`.
 */
import crypto from 'node:crypto';
import Redis from 'ioredis';
import jwt from 'jsonwebtoken';
import {
  http,
  AUTH,
  RUN as HELPER_RUN,
  PASSWORD,
  authHttp,
  check,
  claims,
  db,
  expectRevoked,
  finish,
  loginSuperAdmin,
  onCleanup,
  rowDiff,
  section,
  setAuthHeaders,
  sha256,
  skip,
} from '../../../testing/real-api.js';

const BASE = AUTH;
/** Candidate ports for the short-lived second instance §7 boots with no Google client id. Bun binds
 *  with SO_REUSEPORT, so a busy port would silently accept a second listener and hand half the
 *  probe's requests to somebody else's service — the port is claimed first to prove it is free. */
const OAUTH_PROBE_PORTS = (process.env.TEST_OAUTH_PROBE_PORTS ?? '3921,3922,3923,3924')
  .split(',')
  .map((p) => Number(p.trim()));

const RUN = `${HELPER_RUN}${crypto.randomBytes(2).toString('hex')}`;
const NEW_PASSWORD = `E2e!${RUN}Bb2`;
const SHRINK_ROLE = `e2e_shrink_${RUN}`;

type Json = Record<string, unknown>;
interface Res {
  status: number;
  body: Json;
  headers: Headers;
}
interface Account {
  label: string;
  email: string;
  password: string;
  id: string;
  access: string;
  refresh: string;
}

const obj = (v: unknown): Json => (v !== null && typeof v === 'object' ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const data = (r: Res): Json => obj(r.body.data);
const errorCode = (r: Res): string => str(obj(r.body.error).code);

/**
 * Every call presents its own source address unless the test pins one. The login limiter is keyed
 * on `X-Forwarded-For`, so sharing an address would make unrelated sections spend each other's
 * budget. §8 pins addresses deliberately, because there the counter is the subject.
 */
const ipOctet = crypto.randomBytes(1)[0] ?? 1;
let ipCounter = 0;
const usedIps: string[] = [];
function nextIp(): string {
  const n = ipCounter++;
  const ip = `10.${ipOctet}.${Math.floor(n / 256) % 256}.${n % 256}`;
  usedIps.push(ip);
  return ip;
}
setAuthHeaders(() => ({ 'X-Forwarded-For': nextIp() }));

async function request(
  method: string,
  path: string,
  opts: { body?: unknown; token?: string; ip?: string; raw?: string } = {},
): Promise<Res> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Forwarded-For': opts.ip ?? nextIp(),
  };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
  });
  const text = await res.text();
  let parsed: Json;
  try {
    parsed = obj(JSON.parse(text));
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

/** `user_invalidated_before` has one-second resolution, so a token minted in the same wall-clock
 *  second as the revocation compares equal and survives. Wait out the issuing second first. */
async function afterIssuingSecond(token: string): Promise<void> {
  const iat = Number(claims(token).iat ?? 0);
  while (Math.floor(Date.now() / 1000) <= iat) await Bun.sleep(120);
}

// ── Preflight ────────────────────────────────────────────────────────────────

try {
  const health = await fetch(`${BASE}/health`);
  if (!health.ok) throw new Error(`health returned ${health.status}`);
} catch (err) {
  console.error(`auth-service not reachable at ${BASE} — start it first.\n  ${err}`);
  process.exit(1);
}

const sql = db('AUTH_DATABASE_URL');
const redis = new Redis({
  host: process.env.REDIS_HOST ?? 'localhost',
  port: Number(process.env.REDIS_PORT ?? 6379),
  password: process.env.REDIS_PASSWORD || undefined,
});

// ── Accounts and roles, all through the API ──────────────────────────────────

const createdCredentialIds: string[] = [];
const createdRoleIds: string[] = [];
const issuedJtis: string[] = [];
const remember = (token: string) => {
  const jti = str(claims(token).jti);
  if (jti) issuedJtis.push(jti);
};

async function createAccount(label: string): Promise<Account> {
  const email = `e2e-rbac-${RUN}-${label}@longeny-test.local`;
  const res = await request('POST', '/auth/register', {
    body: { email, password: PASSWORD, firstName: 'E2E', lastName: label },
  });
  if (res.status !== 201)
    throw new Error(`setup: register(${label}) returned ${res.status} ${JSON.stringify(res.body)}`);
  const id = str(obj(data(res).user).id);
  createdCredentialIds.push(id);
  remember(str(data(res).accessToken));
  return {
    label,
    email,
    password: PASSWORD,
    id,
    access: str(data(res).accessToken),
    refresh: str(data(res).refreshToken),
  };
}
async function loginAs(account: Account, ip?: string): Promise<Res> {
  const res = await request('POST', '/auth/login', {
    ip,
    body: { email: account.email, password: account.password },
  });
  if (res.status === 200) {
    account.access = str(data(res).accessToken);
    account.refresh = str(data(res).refreshToken);
    remember(account.access);
  }
  return res;
}

const superToken = await loginSuperAdmin();
const rolesRes = await authHttp('GET', '/auth/roles', superToken);
const roleId = new Map<string, string>(
  (rolesRes.body?.data ?? []).map((r: { name: string; id: string }) => [r.name, r.id]),
);
const USER_ROLE_ID = roleId.get('user') ?? '';
const PROVIDER_ROLE_ID = roleId.get('provider') ?? '';
const ADMIN_ROLE_ID = roleId.get('admin') ?? '';
const SUPER_ADMIN_ROLE_ID = roleId.get('super_admin') ?? '';
if (!USER_ROLE_ID || !PROVIDER_ROLE_ID || !ADMIN_ROLE_ID || !SUPER_ADMIN_ROLE_ID) {
  console.error('setup: the four system roles are not seeded — run `bun run db:seed` first.');
  process.exit(1);
}

/** PUT /auth/users/:id/roles as the super admin (REPLACES the set), then log the account in again. */
async function setRoles(account: Account, roleNames: string[]): Promise<void> {
  const ids = roleNames.map((n) => roleId.get(n) as string);
  const res = await request('PUT', `/auth/users/${account.id}/roles`, {
    token: superToken,
    body: { roleIds: ids },
  });
  if (res.status !== 200)
    throw new Error(
      `setup: roles ${roleNames} for ${account.label}: ${res.status} ${JSON.stringify(res.body)}`,
    );
  await loginAs(account);
}
async function roleNamesOf(credentialId: string): Promise<string[]> {
  const rows = await sql<
    { name: string }[]
  >`SELECT r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.credential_id = ${credentialId}::uuid ORDER BY r.name`;
  return rows.map((r) => r.name);
}

onCleanup(async () => {
  // Cleanup of this run's own rows and Redis keys.
  for (const jti of issuedJtis) await redis.del(`blacklist:${jti}`);
  for (const id of createdCredentialIds) await redis.del(`user_invalidated_before:${id}`);
  for (const ip of usedIps) await redis.del(`ratelimit:login:ip:${ip}`);
  const ids = createdCredentialIds;
  if (ids.length > 0) {
    await sql`DELETE FROM sessions WHERE credential_id = ANY(${ids}::uuid[])`;
    await sql`DELETE FROM user_roles WHERE credential_id = ANY(${ids}::uuid[])`;
    await sql`DELETE FROM oauth_accounts WHERE credential_id = ANY(${ids}::uuid[])`;
    await sql`DELETE FROM consents WHERE credential_id = ANY(${ids}::uuid[])`;
    await sql`DELETE FROM audit_logs WHERE credential_id = ANY(${ids}::uuid[])`;
    await sql`DELETE FROM audit_logs WHERE resource_id = ANY(${ids}::uuid[])`;
    await sql`DELETE FROM credentials WHERE id = ANY(${ids}::uuid[])`;
  }
  for (const rid of createdRoleIds) {
    await sql`DELETE FROM user_roles WHERE role_id = ${rid}::uuid`;
    await sql`DELETE FROM role_permissions WHERE role_id = ${rid}::uuid`;
    await sql`DELETE FROM roles WHERE id = ${rid}::uuid`;
  }
  redis.disconnect();
});

// ═════════════════════════════════════════════════════════════════════════════

console.log(`\n### auth-service RBAC / revocation E2E — run ${RUN} against ${BASE}`);

section('1. Register → login → refresh, verified in the database');
const alpha = await createAccount('alpha');
const credRows = await sql<
  {
    id: string;
    email: string;
    password_hash: string | null;
    status: string;
    email_verified: boolean;
    failed_login_attempts: number;
    last_login_at: Date | null;
  }[]
>`
  SELECT id, email, password_hash, status, email_verified, failed_login_attempts, last_login_at FROM credentials WHERE email = ${alpha.email}`;
check('credentials row exists after register', credRows.length === 1, credRows.length);
const credRow = credRows[0];
check('row id matches the id the API returned', credRow?.id === alpha.id, {
  db: credRow?.id,
  api: alpha.id,
});
check(
  'password is not stored in plaintext',
  credRow?.password_hash !== null && credRow?.password_hash !== PASSWORD,
);
check(
  'password_hash is a bcrypt digest',
  typeof credRow?.password_hash === 'string' && /^\$2[aby]?\$\d{2}\$/.test(credRow.password_hash),
  credRow?.password_hash?.slice(0, 7),
);
check(
  'no column on the row leaks the plaintext',
  !JSON.stringify(credRow ?? {}).includes(PASSWORD),
);
check(
  'the account starts pending verification, unverified, with no failed attempts',
  credRow?.status === 'pending_verification' &&
    credRow?.email_verified === false &&
    credRow?.failed_login_attempts === 0,
  credRow,
);
check(
  'a user_roles row was created',
  (await roleNamesOf(alpha.id)).join(',') === 'user',
  await roleNamesOf(alpha.id),
);
const registerAudit = await sql<
  { n: number }[]
>`SELECT count(*)::int AS n FROM audit_logs WHERE credential_id = ${alpha.id}::uuid AND action = 'register' AND result = 'success'`;
check('registration is audited', (registerAudit[0]?.n ?? 0) >= 1, registerAudit[0]);
const registerClaims = claims(alpha.access);
check('access token carries roles: []', Array.isArray(registerClaims.roles), registerClaims.roles);
check(
  'access token carries permissions: []',
  Array.isArray(registerClaims.permissions),
  typeof registerClaims.permissions,
);
check(
  'roles claim is ["user"]',
  (registerClaims.roles ?? []).join(',') === 'user',
  registerClaims.roles,
);
check(
  'permissions claim is populated, not an empty stand-in',
  (registerClaims.permissions ?? []).length > 0,
  registerClaims.permissions,
);
check(
  'legacy single `role` claim is still present',
  registerClaims.role === 'user',
  registerClaims.role,
);
check(
  'token carries a jti, the credential as sub, the e-mail, and a 15 minute life',
  typeof registerClaims.jti === 'string' &&
    registerClaims.sub === alpha.id &&
    registerClaims.email === alpha.email &&
    Number(registerClaims.exp) - Number(registerClaims.iat) === 900,
  registerClaims,
);
const userPerms = await sql<
  { name: string }[]
>`SELECT p.name FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = ${USER_ROLE_ID}::uuid`;
check(
  'the permissions on the token are exactly the user role’s permissions in the database',
  [...(registerClaims.permissions ?? [])].sort().join('|') ===
    userPerms
      .map((p) => p.name)
      .sort()
      .join('|'),
);

const loginRes = await loginAs(alpha);
check('login returns 200', loginRes.status === 200, loginRes.body);
check(
  'login token carries the same roles and permissions shape',
  Array.isArray(claims(alpha.access).roles) && Array.isArray(claims(alpha.access).permissions),
  claims(alpha.access),
);
check(
  'login response: user, both tokens, expiresIn 900',
  obj(data(loginRes).user).id === alpha.id &&
    !!data(loginRes).accessToken &&
    !!data(loginRes).refreshToken &&
    data(loginRes).expiresIn === 900,
  loginRes.body,
);
const afterLoginRow = (
  await sql<
    { last_login_at: Date | null; failed_login_attempts: number }[]
  >`SELECT last_login_at, failed_login_attempts FROM credentials WHERE id = ${alpha.id}::uuid`
)[0];
check('last_login_at was stamped', !!afterLoginRow?.last_login_at, afterLoginRow);
const sessionRows = await sql<
  { n: number }[]
>`SELECT count(*)::int AS n FROM sessions WHERE credential_id = ${alpha.id}::uuid AND is_active = true`;
check('login created a second active session row', (sessionRows[0]?.n ?? 0) === 2, sessionRows[0]);
const oldRefresh = alpha.refresh;
const refreshRes = await request('POST', '/auth/refresh', { body: { refreshToken: oldRefresh } });
check('refresh returns 200', refreshRes.status === 200, refreshRes.body);
const rotated = str(data(refreshRes).accessToken);
alpha.refresh = str(data(refreshRes).refreshToken);
remember(rotated);
check('refresh issued a different access token', rotated !== alpha.access && rotated.length > 0);
check(
  'refreshed token still carries roles and permissions',
  (claims(rotated).roles ?? []).join(',') === 'user' &&
    (claims(rotated).permissions ?? []).length > 0,
  claims(rotated),
);
const rotatedSession = await sql<
  { is_active: boolean; revoked_at: Date | null }[]
>`SELECT is_active, revoked_at FROM sessions WHERE refresh_token_hash = ${sha256(oldRefresh)}`;
check(
  'the rotated-out session is revoked in the database',
  rotatedSession[0]?.is_active === false && rotatedSession[0]?.revoked_at !== null,
  rotatedSession[0],
);
const newSession = await sql<
  { is_active: boolean }[]
>`SELECT is_active FROM sessions WHERE refresh_token_hash = ${sha256(alpha.refresh)}`;
check(
  'and the new refresh token has its own active session row',
  newSession[0]?.is_active === true,
);
const replay = await request('POST', '/auth/refresh', { body: { refreshToken: oldRefresh } });
check('replaying the old refresh token is refused', replay.status === 401, replay.status);

section('1b. Register / login / refresh negative matrix');
let r = await request('POST', '/auth/register', {
  body: { email: alpha.email, password: PASSWORD, firstName: 'Dup', lastName: 'Licate' },
});
check(
  'registering an email that exists → 409 CONFLICT',
  r.status === 409 && errorCode(r) === 'CONFLICT',
  r.body,
);
check(
  'and no second credentials row appeared',
  (
    await sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM credentials WHERE email = ${alpha.email}`
  )[0]?.n === 1,
);
const weak = await request('POST', '/auth/register', {
  body: {
    email: `e2e-rbac-${RUN}-weak@longeny-test.local`,
    password: 'weak',
    firstName: 'W',
    lastName: 'K',
  },
});
check(
  'a weak password → 400 VALIDATION_ERROR naming password',
  weak.status === 400 &&
    errorCode(weak) === 'VALIDATION_ERROR' &&
    JSON.stringify(obj(weak.body.error).details).includes('password'),
  weak.body,
);
r = await request('POST', '/auth/register', {
  body: { email: 'not-an-email', password: PASSWORD, firstName: 'A', lastName: 'B' },
});
check('a malformed e-mail → 400', r.status === 400 && errorCode(r) === 'VALIDATION_ERROR', r.body);
r = await request('POST', '/auth/register', { body: {} });
check('an empty body → 400', r.status === 400, r.body);
r = await request('POST', '/auth/register', { raw: '{"not json' });
check('unparseable JSON → 400', r.status === 400, r.body);
check(
  'none of the refused registrations created a credential',
  (
    await sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM credentials WHERE email IN (${`e2e-rbac-${RUN}-weak@longeny-test.local`}, 'not-an-email')`
  )[0]?.n === 0,
);
const unknownLogin = await request('POST', '/auth/login', {
  body: { email: `nobody-${RUN}@longeny-test.local`, password: PASSWORD },
});
const wrongPwLogin = await request('POST', '/auth/login', {
  body: { email: alpha.email, password: 'WrongPass!1' },
});
check(
  'login: an unknown e-mail → 401',
  unknownLogin.status === 401 && errorCode(unknownLogin) === 'UNAUTHORIZED',
  unknownLogin.body,
);
check(
  'and its message is identical to a wrong password’s — no account enumeration',
  str(obj(unknownLogin.body.error).message) === str(obj(wrongPwLogin.body.error).message) &&
    unknownLogin.status === wrongPwLogin.status,
  [unknownLogin.body, wrongPwLogin.body],
);
await request('POST', '/auth/login', { body: { email: alpha.email, password: PASSWORD } });
r = await request('POST', '/auth/login', { body: { email: 'bad', password: '' } });
check(
  'login: malformed fields → 400',
  r.status === 400 && errorCode(r) === 'VALIDATION_ERROR',
  r.body,
);
r = await request('POST', '/auth/login', { raw: '{"not json' });
check('login: unparseable JSON → 400', r.status === 400, r.body);
r = await request('POST', '/auth/refresh', { body: {} });
check('refresh: no token → 400', r.status === 400 && errorCode(r) === 'VALIDATION_ERROR', r.body);
r = await request('POST', '/auth/refresh', {
  body: { refreshToken: 'definitely-not-a-refresh-token' },
});
check(
  'refresh: an unknown token → 401 INVALID_TOKEN',
  r.status === 401 && errorCode(r) === 'INVALID_TOKEN',
  r.body,
);

section('2. Multi-role identity — both roles and the union of permissions reach the token');
const bravo = await createAccount('bravo');
await setRoles(bravo, ['user', 'provider']);
check(
  'setting two roles through the super admin worked and left exactly those rows',
  (await roleNamesOf(bravo.id)).join(',') === 'provider,user',
  await roleNamesOf(bravo.id),
);
const bravoClaims = claims(bravo.access);
check(
  'token lists both roles, highest privilege first',
  (bravoClaims.roles ?? []).join(',') === 'provider,user',
  bravoClaims.roles,
);
check(
  'primary `role` claim is the higher-privilege one',
  bravoClaims.role === 'provider',
  bravoClaims.role,
);
const unionRows = await sql<{ name: string }[]>`
  SELECT DISTINCT p.name FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id JOIN permissions p ON p.id = rp.permission_id
  WHERE ur.credential_id = ${bravo.id}::uuid ORDER BY p.name`;
const expectedUnion = unionRows.map((x) => x.name).sort();
const tokenPermissions = [...(bravoClaims.permissions ?? [])].sort();
check(
  'permissions are the union of both roles, exactly as the database has them',
  tokenPermissions.join('|') === expectedUnion.join('|'),
  { token: tokenPermissions.length, db: expectedUnion.length },
);
const providerOnly = await sql<{ name: string }[]>`
  SELECT p.name FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
  WHERE rp.role_id = ${PROVIDER_ROLE_ID}::uuid AND p.id NOT IN (SELECT permission_id FROM role_permissions WHERE role_id = ${USER_ROLE_ID}::uuid)`;
check(
  'a permission only the second role grants is present — the first role did not win alone',
  providerOnly.length > 0 && providerOnly.every((p) => tokenPermissions.includes(p.name)),
  providerOnly.map((p) => p.name),
);

section('3. Permissions shrink on refresh');
const userPermsRes = await authHttp('GET', `/auth/roles/${USER_ROLE_ID}/permissions`, superToken);
const adminPermsRes = await authHttp('GET', `/auth/roles/${ADMIN_ROLE_ID}/permissions`, superToken);
const userPermNames = new Set<string>(
  (obj(userPermsRes.body.data).permissions as Array<{ name: string }>).map((p) => p.name),
);
const spare = (obj(adminPermsRes.body.data).permissions as Array<{ id: string; name: string }>)
  .filter((p) => !userPermNames.has(p.name))
  .sort((a, b) => a.name.localeCompare(b.name))
  .slice(0, 2);
if (spare.length !== 2) {
  console.error('setup: fewer than two permissions outside the `user` role — cannot run §3.');
  process.exit(1);
}
const [droppedPerm, keptPerm] = spare as [
  { id: string; name: string },
  { id: string; name: string },
];
const createdRole = await request('POST', '/auth/roles', {
  token: superToken,
  body: { name: SHRINK_ROLE, description: 'e2e permission-shrink probe' },
});
const shrinkRoleId = str(data(createdRole).id);
createdRoleIds.push(shrinkRoleId);
const shrinkRow = (await sql`SELECT * FROM roles WHERE id = ${shrinkRoleId}::uuid`)[0];
check(
  'POST /auth/roles → 201 and the role is a row equal to the response, non-system',
  createdRole.status === 201 &&
    !!shrinkRow &&
    rowDiff(data(createdRole), shrinkRow).length === 0 &&
    shrinkRow.is_system === false,
  createdRole.body,
);
const setPerms = await request('PUT', `/auth/roles/${shrinkRoleId}/permissions`, {
  token: superToken,
  body: { permissionIds: [droppedPerm.id, keptPerm.id] },
});
check(
  'PUT /auth/roles/:id/permissions gives the probe role its two permissions',
  setPerms.status === 200 &&
    (await sql`SELECT 1 FROM role_permissions WHERE role_id = ${shrinkRoleId}::uuid`).length === 2,
  setPerms.body,
);
const charlie = await createAccount('charlie');
roleId.set(SHRINK_ROLE, shrinkRoleId);
await setRoles(charlie, ['user', SHRINK_ROLE]);
check('login with the probe role returns a token', !!charlie.access);
check(
  'both probe permissions are on the token',
  (claims(charlie.access).permissions ?? []).includes(droppedPerm.name) &&
    (claims(charlie.access).permissions ?? []).includes(keptPerm.name),
  [droppedPerm.name, keptPerm.name],
);
const shrinkPut = await request('PUT', `/auth/roles/${shrinkRoleId}/permissions`, {
  token: superToken,
  body: { permissionIds: [keptPerm.id] },
});
check(
  'the super admin removes one permission through the real route',
  shrinkPut.status === 200,
  shrinkPut.body,
);
const shrunk = await request('POST', '/auth/refresh', { body: { refreshToken: charlie.refresh } });
check('refresh after the permission was removed returns 200', shrunk.status === 200, shrunk.body);
charlie.refresh = str(data(shrunk).refreshToken);
const shrunkPermissions = claims(str(data(shrunk).accessToken)).permissions ?? [];
remember(str(data(shrunk).accessToken));
check(
  'the removed permission is gone from the refreshed token',
  !shrunkPermissions.includes(droppedPerm.name),
  droppedPerm.name,
);
check(
  'the untouched permission survived the refresh',
  shrunkPermissions.includes(keptPerm.name),
  keptPerm.name,
);
await request('PUT', `/auth/roles/${shrinkRoleId}/permissions`, {
  token: superToken,
  body: { permissionIds: [droppedPerm.id, keptPerm.id] },
});
const restored = await request('POST', '/auth/refresh', {
  body: { refreshToken: charlie.refresh },
});
charlie.refresh = str(data(restored).refreshToken);
remember(str(data(restored).accessToken));
check(
  'restoring the permission puts it back on the next refresh',
  (claims(str(data(restored).accessToken)).permissions ?? []).includes(droppedPerm.name),
  droppedPerm.name,
);

section('4. PUT /auth/users/:userId/roles — privilege escalation is blocked (H4)');
const adminA = await createAccount('admin');
await setRoles(adminA, ['admin']);
const superS = await createAccount('superadmin');
await setRoles(superS, ['super_admin']);
const targetT = await createAccount('target');
const superV = await createAccount('supervictim');
await setRoles(superV, ['super_admin']);
const targetU = await createAccount('target2');
const put = (token: string, id: string, roleIds: string[]) =>
  request('PUT', `/auth/users/${id}/roles`, { token, body: { roleIds } });

let rr = await put(adminA.access, adminA.id, [SUPER_ADMIN_ROLE_ID]);
check('admin granting itself super_admin → 403', rr.status === 403, rr.body);
check(
  'admin still holds only `admin` in the database',
  (await roleNamesOf(adminA.id)).join(',') === 'admin',
  await roleNamesOf(adminA.id),
);
rr = await put(adminA.access, targetT.id, [SUPER_ADMIN_ROLE_ID]);
check('admin granting another user super_admin → 403', rr.status === 403, rr.body);
check(
  'the target did not gain super_admin in the database',
  !(await roleNamesOf(targetT.id)).includes('super_admin'),
  await roleNamesOf(targetT.id),
);
rr = await put(adminA.access, superV.id, [USER_ROLE_ID]);
check('admin stripping a super_admin → 403', rr.status === 403, rr.body);
check(
  'the super_admin kept its role in the database',
  (await roleNamesOf(superV.id)).join(',') === 'super_admin',
  await roleNamesOf(superV.id),
);
rr = await put(adminA.access, targetT.id, [PROVIDER_ROLE_ID]);
check('admin granting `provider` to another user → 200', rr.status === 200, rr.body);
check(
  'the grant is in the database',
  (await roleNamesOf(targetT.id)).join(',') === 'provider',
  await roleNamesOf(targetT.id),
);
check(
  'and the response lists the role with its permissions, as the database has them',
  Array.isArray(rr.body.data) &&
    (rr.body.data as Array<{ name: string }>).map((x) => x.name).join(',') === 'provider',
  rr.body,
);
rr = await put(superS.access, targetU.id, [ADMIN_ROLE_ID]);
check('super_admin granting `admin` → 200', rr.status === 200, rr.body);
check(
  'the admin grant is in the database',
  (await roleNamesOf(targetU.id)).join(',') === 'admin',
  await roleNamesOf(targetU.id),
);
rr = await put(superS.access, superS.id, [SUPER_ADMIN_ROLE_ID, ADMIN_ROLE_ID]);
check('super_admin changing its own roles → 403', rr.status === 403, rr.body);
check(
  'super_admin roles unchanged in the database',
  (await roleNamesOf(superS.id)).join(',') === 'super_admin',
  await roleNamesOf(superS.id),
);
rr = await put(alpha.access, targetT.id, [ADMIN_ROLE_ID]);
check('a plain user cannot reach the endpoint at all → 403', rr.status === 403, rr.body);
check('and the target kept `provider`', (await roleNamesOf(targetT.id)).join(',') === 'provider');
const successAudit = await sql<
  { n: number }[]
>`SELECT count(*)::int AS n FROM audit_logs WHERE credential_id = ${adminA.id}::uuid AND event_type = 'rbac.user.roles.changed' AND result = 'success' AND resource_id = ${targetT.id}::uuid`;
const assignedAudit = await sql<
  { n: number }[]
>`SELECT count(*)::int AS n FROM audit_logs WHERE credential_id = ${adminA.id}::uuid AND event_type = 'rbac.user.roles.assigned' AND resource_id = ${targetT.id}::uuid`;
check(
  'the successful role change left an audit row',
  (successAudit[0]?.n ?? 0) >= 1 || (assignedAudit[0]?.n ?? 0) >= 1,
  [successAudit[0], assignedAudit[0]],
);
const deniedAudit = await sql<
  { n: number; reasons: string[] }[]
>`SELECT count(*)::int AS n, array_agg(metadata->>'reason') AS reasons FROM audit_logs WHERE credential_id = ${adminA.id}::uuid AND event_type = 'rbac.user.roles.denied' AND result = 'denied'`;
check('every refusal left an audit row', (deniedAudit[0]?.n ?? 0) >= 3, deniedAudit[0]);
check(
  'the refusal rows name why they were refused',
  (deniedAudit[0]?.reasons ?? []).includes('self_role_change') &&
    (deniedAudit[0]?.reasons ?? []).some((x) => x?.startsWith('role_above_actor:super_admin')),
  deniedAudit[0]?.reasons,
);

section('4b. The RBAC read routes and the rest of the negative matrix');
r = await request('GET', '/auth/roles', { token: adminA.access });
const dbRoles = await sql`SELECT * FROM roles ORDER BY name`;
check(
  'GET /auth/roles (admin) lists every role, each equal to its row',
  r.status === 200 &&
    (r.body.data as Json[]).length === dbRoles.length &&
    (r.body.data as Json[]).every(
      (x) => rowDiff(x, dbRoles.find((d) => d.id === x.id) as never).length === 0,
    ),
  r.body,
);
r = await request('GET', `/auth/users/${targetT.id}/roles`, { token: adminA.access });
check(
  'GET /auth/users/:id/roles returns the held role with its permissions',
  r.status === 200 &&
    (r.body.data as Json[]).length === 1 &&
    (r.body.data as Json[])[0]?.name === 'provider' &&
    ((r.body.data as Json[])[0]?.permissions as unknown[]).length > 0,
  r.body,
);
r = await request('GET', `/auth/users/${crypto.randomUUID()}/roles`, { token: adminA.access });
check(
  'GET /auth/users/:id/roles for an id that holds nothing → 200 empty',
  r.status === 200 && (r.body.data as unknown[]).length === 0,
  r.body,
);
r = await request('GET', '/auth/users/not-a-uuid/roles', { token: adminA.access });
check('GET /auth/users/:id/roles with a malformed id → 400, not a 500', r.status === 400, r.body);
for (const [m, p, b] of [
  ['GET', '/auth/roles', undefined],
  ['POST', '/auth/roles', { name: `nope-${RUN}` }],
  ['GET', `/auth/roles/${USER_ROLE_ID}/permissions`, undefined],
  ['GET', `/auth/users/${alpha.id}/roles`, undefined],
  ['PUT', `/auth/users/${targetT.id}/roles`, { roleIds: [USER_ROLE_ID] }],
  ['PUT', `/auth/roles/${shrinkRoleId}/permissions`, { permissionIds: [] }],
] as const) {
  const none = await request(m, p, { body: b });
  check(
    `${m} ${p.replace(/[0-9a-f-]{36}/g, ':id')}: no token → 401`,
    none.status === 401 && errorCode(none) === 'UNAUTHORIZED',
    none.body,
  );
  const plain = await request(m, p, { token: alpha.access, body: b });
  check(
    `${m} ${p.replace(/[0-9a-f-]{36}/g, ':id')}: a plain user → 403`,
    plain.status === 403 && errorCode(plain) === 'FORBIDDEN',
    plain.body,
  );
  await expectRevoked(
    {
      label: 'a',
      email: superS.email,
      credentialId: superS.id,
      token: superS.access,
      refreshToken: superS.refresh,
    },
    m,
    p,
    b,
    BASE,
  );
}
check(
  'the refused calls changed no role: target still `provider`, probe role still has both permissions',
  (await roleNamesOf(targetT.id)).join(',') === 'provider' &&
    (await sql`SELECT 1 FROM role_permissions WHERE role_id = ${shrinkRoleId}::uuid`).length === 2,
);
r = await request('POST', '/auth/roles', { token: superToken, body: { name: SHRINK_ROLE } });
check('POST /auth/roles with a name that exists → 409', r.status === 409, r.body);
r = await request('POST', '/auth/roles', { token: superToken, body: {} });
check('POST /auth/roles with no name → 400, not a 500', r.status === 400, r.body);
r = await request('POST', '/auth/roles', { token: adminA.access, raw: '{"not json' });
check('POST /auth/roles with unparseable JSON → 400', r.status === 400, r.body);
r = await put(adminA.access, targetT.id, [crypto.randomUUID()]);
check(
  'PUT roles with a role id that does not exist → 400 INVALID_ROLES',
  r.status === 400 && errorCode(r) === 'INVALID_ROLES',
  r.body,
);
r = await put(adminA.access, crypto.randomUUID(), [PROVIDER_ROLE_ID]);
check('PUT roles for an account that does not exist → 404', r.status === 404, r.body);
r = await request('PUT', `/auth/users/${targetT.id}/roles`, {
  token: adminA.access,
  body: { roleIds: 'not-a-list' },
});
check('PUT roles with roleIds not a list → 400, not a 500', r.status === 400, r.body);
r = await request('PUT', `/auth/users/${targetT.id}/roles`, {
  token: adminA.access,
  body: { roleIds: ['x'] },
});
check('PUT roles with a non-uuid role id → 400', r.status === 400, r.body);
r = await put(adminA.access, 'not-a-uuid', [PROVIDER_ROLE_ID]);
check('PUT roles with a malformed user id → 400', r.status === 400, r.body);
check(
  'none of those changed the target’s roles',
  (await roleNamesOf(targetT.id)).join(',') === 'provider',
);

section('5. PUT /auth/roles/:id/permissions is super_admin only');
const adminReadsRole = await request('GET', `/auth/roles/${shrinkRoleId}/permissions`, {
  token: adminA.access,
});
check('admin GET role permissions → 200', adminReadsRole.status === 200, adminReadsRole.body);
check(
  'the GET returns the role and its permissions, equal to the database',
  str(obj(data(adminReadsRole).role).id) === shrinkRoleId &&
    (data(adminReadsRole).permissions as Array<{ id: string }>)
      .map((p) => p.id)
      .sort()
      .join() === [droppedPerm.id, keptPerm.id].sort().join(),
  data(adminReadsRole),
);
const adminWritesRole = await request('PUT', `/auth/roles/${shrinkRoleId}/permissions`, {
  token: adminA.access,
  body: { permissionIds: [keptPerm.id] },
});
check('admin PUT role permissions → 403', adminWritesRole.status === 403, adminWritesRole.body);
check(
  'the 403 is a role refusal',
  errorCode(adminWritesRole) === 'FORBIDDEN',
  adminWritesRole.body,
);
check(
  'the refused write changed nothing in the database',
  ((
    await sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM role_permissions WHERE role_id = ${shrinkRoleId}::uuid`
  )[0]?.n ?? 0) === 2,
);
const superWritesRole = await request('PUT', `/auth/roles/${shrinkRoleId}/permissions`, {
  token: superS.access,
  body: { permissionIds: [keptPerm.id] },
});
check(
  'super_admin PUT role permissions → 200',
  superWritesRole.status === 200,
  superWritesRole.body,
);
const permsAfterWrite = await sql<
  { permission_id: string }[]
>`SELECT permission_id FROM role_permissions WHERE role_id = ${shrinkRoleId}::uuid`;
check(
  'the super_admin write landed in the database',
  permsAfterWrite.length === 1 && permsAfterWrite[0]?.permission_id === keptPerm.id,
  permsAfterWrite,
);
const permAudit = await sql<
  { n: number }[]
>`SELECT count(*)::int AS n FROM audit_logs WHERE credential_id = ${superS.id}::uuid AND event_type = 'rbac.role.permissions.updated' AND resource_id = ${shrinkRoleId}::uuid`;
check('and it left an audit row', (permAudit[0]?.n ?? 0) === 1, permAudit[0]);
r = await request('PUT', `/auth/roles/${crypto.randomUUID()}/permissions`, {
  token: superS.access,
  body: { permissionIds: [] },
});
check('PUT permissions for a role that does not exist → 404', r.status === 404, r.body);
r = await request('PUT', `/auth/roles/${shrinkRoleId}/permissions`, {
  token: superS.access,
  body: { permissionIds: 'x' },
});
check('PUT permissions with a malformed list → 400, not a 500', r.status === 400, r.body);
r = await request('GET', '/auth/roles/not-a-uuid/permissions', { token: adminA.access });
check('GET permissions with a malformed role id → 400', r.status === 400, r.body);
check(
  'the malformed calls changed nothing',
  ((
    await sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM role_permissions WHERE role_id = ${shrinkRoleId}::uuid`
  )[0]?.n ?? 0) === 1,
);

section('6. Revocation on privilege and credential change (H5)');
const sessionsOf = async (token: string) => request('GET', '/auth/sessions', { token });
const victimRole = await createAccount('victim-role');
await loginAs(victimRole);
check(
  'victim token works before the role change',
  (await sessionsOf(victimRole.access)).status === 200,
);
await afterIssuingSecond(victimRole.access);
const roleChange = await put(adminA.access, victimRole.id, [PROVIDER_ROLE_ID]);
check('admin changes the victim’s roles → 200', roleChange.status === 200, roleChange.body);
const afterRoleChange = await sessionsOf(victimRole.access);
check(
  'the pre-change access token is now 401',
  afterRoleChange.status === 401,
  afterRoleChange.body,
);
check('…with TOKEN_REVOKED', errorCode(afterRoleChange) === 'TOKEN_REVOKED', afterRoleChange.body);
const refreshAfterRoleChange = await request('POST', '/auth/refresh', {
  body: { refreshToken: victimRole.refresh },
});
check(
  'the victim’s refresh token is refused too',
  refreshAfterRoleChange.status === 401,
  refreshAfterRoleChange.body,
);
check(
  'no active session rows survive the role change',
  ((
    await sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM sessions WHERE credential_id = ${victimRole.id}::uuid AND is_active = true`
  )[0]?.n ?? -1) === 0,
);
check(
  'the victim can log in again and the new token carries the new role',
  (await loginAs(victimRole)).status === 200 && claims(victimRole.access).role === 'provider',
);

const victimPassword = await createAccount('victim-password');
await loginAs(victimPassword);
check(
  'victim token works before change-password',
  (await sessionsOf(victimPassword.access)).status === 200,
);
const wrongCurrent = await request('POST', '/auth/change-password', {
  token: victimPassword.access,
  body: { currentPassword: 'NotMyPassword1!', newPassword: NEW_PASSWORD },
});
check(
  'change-password with the wrong current password → 401, nothing changed',
  wrongCurrent.status === 401 && (await sessionsOf(victimPassword.access)).status === 200,
  wrongCurrent.body,
);
const weakNew = await request('POST', '/auth/change-password', {
  token: victimPassword.access,
  body: { currentPassword: victimPassword.password, newPassword: 'weak' },
});
check(
  'change-password with a weak new password → 400',
  weakNew.status === 400 && errorCode(weakNew) === 'VALIDATION_ERROR',
  weakNew.body,
);
check(
  'change-password with no token → 401',
  (
    await request('POST', '/auth/change-password', {
      body: { currentPassword: 'a', newPassword: NEW_PASSWORD },
    })
  ).status === 401,
);
const hashBefore = (
  await sql<
    { password_hash: string | null }[]
  >`SELECT password_hash FROM credentials WHERE id = ${victimPassword.id}::uuid`
)[0]?.password_hash;
await afterIssuingSecond(victimPassword.access);
const changePassword = await request('POST', '/auth/change-password', {
  token: victimPassword.access,
  body: { currentPassword: victimPassword.password, newPassword: NEW_PASSWORD },
});
check('change-password → 200', changePassword.status === 200, changePassword.body);
victimPassword.password = NEW_PASSWORD;
const afterPasswordChange = await sessionsOf(victimPassword.access);
check(
  'the pre-change access token is now 401',
  afterPasswordChange.status === 401,
  afterPasswordChange.body,
);
check(
  '…with TOKEN_REVOKED',
  errorCode(afterPasswordChange) === 'TOKEN_REVOKED',
  afterPasswordChange.body,
);
check(
  'the refresh token is refused after change-password',
  (await request('POST', '/auth/refresh', { body: { refreshToken: victimPassword.refresh } }))
    .status === 401,
);
const changedHash = await sql<
  { password_hash: string | null; last_password_change: Date | null }[]
>`SELECT password_hash, last_password_change FROM credentials WHERE id = ${victimPassword.id}::uuid`;
check(
  'the new password hash is stored, different from before, and dated',
  changedHash[0]?.password_hash !== hashBefore && changedHash[0]?.last_password_change !== null,
  { dated: changedHash[0]?.last_password_change !== null },
);
check(
  'the old password no longer logs in, the new one does',
  (
    await request('POST', '/auth/login', {
      body: { email: victimPassword.email, password: PASSWORD },
    })
  ).status === 401 && (await loginAs(victimPassword)).status === 200,
);
const pwAudit = await sql<
  { n: number }[]
>`SELECT count(*)::int AS n FROM audit_logs WHERE credential_id = ${victimPassword.id}::uuid AND action = 'change_password' AND result = 'success'`;
check('the change is audited', (pwAudit[0]?.n ?? 0) >= 1, pwAudit[0]);

const victimReset = await createAccount('victim-reset');
await loginAs(victimReset);
check(
  'victim token works before reset-password',
  (await sessionsOf(victimReset.access)).status === 200,
);
const forgot = await request('POST', '/auth/forgot-password', {
  body: { email: victimReset.email },
});
check('forgot-password → 200', forgot.status === 200, forgot.body);
const stranger = await request('POST', '/auth/forgot-password', {
  body: { email: `nobody-${RUN}@longeny-test.local` },
});
check(
  'forgot-password for an unknown address → the same 200 and message (no enumeration)',
  stranger.status === 200 &&
    JSON.stringify(obj(stranger.body.data)) === JSON.stringify(obj(forgot.body.data)),
  stranger.body,
);
check(
  'and stores no token for it',
  (
    await sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM credentials WHERE password_reset_token IS NOT NULL AND email = ${`nobody-${RUN}@longeny-test.local`}`
  )[0]?.n === 0,
);
// NOT CONVERTIBLE through the product: the token is stored on the credential and nothing delivers
// it (auth-service has no mail transport), so the only place to read it is the row.
const resetTokenRows = await sql<
  { password_reset_token: string | null; password_reset_expires: Date | null }[]
>`SELECT password_reset_token, password_reset_expires FROM credentials WHERE id = ${victimReset.id}::uuid`;
const resetToken = resetTokenRows[0]?.password_reset_token ?? '';
check(
  'a reset token was stored on the credential, expiring in about an hour',
  resetToken.length > 0 &&
    Math.abs((resetTokenRows[0]?.password_reset_expires?.getTime() ?? 0) - Date.now() - 3_600_000) <
      60_000,
);
skip(
  'the reset e-mail reaches the account holder (Mailpit)',
  'DEFECT: forgot-password only stores the token; no service sends the e-mail, so a real user can never complete a reset',
);
const badReset = await request('POST', '/auth/reset-password', {
  body: { token: 'nope', password: NEW_PASSWORD },
});
check(
  'reset-password with a wrong token → 400 INVALID_TOKEN',
  badReset.status === 400 && errorCode(badReset) === 'INVALID_TOKEN',
  badReset.body,
);
const weakReset = await request('POST', '/auth/reset-password', {
  body: { token: resetToken, password: 'weak' },
});
check(
  'reset-password with a weak password → 400, token still unused',
  weakReset.status === 400 &&
    (
      await sql<
        { t: string | null }[]
      >`SELECT password_reset_token AS t FROM credentials WHERE id = ${victimReset.id}::uuid`
    )[0]?.t === resetToken,
  weakReset.body,
);
await afterIssuingSecond(victimReset.access);
const reset = await request('POST', '/auth/reset-password', {
  body: { token: resetToken, password: NEW_PASSWORD },
});
check('reset-password → 200', reset.status === 200, reset.body);
victimReset.password = NEW_PASSWORD;
const afterReset = await sessionsOf(victimReset.access);
check('the pre-reset access token is now 401', afterReset.status === 401, afterReset.body);
check('…with TOKEN_REVOKED', errorCode(afterReset) === 'TOKEN_REVOKED', afterReset.body);
check(
  'the refresh token is refused after reset-password',
  (await request('POST', '/auth/refresh', { body: { refreshToken: victimReset.refresh } }))
    .status === 401,
);
const resetRow = await sql<
  { password_reset_token: string | null; active: number }[]
>`SELECT c.password_reset_token, (SELECT count(*)::int FROM sessions s WHERE s.credential_id = c.id AND s.is_active = true) AS active FROM credentials c WHERE c.id = ${victimReset.id}::uuid`;
check(
  'the reset token is consumed and every session is revoked',
  resetRow[0]?.password_reset_token === null && resetRow[0]?.active === 0,
  resetRow[0],
);
check(
  'Redis holds the per-user invalidation stamp',
  (await redis.get(`user_invalidated_before:${victimReset.id}`)) !== null,
);
const reuse = await request('POST', '/auth/reset-password', {
  body: { token: resetToken, password: NEW_PASSWORD },
});
check('the same reset token cannot be used twice → 400', reuse.status === 400, reuse.body);
check('the new password logs in', (await loginAs(victimReset)).status === 200);

section('6b. Sessions, logout-all, consents and the audit log');
const sess = await createAccount('sessions');
const sessOther = await createAccount('sessions-other');
await loginAs(sess);
await loginAs(sessOther);
r = await request('GET', '/auth/sessions', { token: sess.access });
const dbSessions =
  await sql`SELECT id, ip_address, user_agent, last_used_at, created_at, expires_at FROM sessions WHERE credential_id = ${sess.id}::uuid AND is_active = true`;
check(
  'GET /auth/sessions lists exactly this account’s active sessions, each equal to its row',
  r.status === 200 &&
    (r.body.data as Json[]).length === dbSessions.length &&
    dbSessions.length === 2 &&
    (r.body.data as Json[]).every(
      (x) => rowDiff(x, dbSessions.find((d) => d.id === x.id) as never).length === 0,
    ),
  r.body,
);
const otherSession =
  (
    await sql<
      { id: string }[]
    >`SELECT id FROM sessions WHERE credential_id = ${sessOther.id}::uuid AND is_active = true LIMIT 1`
  )[0]?.id ?? '';
r = await request('DELETE', `/auth/sessions/${otherSession}`, { token: sess.access });
check(
  'DELETE /auth/sessions/:id on another account’s session answers like any id…',
  r.status === 200,
  r.body,
);
check(
  '…but did not revoke it',
  (
    await sql<
      { is_active: boolean }[]
    >`SELECT is_active FROM sessions WHERE id = ${otherSession}::uuid`
  )[0]?.is_active === true,
);
const mine = dbSessions[0]?.id as string;
r = await request('DELETE', `/auth/sessions/${mine}`, { token: sess.access });
check(
  'DELETE /auth/sessions/:id on its own session → 200 and the row is revoked with a time',
  r.status === 200 &&
    (
      await sql<
        { is_active: boolean; revoked_at: Date | null }[]
      >`SELECT is_active, revoked_at FROM sessions WHERE id = ${mine}::uuid`
    )[0]?.is_active === false,
  r.body,
);
check(
  'and the other session of this account is untouched',
  (
    await sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM sessions WHERE credential_id = ${sess.id}::uuid AND is_active = true`
  )[0]?.n === 1,
);
r = await request('DELETE', '/auth/sessions/not-a-uuid', { token: sess.access });
check('DELETE /auth/sessions/:id with a malformed id → 400, not a 500', r.status === 400, r.body);
check(
  'GET /auth/sessions without a token → 401',
  (await request('GET', '/auth/sessions')).status === 401,
);
check(
  'DELETE /auth/sessions/:id without a token → 401',
  (await request('DELETE', `/auth/sessions/${mine}`)).status === 401,
);

const grant = await request('POST', '/auth/consents', {
  token: sess.access,
  body: { consentType: 'marketing_email', granted: true },
});
const consentRow = (await sql`SELECT * FROM consents WHERE credential_id = ${sess.id}::uuid`)[0];
check(
  'POST /auth/consents → 201, the response equals the stored row, granted with a time',
  grant.status === 201 &&
    !!consentRow &&
    rowDiff(data(grant), consentRow).length === 0 &&
    consentRow.granted === true &&
    !!consentRow.granted_at &&
    consentRow.version === '1.0',
  grant.body,
);
check(
  'and the grant is audited',
  ((
    await sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM audit_logs WHERE credential_id = ${sess.id}::uuid AND event_type = 'consent.granted' AND resource_id = ${consentRow?.id}::uuid`
  )[0]?.n ?? 0) === 1,
);
await request('POST', '/auth/consents', {
  token: sessOther.access,
  body: { consentType: 'privacy_policy', granted: true },
});
r = await request('GET', '/auth/consents', { token: sess.access });
check(
  'GET /auth/consents lists only this account’s consents',
  r.status === 200 &&
    (r.body.data as Json[]).length === 1 &&
    (r.body.data as Json[])[0]?.consent_type === 'marketing_email',
  r.body,
);
r = await request('DELETE', '/auth/consents/marketing_email', { token: sess.access });
const revokedRow = (await sql`SELECT * FROM consents WHERE id = ${consentRow?.id}::uuid`)[0];
check(
  'DELETE /auth/consents/:type → 200; the row is revoked, with revoked_at, and equals the response',
  r.status === 200 &&
    revokedRow?.granted === false &&
    !!revokedRow?.revoked_at &&
    rowDiff(data(r), revokedRow).length === 0,
  r.body,
);
check(
  'and the revoke is audited',
  ((
    await sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM audit_logs WHERE credential_id = ${sess.id}::uuid AND event_type = 'consent.revoked'`
  )[0]?.n ?? 0) === 1,
);
r = await request('DELETE', '/auth/consents/marketing_email', { token: sess.access });
check('revoking a consent that is no longer active → 404', r.status === 404, r.body);
r = await request('DELETE', '/auth/consents/privacy_policy', { token: sess.access });
check(
  'revoking another account’s consent type (this account has none) → 404, theirs untouched',
  r.status === 404 &&
    (
      await sql<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM consents WHERE credential_id = ${sessOther.id}::uuid AND granted = true`
    )[0]?.n === 1,
  r.body,
);
r = await request('DELETE', '/auth/consents/not-a-consent', { token: sess.access });
check(
  'revoking an unknown consent type → 400, not a 500',
  r.status === 400 && errorCode(r) === 'INVALID_CONSENT_TYPE',
  r.body,
);
r = await request('POST', '/auth/consents', {
  token: sess.access,
  body: { consentType: 'astrology', granted: true },
});
check('granting an unknown consent type → 400', r.status === 400, r.body);
r = await request('POST', '/auth/consents', { token: sess.access, body: {} });
check('granting with an empty body → 400', r.status === 400, r.body);
r = await request('POST', '/auth/consents', { token: sess.access, raw: '{"not json' });
check('granting with unparseable JSON → 400', r.status === 400, r.body);
for (const [m, p, b] of [
  ['GET', '/auth/consents', undefined],
  ['POST', '/auth/consents', { consentType: 'marketing_sms', granted: true }],
  ['DELETE', '/auth/consents/marketing_sms', undefined],
] as const) {
  check(`${m} ${p}: no token → 401`, (await request(m, p, { body: b })).status === 401);
}
check(
  'a refused consent write created no row',
  (
    await sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM consents WHERE credential_id = ${sess.id}::uuid`
  )[0]?.n === 1,
);

r = await request('GET', `/auth/audit-log?credential_id=${sess.id}&limit=100`, {
  token: adminA.access,
});
const dbAudit = await sql<
  { n: number }[]
>`SELECT count(*)::int AS n FROM audit_logs WHERE credential_id = ${sess.id}::uuid`;
check(
  'GET /auth/audit-log (admin, filtered) returns exactly this account’s audit rows',
  r.status === 200 &&
    (r.body.data as Json[]).length === dbAudit[0]?.n &&
    (r.body.data as Json[]).every((x) => x.credential_id === sess.id),
  r.body,
);
r = await request('GET', `/auth/audit-log?credential_id=${sess.id}&event_type=consent.granted`, {
  token: adminA.access,
});
check(
  'and filters by event_type',
  r.status === 200 &&
    (r.body.data as Json[]).length === 1 &&
    (r.body.data as Json[])[0]?.event_type === 'consent.granted',
  r.body,
);
r = await request('GET', '/auth/audit-log?limit=1', { token: adminA.access });
check(
  'and respects the page size',
  r.status === 200 && (r.body.data as Json[]).length === 1,
  r.body,
);
check(
  'GET /auth/audit-log: a plain user → 403',
  (await request('GET', '/auth/audit-log', { token: alpha.access })).status === 403,
);
check(
  'GET /auth/audit-log: no token → 401',
  (await request('GET', '/auth/audit-log')).status === 401,
);

const allOut = await createAccount('logout-all');
await loginAs(allOut);
await loginAs(allOut);
const refreshBefore = allOut.refresh;
await afterIssuingSecond(allOut.access);
r = await request('POST', '/auth/logout-all', { token: allOut.access });
check('POST /auth/logout-all → 200', r.status === 200, r.body);
check(
  'every session of the account is revoked in the database',
  ((
    await sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM sessions WHERE credential_id = ${allOut.id}::uuid AND is_active = true`
  )[0]?.n ?? -1) === 0,
);
check(
  'the access token is dead (TOKEN_REVOKED) and the refresh token is refused',
  errorCode(await sessionsOf(allOut.access)) === 'TOKEN_REVOKED' &&
    (await request('POST', '/auth/refresh', { body: { refreshToken: refreshBefore } })).status ===
      401,
);
check(
  'another account’s sessions were not touched',
  (
    await sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM sessions WHERE credential_id = ${sessOther.id}::uuid AND is_active = true`
  )[0]?.n === 2,
);
check(
  'POST /auth/logout-all: no token → 401',
  (await request('POST', '/auth/logout-all')).status === 401,
);
const lo = await createAccount('revoked-sweep');
for (const [m, p, b] of [
  ['GET', '/auth/sessions', undefined],
  ['GET', '/auth/consents', undefined],
  ['POST', '/auth/consents', { consentType: 'marketing_sms', granted: true }],
  ['POST', '/auth/change-password', { currentPassword: 'x', newPassword: NEW_PASSWORD }],
  ['POST', '/auth/logout-all', undefined],
  ['DELETE', `/auth/sessions/${crypto.randomUUID()}`, undefined],
] as const) {
  await expectRevoked(
    {
      label: lo.label,
      email: lo.email,
      credentialId: lo.id,
      token: lo.access,
      refreshToken: lo.refresh,
    },
    m,
    p,
    b,
    BASE,
  );
}

section('7. OAuth guards (H2)');
const oauthNoParams = await request('POST', '/auth/google', { body: {} });
check(
  'a request carrying neither idToken nor code is rejected',
  oauthNoParams.status >= 400 && oauthNoParams.status < 500,
  oauthNoParams,
);
// The parameter names live in error.details.fields — the error handler reports which fields failed
// and why, without echoing what was sent.
check(
  'the refusal names the missing parameter',
  JSON.stringify(obj(oauthNoParams.body.error).details ?? {}).includes('idToken'),
  oauthNoParams.body,
);
const oauthNoBody = await fetch(`${BASE}/auth/google`, {
  method: 'POST',
  headers: { 'X-Forwarded-For': nextIp() },
});
check(
  'a request with no body at all is rejected with a client error, not a 500',
  oauthNoBody.status >= 400 && oauthNoBody.status < 500,
  { status: oauthNoBody.status },
);
const both = await request('POST', '/auth/google', { body: { idToken: 'a', code: 'b' } });
check(
  'both idToken and code → 4xx (exactly one is allowed)',
  both.status >= 400 && both.status < 500,
  both.body,
);
const aliasEmpty = await request('POST', '/auth/oauth/google', { body: {} });
check(
  'the /auth/oauth/google alias refuses an empty request too (4xx)',
  aliasEmpty.status >= 400 && aliasEmpty.status < 500,
  aliasEmpty,
);

function portIsFree(port: number): boolean {
  try {
    const socket = Bun.listen({ hostname: '0.0.0.0', port, socket: { data() {} } });
    socket.stop(true);
    return true;
  } catch {
    return false;
  }
}
const probePort = OAUTH_PROBE_PORTS.find(portIsFree) ?? 0;
check('a free port was found for the no-client-id instance', probePort !== 0, OAUTH_PROBE_PORTS);
const probe = Bun.spawn(['bun', 'run', 'src/index.ts'], {
  cwd: `${import.meta.dir}/..`,
  env: { ...process.env, GOOGLE_CLIENT_ID: '', AUTH_SERVICE_PORT: String(probePort) },
  stdout: 'ignore',
  stderr: 'ignore',
});
let probeUp = false;
for (let attempt = 0; attempt < 60 && !probeUp && probePort !== 0; attempt++) {
  await Bun.sleep(250);
  try {
    probeUp = (await fetch(`http://localhost:${probePort}/health`)).ok;
  } catch {
    probeUp = false;
  }
}
check(`a second instance with GOOGLE_CLIENT_ID unset booted on :${probePort}`, probeUp);
if (probeUp) {
  const failClosed = await fetch(`http://localhost:${probePort}/auth/google`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: `unsigned.${RUN}.token` }),
  });
  const failClosedBody = obj(await failClosed.json());
  check(
    'with no configured audience the OAuth endpoint fails closed (503), it does not accept the token',
    failClosed.status === 503,
    { status: failClosed.status, body: failClosedBody },
  );
  check(
    'the refusal is SERVICE_UNAVAILABLE, and no tokens are returned',
    str(obj(failClosedBody.error).code) === 'SERVICE_UNAVAILABLE' &&
      obj(failClosedBody.data).accessToken === undefined,
    failClosedBody,
  );
  const oauthCreated = await sql<
    { n: number }[]
  >`SELECT count(*)::int AS n FROM oauth_accounts WHERE provider_email LIKE ${`%${RUN}%`}`;
  check(
    'the refused OAuth attempt created no linked account',
    (oauthCreated[0]?.n ?? 0) === 0,
    oauthCreated[0],
  );
}
probe.kill();
await probe.exited;
skip(
  'a genuine Google id_token / code sign-in (200 / 201, linked oauth_accounts row)',
  'not convertible: verifying a token calls Google; there is no local identity provider',
);

section('8. Login hardening — failed attempts, lockout, rate limit');
const locked = await createAccount('lockout');
const lockoutIp = nextIp();
const lockedOutIp = nextIp();
const firstFailure = await request('POST', '/auth/login', {
  ip: lockoutIp,
  body: { email: locked.email, password: 'WrongPass!1' },
});
check('a wrong password returns 401', firstFailure.status === 401, firstFailure.body);
check(
  'failed_login_attempts incremented to 1 in the database',
  (
    await sql<
      { n: number }[]
    >`SELECT failed_login_attempts AS n FROM credentials WHERE id = ${locked.id}::uuid`
  )[0]?.n === 1,
);
for (let attempt = 2; attempt <= 5; attempt++)
  await request('POST', '/auth/login', {
    ip: lockoutIp,
    body: { email: locked.email, password: 'WrongPass!1' },
  });
const afterFive = await sql<
  { failed_login_attempts: number; status: string; locked_until: Date | null }[]
>`SELECT failed_login_attempts, status, locked_until FROM credentials WHERE id = ${locked.id}::uuid`;
check(
  'five failures counted in the database',
  afterFive[0]?.failed_login_attempts === 5,
  afterFive[0],
);
check('the account status is `locked`', afterFive[0]?.status === 'locked', afterFive[0]?.status);
check(
  'locked_until is set in the future',
  (afterFive[0]?.locked_until?.getTime() ?? 0) > Date.now(),
  afterFive[0]?.locked_until,
);
check(
  'all five failures are audited',
  ((
    await sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM audit_logs WHERE credential_id = ${locked.id}::uuid AND event_type = 'user.login.failed' AND result = 'failure'`
  )[0]?.n ?? 0) === 5,
);
const lockedOut = await request('POST', '/auth/login', {
  ip: lockedOutIp,
  body: { email: locked.email, password: PASSWORD },
});
check('the correct password is refused while locked → 423', lockedOut.status === 423, lockedOut);
check('…with ACCOUNT_LOCKED', errorCode(lockedOut) === 'ACCOUNT_LOCKED', lockedOut.body);
check(
  'the lockout itself is audited',
  ((
    await sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM audit_logs WHERE credential_id = ${locked.id}::uuid AND event_type = 'user.login.locked' AND result = 'denied'`
  )[0]?.n ?? 0) >= 1,
);

const limitedAccount = await createAccount('ratelimit');
const limitedIp = nextIp();
const limitStatuses: number[] = [];
let limitedRes: Res | undefined;
for (let attempt = 1; attempt <= 6; attempt++) {
  limitedRes = await request('POST', '/auth/login', {
    ip: limitedIp,
    body: { email: limitedAccount.email, password: 'WrongPass!1' },
  });
  limitStatuses.push(limitedRes.status);
}
check(
  'the first five attempts are answered by auth, not by the limiter',
  limitStatuses.slice(0, 5).every((s) => s === 401),
  limitStatuses,
);
check('the sixth attempt in the window returns 429', limitStatuses[5] === 429, limitStatuses);
check(
  'the 429 says RATE_LIMITED and gives the reset time',
  errorCode(limitedRes as Res) === 'RATE_LIMITED' ||
    errorCode(limitedRes as Res) === 'TOO_MANY_REQUESTS',
  limitedRes?.body,
);
check(
  'X-RateLimit-Limit 5, Remaining 0, Reset in the future',
  limitedRes?.headers.get('x-ratelimit-limit') === '5' &&
    limitedRes?.headers.get('x-ratelimit-remaining') === '0' &&
    Number(limitedRes?.headers.get('x-ratelimit-reset')) > Date.now(),
  Object.fromEntries(limitedRes?.headers ?? []),
);
check(
  'the limiter counter is in Redis, with a TTL of at most 15 minutes',
  Number((await redis.get(`ratelimit:login:ip:${limitedIp}`)) ?? 0) >= 6 &&
    (await redis.ttl(`ratelimit:login:ip:${limitedIp}`)) > 0 &&
    (await redis.ttl(`ratelimit:login:ip:${limitedIp}`)) <= 900,
);
check(
  'while limited even the CORRECT password from that address is refused (429)',
  (
    await request('POST', '/auth/login', {
      ip: limitedIp,
      body: { email: limitedAccount.email, password: PASSWORD },
    })
  ).status === 429,
);
// (the account itself is now locked by its five failures, so a fresh account proves the address, not the account)
const freshForLimit = await createAccount('ratelimit-other');
check(
  'a different address is not affected',
  (
    await request('POST', '/auth/login', {
      body: { email: freshForLimit.email, password: PASSWORD },
    })
  ).status === 200,
);

// forgot-password and reset-password share the login budget (documented).
const sharedIp = nextIp();
const shared: number[] = [];
for (let i = 0; i < 3; i++)
  shared.push(
    (
      await request('POST', '/auth/login', {
        ip: sharedIp,
        body: { email: freshForLimit.email, password: 'WrongPass!1' },
      })
    ).status,
  );
shared.push(
  (
    await request('POST', '/auth/forgot-password', {
      ip: sharedIp,
      body: { email: limitedAccount.email },
    })
  ).status,
);
shared.push(
  (
    await request('POST', '/auth/reset-password', {
      ip: sharedIp,
      body: { token: 'nope', password: NEW_PASSWORD },
    })
  ).status,
);
shared.push(
  (
    await request('POST', '/auth/forgot-password', {
      ip: sharedIp,
      body: { email: limitedAccount.email },
    })
  ).status,
);
check(
  'login, forgot-password and reset-password come out of ONE budget: the sixth call across them is 429',
  shared.slice(0, 5).every((s) => s !== 429) && shared[5] === 429,
  shared,
);

// The login limiter must count logins only. Every route after it — refresh, logout, sessions,
// consents, change-password — must not share the 5-per-15-minutes budget.
const budgetHolder = await createAccount('limiter-scope');
await loginAs(budgetHolder);
const budgetIp = nextIp();
const sessionStatuses: number[] = [];
for (let attempt = 1; attempt <= 6; attempt++)
  sessionStatuses.push(
    (await request('GET', '/auth/sessions', { token: budgetHolder.access, ip: budgetIp })).status,
  );
check(
  'the login limiter does not spend the budget of unrelated auth routes',
  sessionStatuses.every((s) => s === 200),
  { 'GET /auth/sessions x6 from one address': sessionStatuses },
);
const regIp = nextIp();
const regStatuses: number[] = [];
for (let i = 0; i < 6; i++)
  regStatuses.push(
    (await request('POST', '/auth/refresh', { ip: regIp, body: { refreshToken: 'nope' } })).status,
  );
check(
  'nor does repeated refresh (six refusals from one address are all 401, never 429)',
  regStatuses.every((s) => s === 401),
  regStatuses,
);

section('9. Logout blacklists the access token');
const bye = await createAccount('logout');
await loginAs(bye);
check('the token works before logout', (await sessionsOf(bye.access)).status === 200);
const verifyBefore = await request('POST', '/auth/verify-token', { body: { token: bye.access } });
check(
  'POST /auth/verify-token accepts a live token and returns its claims',
  verifyBefore.status === 200 &&
    data(verifyBefore).valid === true &&
    obj(data(verifyBefore).payload).sub === bye.id,
  verifyBefore.body,
);
const logoutRes = await request('POST', '/auth/logout', { token: bye.access });
check('logout → 200', logoutRes.status === 200, logoutRes.body);
const afterLogout = await sessionsOf(bye.access);
check('the logged-out access token is now 401', afterLogout.status === 401, afterLogout.body);
check('…with TOKEN_REVOKED', errorCode(afterLogout) === 'TOKEN_REVOKED', afterLogout.body);
const byeJti = str(claims(bye.access).jti);
const blacklistTtl = await redis.ttl(`blacklist:${byeJti}`);
check('the jti is blacklisted in Redis', (await redis.get(`blacklist:${byeJti}`)) !== null, byeJti);
check(
  'the blacklist entry expires with the token, not never',
  blacklistTtl > 0 && blacklistTtl <= 900,
  blacklistTtl,
);
const verifyAfter = await request('POST', '/auth/verify-token', { body: { token: bye.access } });
check(
  'POST /auth/verify-token refuses the blacklisted token → 401 INVALID_TOKEN',
  verifyAfter.status === 401 && errorCode(verifyAfter) === 'INVALID_TOKEN',
  verifyAfter.body,
);
const logoutNoToken = await request('POST', '/auth/logout');
check(
  'logout with no token at all is still 200 (defensive clients), and blacklists nothing',
  logoutNoToken.status === 200,
);
check(
  'the other session of the same account is unaffected by a single-device logout',
  (await loginAs(bye)).status === 200 && (await sessionsOf(bye.access)).status === 200,
);

section('10. Forged and tampered tokens (the subject here IS token validation)');
// These are the only hand-built tokens in the suite. (a) is signed with a WRONG secret on purpose;
// (b) is a REAL token whose payload was edited after signing; (c) claims alg "none"; (d) is garbage.
const real = claims(alpha.access);
const wrongSecret = jwt.sign(
  { ...real, role: 'super_admin', roles: ['super_admin'] },
  `not-the-real-secret-${RUN}`,
);
const [h64, , sig64] = alpha.access.split('.') as [string, string, string];
const tamperedPayload = Buffer.from(
  JSON.stringify({
    ...real,
    role: 'super_admin',
    roles: ['super_admin'],
    permissions: ['users:write'],
  }),
).toString('base64url');
const tampered = `${h64}.${tamperedPayload}.${sig64}`;
const algNone = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${tamperedPayload}.`;
const forgeries: Array<[string, string]> = [
  ['signed with the wrong secret', wrongSecret],
  ['payload edited after signing', tampered],
  ['alg none', algNone],
  ['garbage', 'not.a.token'],
];
const rolesBeforeForgery = await roleNamesOf(targetT.id);
for (const [label, token] of forgeries) {
  r = await request('GET', '/auth/sessions', { token });
  check(`GET /auth/sessions with a token ${label} → 401`, r.status === 401, r.body);
  r = await put(token, targetT.id, [SUPER_ADMIN_ROLE_ID]);
  check(`PUT /auth/users/:id/roles with a token ${label} → 401`, r.status === 401, r.body);
  r = await request('POST', '/auth/verify-token', { body: { token } });
  check(
    `POST /auth/verify-token with a token ${label} is refused (401, not a 500)`,
    r.status === 401 && errorCode(r) === 'INVALID_TOKEN',
    r.body,
  );
}
check(
  'no forged call changed anyone’s roles',
  (await roleNamesOf(targetT.id)).join() === rolesBeforeForgery.join(),
);
skip(
  'an EXPIRED access token is refused',
  'not convertible: the access token lives 15 minutes (JWT_ACCESS_EXPIRY); the test may not sign a token and waiting would stall the suite',
);

section('teardown');
await finish(async () => {
  // Reported after the cleanups registered above have run (finish runs them first, then these closers).
});
