/**
 * End-to-end tests for the Week 10 care team: membership, owner consent, lead
 * transfer, removal, and the provider access resolver.
 *
 * Covers test plan 2.1-2.8, 2.10, 3.1-3.6, 5.2 and the access-log rule of 4.9
 * for the care-team routes (prep/testing/week-10-care-team-tests.md), plus 2.9
 * through the real DELETE route.
 *
 * Real service, real PostgreSQL, real Redis, real booking-service — no mocks.
 * Requires:
 *   1. Postgres + Redis up, migrations applied (`bun run db:migrate`)
 *   2. user-provider-service built from this tree, on TEST_BASE_URL (default :3002)
 *      with BOOKING_SERVICE_URL pointing at a running booking-service
 *   3. booking-service running (default :3003) — section 3.2 books a provider
 *   4. for 3.5: ai-content-service started with USER_PROVIDER_SERVICE_URL set to
 *      the service under test, on AI_CONTENT_URL (default :3004). When it is not
 *      reachable the check is reported as SKIPPED, not passed.
 *
 * Run:
 *   set -a; source .env; set +a
 *   bun run apps/user-provider-service/test/care-team.e2e.ts
 *
 * Re-runnable: every run creates its own accounts, providers and profiles and
 * removes them at the end.
 *
 * Exits non-zero if any check fails.
 */
import crypto from 'node:crypto';
import { signRequest } from '@longeny/middleware';
import { createServiceClient } from '@longeny/utils';
import jwt from 'jsonwebtoken';
import postgres from 'postgres';
import { CareTeamService } from '../src/services/care-team.service.js';

const BASE = process.env.TEST_BASE_URL ?? 'http://localhost:3002';
const BOOKING = process.env.BOOKING_SERVICE_URL ?? 'http://localhost:3003';
const AI = process.env.AI_CONTENT_URL ?? 'http://localhost:3004';
const JWT_SECRET = process.env.JWT_ACCESS_SECRET;
const HMAC_SECRET = process.env.HMAC_SECRET;
const DB_URL = process.env.CORE_DATABASE_URL;
if (!JWT_SECRET || !HMAC_SECRET || !DB_URL) {
  console.error('JWT_ACCESS_SECRET / HMAC_SECRET / CORE_DATABASE_URL missing — `source .env`?');
  process.exit(1);
}

let passed = 0;
let failed = 0;
let skipped = 0;
function check(name: string, condition: boolean, detail?: unknown) {
  if (condition) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    const shown = detail === undefined ? '' : ` — ${JSON.stringify(detail)?.slice(0, 500)}`;
    console.log(`  ✗ ${name}${shown}`);
  }
}
function skip(name: string, why: string) {
  skipped++;
  console.log(`  - SKIPPED ${name} — ${why}`);
}

// ── Identities ───────────────────────────────────────────────────────────────

const RUN = crypto.randomUUID().slice(0, 8);
const uid = () => crypto.randomUUID();

const OWNER_PERMS = [
  'profiles:read',
  'profiles:write',
  'consent:grant',
  'care_team:read',
  'care_plan:read',
  'bookings:read',
  'bookings:write',
];
const PROVIDER_PERMS = [
  'profiles:read',
  'care_team:read',
  'care_team:manage',
  'care_plan:read',
  'care_plan:write',
  'care_plan:approve',
  // ai-content's own route guard; section 3.5 reads reports through it.
  'documents:read',
];
const ADMIN_PERMS = [...new Set([...OWNER_PERMS, ...PROVIDER_PERMS])];

function token(sub: string, role: string, permissions: string[]) {
  return jwt.sign(
    { sub, email: `${sub}@care-team.test`, role, roles: [role], permissions, jti: uid() },
    JWT_SECRET as string,
    { expiresIn: '15m' },
  );
}

interface Person {
  auth: string;
  userId: string;
  token: string;
  providerId?: string;
}
const sql = postgres(DB_URL as string);

async function makeUser(label: string, role: string, perms: string[]): Promise<Person> {
  const auth = uid();
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO users (auth_id, email, first_name, last_name)
    VALUES (${auth}::uuid, ${`${label}-${RUN}@care-team.test`}, ${label}, 'Test')
    RETURNING id`;
  return { auth, userId: row.id, token: token(auth, role, perms) };
}

async function makeProvider(label: string): Promise<Person> {
  const p = await makeUser(label, 'provider', PROVIDER_PERMS);
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO providers (user_id, business_name, status)
    VALUES (${p.userId}::uuid, ${`${label} Clinic ${RUN}`}, 'verified')
    RETURNING id`;
  p.providerId = row.id;
  return p;
}

async function makeProfile(accountUserId: string, name: string, isSelf = false) {
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO profiles (account_user_id, relation, is_self, first_name)
    VALUES (${accountUserId}::uuid, ${isSelf ? 'self' : 'father'}, ${isSelf}, ${name})
    RETURNING id`;
  await sql`INSERT INTO rro_state (profile_id, current_state) VALUES (${row.id}::uuid, 'intake')`;
  return row.id;
}

async function api(method: string, path: string, who: { token: string } | null, body?: unknown) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(who ? { Authorization: `Bearer ${who.token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

/** The HMAC-signed internal call, exactly as ai-content makes it. */
async function access(providerAuth: string, profileId: string) {
  const path = `/internal/profiles/${profileId}/provider-access?providerId=${providerAuth}`;
  const res = await fetch(`${BASE}${path}`, {
    headers: signRequest('ai-content-service', HMAC_SECRET as string, 'GET', path, ''),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

async function auditActions(profileId: string) {
  const rows = await sql<{ action: string; membership_id: string }[]>`
    SELECT action, membership_id FROM care_team_audit
     WHERE profile_id = ${profileId}::uuid ORDER BY created_at`;
  return rows;
}

// ── Preflight ────────────────────────────────────────────────────────────────

try {
  const health = await fetch(`${BASE}/health`);
  if (!health.ok) throw new Error(`health returned ${health.status}`);
} catch (err) {
  console.error(`Service not reachable at ${BASE} — start it first.\n  ${err}`);
  process.exit(1);
}

// ── Fixture ──────────────────────────────────────────────────────────────────

const ownerA = await makeUser('owner-a', 'user', OWNER_PERMS);
const ownerB = await makeUser('owner-b', 'user', OWNER_PERMS);
// Account B holding the manage permission: a permission alone must open nothing.
const strangerManager = await makeUser('stranger-mgr', 'provider', [
  ...PROVIDER_PERMS,
  'consent:grant',
]);
const admin = await makeUser('admin', 'admin', ADMIN_PERMS);
const p1 = await makeProvider('p1');
const p2 = await makeProvider('p2');
const p3 = await makeProvider('p3'); // neither membership nor booking, ever
const p4 = await makeProvider('p4'); // booking only
const p5 = await makeProvider('p5'); // membership on A2 only, to prove profile scoping
const all = [ownerA, ownerB, strangerManager, admin, p1, p2, p3, p4, p5];

const A1 = await makeProfile(ownerA.userId, 'A1-self', true);
const A2 = await makeProfile(ownerA.userId, 'A2-father');
const B1 = await makeProfile(ownerB.userId, 'B1-father');
const profileIds = [A1, A2, B1];
const bookingIds: string[] = [];

type Member = { id: string; [k: string]: any };
let m1 = '';
let m2 = '';
let m3 = '';

try {
  // ── 2.1 admin adds the lead ────────────────────────────────────────────────

  console.log('\n2.1 Admin adds P1 as lead of A2 → pending_consent; P1 cannot read A2');
  let r = await api('POST', `/profiles/${A2}/care-team`, admin, {
    providerId: p1.providerId,
    role: 'nutrition',
  });
  check(
    'the first member an admin adds must be the lead → 422',
    r.status === 422 && r.body?.error?.code === 'LEAD_REQUIRED',
    r,
  );
  r = await api('POST', `/profiles/${A2}/care-team`, admin, {
    providerId: p1.providerId,
    role: 'lead',
  });
  check('admin adds P1 as lead → 201', r.status === 201, r);
  m1 = r.body?.data?.id;
  check(
    'row is pending_consent, is_lead, stores users.id as provider_user_id, no consent yet',
    r.body?.data?.status === 'pending_consent' &&
      r.body?.data?.is_lead === true &&
      r.body?.data?.provider_user_id === p1.userId &&
      r.body?.data?.consent_id === null,
    r.body?.data,
  );
  r = await api('GET', `/profiles/${A2}/care-team`, p1);
  check('pending P1 cannot read the team → 404', r.status === 404, r);
  r = await api('GET', '/care-team/my-patients', p1);
  check('pending P1 sees no patients', r.status === 200 && r.body?.data?.length === 0, r);
  let acc = await access(p1.auth, A2);
  check(
    'resolver: a pending membership grants nothing',
    acc.status === 200 && acc.body?.data?.hasAccess === false,
    acc,
  );
  r = await api('POST', `/profiles/${A2}/care-team`, admin, {
    providerId: p2.providerId,
    role: 'lead',
  });
  check('a second lead cannot be added → 409', r.status === 409, r);
  r = await api('POST', `/profiles/${A2}/care-team`, admin, {
    providerId: p1.providerId,
    role: 'doctor',
  });
  check('the same provider twice → 409', r.status === 409, r);
  r = await api('POST', `/profiles/${A2}/care-team`, admin, {
    providerId: uid(),
    role: 'doctor',
  });
  check('an unknown provider → 404', r.status === 404, r);
  r = await api('POST', `/profiles/${A2}/care-team`, admin, { providerId: 'x', role: 'wizard' });
  check('invalid body → 400', r.status === 400, r);

  // ── 2.2 owner confirms ─────────────────────────────────────────────────────

  console.log('\n2.2 Account A confirms P1 → active, consent_id set, audit consented');
  r = await api('POST', `/profiles/${A2}/care-team/${m1}/consent`, p1);
  check('the member cannot confirm themself → 404/403', r.status === 404 || r.status === 403, r);
  r = await api('POST', `/profiles/${A2}/care-team/${m1}/consent`, admin);
  check('an admin cannot confirm for the owner → 403', r.status === 403, r);
  r = await api('POST', `/profiles/${A2}/care-team/${m1}/consent`, ownerA);
  check('owner confirms → 200 active', r.status === 200 && r.body?.data?.status === 'active', r);
  check('consent_id set', Boolean(r.body?.data?.consent_id), r.body?.data);
  const consentId = r.body?.data?.consent_id;
  const [consent] = await sql`
    SELECT consent_type, status, granted_by, profile_id FROM caregiver_consent WHERE id = ${consentId}::uuid`;
  check(
    'a care_coordination caregiver_consent granted by the owner exists',
    consent?.consent_type === 'care_coordination' &&
      consent?.status === 'granted' &&
      consent?.granted_by === ownerA.userId &&
      consent?.profile_id === A2,
    consent,
  );
  check(
    'care_team_audit has added then consented',
    (await auditActions(A2)).map((a) => a.action).join() === 'added,consented',
  );
  r = await api('POST', `/profiles/${A2}/care-team/${m1}/consent`, ownerA);
  check('confirming twice → 409', r.status === 409, r);

  r = await api('GET', `/profiles/${A2}/care-team`, p1);
  check(
    'now P1 reads the team → 200 and sees themself as lead',
    r.status === 200 && r.body?.data?.some((m: Member) => m.id === m1 && m.is_lead),
    r,
  );
  r = await api('GET', '/care-team/my-patients', p1);
  check(
    'my-patients lists A2 with role and RRO state',
    r.status === 200 &&
      r.body?.data?.length === 1 &&
      r.body.data[0].profile_id === A2 &&
      r.body.data[0].role === 'lead' &&
      r.body.data[0].rro_state?.current_state === 'intake',
    r.body,
  );

  // ── 2.10 profile scoping ───────────────────────────────────────────────────

  console.log('\n2.10 P1 active on A2 cannot read A1 (same account, other profile)');
  r = await api('GET', `/profiles/${A1}/care-team`, p1);
  check('A1 team → 404', r.status === 404, r);
  acc = await access(p1.auth, A1);
  check('resolver: no access to A1', acc.body?.data?.hasAccess === false, acc);

  // ── 2.3 lead adds, member still sees nothing ───────────────────────────────

  console.log('\n2.3 P1 (lead) adds P2 as nutrition → pending; P2 cannot read A2');
  r = await api('POST', `/profiles/${A2}/care-team`, p1, {
    providerId: p2.providerId,
    role: 'nutrition',
  });
  check('lead adds P2 → 201 pending_consent', r.status === 201, r);
  m2 = r.body?.data?.id;
  r = await api('GET', `/profiles/${A2}/care-team`, p2);
  check('P2 cannot read A2 → 404', r.status === 404, r);
  r = await api('POST', `/profiles/${A2}/care-team`, p1, {
    providerId: p3.providerId,
    role: 'lead',
  });
  check('the lead cannot add a second lead → 409', r.status === 409, r);
  r = await api('POST', `/profiles/${A2}/care-team/${m2}/consent`, ownerA);
  check('owner confirms P2', r.status === 200, r);

  r = await api('GET', `/profiles/${A2}/care-team`, ownerA);
  check(
    'the owner sees the whole team',
    r.status === 200 && r.body?.data?.length === 2,
    r.body?.data?.length,
  );

  // ── 2.4 non-lead cannot add ────────────────────────────────────────────────

  console.log('\n2.4 P2 (not lead) cannot add P3 → 403');
  r = await api('POST', `/profiles/${A2}/care-team`, p2, {
    providerId: p3.providerId,
    role: 'coach',
  });
  check('P2 holds care_team:manage yet is refused → 403', r.status === 403, r);
  r = await api('PATCH', `/profiles/${A2}/care-team/${m1}`, p2, { role: 'doctor' });
  check('P2 cannot change roles → 403', r.status === 403, r);
  r = await api('DELETE', `/profiles/${A2}/care-team/${m1}`, p2);
  check('P2 cannot remove the lead → 403', r.status === 403, r);
  r = await api('POST', `/profiles/${A2}/care-team`, ownerA, {
    providerId: p3.providerId,
    role: 'coach',
  });
  check('the owner has no care_team:manage, so cannot add either → 403', r.status === 403, r);

  // ── 2.5 another account ────────────────────────────────────────────────────

  console.log('\n2.5 Account B cannot see, confirm or remove anything on A2 → 404');
  const strangers: [string, { token: string }][] = [
    ['account B', ownerB],
    ['a provider holding manage and consent permissions with no seat', strangerManager],
  ];
  for (const [label, who] of strangers) {
    const statuses = [
      (await api('GET', `/profiles/${A2}/care-team`, who)).status,
      (
        await api('POST', `/profiles/${A2}/care-team`, who, {
          providerId: p3.providerId,
          role: 'coach',
        })
      ).status,
      (await api('POST', `/profiles/${A2}/care-team/${m2}/consent`, who)).status,
      (await api('PATCH', `/profiles/${A2}/care-team/${m2}`, who, { role: 'coach' })).status,
      (await api('DELETE', `/profiles/${A2}/care-team/${m2}`, who)).status,
    ];
    // Account B lacks care_team:manage, so its POST/PATCH stop at the permission
    // (403). The provider holds every permission and must still get 404: the
    // permission is necessary, never sufficient.
    const expected = who === ownerB ? [404, 403, 404, 403, 404] : [404, 404, 404, 404, 404];
    check(
      `${label}: get/add/consent/patch/delete → ${expected.join('/')}`,
      statuses.join() === expected.join(),
      statuses,
    );
  }
  r = await api('GET', `/profiles/${uid()}/care-team`, ownerA);
  check('a profile that does not exist → 404', r.status === 404, r);
  r = await api('GET', '/profiles/not-a-uuid/care-team', ownerA);
  check('a malformed profile id → 400', r.status === 400, r);
  r = await api('POST', `/profiles/${A2}/care-team/${m2}/consent`, ownerB);
  check('B cannot confirm a member of A2 → 404', r.status === 404, r);
  r = await api('POST', `/profiles/${B1}/care-team/${m2}/consent`, ownerB);
  check('B naming its own profile with a foreign member id → 404', r.status === 404, r);
  r = await api('GET', `/profiles/${A2}/care-team`, null);
  check('no token → 401', r.status === 401, r);

  // ── 2.6 owner removes with no permission ──────────────────────────────────

  console.log('\n2.6 Account A removes P2 with no care_team:manage → removed, owner_removed');
  r = await api('DELETE', `/profiles/${A2}/care-team/${m2}`, ownerA);
  check(
    'owner removes P2 → 200 removed / owner_removed',
    r.status === 200 &&
      r.body?.data?.status === 'removed' &&
      r.body?.data?.removed_reason === 'owner_removed' &&
      r.body?.data?.removed_by === ownerA.userId,
    r,
  );
  check(
    'audit row removed with the reason',
    (await auditActions(A2)).some((a) => a.action === 'removed' && a.membership_id === m2),
  );
  r = await api('GET', `/profiles/${A2}/care-team`, p2);
  check('P2 reads nothing now → 404', r.status === 404, r);
  r = await api('DELETE', `/profiles/${A2}/care-team/${m2}`, ownerA);
  check('removing a removed member → 404', r.status === 404, r);

  // re-add after removal: a removed seat must not block it
  r = await api('POST', `/profiles/${A2}/care-team`, p1, {
    providerId: p2.providerId,
    role: 'doctor',
  });
  check('P2 can be proposed again after removal → 201', r.status === 201, r);
  m2 = r.body?.data?.id;
  r = await api('POST', `/profiles/${A2}/care-team/${m2}/consent`, ownerA);
  check('and confirmed again → 200', r.status === 200, r);

  // ── 2.7 transfer lead ──────────────────────────────────────────────────────

  console.log('\n2.7 P1 transfers lead to P2 → exactly one lead, atomic, audit lead_transferred');
  r = await api('POST', `/profiles/${A2}/care-team`, p1, {
    providerId: p3.providerId,
    role: 'coach',
  });
  m3 = r.body?.data?.id;
  r = await api('PATCH', `/profiles/${A2}/care-team/${m3}`, p1, { transfer_lead: true });
  check('transfer to a member who has not been confirmed → 409', r.status === 409, r);
  r = await api('PATCH', `/profiles/${A2}/care-team/${m1}`, p1, { transfer_lead: true });
  check('transfer to the current lead → 409', r.status === 409, r);
  r = await api('PATCH', `/profiles/${A2}/care-team/${m2}`, p1, { role: 'lead' });
  check('role: lead through a role change → 422', r.status === 422, r);
  r = await api('PATCH', `/profiles/${A2}/care-team/${m1}`, p1, { role: 'doctor' });
  check('the lead’s own role cannot be changed → 409', r.status === 409, r);
  r = await api('PATCH', `/profiles/${A2}/care-team/${m2}`, p1, {});
  check('empty patch → 400', r.status === 400, r);
  r = await api('PATCH', `/profiles/${A2}/care-team/${m2}`, p1, {
    role: 'physiotherapist',
    transfer_lead: true,
  });
  check('role and transfer together → 400', r.status === 400, r);
  r = await api('PATCH', `/profiles/${A2}/care-team/${m2}`, p1, { role: 'physiotherapist' });
  check(
    'P1 changes P2’s role → 200',
    r.status === 200 && r.body?.data?.role === 'physiotherapist',
    r,
  );
  check(
    'audit row role_changed',
    (await auditActions(A2)).some((a) => a.action === 'role_changed' && a.membership_id === m2),
  );

  r = await api('PATCH', `/profiles/${A2}/care-team/${m2}`, p1, { transfer_lead: true });
  check(
    'transfer → 200, P2 is lead',
    r.status === 200 && r.body?.data?.is_lead === true && r.body?.data?.role === 'lead',
    r,
  );
  const leads = await sql`
    SELECT id, role FROM care_team_member
     WHERE profile_id = ${A2}::uuid AND is_lead AND status = 'active'`;
  check('exactly one active lead, and it is P2', leads.length === 1 && leads[0].id === m2, leads);
  const [former] =
    await sql`SELECT role, is_lead, status FROM care_team_member WHERE id = ${m1}::uuid`;
  check(
    'P1 is demoted to doctor and still active',
    former.role === 'doctor' && former.is_lead === false && former.status === 'active',
    former,
  );
  check(
    'audit row lead_transferred on the new lead',
    (await auditActions(A2)).some((a) => a.action === 'lead_transferred' && a.membership_id === m2),
  );
  r = await api('PATCH', `/profiles/${A2}/care-team/${m3}`, p1, { transfer_lead: true });
  check('P1, no longer lead, can no longer transfer → 403', r.status === 403, r);
  r = await api('POST', `/profiles/${A2}/care-team`, p1, {
    providerId: p4.providerId,
    role: 'coach',
  });
  check('nor add → 403', r.status === 403, r);

  // two transfers racing from the same lead: one wins, the other must be refused
  r = await api('POST', `/profiles/${A2}/care-team/${m3}/consent`, ownerA);
  check('fixture: P3 confirmed', r.status === 200, r);
  const [race1, race2] = await Promise.all([
    api('PATCH', `/profiles/${A2}/care-team/${m1}`, p2, { transfer_lead: true }),
    api('PATCH', `/profiles/${A2}/care-team/${m3}`, p2, { transfer_lead: true }),
  ]);
  const raced = [race1.status, race2.status].sort();
  check(
    'racing transfers from one lead: exactly one succeeds, the other is refused',
    raced[0] === 200 && raced[1] === 403,
    [race1, race2],
  );
  const leadsAfterRace = await sql`
    SELECT id FROM care_team_member WHERE profile_id = ${A2}::uuid AND is_lead AND status = 'active'`;
  check(
    'still exactly one active lead after the race',
    leadsAfterRace.length === 1,
    leadsAfterRace,
  );
  // put P2 back in charge so the next section has a known lead
  const currentLead = leadsAfterRace[0].id as string;
  if (currentLead !== m2) {
    const holder = currentLead === m1 ? p1 : p3;
    r = await api('PATCH', `/profiles/${A2}/care-team/${m2}`, holder, { transfer_lead: true });
    check('fixture: lead returned to P2', r.status === 200, r);
  }

  // ── 2.8 removing the lead ──────────────────────────────────────────────────

  console.log('\n2.8 Removing the lead without transfer is refused while others are active');
  for (const [label, who] of [
    ['lead', p2],
    ['owner', ownerA],
    ['admin', admin],
  ] as [string, { token: string }][]) {
    r = await api('DELETE', `/profiles/${A2}/care-team/${m2}`, who);
    check(
      `${label} removing the lead → 409 LEAD_HAS_TEAM`,
      r.status === 409 && r.body?.error?.code === 'LEAD_HAS_TEAM',
      r,
    );
  }
  r = await api('DELETE', `/profiles/${A2}/care-team/${m3}`, admin);
  check(
    'admin removes P3 → admin_removed',
    r.status === 200 && r.body?.data?.removed_reason === 'admin_removed',
    r,
  );
  r = await api('DELETE', `/profiles/${A2}/care-team/${m1}`, p2);
  check(
    'lead removes P1 → lead_removed',
    r.status === 200 && r.body?.data?.removed_reason === 'lead_removed',
    r,
  );
  r = await api('DELETE', `/profiles/${A2}/care-team/${m1}`, p2);
  check('already removed → 404', r.status === 404, r);

  // ── 3.x access resolver ────────────────────────────────────────────────────

  console.log('\n3.1 Active membership, no booking → hasAccess, basis membership');
  acc = await access(p2.auth, A2);
  check(
    'P2 → membership, role lead',
    acc.status === 200 &&
      acc.body?.data?.hasAccess === true &&
      acc.body?.data?.basis === 'membership' &&
      acc.body?.data?.role === 'lead',
    acc,
  );
  acc = await access(p1.auth, A2);
  check('removed P1 → no access', acc.body?.data?.hasAccess === false, acc);

  console.log('\n3.2 No membership, active booking → hasAccess, basis booking');
  const booking = await fetch(`${BOOKING}/bookings`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ownerA.token}`,
      'X-Active-Profile-Id': A2,
    },
    body: JSON.stringify({
      providerId: p4.auth,
      sessionType: 'consultation',
      startTime: new Date(Date.now() + 86_400_000).toISOString(),
      endTime: new Date(Date.now() + 90_000_000).toISOString(),
      timezone: 'Asia/Kolkata',
    }),
  });
  const bookingBody: any = await booking.json();
  if (bookingBody?.data?.id) bookingIds.push(bookingBody.data.id);
  check('fixture: the family books P4 for A2', booking.status === 201, bookingBody);
  acc = await access(p4.auth, A2);
  check(
    'P4 → booking, no role',
    acc.status === 200 &&
      acc.body?.data?.hasAccess === true &&
      acc.body?.data?.basis === 'booking' &&
      acc.body?.data?.role === null,
    acc,
  );
  acc = await access(p4.auth, A1);
  check('the booking does not reach A1', acc.body?.data?.hasAccess === false, acc);

  console.log('\n3.3 Neither → no access');
  const unsigned = await fetch(
    `${BASE}/internal/profiles/${A2}/provider-access?providerId=${p2.auth}`,
  );
  check('the internal route without an HMAC signature → 401', unsigned.status === 401);
  const badQuery = await (async () => {
    const path = `/internal/profiles/${A2}/provider-access?providerId=nope`;
    return fetch(`${BASE}${path}`, {
      headers: signRequest('ai-content-service', HMAC_SECRET as string, 'GET', path, ''),
    });
  })();
  check('a malformed providerId → 400', badQuery.status === 400);
  acc = await access(p3.auth, A2);
  check(
    'P3 → hasAccess false, basis null',
    acc.status === 200 && acc.body?.data?.hasAccess === false && acc.body?.data?.basis === null,
    acc,
  );
  acc = await access(uid(), A2);
  check(
    'a provider unknown to this service → no access, not an error',
    acc.body?.data?.hasAccess === false,
    acc,
  );

  console.log('\n3.5 ai-content serves a team member with no booking, refuses neither-basis');
  const aiUp = await fetch(`${AI}/health`).then(
    (x) => x.ok,
    () => false,
  );
  if (!aiUp) {
    skip('3.5', `ai-content-service is not reachable at ${AI}`);
  } else {
    const ai = async (who: Person) =>
      fetch(`${AI}/profiles/${A2}/reports`, {
        headers: { Authorization: `Bearer ${who.token}` },
      });
    const asP2 = await ai(p2);
    check('P2 (membership only) → 200', asP2.status === 200, await asP2.text());
    const asP3 = await ai(p3);
    check('P3 (neither) → 404', asP3.status === 404, await asP3.text());
    const asP4 = await ai(p4);
    check(
      'P4 (booking only) → 200, booking basis unchanged',
      asP4.status === 200,
      await asP4.text(),
    );
  }

  console.log('\n3.6 booking-service unreachable: membership holds, neither → refusal not 500');
  const deadBooking = createServiceClient(
    'user-provider-service',
    'http://127.0.0.1:1',
    HMAC_SECRET as string,
  );
  const offline = new CareTeamService(deadBooking);
  const withMembership = await offline.resolveProviderAccess({ authId: p2.auth }, A2);
  check(
    'membership + booking down → still hasAccess',
    withMembership.hasAccess && withMembership.basis === 'membership',
    withMembership,
  );
  const withNeither = await offline.resolveProviderAccess({ authId: p3.auth }, A2);
  check(
    'neither + booking down → refusal, no throw',
    withNeither.hasAccess === false && withNeither.basis === null,
    withNeither,
  );
  const bookingOnly = await offline.resolveProviderAccess({ authId: p4.auth }, A2);
  check(
    'booking-only provider + booking down → refusal (unanswerable is not an allowance)',
    bookingOnly.hasAccess === false,
    bookingOnly,
  );
  const byUserId = await offline.resolveProviderAccess({ userId: p2.userId }, A2);
  check('resolver accepts a users.id too', byUserId.hasAccess === true, byUserId);

  // ── 5.2 / 4.9 ──────────────────────────────────────────────────────────────

  console.log('\n5.2 A provider with no memberships gets an empty list, not an error');
  r = await api('GET', '/care-team/my-patients', p3);
  check(
    'P3 → 200, []',
    r.status === 200 && Array.isArray(r.body?.data) && r.body.data.length === 0,
    r,
  );
  const noRow = { auth: uid(), token: '' };
  noRow.token = token(noRow.auth, 'provider', PROVIDER_PERMS);
  r = await api('GET', '/care-team/my-patients', noRow);
  check(
    'a token whose account has no users row → 200, []',
    r.status === 200 && r.body?.data?.length === 0,
    r,
  );
  r = await api('GET', '/care-team/my-patients', p5);
  check('P5 (no memberships yet) → []', r.status === 200 && r.body?.data?.length === 0, r);
  r = await api('GET', '/care-team/my-patients', null);
  check('no token → 401', r.status === 401, r);
  r = await api('GET', '/care-team/my-patients', {
    token: token(p2.auth, 'provider', ['profiles:read']),
  });
  check('without care_team:read → 403', r.status === 403, r);

  console.log('\n4.9 Every read writes a PHI audit row, refusals included');
  const refused = await sql`
    SELECT 1 FROM phi_access_log
     WHERE actor_id = ${strangerManager.auth} AND profile_id = ${A2}::uuid
       AND path LIKE '%/care-team%' AND success = false`;
  check(
    'a stranger’s refused reads of A2 are logged with the profile id',
    refused.length >= 1,
    refused.length,
  );
  const granted = await sql`
    SELECT 1 FROM phi_access_log
     WHERE actor_id = ${p2.auth} AND profile_id = ${A2}::uuid
       AND path LIKE '%/care-team%' AND success = true`;
  check('P2’s successful reads of A2 are logged', granted.length >= 1, granted.length);
  // The audit sink runs after the response is sent, so the row may land a moment later.
  let mine: unknown[] = [];
  for (let i = 0; i < 20 && mine.length === 0; i++) {
    mine = await sql`
      SELECT 1 FROM phi_access_log WHERE actor_id = ${p2.auth} AND path = '/care-team/my-patients'`;
    if (mine.length === 0) await new Promise((res) => setTimeout(res, 100));
  }
  check('my-patients reads are logged', mine.length >= 1, mine.length);

  // ── 2.9 / 3.4 deactivation through the real route ──────────────────────────

  console.log('\n3.4 / 2.9 Membership active but profile inactive → no access');
  // P2 is lead of A2 and P5 joins as a second member so the sweep has two rows.
  r = await api('POST', `/profiles/${A2}/care-team`, p2, {
    providerId: p5.providerId,
    role: 'coach',
  });
  check('fixture: P2 proposes P5', r.status === 201, r);
  const m5 = r.body?.data?.id;
  r = await api('POST', `/profiles/${A2}/care-team/${m5}/consent`, ownerA);
  check('fixture: owner confirms P5', r.status === 200, r);
  r = await api('GET', '/care-team/my-patients', p5);
  check('P5 now sees A2', r.body?.data?.length === 1, r);

  // Flip the status behind the service's back: the membership rows stay
  // `active`, which is exactly the stale row the resolver must not trust.
  await sql`UPDATE profiles SET status = 'inactive' WHERE id = ${A2}::uuid`;
  const stale = await new CareTeamService(deadBooking).resolveProviderAccess(
    { authId: p2.auth },
    A2,
  );
  check(
    'resolver: live membership row, inactive profile → no access',
    stale.hasAccess === false,
    stale,
  );
  acc = await access(p2.auth, A2);
  check('internal route → 404 for an inactive profile', acc.status === 404, acc);
  r = await api('GET', `/profiles/${A2}/care-team`, admin);
  check('even an admin cannot read an inactive profile’s team → 404', r.status === 404, r);
  await sql`UPDATE profiles SET status = 'active' WHERE id = ${A2}::uuid`;

  r = await api('DELETE', `/profiles/${A2}`, ownerA);
  check('owner deactivates A2 through the API', r.status === 200, r);
  const live = await sql`
    SELECT 1 FROM care_team_member WHERE profile_id = ${A2}::uuid AND status <> 'removed'`;
  check('no live membership survives', live.length === 0, live.length);
  r = await api('GET', '/care-team/my-patients', p5);
  check('P5’s my-patients no longer lists A2', r.status === 200 && r.body?.data?.length === 0, r);
  r = await api('GET', '/care-team/my-patients', p2);
  check('P2’s my-patients no longer lists A2', r.status === 200 && r.body?.data?.length === 0, r);
  acc = await access(p2.auth, A2);
  check('internal route → 404 after deactivation', acc.status === 404, acc);
} finally {
  // ── Cleanup ────────────────────────────────────────────────────────────────
  const userIds = all.map((u) => u.userId);
  const authIds = all.map((u) => u.auth);
  await sql`DELETE FROM care_team_audit WHERE profile_id = ANY(${profileIds}::uuid[])`;
  await sql`DELETE FROM care_team_member WHERE profile_id = ANY(${profileIds}::uuid[])`;
  await sql`DELETE FROM caregiver_consent WHERE profile_id = ANY(${profileIds}::uuid[])`;
  await sql`DELETE FROM rro_state WHERE profile_id = ANY(${profileIds}::uuid[])`;
  await sql`DELETE FROM profiles WHERE id = ANY(${profileIds}::uuid[])`;
  await sql`DELETE FROM providers WHERE user_id = ANY(${userIds}::uuid[])`;
  await sql`DELETE FROM users WHERE id = ANY(${userIds}::uuid[])`;
  await sql`DELETE FROM phi_access_log WHERE actor_id = ANY(${authIds})`.catch(() => {});
  await sql.end();
  // booking rows live in the booking database; the run's bookings are keyed to
  // profiles and providers that no longer exist and are inert.
  if (bookingIds.length > 0)
    console.log(`  (left ${bookingIds.length} booking row(s) in booking-service)`);
}

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed, ${skipped} skipped ===\n`);
process.exit(failed === 0 ? 0 : 1);
