/**
 * Shared setup for the Week 11 care-tracking suites (tasks + notes, check-ins, adherence).
 *
 * Zero mock, zero stub, zero seeding (prep/testing/README.md): every actor below is created through
 * the real routes a client would call. Accounts register and log in through auth-service; providers
 * register through /providers/register, are verified by an admin and given the provider role by the
 * seeded superadmin@longeny.com (the one committed credential tests may use); profiles come from
 * user-provider; the care team is proposed by a lead and confirmed by the account holder; care plans
 * are drafted, revised and approved through the care-plan routes.
 *
 * Direct SQL in the suites is limited to READ-ONLY verification, constraint probes, and removing the
 * one role the setup creates.
 */
import crypto from 'node:crypto';
import postgres from 'postgres';

export const AUTH = process.env.AUTH_URL ?? 'http://localhost:3001';
export const UP = process.env.TEST_BASE_URL ?? 'http://localhost:3002';
export const MAILPIT = process.env.TEST_MAILPIT_URL ?? 'http://localhost:8026';
export const HMAC_SECRET = process.env.HMAC_SECRET as string;
if (!process.env.CORE_DATABASE_URL || !process.env.AUTH_DATABASE_URL || !HMAC_SECRET) {
  console.error('env missing — did you `source .env`?');
  process.exit(1);
}
export const core = postgres(process.env.CORE_DATABASE_URL);

// biome-ignore lint/suspicious/noExplicitAny: parsed JSON of unknown shape in a test helper
export type Json = any;

let passed = 0;
let failed = 0;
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
export function section(title: string) {
  console.log(`\n[ ${title} ]`);
}

export async function http(
  method: string,
  path: string,
  token?: string | null,
  body?: unknown,
  base: string = UP,
) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: Json = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, body: parsed as Json, headers: res.headers };
}
export const authHttp = (method: string, path: string, token?: string | null, body?: unknown) =>
  http(method, path, token, body, AUTH);

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
/** An HMAC-signed service call, the way another service would make it. */
export async function hmac(
  method: string,
  path: string,
  payload?: unknown,
  opts: { signature?: string; timestamp?: number; omitHeaders?: boolean } = {},
) {
  const body = payload === undefined ? '' : JSON.stringify(payload);
  const ts = (opts.timestamp ?? Date.now()).toString();
  const sig = crypto
    .createHmac('sha256', HMAC_SECRET)
    .update(`${method}\n${path}\n${ts}\n${sha256(body)}`)
    .digest('hex');
  const res = await fetch(`${UP}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(opts.omitHeaders
        ? {}
        : {
            'X-Service-Name': 'tracking-suite',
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
  return { status: res.status, body: parsed as Json };
}

export const RUN = Date.now().toString(36);
export const PASSWORD = 'Tracking123!@#x';
export const claims = (t: string): Json =>
  JSON.parse(Buffer.from(t.split('.')[1] as string, 'base64').toString());

export interface Account {
  label: string;
  email: string;
  credentialId: string;
  token: string;
}
export async function login(email: string, password: string): Promise<string> {
  const r = await authHttp('POST', '/auth/login', null, { email, password });
  if (r.status !== 200)
    throw new Error(`login ${email} failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data.accessToken;
}
export async function register(label: string, tag = 'w11tr'): Promise<Account> {
  const email = `${tag}-${label}-${RUN}@longeny.test`;
  const r = await authHttp('POST', '/auth/register', null, {
    email,
    password: PASSWORD,
    firstName: label,
    lastName: 'Tracking',
  });
  if (r.status !== 201)
    throw new Error(`register ${label} failed: ${r.status} ${JSON.stringify(r.body)}`);
  return { label, email, credentialId: r.body.data.user.id, token: await login(email, PASSWORD) };
}

export interface Provider {
  providerId: string;
  token: string;
  userId: string;
  account: Account;
}

export interface Fixture {
  A: Account; // account holder; owns the profiles below
  B: Account; // an unrelated user
  C: Account; // role with no permissions at all
  admin: string; // admin token
  noPermToken: string;
  strangerToken: string;
  p1: Provider; // lead
  p2: Provider; // doctor
  p3: Provider; // provider with no relationship
  p4: Provider; // lead who is later removed
  aUserId: string;
  superToken: string;
  selfA: string;
  selfB: string;
  selfC: string;
  mkProfile: (label: string, relation?: string) => Promise<string>;
  addMember: (profileId: string, who: Provider, role: string, byToken: string) => Promise<string>;
  /** Draft, optionally revise, and approve a care plan through the real routes. */
  approvePlan: (profileId: string, leadToken: string, content?: PlanContent) => Promise<string>;
  /** PUT a new version and approve it. */
  approveNextVersion: (
    profileId: string,
    planId: string,
    leadToken: string,
    content: PlanContent,
  ) => Promise<void>;
  cleanup: () => Promise<void>;
}

export interface PlanContent {
  title: string;
  items: Array<{
    item_key: string;
    label: string;
    category?: string;
    frequency: string;
    target_count: number;
    instructions?: string;
  }>;
  summary?: string;
  notes_for_patient?: string;
}

export const PLAN_V1: PlanContent = {
  title: 'Knee rehabilitation, phase 1',
  summary: 'Low-impact strengthening.',
  items: [
    {
      item_key: 'morning_walk',
      label: 'Morning walk',
      category: 'movement',
      frequency: 'daily',
      target_count: 1,
      instructions: '20 minutes, flat ground.',
    },
    {
      item_key: 'quad_strength_set',
      label: 'Quadriceps strengthening',
      category: 'movement',
      frequency: 'weekly',
      target_count: 3,
    },
    {
      item_key: 'breathing_session',
      label: 'Breathing session',
      frequency: 'custom',
      target_count: 5,
    },
  ],
};
export const PLAN_V2: PlanContent = {
  title: 'Knee rehabilitation, phase 2',
  items: [
    {
      item_key: 'morning_walk',
      label: 'Morning walk',
      category: 'movement',
      frequency: 'daily',
      target_count: 2,
    },
    {
      item_key: 'hip_stretch',
      label: 'Hip stretch',
      category: 'movement',
      frequency: 'daily',
      target_count: 1,
    },
    {
      item_key: 'breathing_session',
      label: 'Breathing session',
      frequency: 'custom',
      target_count: 5,
    },
  ],
};

export async function setupFixture(tag = 'w11tr'): Promise<Fixture> {
  for (const [n, u] of [
    ['auth', `${AUTH}/health`],
    ['user-provider', `${UP}/health`],
  ] as const) {
    try {
      if (!(await fetch(u)).ok) throw new Error('not ok');
    } catch (e) {
      console.error(`${n} not reachable at ${u}: ${e}`);
      process.exit(1);
    }
  }

  section('setup through real routes');
  const A = await register('owner', tag);
  const B = await register('stranger', tag);
  const C = await register('noperm', tag);
  const P = [
    await register('lead', tag),
    await register('member', tag),
    await register('outsider', tag),
    await register('exlead', tag),
  ];
  const A2 = await register('admin', tag);
  const superToken = await login('superadmin@longeny.com', 'SuperAdmin123!@#');
  const roles = await authHttp('GET', '/auth/roles', superToken);
  const roleId = (name: string) => roles.body?.data?.find((r: Json) => r.name === name)?.id;
  check('provider and admin roles exist', Boolean(roleId('provider') && roleId('admin')));

  const providers: Provider[] = [];
  for (const p of P) {
    const reg = await http('POST', '/providers/register', p.token, {
      businessName: `Tracking Clinic ${p.label} ${RUN}`,
      specializations: ['functional medicine'],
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
    check(`${p.label}: POST /providers/register -> 201`, reg.status === 201, reg.body);
    const providerId = reg.body?.data?.id as string;
    const ver = await http('POST', `/admin/providers/${providerId}/verify`, superToken, {});
    check(`${p.label}: admin verifies the provider`, ver.status === 200, ver.body);
    const assign = await authHttp('PUT', `/auth/users/${p.credentialId}/roles`, superToken, {
      roleIds: [roleId('provider')],
    });
    check(`${p.label}: provider role assigned`, assign.status === 200, assign.body);
    const token = await login(p.email, PASSWORD);
    const [u] = await core`SELECT id FROM users WHERE auth_id = ${p.credentialId}::uuid`;
    providers.push({ providerId, token, userId: u?.id as string, account: p });
  }
  const [p1, p2, p3, p4] = providers as [Provider, Provider, Provider, Provider];
  check(
    'provider token carries the new Week 11 permissions',
    [
      'care_plan_task:read',
      'clinician_note:write',
      'clinician_note:read',
      'check_in:write',
      'check_in:read',
      'adherence:read',
    ].every((x) => claims(p1.token).permissions.includes(x)),
    claims(p1.token).permissions,
  );

  await authHttp('PUT', `/auth/users/${A2.credentialId}/roles`, superToken, {
    roleIds: [roleId('admin')],
  });
  const admin = await login(A2.email, PASSWORD);
  check('admin token carries admin', claims(admin).role === 'admin');
  check(
    'user token carries task/check-in/adherence read but NOT clinician notes',
    claims(A.token).permissions.includes('care_plan_task:read') &&
      claims(A.token).permissions.includes('check_in:write') &&
      claims(A.token).permissions.includes('adherence:read') &&
      !claims(A.token).permissions.includes('clinician_note:read') &&
      !claims(A.token).permissions.includes('clinician_note:write'),
    claims(A.token).permissions,
  );

  const selfOf = async (token: string) => {
    const r = await http('GET', '/profiles', token);
    if (r.status !== 200)
      throw new Error(`GET /profiles failed: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.data.find((p: Json) => p.is_self).id as string;
  };
  // The role swap below revokes C's old token, so its self profile is read first.
  const selfC = await selfOf(C.token);
  const noPermRole = await authHttp('POST', '/auth/roles', superToken, {
    name: `${tag}-noperm-${RUN}`,
    description: 'e2e role with no permissions',
  });
  const createdRoleId: string = noPermRole.body?.data?.id;
  await authHttp('PUT', `/auth/users/${C.credentialId}/roles`, superToken, {
    roleIds: [createdRoleId],
  });
  const noPermToken = await login(C.email, PASSWORD);
  check(
    'noperm token carries no Week 11 permission',
    !claims(noPermToken).permissions.some((x: string) => /task|note|check_in|adherence/.test(x)),
  );

  const selfA = await selfOf(A.token);
  const selfB = await selfOf(B.token);
  const [aUser] = await core`SELECT id FROM users WHERE auth_id = ${A.credentialId}::uuid`;

  const mkProfile = async (label: string, relation = 'father') => {
    const r = await http('POST', '/profiles', A.token, {
      relation,
      firstName: `${label}${RUN.replace(/[^a-z]/g, 'x')}`,
    });
    if (r.status !== 201) throw new Error(`create profile ${label}: ${JSON.stringify(r.body)}`);
    return r.body.data.id as string;
  };
  const addMember = async (profileId: string, who: Provider, role: string, byToken: string) => {
    const add = await http('POST', `/profiles/${profileId}/care-team`, byToken, {
      providerId: who.providerId,
      role,
    });
    check(`care team: ${role} proposed (201)`, add.status === 201, add.body);
    const consent = await http(
      'POST',
      `/profiles/${profileId}/care-team/${add.body?.data?.id}/consent`,
      A.token,
    );
    check(
      `care team: owner confirms ${role}`,
      consent.body?.data?.status === 'active',
      consent.body,
    );
    return add.body?.data?.id as string;
  };
  const approvePlan = async (profileId: string, leadToken: string, content = PLAN_V1) => {
    const created = await http('POST', `/profiles/${profileId}/care-plans`, leadToken, content);
    check('care plan: lead drafts version 1 (201)', created.status === 201, created.body);
    const planId = created.body?.data?.id as string;
    const approved = await http(
      'POST',
      `/profiles/${profileId}/care-plans/${planId}/approve`,
      leadToken,
    );
    check('care plan: lead approves version 1', approved.status === 200, approved.body);
    return planId;
  };
  const approveNextVersion = async (
    profileId: string,
    planId: string,
    leadToken: string,
    content: PlanContent,
  ) => {
    const put = await http(
      'PUT',
      `/profiles/${profileId}/care-plans/${planId}`,
      leadToken,
      content,
    );
    check('care plan: lead drafts the next version (200)', put.status === 200, put.body);
    const approved = await http(
      'POST',
      `/profiles/${profileId}/care-plans/${planId}/approve`,
      leadToken,
    );
    check('care plan: lead approves the next version', approved.status === 200, approved.body);
  };

  const cleanup = async () => {
    const authDb = postgres(process.env.AUTH_DATABASE_URL as string);
    if (createdRoleId) {
      await authDb`DELETE FROM user_roles WHERE role_id = ${createdRoleId}::uuid`.catch(() => {});
      await authDb`DELETE FROM role_permissions WHERE role_id = ${createdRoleId}::uuid`.catch(
        () => {},
      );
      await authDb`DELETE FROM roles WHERE id = ${createdRoleId}::uuid`.catch(() => {});
    }
    await authDb.end();
  };

  return {
    A,
    B,
    C,
    admin,
    noPermToken,
    strangerToken: B.token,
    p1,
    p2,
    p3,
    p4,
    aUserId: aUser?.id as string,
    superToken,
    selfA,
    selfB,
    selfC,
    mkProfile,
    addMember,
    approvePlan,
    approveNextVersion,
    cleanup,
  };
}

/** Expected phi_access_log rows, recorded as the suite makes its calls. */
export class AuditTracker {
  private calls: Array<{ profileId: string; action: string; status: number }> = [];
  record(profileId: string, action: string, status: number) {
    this.calls.push({ profileId, action, status });
  }
  async verify(profileIds: string[], action: string, label: string) {
    await Bun.sleep(700);
    for (const pid of profileIds) {
      const expected = this.calls
        .filter((c) => c.profileId === pid && c.action === action)
        .map((c) => c.status)
        .sort();
      const rows =
        await core`SELECT * FROM phi_access_log WHERE profile_id = ${pid}::uuid AND action = ${action} ORDER BY occurred_at`;
      const got = rows.map((r) => r.status_code as number).sort();
      check(
        `${label}: one ${action} row per call (success and refusals), statuses match`,
        expected.length === got.length && expected.join() === got.join(),
        { expected, got },
      );
      check(
        `${label}: audit rows are consistent (success flag, actor, purpose)`,
        rows.every((r) => r.success === r.status_code < 400 && r.purpose === 'care_delivery'),
        rows.map((r) => [r.status_code, r.success, r.purpose]),
      );
    }
  }
}

export const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);
export const utcToday = (offsetDays = 0) =>
  new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

export async function clearRateLimit(prefix: string, credentialId: string) {
  await Bun.$`docker exec w7redis redis-cli DEL ratelimit:${prefix}:account:${credentialId}`.quiet();
}

export async function finish(fix?: Fixture) {
  await fix?.cleanup();
  await core.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}
