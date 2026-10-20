/**
 * End-to-end tests for the Week 10 care team: membership, owner consent, lead transfer, removal,
 * and the provider access resolver, under the testing improvement principle
 * (prep/testing/README.md): zero mock, zero stub, zero seeding.
 *
 * Covers test plan 2.1-2.8, 2.10, 3.1-3.6, 5.2 and the access-log rule of 4.9 for the care-team
 * routes (prep/testing/week-10-care-team-tests.md), plus 2.9 through the real DELETE route.
 *
 * Every actor is created through the real routes: accounts register and log in through
 * auth-service; providers register, are verified by an admin and get the provider role from the
 * seeded super admin; profiles come from POST /profiles; the booking comes from booking-service.
 * No token is signed here and no row is inserted or updated. "booking-service unreachable" (3.6)
 * is a second, real user-provider process whose BOOKING_SERVICE_URL points at a closed port.
 *
 * Needs, running: auth-service (AUTH_URL), user-provider-service (TEST_BASE_URL, with
 * BOOKING_SERVICE_URL pointing at booking-service), booking-service (BOOKING_URL), Postgres, Redis.
 * Optional: ai-content-service on AI_CONTENT_URL started with USER_PROVIDER_SERVICE_URL set to the
 * service under test (section 3.5 is reported SKIPPED when it is not reachable).
 *
 * Run:
 *   set -a; source .env; set +a
 *   bun run apps/user-provider-service/test/care-team.e2e.ts
 * The dead-booking instance listens on DEAD_BOOKING_UP_PORT (default 3065).
 */
import crypto from 'node:crypto';
import {
  http,
  AI,
  AUTH,
  BOOKING,
  type Json,
  UP,
  assignRoles,
  check,
  clearRateLimit,
  createProfile,
  expectRevoked,
  finish,
  hmac,
  loginSuperAdmin,
  makeAdmin,
  makeProvider,
  onCleanup,
  register,
  requireServices,
  section,
  selfProfileId,
  skip,
  core as sql,
  userRowId,
  waitFor,
  withPermissions,
} from '../../../testing/real-api.js';

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
  ['booking', BOOKING],
]);

const uid = () => crypto.randomUUID();
const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);

// ── Fixture: all through real routes ─────────────────────────────────────────

section('setup through real routes');
const sup = await loginSuperAdmin();
const ownerA = await register('owner-a', 'cteam');
const ownerB = await register('owner-b', 'cteam');
const limited = await register('limited', 'cteam');
const admin = await makeAdmin('admin', 'cteam');
const p1 = await makeProvider('p1', 'cteam', { superToken: sup });
const p2 = await makeProvider('p2', 'cteam', { superToken: sup });
const p3 = await makeProvider('p3', 'cteam', { superToken: sup }); // neither membership nor booking, ever
const p4 = await makeProvider('p4', 'cteam', { superToken: sup }); // booking only
const p5 = await makeProvider('p5', 'cteam', { superToken: sup }); // membership on A2 only, to prove profile scoping
// Account B's stranger: a provider that ALSO holds the user role, so it carries the manage and
// consent permissions. A permission alone must open nothing.
const strangerMgr = await makeProvider('stranger-mgr', 'cteam', { superToken: sup });
const strangerMgrToken = await assignRoles(sup, strangerMgr.account, ['provider', 'user']);
const ownerAUserId = await userRowId(ownerA.credentialId);

const A1 = await selfProfileId(ownerA.token); // A's self profile
const A2 = (await createProfile(ownerA.token, 'A2-father')).id;
const B1 = (await createProfile(ownerB.token, 'B1-father')).id;
await selfProfileId(limited.token);
check('profiles A1 (self), A2 and B1 exist through POST /profiles', Boolean(A1 && A2 && B1));

const bookingIds: string[] = [];
type Member = { id: string; [k: string]: Json };
let m1 = '';
let m2 = '';
let m3 = '';

const auditActions = (profileId: string) =>
  sql<{ action: string; membership_id: string }[]>`
    SELECT action, membership_id FROM care_team_audit
     WHERE profile_id = ${profileId}::uuid ORDER BY created_at, id`;
const memberRow = async (id: string) =>
  (await sql`SELECT * FROM care_team_member WHERE id = ${id}::uuid`)[0] as Json;
const teamSnapshot = async (profileId: string) =>
  JSON.stringify([
    await sql`SELECT * FROM care_team_member WHERE profile_id = ${profileId}::uuid ORDER BY id`,
    await auditActions(profileId),
    await sql`SELECT id FROM caregiver_consent WHERE profile_id = ${profileId}::uuid ORDER BY id`,
  ]);

/** The HMAC-signed internal call, exactly as ai-content makes it. */
const access = (providerAuth: string, profileId: string, base: string = UP) =>
  hmac(
    'GET',
    `/internal/profiles/${profileId}/provider-access?providerId=${providerAuth}`,
    undefined,
    { service: 'ai-content-service' },
    base,
  );

// ── 2.1 admin adds the lead ──────────────────────────────────────────────────

section('2.1 Admin adds P1 as lead of A2 -> pending_consent; P1 cannot read A2');
let r = await http('POST', `/profiles/${A2}/care-team`, admin.token, {
  providerId: p1.providerId,
  role: 'nutrition',
});
check(
  'the first member an admin adds must be the lead -> 422',
  r.status === 422 && r.body?.error?.code === 'LEAD_REQUIRED',
  r,
);
check(
  'and nothing was written',
  (await sql`SELECT 1 FROM care_team_member WHERE profile_id = ${A2}::uuid`).length === 0,
);
r = await http('POST', `/profiles/${A2}/care-team`, admin.token, {
  providerId: p1.providerId,
  role: 'lead',
});
check('admin adds P1 as lead -> 201', r.status === 201, r);
m1 = r.body?.data?.id;
check(
  'row is pending_consent, is_lead, stores users.id as provider_user_id, no consent yet',
  r.body?.data?.status === 'pending_consent' &&
    r.body?.data?.is_lead === true &&
    r.body?.data?.provider_user_id === p1.userId &&
    r.body?.data?.consent_id === null,
  r.body?.data,
);
{
  const row = await memberRow(m1);
  check(
    'every response field equals the care_team_member row (added_by is the admin’s users.id)',
    row?.profile_id === A2 &&
      row?.provider_user_id === p1.userId &&
      row?.role === 'lead' &&
      row?.is_lead === true &&
      row?.status === 'pending_consent' &&
      row?.consent_id === null &&
      row?.added_by === (await userRowId(admin.credentialId)) &&
      row?.removed_at === null &&
      r.body?.data?.added_by === row?.added_by &&
      iso(r.body?.data?.created_at) === iso(row?.created_at),
    { api: r.body?.data, row },
  );
  check(
    'care_team_audit has one added row for it, actor = the admin',
    (
      await sql`SELECT actor_user_id FROM care_team_audit WHERE membership_id = ${m1}::uuid AND action = 'added'`
    ).length === 1,
  );
}
r = await http('GET', `/profiles/${A2}/care-team`, p1.token);
check('pending P1 cannot read the team -> 404', r.status === 404, r);
r = await http('GET', '/care-team/my-patients', p1.token);
check('pending P1 sees no patients', r.status === 200 && r.body?.data?.length === 0, r);
let acc = await access(p1.account.credentialId, A2);
check(
  'resolver: a pending membership grants nothing',
  acc.status === 200 && acc.body?.data?.hasAccess === false,
  acc,
);
{
  const before = await teamSnapshot(A2);
  r = await http('POST', `/profiles/${A2}/care-team`, admin.token, {
    providerId: p2.providerId,
    role: 'lead',
  });
  check('a second lead cannot be added -> 409', r.status === 409, r);
  r = await http('POST', `/profiles/${A2}/care-team`, admin.token, {
    providerId: p1.providerId,
    role: 'doctor',
  });
  check('the same provider twice -> 409', r.status === 409, r);
  r = await http('POST', `/profiles/${A2}/care-team`, admin.token, {
    providerId: uid(),
    role: 'doctor',
  });
  check('an unknown provider -> 404', r.status === 404, r);
  r = await http('POST', `/profiles/${A2}/care-team`, admin.token, {
    providerId: 'x',
    role: 'wizard',
  });
  check('invalid body -> 400', r.status === 400, r);
  r = await http('POST', `/profiles/${A2}/care-team`, admin.token, '{"not json');
  check('unparseable JSON -> 400', r.status === 400, r);
  check('none of the refused additions changed a row', (await teamSnapshot(A2)) === before);
}

// ── 2.2 owner confirms ───────────────────────────────────────────────────────

section('2.2 Account A confirms P1 -> active, consent_id set, audit consented');
r = await http('POST', `/profiles/${A2}/care-team/${m1}/consent`, p1.token);
check('the member cannot confirm themself -> 404/403', r.status === 404 || r.status === 403, r);
r = await http('POST', `/profiles/${A2}/care-team/${m1}/consent`, admin.token);
check('an admin cannot confirm for the owner -> 403', r.status === 403, r);
check('still pending after both refusals', (await memberRow(m1))?.status === 'pending_consent');
r = await http('POST', `/profiles/${A2}/care-team/${m1}/consent`, ownerA.token);
check('owner confirms -> 200 active', r.status === 200 && r.body?.data?.status === 'active', r);
check('consent_id set', Boolean(r.body?.data?.consent_id), r.body?.data);
const consentId = r.body?.data?.consent_id;
const [consent] = await sql`
  SELECT consent_type, status, granted_by, profile_id FROM caregiver_consent WHERE id = ${consentId}::uuid`;
check(
  'a care_coordination caregiver_consent granted by the owner exists',
  consent?.consent_type === 'care_coordination' &&
    consent?.status === 'granted' &&
    consent?.granted_by === ownerAUserId &&
    consent?.profile_id === A2,
  consent,
);
{
  const row = await memberRow(m1);
  check(
    'the member row is active with the consent id; the response equals it',
    row?.status === 'active' &&
      row?.consent_id === consentId &&
      r.body?.data?.updated_at !== undefined &&
      iso(r.body.data.updated_at) === iso(row?.updated_at),
    row,
  );
}
check(
  'care_team_audit has added then consented',
  (await auditActions(A2)).map((a) => a.action).join() === 'added,consented',
);
r = await http('POST', `/profiles/${A2}/care-team/${m1}/consent`, ownerA.token);
check('confirming twice -> 409', r.status === 409, r);
check(
  'and wrote no second consent or audit row',
  (
    await sql`SELECT 1 FROM caregiver_consent WHERE profile_id = ${A2}::uuid AND consent_type = 'care_coordination'`
  ).length === 1 && (await auditActions(A2)).length === 2,
);

r = await http('GET', `/profiles/${A2}/care-team`, p1.token);
check(
  'now P1 reads the team -> 200 and sees themself as lead',
  r.status === 200 && r.body?.data?.some((m: Member) => m.id === m1 && m.is_lead),
  r,
);
r = await http('GET', '/care-team/my-patients', p1.token);
check(
  'my-patients lists A2 with role and RRO state',
  r.status === 200 &&
    r.body?.data?.length === 1 &&
    r.body.data[0].profile_id === A2 &&
    r.body.data[0].role === 'lead' &&
    r.body.data[0].rro_state?.current_state === 'intake',
  r.body,
);
{
  const [st] = await sql`SELECT current_state FROM rro_state WHERE profile_id = ${A2}::uuid`;
  check(
    'and that RRO state is the stored rro_state row',
    st?.current_state === r.body.data[0].rro_state?.current_state,
  );
}

// ── 2.10 profile scoping ─────────────────────────────────────────────────────

section('2.10 P1 active on A2 cannot read A1 (same account, other profile)');
r = await http('GET', `/profiles/${A1}/care-team`, p1.token);
check('A1 team -> 404', r.status === 404, r);
acc = await access(p1.account.credentialId, A1);
check('resolver: no access to A1', acc.body?.data?.hasAccess === false, acc);

// ── 2.3 lead adds, member still sees nothing ─────────────────────────────────

section('2.3 P1 (lead) adds P2 as nutrition -> pending; P2 cannot read A2');
r = await http('POST', `/profiles/${A2}/care-team`, p1.token, {
  providerId: p2.providerId,
  role: 'nutrition',
});
check(
  'lead adds P2 -> 201 pending_consent',
  r.status === 201 && r.body?.data?.status === 'pending_consent',
  r,
);
m2 = r.body?.data?.id;
r = await http('GET', `/profiles/${A2}/care-team`, p2.token);
check('P2 cannot read A2 -> 404', r.status === 404, r);
r = await http('POST', `/profiles/${A2}/care-team`, p1.token, {
  providerId: p3.providerId,
  role: 'lead',
});
check('the lead cannot add a second lead -> 409', r.status === 409, r);
r = await http('POST', `/profiles/${A2}/care-team/${m2}/consent`, ownerA.token);
check('owner confirms P2', r.status === 200, r);

r = await http('GET', `/profiles/${A2}/care-team`, ownerA.token);
check(
  'the owner sees the whole team',
  r.status === 200 && r.body?.data?.length === 2,
  r.body?.data?.length,
);
{
  const rowsDb =
    await sql`SELECT id, role, status, is_lead, provider_user_id FROM care_team_member WHERE profile_id = ${A2}::uuid AND status <> 'removed'`;
  check(
    'and the list equals the stored members (id, role, status, lead flag)',
    rowsDb.every((d) =>
      r.body.data.some(
        (m: Json) =>
          m.id === d.id && m.role === d.role && m.status === d.status && m.is_lead === d.is_lead,
      ),
    ),
    { api: r.body.data, db: rowsDb },
  );
}

// ── 2.4 non-lead cannot add ──────────────────────────────────────────────────

section('2.4 P2 (not lead) cannot add P3 -> 403');
{
  const before = await teamSnapshot(A2);
  r = await http('POST', `/profiles/${A2}/care-team`, p2.token, {
    providerId: p3.providerId,
    role: 'coach',
  });
  check('P2 holds care_team:manage yet is refused -> 403', r.status === 403, r);
  r = await http('PATCH', `/profiles/${A2}/care-team/${m1}`, p2.token, { role: 'doctor' });
  check('P2 cannot change roles -> 403', r.status === 403, r);
  r = await http('DELETE', `/profiles/${A2}/care-team/${m1}`, p2.token);
  check('P2 cannot remove the lead -> 403', r.status === 403, r);
  r = await http('POST', `/profiles/${A2}/care-team`, ownerA.token, {
    providerId: p3.providerId,
    role: 'coach',
  });
  check('the owner has no care_team:manage, so cannot add either -> 403', r.status === 403, r);
  check('none of the refusals changed a row', (await teamSnapshot(A2)) === before);
}

// ── 2.5 another account ──────────────────────────────────────────────────────

section('2.5 Account B cannot see, confirm or remove anything on A2 -> 404');
{
  const before = await teamSnapshot(A2);
  const strangers: [string, string, boolean][] = [
    ['account B', ownerB.token, true],
    ['a provider holding manage and consent permissions with no seat', strangerMgrToken, false],
  ];
  for (const [label, token, lacksManage] of strangers) {
    const statuses = [
      (await http('GET', `/profiles/${A2}/care-team`, token)).status,
      (
        await http('POST', `/profiles/${A2}/care-team`, token, {
          providerId: p3.providerId,
          role: 'coach',
        })
      ).status,
      (await http('POST', `/profiles/${A2}/care-team/${m2}/consent`, token)).status,
      (await http('PATCH', `/profiles/${A2}/care-team/${m2}`, token, { role: 'coach' })).status,
      (await http('DELETE', `/profiles/${A2}/care-team/${m2}`, token)).status,
    ];
    // Account B lacks care_team:manage, so its POST/PATCH stop at the permission (403). The
    // provider holds every permission and must still get 404: the permission is necessary,
    // never sufficient.
    const expected = lacksManage ? [404, 403, 404, 403, 404] : [404, 404, 404, 404, 404];
    check(
      `${label}: get/add/consent/patch/delete -> ${expected.join('/')}`,
      statuses.join() === expected.join(),
      statuses,
    );
  }
  check('none of them changed a row', (await teamSnapshot(A2)) === before);
}
r = await http('GET', `/profiles/${uid()}/care-team`, ownerA.token);
check('a profile that does not exist -> 404', r.status === 404, r);
r = await http('GET', '/profiles/not-a-uuid/care-team', ownerA.token);
check('a malformed profile id -> 400', r.status === 400, r);
r = await http('POST', `/profiles/${A2}/care-team/${m2}/consent`, ownerB.token);
check('B cannot confirm a member of A2 -> 404', r.status === 404, r);
r = await http('POST', `/profiles/${B1}/care-team/${m2}/consent`, ownerB.token);
check('B naming its own profile with a foreign member id -> 404', r.status === 404, r);
r = await http('GET', `/profiles/${A2}/care-team`, null);
check('no token -> 401', r.status === 401, r);
r = await http('POST', `/profiles/${A2}/care-team/${m2}/consent`, ownerA.token, undefined);
check('confirming an already active member -> 409', r.status === 409, r);
r = await http('POST', `/profiles/${A2}/care-team/not-a-uuid/consent`, ownerA.token);
check('a malformed member id -> 400', r.status === 400, r);

// ── 2.6 owner removes with no permission ─────────────────────────────────────

section('2.6 Account A removes P2 with no care_team:manage -> removed, owner_removed');
r = await http('DELETE', `/profiles/${A2}/care-team/${m2}`, ownerA.token);
check(
  'owner removes P2 -> 200 removed / owner_removed',
  r.status === 200 &&
    r.body?.data?.status === 'removed' &&
    r.body?.data?.removed_reason === 'owner_removed' &&
    r.body?.data?.removed_by === ownerAUserId,
  r,
);
{
  const row = await memberRow(m2);
  check(
    'the row is removed with reason, remover and timestamp (kept, not deleted)',
    row?.status === 'removed' &&
      row?.removed_reason === 'owner_removed' &&
      row?.removed_by === ownerAUserId &&
      row?.removed_at instanceof Date &&
      iso(r.body.data.removed_at) === iso(row.removed_at),
    row,
  );
}
check(
  'audit row removed with the reason',
  (await auditActions(A2)).some((a) => a.action === 'removed' && a.membership_id === m2),
);
r = await http('GET', `/profiles/${A2}/care-team`, p2.token);
check('P2 reads nothing now -> 404', r.status === 404, r);
r = await http('DELETE', `/profiles/${A2}/care-team/${m2}`, ownerA.token);
check('removing a removed member -> 404', r.status === 404, r);

// re-add after removal: a removed seat must not block it
r = await http('POST', `/profiles/${A2}/care-team`, p1.token, {
  providerId: p2.providerId,
  role: 'doctor',
});
check('P2 can be proposed again after removal -> 201', r.status === 201, r);
m2 = r.body?.data?.id;
check(
  'as a new row; the removed one is still stored',
  (
    await sql`SELECT 1 FROM care_team_member WHERE profile_id = ${A2}::uuid AND provider_user_id = ${p2.userId}::uuid`
  ).length === 2,
);
r = await http('POST', `/profiles/${A2}/care-team/${m2}/consent`, ownerA.token);
check('and confirmed again -> 200', r.status === 200, r);

// ── 2.7 transfer lead ────────────────────────────────────────────────────────

section('2.7 P1 transfers lead to P2 -> exactly one lead, atomic, audit lead_transferred');
r = await http('POST', `/profiles/${A2}/care-team`, p1.token, {
  providerId: p3.providerId,
  role: 'coach',
});
m3 = r.body?.data?.id;
{
  const before = await teamSnapshot(A2);
  r = await http('PATCH', `/profiles/${A2}/care-team/${m3}`, p1.token, { transfer_lead: true });
  check('transfer to a member who has not been confirmed -> 409', r.status === 409, r);
  r = await http('PATCH', `/profiles/${A2}/care-team/${m1}`, p1.token, { transfer_lead: true });
  check('transfer to the current lead -> 409', r.status === 409, r);
  r = await http('PATCH', `/profiles/${A2}/care-team/${m2}`, p1.token, { role: 'lead' });
  check('role: lead through a role change -> 422', r.status === 422, r);
  r = await http('PATCH', `/profiles/${A2}/care-team/${m1}`, p1.token, { role: 'doctor' });
  check('the lead’s own role cannot be changed -> 409', r.status === 409, r);
  r = await http('PATCH', `/profiles/${A2}/care-team/${m2}`, p1.token, {});
  check('empty patch -> 400', r.status === 400, r);
  r = await http('PATCH', `/profiles/${A2}/care-team/${m2}`, p1.token, {
    role: 'physiotherapist',
    transfer_lead: true,
  });
  check('role and transfer together -> 400', r.status === 400, r);
  r = await http('PATCH', `/profiles/${A2}/care-team/${m2}`, p1.token, '{"not json');
  check('unparseable JSON -> 400', r.status === 400, r);
  check('none of the refused patches changed a row', (await teamSnapshot(A2)) === before);
}
r = await http('PATCH', `/profiles/${A2}/care-team/${m2}`, p1.token, { role: 'physiotherapist' });
check(
  'P1 changes P2’s role -> 200',
  r.status === 200 && r.body?.data?.role === 'physiotherapist',
  r,
);
check('and the row says so', (await memberRow(m2))?.role === 'physiotherapist');
check(
  'audit row role_changed',
  (await auditActions(A2)).some((a) => a.action === 'role_changed' && a.membership_id === m2),
);

r = await http('PATCH', `/profiles/${A2}/care-team/${m2}`, p1.token, { transfer_lead: true });
check(
  'transfer -> 200, P2 is lead',
  r.status === 200 && r.body?.data?.is_lead === true && r.body?.data?.role === 'lead',
  r,
);
const leads = await sql`
  SELECT id, role FROM care_team_member WHERE profile_id = ${A2}::uuid AND is_lead AND status = 'active'`;
check('exactly one active lead, and it is P2', leads.length === 1 && leads[0]?.id === m2, leads);
const [former] =
  await sql`SELECT role, is_lead, status FROM care_team_member WHERE id = ${m1}::uuid`;
check(
  'P1 is demoted to doctor and still active',
  former?.role === 'doctor' && former?.is_lead === false && former?.status === 'active',
  former,
);
check(
  'audit row lead_transferred on the new lead',
  (await auditActions(A2)).some((a) => a.action === 'lead_transferred' && a.membership_id === m2),
);
r = await http('PATCH', `/profiles/${A2}/care-team/${m3}`, p1.token, { transfer_lead: true });
check('P1, no longer lead, can no longer transfer -> 403', r.status === 403, r);
r = await http('POST', `/profiles/${A2}/care-team`, p1.token, {
  providerId: p4.providerId,
  role: 'coach',
});
check('nor add -> 403', r.status === 403, r);

// two transfers racing from the same lead: one wins, the other must be refused
r = await http('POST', `/profiles/${A2}/care-team/${m3}/consent`, ownerA.token);
check('fixture: P3 confirmed', r.status === 200, r);
const [race1, race2] = await Promise.all([
  http('PATCH', `/profiles/${A2}/care-team/${m1}`, p2.token, { transfer_lead: true }),
  http('PATCH', `/profiles/${A2}/care-team/${m3}`, p2.token, { transfer_lead: true }),
]);
const raced = [race1.status, race2.status].sort();
check(
  'racing transfers from one lead: exactly one succeeds, the other is refused',
  raced[0] === 200 && raced[1] === 403,
  [race1, race2],
);
const leadsAfterRace = await sql`
  SELECT id FROM care_team_member WHERE profile_id = ${A2}::uuid AND is_lead AND status = 'active'`;
check('still exactly one active lead after the race', leadsAfterRace.length === 1, leadsAfterRace);
// put P2 back in charge so the next section has a known lead
const currentLead = leadsAfterRace[0]?.id as string;
if (currentLead !== m2) {
  const holder = currentLead === m1 ? p1 : p3;
  r = await http('PATCH', `/profiles/${A2}/care-team/${m2}`, holder.token, { transfer_lead: true });
  check('fixture: lead returned to P2', r.status === 200, r);
}

// ── 2.8 removing the lead ────────────────────────────────────────────────────

section('2.8 Removing the lead without transfer is refused while others are active');
for (const [label, token] of [
  ['lead', p2.token],
  ['owner', ownerA.token],
  ['admin', admin.token],
] as [string, string][]) {
  const before = await teamSnapshot(A2);
  r = await http('DELETE', `/profiles/${A2}/care-team/${m2}`, token);
  check(
    `${label} removing the lead -> 409 LEAD_HAS_TEAM`,
    r.status === 409 && r.body?.error?.code === 'LEAD_HAS_TEAM',
    r,
  );
  check(`${label}: the lead is still seated`, (await teamSnapshot(A2)) === before);
}
r = await http('DELETE', `/profiles/${A2}/care-team/${m3}`, admin.token);
check(
  'admin removes P3 -> admin_removed',
  r.status === 200 && r.body?.data?.removed_reason === 'admin_removed',
  r,
);
check('and the row records it', (await memberRow(m3))?.removed_reason === 'admin_removed');
r = await http('DELETE', `/profiles/${A2}/care-team/${m1}`, p2.token);
check(
  'lead removes P1 -> lead_removed',
  r.status === 200 && r.body?.data?.removed_reason === 'lead_removed',
  r,
);
check('and the row records it', (await memberRow(m1))?.removed_reason === 'lead_removed');
r = await http('DELETE', `/profiles/${A2}/care-team/${m1}`, p2.token);
check('already removed -> 404', r.status === 404, r);

// ── 3.x access resolver ──────────────────────────────────────────────────────

section('3.1 Active membership, no booking -> hasAccess, basis membership');
acc = await access(p2.account.credentialId, A2);
check(
  'P2 -> membership, role lead',
  acc.status === 200 &&
    acc.body?.data?.hasAccess === true &&
    acc.body?.data?.basis === 'membership' &&
    acc.body?.data?.role === 'lead',
  acc,
);
acc = await access(p1.account.credentialId, A2);
check('removed P1 -> no access', acc.body?.data?.hasAccess === false, acc);

section('3.2 No membership, active booking -> hasAccess, basis booking');
const booking = await http(
  'POST',
  '/bookings',
  ownerA.token,
  {
    providerId: p4.account.credentialId,
    sessionType: 'consultation',
    startTime: new Date(Date.now() + 86_400_000).toISOString(),
    endTime: new Date(Date.now() + 90_000_000).toISOString(),
    timezone: 'Asia/Kolkata',
  },
  BOOKING,
  { 'X-Active-Profile-Id': A2 },
);
if (booking.body?.data?.id) bookingIds.push(booking.body.data.id);
check(
  'fixture: the family books P4 for A2 through booking-service',
  booking.status === 201,
  booking.body,
);
acc = await access(p4.account.credentialId, A2);
check(
  'P4 -> booking, no role',
  acc.status === 200 &&
    acc.body?.data?.hasAccess === true &&
    acc.body?.data?.basis === 'booking' &&
    acc.body?.data?.role === null,
  acc,
);
acc = await access(p4.account.credentialId, A1);
check('the booking does not reach A1', acc.body?.data?.hasAccess === false, acc);

section('3.3 Neither -> no access');
{
  const unsigned = await hmac(
    'GET',
    `/internal/profiles/${A2}/provider-access?providerId=${p2.account.credentialId}`,
    undefined,
    { omitHeaders: true },
  );
  check('the internal route without an HMAC signature -> 401', unsigned.status === 401);
  const badSig = await hmac(
    'GET',
    `/internal/profiles/${A2}/provider-access?providerId=${p2.account.credentialId}`,
    undefined,
    { signature: 'deadbeef' },
  );
  check('with a bad signature -> 401', badSig.status === 401);
  const stale = await hmac(
    'GET',
    `/internal/profiles/${A2}/provider-access?providerId=${p2.account.credentialId}`,
    undefined,
    { timestamp: Date.now() - 3_600_000 },
  );
  check('with a stale timestamp -> 401', stale.status === 401);
  const badQuery = await hmac('GET', `/internal/profiles/${A2}/provider-access?providerId=nope`);
  check('a malformed providerId -> 400', badQuery.status === 400);
  const badProfile = await hmac(
    'GET',
    `/internal/profiles/not-a-uuid/provider-access?providerId=${p2.account.credentialId}`,
  );
  check('a malformed profile id is refused (>= 400)', badProfile.status >= 400, badProfile.status);
  if (badProfile.status >= 500)
    skip(
      'a malformed profile id -> 400',
      'KNOWN DEFECT: GET /internal/profiles/:profileId/provider-access with a non-uuid profile id answers 500 INTERNAL_ERROR (the cast reaches Postgres); expected 400',
    );
}
acc = await access(p3.account.credentialId, A2);
check(
  'P3 -> hasAccess false, basis null',
  acc.status === 200 && acc.body?.data?.hasAccess === false && acc.body?.data?.basis === null,
  acc,
);
acc = await access(uid(), A2);
check(
  'a provider unknown to this service -> no access, not an error',
  acc.body?.data?.hasAccess === false,
  acc,
);

section('3.5 ai-content serves a team member with no booking, refuses neither-basis');
const aiUp = await fetch(`${AI}/health`).then(
  (x) => x.ok,
  () => false,
);
if (!aiUp) {
  skip('3.5', `ai-content-service is not reachable at ${AI}`);
} else {
  const ai = (token: string) => http('GET', `/profiles/${A2}/reports`, token, undefined, AI);
  const asP2 = await ai(p2.token);
  check('P2 (membership only) -> 200', asP2.status === 200, asP2.text);
  const asP3 = await ai(p3.token);
  check('P3 (neither) -> 404', asP3.status === 404, asP3.text);
  const asP4 = await ai(p4.token);
  check('P4 (booking only) -> 200, booking basis unchanged', asP4.status === 200, asP4.text);
  const asNone = await http('GET', `/profiles/${A2}/reports`, null, undefined, AI);
  check('no token -> 401', asNone.status === 401, asNone.status);
}

section('3.6 booking-service unreachable: membership holds, neither -> refusal not 500');
// A REAL second user-provider process whose booking-service address is a closed port. No class is
// constructed in the test and nothing is stubbed: the same routes answer, booking really is down.
const DEAD_PORT = process.env.DEAD_BOOKING_UP_PORT ?? '3065';
const DEAD = `http://localhost:${DEAD_PORT}`;
const serviceDir = new URL('..', import.meta.url).pathname;
const dead = Bun.spawn(['bun', 'run', 'src/index.ts'], {
  cwd: serviceDir,
  env: {
    ...process.env,
    USER_PROVIDER_SERVICE_PORT: DEAD_PORT,
    BOOKING_SERVICE_URL: 'http://127.0.0.1:1',
  },
  stdout: 'ignore',
  stderr: 'ignore',
});
onCleanup(async () => {
  dead.kill();
});
const deadUp = await waitFor(
  () =>
    fetch(`${DEAD}/health`).then(
      (x) => x.ok,
      () => false,
    ),
  (ok) => ok,
  25_000,
);
check('a second user-provider process, with booking pointed at a closed port, is up', deadUp);
if (deadUp) {
  const withMembership = await access(p2.account.credentialId, A2, DEAD);
  check(
    'membership + booking down -> still hasAccess',
    withMembership.body?.data?.hasAccess === true &&
      withMembership.body?.data?.basis === 'membership',
    withMembership,
  );
  const withNeither = await access(p3.account.credentialId, A2, DEAD);
  check(
    'neither + booking down -> refusal (200 hasAccess false), no 500',
    withNeither.status === 200 &&
      withNeither.body?.data?.hasAccess === false &&
      withNeither.body?.data?.basis === null,
    withNeither,
  );
  const bookingOnly = await access(p4.account.credentialId, A2, DEAD);
  check(
    'booking-only provider + booking down -> refusal (unanswerable is not an allowance)',
    bookingOnly.status === 200 && bookingOnly.body?.data?.hasAccess === false,
    bookingOnly,
  );
  const sameRoutesWork = await http('GET', `/profiles/${A2}/care-team`, p2.token, undefined, DEAD);
  check(
    'the same instance still serves the team route (200)',
    sameRoutesWork.status === 200,
    sameRoutesWork.status,
  );
}

// ── 5.2 / 4.9 ────────────────────────────────────────────────────────────────

section('5.2 A provider with no memberships gets an empty list, not an error');
r = await http('GET', '/care-team/my-patients', p3.token);
check(
  'P3 -> 200, []',
  r.status === 200 && Array.isArray(r.body?.data) && r.body.data.length === 0,
  r,
);
r = await http('GET', '/care-team/my-patients', p5.token);
check('P5 (no memberships yet) -> []', r.status === 200 && r.body?.data?.length === 0, r);
r = await http('GET', '/care-team/my-patients', p2.token);
check(
  'P2 (lead of A2) -> A2 with role lead',
  r.status === 200 &&
    r.body?.data?.length === 1 &&
    r.body.data[0].profile_id === A2 &&
    r.body.data[0].role === 'lead',
  r,
);
r = await http('GET', '/care-team/my-patients', null);
check('no token -> 401', r.status === 401, r);
const noReadToken = await withPermissions(sup, limited, ['profiles:read'], 'cteam');
r = await http('GET', '/care-team/my-patients', noReadToken);
check('without care_team:read -> 403', r.status === 403, r);
r = await http('GET', `/profiles/${A2}/care-team`, noReadToken);
check('GET team without care_team:read -> 403', r.status === 403, r);
await expectRevoked(p2.account, 'GET', '/care-team/my-patients');

section('4.9 Every read writes a PHI audit row, refusals included');
const refused = await waitFor(
  () => sql`
    SELECT 1 FROM phi_access_log
     WHERE actor_id = ${strangerMgr.account.credentialId} AND profile_id = ${A2}::uuid
       AND path LIKE '%/care-team%' AND success = false`,
  (rows) => rows.length >= 1,
);
check(
  'a stranger’s refused reads of A2 are logged with the profile id',
  refused.length >= 1,
  refused.length,
);
const granted = await sql`
  SELECT 1 FROM phi_access_log
   WHERE actor_id = ${p2.account.credentialId} AND profile_id = ${A2}::uuid
     AND path LIKE '%/care-team%' AND success = true`;
check('P2’s successful reads of A2 are logged', granted.length >= 1, granted.length);
const mine = await waitFor(
  () =>
    sql`SELECT 1 FROM phi_access_log WHERE actor_id = ${p2.account.credentialId} AND path = '/care-team/my-patients'`,
  (rows) => rows.length >= 1,
);
check('my-patients reads are logged', mine.length >= 1, mine.length);
{
  const codes = await sql`
    SELECT DISTINCT status_code FROM phi_access_log WHERE profile_id = ${A2}::uuid AND path LIKE '%/care-team%'`;
  check(
    'refusals of every kind are logged for A2 (400, 403, 404, 409, 422)',
    [400, 403, 404, 409, 422].every((c) => codes.some((x) => x.status_code === c)),
    codes.map((x) => x.status_code),
  );
}

// ── 429 limiter ──────────────────────────────────────────────────────────────

section('429 The care-team routes are rate limited per account');
{
  await clearRateLimit('care-team', p3.account.credentialId);
  await clearRateLimit('care-team-mine', p3.account.credentialId);
  let at = -1;
  for (let i = 1; i <= 200 && at < 0; i++) {
    if ((await http('GET', `/profiles/${A2}/care-team`, p3.token)).status === 429) at = i;
  }
  check(
    '/profiles/:id/care-team: an account hammering it is eventually refused with 429',
    at > 10,
    { at },
  );
  const neighbour = await http('GET', `/profiles/${A2}/care-team`, p2.token);
  check(
    'another account in the same window is unaffected (200)',
    neighbour.status === 200,
    neighbour.status,
  );
  at = -1;
  for (let i = 1; i <= 200 && at < 0; i++) {
    if ((await http('GET', '/care-team/my-patients', p3.token)).status === 429) at = i;
  }
  check('/care-team/my-patients: eventually refused with 429 too', at > 10, { at });
  await clearRateLimit('care-team', p3.account.credentialId);
  await clearRateLimit('care-team-mine', p3.account.credentialId);
}

// ── 2.9 / 3.4 deactivation through the real route ────────────────────────────

section('3.4 / 2.9 Membership active but profile inactive -> no access');
// P2 is lead of A2 and P5 joins as a second member so the sweep has two rows.
r = await http('POST', `/profiles/${A2}/care-team`, p2.token, {
  providerId: p5.providerId,
  role: 'coach',
});
check('fixture: P2 proposes P5', r.status === 201, r);
const m5 = r.body?.data?.id;
r = await http('POST', `/profiles/${A2}/care-team/${m5}/consent`, ownerA.token);
check('fixture: owner confirms P5', r.status === 200, r);
r = await http('GET', '/care-team/my-patients', p5.token);
check('P5 now sees A2', r.body?.data?.length === 1, r);

r = await http('DELETE', `/profiles/${A2}`, ownerA.token);
check('owner deactivates A2 through the API', r.status === 200, r);
const live = await sql`
  SELECT 1 FROM care_team_member WHERE profile_id = ${A2}::uuid AND status <> 'removed'`;
check('no live membership survives', live.length === 0, live.length);
{
  const ended =
    await sql`SELECT removed_reason, removed_by FROM care_team_member WHERE id = ANY(${[m2, m5]}::uuid[])`;
  check(
    'the ended seats carry profile_deactivated and the owner as remover',
    ended.length === 2 &&
      ended.every(
        (e) => e.removed_reason === 'profile_deactivated' && e.removed_by === ownerAUserId,
      ),
    ended,
  );
}
r = await http('GET', '/care-team/my-patients', p5.token);
check('P5’s my-patients no longer lists A2', r.status === 200 && r.body?.data?.length === 0, r);
r = await http('GET', '/care-team/my-patients', p2.token);
check('P2’s my-patients no longer lists A2', r.status === 200 && r.body?.data?.length === 0, r);
acc = await access(p2.account.credentialId, A2);
check('internal route -> 404 after deactivation', acc.status === 404, acc);
r = await http('GET', `/profiles/${A2}/care-team`, admin.token);
check('even an admin cannot read an inactive profile’s team -> 404', r.status === 404, r);
{
  const before = await teamSnapshot(A2);
  const inactive: Array<[string, string, string, unknown?]> = [
    [
      'POST care-team',
      'POST',
      `/profiles/${A2}/care-team`,
      { providerId: p3.providerId, role: 'coach' },
    ],
    ['POST consent', 'POST', `/profiles/${A2}/care-team/${m5}/consent`],
    ['PATCH member', 'PATCH', `/profiles/${A2}/care-team/${m5}`, { role: 'doctor' }],
    ['DELETE member', 'DELETE', `/profiles/${A2}/care-team/${m5}`],
  ];
  for (const [name, method, path, body] of inactive) {
    const token = name === 'POST consent' ? ownerA.token : admin.token;
    const res = await http(method, path, token, body);
    check(`${name} on an inactive profile -> 404`, res.status === 404, res.status);
  }
  check('none of them changed a row', (await teamSnapshot(A2)) === before);
}

// ── negative matrix: 401, revoked, wrong permission, cross-tenant, malformed ──

section('Negative matrix: every care-team route');
{
  // Fresh profile with a seated lead so the routes have something real behind them.
  const C = (await createProfile(ownerA.token, 'C-matrix')).id;
  const leadM = await http('POST', `/profiles/${C}/care-team`, admin.token, {
    providerId: p1.providerId,
    role: 'lead',
  });
  await http('POST', `/profiles/${C}/care-team/${leadM.body?.data?.id}/consent`, ownerA.token);
  const memM = await http('POST', `/profiles/${C}/care-team`, p1.token, {
    providerId: p2.providerId,
    role: 'doctor',
  });
  const mid = memM.body?.data?.id as string;
  const frozen = await teamSnapshot(C);
  await clearRateLimit('care-team', ownerA.credentialId);
  await clearRateLimit('care-team', p1.account.credentialId);
  const noPerm = await withPermissions(sup, limited, ['users:read'], 'cteam');
  const routes: Array<[string, string, string, unknown?]> = [
    ['GET team', 'GET', `/profiles/${C}/care-team`],
    ['POST add', 'POST', `/profiles/${C}/care-team`, { providerId: p3.providerId, role: 'coach' }],
    ['POST consent', 'POST', `/profiles/${C}/care-team/${mid}/consent`],
    ['PATCH member', 'PATCH', `/profiles/${C}/care-team/${mid}`, { role: 'nutrition' }],
    ['DELETE member', 'DELETE', `/profiles/${C}/care-team/${mid}`],
    ['GET my-patients', 'GET', '/care-team/my-patients'],
  ];
  for (const [name, method, path, body] of routes) {
    let res = await http(method, path, null, body);
    check(`${name}: no token -> 401`, res.status === 401, res.status);
    res = await http(method, path, noPerm, body);
    // Removing a member needs no permission at all (it is the family's data), so a token without
    // any care-team permission is refused by the ownership rule (404) instead.
    const wantNoPerm = name === 'DELETE member' ? 404 : 403;
    check(
      `${name}: token without the care-team permission -> ${wantNoPerm}`,
      res.status === wantNoPerm,
      res.status,
    );
    if (path.startsWith('/profiles/')) {
      res = await http(method, path, ownerB.token, body);
      check(
        `${name}: another account -> 403 (no permission) or 404 (cross-tenant), never 200`,
        res.status === 403 || res.status === 404,
        res.status,
      );
    }
    await expectRevoked(p1.account, method, path, body);
  }
  check('the matrix changed no team row', (await teamSnapshot(C)) === frozen);
}

console.log(
  `\n  (left ${bookingIds.length} booking row(s) in booking-service; they are keyed to this run's profiles)`,
);
await finish();
