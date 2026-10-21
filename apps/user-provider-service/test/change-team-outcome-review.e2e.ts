/**
 * Card V-W12-3: care team change request, outcome review, reassessment trigger.
 * Framework section 12 step 9 (review, adjust and optimise) and step 6 (care team assignment).
 *
 * Testing improvement principle (prep/testing/README.md): zero mock, zero stub, zero seeding.
 * Every actor is created through the real routes (register, login, provider registration and
 * verification, profiles, care team proposed by the lead and confirmed by the account holder, care
 * plan drafted and approved, check-ins, a REAL ai-content upload -> read flow, a REAL intake and
 * domain classification). No token is signed here and no row of the feature is inserted. SQL is
 * READ-ONLY verification, the cleanup of this run's own ai-content rows, and the commented
 * constraint probes (INSERT/UPDATE/DELETE statements the database must refuse).
 *
 * HMAC internal routes are signed the way the calling service signs them (testing/real-api.ts
 * `hmac`): that is the legitimate contract of a service-to-service call.
 *
 * THE TEST CLOCK. The observation period is 90 days and nothing here may wait for it, so
 * `POST /internal/reassessment-scan` accepts an explicit `asOf` instant. That parameter exists ONLY
 * on the HMAC internal route (documented as the test clock; it is not reachable by users: a user
 * token on that route is 401). The suite asserts that, then evaluates the scan "as of" days in the
 * future against real rows (real clinician transitions and a real outcome review).
 *
 * Run (ports of the V-W12-3 run; peers via env):
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3161 TEST_BASE_URL=http://localhost:3162 BOOKING_URL=http://localhost:3163 \
 *     AI_CONTENT_URL=http://localhost:3164 bun run apps/user-provider-service/test/change-team-outcome-review.e2e.ts
 * ai-content must run with REPORT_READER_POLL_MS=300 and REPORT_OCR_PROVIDER=fake, and
 * USER_PROVIDER_SERVICE_URL pointing at the user-provider under test.
 */
import { withUrgentLine } from '../../../testing/real-api.js';
import {
  http,
  AI,
  AUTH,
  type Json,
  UP,
  addTeamMember,
  assignRoles,
  check,
  clearRateLimit,
  createProfile,
  db,
  deactivateProfile,
  expectRevoked,
  finish,
  hmac,
  loginSuperAdmin,
  makeAdmin,
  makeProvider,
  malformedJson,
  register,
  requireServices,
  rowDiff,
  section,
  core as sql,
  waitFor,
  withPermissions,
} from '../../../testing/real-api.js';
import { PLAN_V1 } from './support/tracking-fixture.js';

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
  ['ai-content', AI],
]);
const aiDb = db('AI_CONTENT_DATABASE_URL');
const { pdf, uploadAndRead } = await import(
  '../../ai-content-service/test/support/real-reports.js'
);

const uuid = () => crypto.randomUUID();
const DAY = 86_400_000;
const utc = (offsetDays = 0) => new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);

// ── Fixture ──────────────────────────────────────────────────────────────────
section('setup through real routes');
const sup = await loginSuperAdmin();
const ownerA = await register('ownerA', 'w12ct');
const ownerB = await register('ownerB', 'w12ct'); // owns PB only
await assignRoles(sup, ownerB, ['user', 'provider']); // holds every permission, so 404 is the service's answer
const admin = await makeAdmin('admin', 'w12ct');
const p1 = await makeProvider('p1', 'w12ct', { superToken: sup }); // lead of PT / PR / PS
const p2 = await makeProvider('p2', 'w12ct', { superToken: sup }); // doctor of PT / PR
const p3 = await makeProvider('p3', 'w12ct', { superToken: sup }); // joins PT, becomes its lead
const p4 = await makeProvider('p4', 'w12ct', { superToken: sup }); // candidate
const p5 = await makeProvider('p5', 'w12ct', { superToken: sup }); // candidate
const p6 = await makeProvider('p6', 'w12ct', { superToken: sup }); // lead of PL (sole member), permission-limited
const p7 = await makeProvider('p7', 'w12ct', { superToken: sup }); // outsider, rate-limit subject
const p8 = await makeProvider('p8', 'w12ct', { superToken: sup }); // revoked-token subject (member of PR)
const p9 = await makeProvider('p9', 'w12ct', { superToken: sup }); // revoked-token subject (lead of PR)

const PT = (await createProfile(ownerA.token, 'Tara')).id; // the team-change profile
const PL = (await createProfile(ownerA.token, 'Lena')).id; // a team of one
const PR = (await createProfile(ownerA.token, 'Rohan')).id; // outcome review, triggers
const PS = (await createProfile(ownerA.token, 'Sana')).id; // observation-period scan
const PI = (await createProfile(ownerA.token, 'Indu')).id; // deactivated
const PB = (await createProfile(ownerB.token, 'Bhavna')).id; // ownerB's patient
const profiles = [PT, PL, PR, PS, PI, PB];

const mT1 = await addTeamMember(PT, p1, 'lead', admin.token, ownerA.token);
const mT2 = await addTeamMember(PT, p2, 'doctor', p1.token, ownerA.token);
await addTeamMember(PL, p6, 'lead', admin.token, ownerA.token);
const mR1 = await addTeamMember(PR, p1, 'lead', admin.token, ownerA.token);
await addTeamMember(PR, p2, 'doctor', p1.token, ownerA.token);
await addTeamMember(PR, p8, 'doctor', p1.token, ownerA.token);
await addTeamMember(PS, p1, 'lead', admin.token, ownerA.token);
await addTeamMember(PI, p1, 'lead', admin.token, ownerA.token);
await addTeamMember(PB, p3, 'lead', admin.token, ownerB.token);
// p9 is lead of its own throw-away profile for the revoked-token case on a lead-only route.
const P9 = (await createProfile(ownerA.token, 'Vera')).id;
await addTeamMember(P9, p9, 'lead', admin.token, ownerA.token);
profiles.push(P9);

let r: Awaited<ReturnType<typeof http>>;

// ── helpers ──────────────────────────────────────────────────────────────────
const CHANGE = (pid: string) => `/profiles/${pid}/care-team/change`;
const REVIEW = (pid: string) => `/profiles/${pid}/outcome-review`;
const REASS = (pid: string) => `/profiles/${pid}/reassessments`;
const CONFIRM = (pid: string) => `/profiles/${pid}/rro-state/confirm`;
const TR = (pid: string) => `/profiles/${pid}/rro-state/transition-review`;
const asProfile = (pid: string) => ({ 'X-Active-Profile-Id': pid });

const members = (pid: string) =>
  sql`SELECT * FROM care_team_member WHERE profile_id = ${pid}::uuid ORDER BY created_at, id`;
const member = async (id: string) =>
  (await sql`SELECT * FROM care_team_member WHERE id = ${id}::uuid`)[0] as Json;
const activeLeads = async (pid: string) =>
  (
    await sql`SELECT id FROM care_team_member WHERE profile_id = ${pid}::uuid AND is_lead AND status = 'active'`
  ).length;
const audits = (pid: string, action?: string) =>
  action
    ? sql`SELECT * FROM care_team_audit WHERE profile_id = ${pid}::uuid AND action = ${action} ORDER BY created_at, id`
    : sql`SELECT * FROM care_team_audit WHERE profile_id = ${pid}::uuid ORDER BY created_at, id`;
const auditCount = async (pid: string) => (await audits(pid)).length;
const byChange = (changeId: string) =>
  sql`SELECT * FROM care_team_audit WHERE metadata->>'change_id' = ${changeId} ORDER BY created_at, id`;
const triggers = (pid: string, reason?: string) =>
  reason
    ? sql`SELECT * FROM reassessment_trigger WHERE profile_id = ${pid}::uuid AND reason = ${reason} ORDER BY created_at, id`
    : sql`SELECT * FROM reassessment_trigger WHERE profile_id = ${pid}::uuid ORDER BY created_at, id`;
const pendingTriggers = (pid: string, reason?: string) =>
  triggers(pid, reason).then((rows) => rows.filter((t) => t.status === 'pending'));
const reviewsOf = (pid: string) =>
  sql`SELECT * FROM care_outcome_review WHERE profile_id = ${pid}::uuid ORDER BY created_at, id`;
const stateRow = async (pid: string) =>
  (await sql`SELECT * FROM rro_state WHERE profile_id = ${pid}::uuid`)[0] as Json;
const lastTransition = async (pid: string) => {
  const t =
    await sql`SELECT * FROM rro_transition WHERE profile_id = ${pid}::uuid ORDER BY created_at, id`;
  return t[t.length - 1] as Json;
};
const userOf = async (credentialId: string) =>
  ((await sql`SELECT id FROM users WHERE auth_id = ${credentialId}::uuid`)[0] as Json).id as string;

/** Everything a request could touch, as comparable text. */
async function snapshot(pid: string) {
  const tables: Record<string, Promise<unknown>> = {
    care_team_member: members(pid),
    care_team_audit: sql`SELECT id FROM care_team_audit WHERE profile_id = ${pid}::uuid ORDER BY id`,
    reassessment_trigger: triggers(pid),
    care_outcome_review: reviewsOf(pid),
    rro_state: sql`SELECT * FROM rro_state WHERE profile_id = ${pid}::uuid`,
    rro_transition: sql`SELECT * FROM rro_transition WHERE profile_id = ${pid}::uuid ORDER BY id`,
    profile_red_flags: sql`SELECT * FROM profile_red_flags WHERE profile_id = ${pid}::uuid ORDER BY id`,
    care_plans: sql`SELECT * FROM care_plans WHERE profile_id = ${pid}::uuid ORDER BY id`,
    care_plan_check_in: sql`SELECT id FROM care_plan_check_in WHERE profile_id = ${pid}::uuid ORDER BY id`,
  };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(tables)) out[k] = JSON.stringify(await v);
  return out;
}
const changed = (a: Record<string, string>, b: Record<string, string>) =>
  Object.keys(a)
    .filter((k) => a[k] !== b[k])
    .sort();
const sameKeys = (got: string[], want: string[]) =>
  [...got].sort().join(',') === [...want].sort().join(',');
/** Key-order-insensitive form: jsonb stores keys in its own order. */
const canon = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canon)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, x]) => [k, canon(x)]),
        )
      : v;
const sameJson = (a: unknown, b: unknown) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

const change = (pid: string, token: string | null, body: unknown) =>
  http('POST', CHANGE(pid), token, body);
const seat = (m: Json) => ({ role: m.role, is_lead: m.is_lead, status: m.status });

try {
  // ═══ 1. Change request: validation ═══════════════════════════════════════════
  section('1. POST /profiles/:id/care-team/change: 400 matrix (nothing changes)');
  const snap1 = await snapshot(PT);
  const okOp = { op: 'change_role', memberId: mT2, role: 'nutrition' };
  const bad: Array<[string, unknown]> = [
    ['no reason', { changes: [okOp] }],
    ['blank reason', { reason: '   ', changes: [okOp] }],
    ['reason over 1000 characters', { reason: 'x'.repeat(1001), changes: [okOp] }],
    ['no changes', { reason: 'r' }],
    ['empty changes', { reason: 'r', changes: [] }],
    ['more than 10 changes', { reason: 'r', changes: Array.from({ length: 11 }, () => okOp) }],
    ['unknown op', { reason: 'r', changes: [{ op: 'promote', memberId: mT2 }] }],
    ['an unknown extra field', { reason: 'r', changes: [okOp], force: true }],
    ['an unknown field inside an op', { reason: 'r', changes: [{ ...okOp, extra: 1 }] }],
    ['memberId not a UUID', { reason: 'r', changes: [{ op: 'remove', memberId: 'nope' }] }],
    [
      'providerId not a UUID',
      { reason: 'r', changes: [{ op: 'add', providerId: 'x', role: 'coach' }] },
    ],
    [
      'unknown role',
      { reason: 'r', changes: [{ op: 'change_role', memberId: mT2, role: 'wizard' }] },
    ],
    [
      'previous_lead_role = lead',
      {
        reason: 'r',
        changes: [{ op: 'transfer_lead', memberId: mT2, previous_lead_role: 'lead' }],
      },
    ],
  ];
  for (const [name, body] of bad) {
    r = await change(PT, p1.token, body);
    check(`400 VALIDATION: ${name}`, r.status === 400, { status: r.status, body: r.body });
  }
  r = await malformedJson('POST', CHANGE(PT), p1.token);
  check('malformed JSON -> 400', r.status === 400, r);
  r = await change('not-a-uuid', p1.token, { reason: 'r', changes: [okOp] });
  check('profile id not a UUID -> 400', r.status === 400, r);
  check('none of the 400s changed a single row', changed(snap1, await snapshot(PT)).length === 0);

  // ═══ 2. Change request: add + role change in one request ══════════════════════
  section('2. Happy path: add a physiotherapist and change a role in one auditable request');
  const R1 = 'Dr. Iyer moves to nutrition; a physiotherapist joins for the knee.';
  const before2 = await snapshot(PT);
  const leadRowBefore = await member(mT1);
  r = await change(PT, p1.token, {
    reason: R1,
    changes: [
      { op: 'add', providerId: p3.providerId, role: 'physiotherapist' },
      { op: 'change_role', memberId: mT2, role: 'nutrition' },
    ],
  });
  check('lead changes the team (200)', r.status === 200 && r.body.success === true, r);
  const c1 = r.body.data as Json;
  const p3Seat = (await members(PT)).find((m) => m.provider_user_id === p3.userId) as Json;
  check(
    'change_id is a UUID and the reason is echoed',
    /^[0-9a-f-]{36}$/.test(c1.change_id) && c1.reason === R1,
    c1,
  );
  check(
    'applied[0]: add -> the new membership, before null, after = pending physiotherapist',
    c1.applied[0].op === 'add' &&
      c1.applied[0].membership_id === p3Seat?.id &&
      c1.applied[0].before === null &&
      JSON.stringify(c1.applied[0].after) ===
        JSON.stringify({ role: 'physiotherapist', is_lead: false, status: 'pending_consent' }),
    c1.applied[0],
  );
  const m2After = await member(mT2);
  check(
    'applied[1]: change_role -> before doctor, after nutrition, and the DB row says nutrition',
    c1.applied[1].op === 'change_role' &&
      c1.applied[1].membership_id === mT2 &&
      c1.applied[1].before.role === 'doctor' &&
      c1.applied[1].after.role === 'nutrition' &&
      m2After.role === 'nutrition' &&
      m2After.status === 'active' &&
      m2After.is_lead === false,
    { applied: c1.applied[1], row: m2After },
  );
  check(
    'DB: the new member is pending_consent (no access until the owner confirms), added_by the lead, not lead',
    p3Seat.status === 'pending_consent' &&
      p3Seat.consent_id === null &&
      p3Seat.added_by === p1.userId &&
      p3Seat.is_lead === false &&
      p3Seat.role === 'physiotherapist',
    p3Seat,
  );
  const leadRowAfter = await member(mT1);
  check(
    'DB: the lead row is untouched (same updated_at)',
    leadRowAfter.updated_at.getTime() === leadRowBefore.updated_at.getTime() &&
      leadRowAfter.is_lead,
  );
  check(
    'team in the response = the DB (lead, nutrition member, pending physiotherapist), pending visible to the lead',
    c1.team.length === 3 &&
      c1.team.find((t: Json) => t.id === p3Seat.id)?.status === 'pending_consent' &&
      c1.team.find((t: Json) => t.id === mT2)?.role === 'nutrition',
    c1.team,
  );
  const rows1 = await byChange(c1.change_id);
  check(
    'audit: exactly 3 rows carry the change_id (added, role_changed, team_change)',
    sameKeys(
      rows1.map((a) => a.action),
      ['added', 'role_changed', 'team_change'],
    ),
    rows1.map((a) => a.action),
  );
  const aAdd = rows1.find((a) => a.action === 'added') as Json;
  const aRole = rows1.find((a) => a.action === 'role_changed') as Json;
  const aSum = rows1.find((a) => a.action === 'team_change') as Json;
  check(
    'audit added: membership, actor = lead, before null / after pending, reason, existing keys kept',
    aAdd.membership_id === p3Seat.id &&
      aAdd.actor_user_id === p1.userId &&
      aAdd.metadata.change_reason === R1 &&
      aAdd.metadata.before === null &&
      aAdd.metadata.after.status === 'pending_consent' &&
      aAdd.metadata.role === 'physiotherapist' &&
      aAdd.metadata.added_as === 'member',
    aAdd,
  );
  check(
    'audit role_changed: from doctor to nutrition with before/after seats',
    aRole.membership_id === mT2 &&
      aRole.metadata.from === 'doctor' &&
      aRole.metadata.to === 'nutrition' &&
      aRole.metadata.before.role === 'doctor' &&
      aRole.metadata.after.role === 'nutrition',
    aRole,
  );
  check(
    'audit team_change: filed under the lead seat, reason, acted_as, operations = the response, lead unchanged',
    aSum.membership_id === mT1 &&
      aSum.actor_user_id === p1.userId &&
      aSum.metadata.reason === R1 &&
      aSum.metadata.acted_as === 'member' &&
      sameJson(aSum.metadata.operations, c1.applied) &&
      aSum.metadata.lead_before === mT1 &&
      aSum.metadata.lead_after === mT1,
    aSum,
  );
  check(
    'only expected tables changed: care_team_member and care_team_audit',
    sameKeys(changed(before2, await snapshot(PT)), ['care_team_member', 'care_team_audit']),
    changed(before2, await snapshot(PT)),
  );
  check('exactly one active lead', (await activeLeads(PT)) === 1);

  r = await http('GET', `/profiles/${PT}/care-team`, p3.token);
  check('the pending physiotherapist has no access yet: 404', r.status === 404, r);
  r = await http('POST', `/profiles/${PT}/care-team/${p3Seat.id}/consent`, ownerA.token);
  check(
    'the owner confirms the physiotherapist through the existing consent route',
    r.status === 200 && r.body.data.status === 'active',
    r,
  );
  r = await http('GET', `/profiles/${PT}/care-team`, p3.token);
  check('now active: the physiotherapist sees the team (200)', r.status === 200, r);
  const mT3 = p3Seat.id as string;

  // ═══ 3. Lead handover ═════════════════════════════════════════════════════════
  section('3. Hand the lead role over (transfer_lead), one lead at all times');
  const R2 = 'Dr. Rao hands the case to the physiotherapist lead.';
  const before3 = await snapshot(PT);
  r = await change(PT, p1.token, {
    reason: R2,
    changes: [{ op: 'transfer_lead', memberId: mT3, previous_lead_role: 'coach' }],
  });
  check('lead transfers the lead role (200)', r.status === 200, r);
  const c2 = r.body.data as Json;
  const m1c = await member(mT1);
  const m3c = await member(mT3);
  check(
    'DB: new lead is_lead + role lead; old lead demoted to coach; exactly one active lead',
    m3c.is_lead === true &&
      m3c.role === 'lead' &&
      m1c.is_lead === false &&
      m1c.role === 'coach' &&
      (await activeLeads(PT)) === 1,
    { m1c, m3c },
  );
  check(
    'applied: before physiotherapist/not lead, after lead',
    c2.applied.length === 1 &&
      c2.applied[0].op === 'transfer_lead' &&
      c2.applied[0].membership_id === mT3 &&
      c2.applied[0].before.role === 'physiotherapist' &&
      c2.applied[0].after.role === 'lead' &&
      c2.applied[0].after.is_lead === true,
    c2.applied,
  );
  const a2 = await byChange(c2.change_id);
  const aLt = a2.find((a) => a.action === 'lead_transferred') as Json;
  const aTs = a2.find((a) => a.action === 'team_change') as Json;
  check(
    'audit lead_transferred: from_membership_id, previous_lead_role coach, outgoing seat before, new seat before/after',
    sameKeys(
      a2.map((a) => a.action),
      ['lead_transferred', 'team_change'],
    ) &&
      aLt.metadata.from_membership_id === mT1 &&
      aLt.metadata.previous_lead_role === 'coach' &&
      aLt.metadata.outgoing_before.is_lead === true &&
      aLt.metadata.before.role === 'physiotherapist' &&
      aLt.metadata.after.role === 'lead',
    aLt,
  );
  check(
    'audit team_change: lead_before = old lead, lead_after = new lead',
    aTs.metadata.lead_before === mT1 && aTs.metadata.lead_after === mT3,
    aTs.metadata,
  );
  check(
    'only expected tables changed',
    sameKeys(changed(before3, await snapshot(PT)), ['care_team_member', 'care_team_audit']),
  );

  section('3b. The former lead is now an ordinary member: cannot change the team');
  const before3b = await snapshot(PT);
  r = await change(PT, p1.token, { reason: 'I am not the lead any more', changes: [okOp] });
  check('former lead (coach) -> 403', r.status === 403 && r.body.error?.code === 'FORBIDDEN', r);
  check('nothing changed', changed(before3b, await snapshot(PT)).length === 0);
  r = await change(PT, p3.token, {
    reason: 'The coach leaves the team.',
    changes: [{ op: 'remove', memberId: mT1 }],
  });
  check('the new lead removes the coach (200)', r.status === 200, r);
  const m1r = await member(mT1);
  check(
    'DB: removed, reason lead_removed, removed_by the new lead, removed_at set',
    m1r.status === 'removed' &&
      m1r.removed_reason === 'lead_removed' &&
      m1r.removed_by === p3.userId &&
      m1r.removed_at !== null,
    m1r,
  );
  const aRm = (await byChange(r.body.data.change_id)).find((a) => a.action === 'removed') as Json;
  check(
    'audit removed: reason, role coach, before active coach / after removed',
    aRm.metadata.reason === 'lead_removed' &&
      aRm.metadata.role === 'coach' &&
      aRm.metadata.before.status === 'active' &&
      aRm.metadata.after.status === 'removed',
    aRm,
  );
  r = await http('GET', `/profiles/${PT}/care-team`, p1.token);
  check('the removed member has no access: 404', r.status === 404, r);

  // ═══ 4. Rules and atomicity ═══════════════════════════════════════════════════
  section('4. Rules: refusals leave nothing behind (all or none)');
  const lead = p3;
  const rule = async (name: string, body: unknown, status: number, code: string) => {
    const s = await snapshot(PT);
    const res = await change(PT, lead.token, body);
    check(`${name} -> ${status} ${code}`, res.status === status && res.body.error?.code === code, {
      status: res.status,
      body: res.body,
    });
    check(
      `${name}: nothing changed (rolled back)`,
      changed(s, await snapshot(PT)).length === 0,
      changed(s, await snapshot(PT)),
    );
  };
  await rule(
    'adding a second lead',
    { reason: 'r', changes: [{ op: 'add', providerId: p4.providerId, role: 'lead' }] },
    409,
    'LEAD_EXISTS',
  );
  await rule(
    'adding a provider already on the team',
    { reason: 'r', changes: [{ op: 'add', providerId: p2.providerId, role: 'coach' }] },
    409,
    'ALREADY_ON_TEAM',
  );
  await rule(
    'adding the same provider twice in one request',
    {
      reason: 'r',
      changes: [
        { op: 'add', providerId: p4.providerId, role: 'coach' },
        { op: 'add', providerId: p4.providerId, role: 'doctor' },
      ],
    },
    409,
    'ALREADY_ON_TEAM',
  );
  await rule(
    'adding a provider that does not exist',
    { reason: 'r', changes: [{ op: 'add', providerId: uuid(), role: 'coach' }] },
    404,
    'NOT_FOUND',
  );
  await rule(
    'a valid add followed by a member that does not exist',
    {
      reason: 'r',
      changes: [
        { op: 'add', providerId: p4.providerId, role: 'coach' },
        { op: 'remove', memberId: uuid() },
      ],
    },
    404,
    'NOT_FOUND',
  );
  check(
    'the add before the failure was rolled back: p4 is not on the team',
    !(await members(PT)).some((m) => m.provider_user_id === p4.userId),
  );
  await rule(
    "changing the lead's role",
    { reason: 'r', changes: [{ op: 'change_role', memberId: mT3, role: 'doctor' }] },
    409,
    'LEAD_ROLE_FIXED',
  );
  await rule(
    'a role change to lead',
    { reason: 'r', changes: [{ op: 'change_role', memberId: mT2, role: 'lead' }] },
    422,
    'USE_TRANSFER_LEAD',
  );
  await rule(
    'transferring to the current lead',
    { reason: 'r', changes: [{ op: 'transfer_lead', memberId: mT3 }] },
    409,
    'ALREADY_LEAD',
  );
  await rule(
    'removing the lead while others remain',
    { reason: 'r', changes: [{ op: 'remove', memberId: mT3 }] },
    409,
    'LEAD_HAS_TEAM',
  );
  await rule(
    'a member id of another profile',
    { reason: 'r', changes: [{ op: 'remove', memberId: (await members(PR))[0]?.id }] },
    404,
    'NOT_FOUND',
  );

  r = await change(PT, lead.token, {
    reason: 'p4 is proposed.',
    changes: [{ op: 'add', providerId: p4.providerId, role: 'coach' }],
  });
  check('a lone add is allowed (200)', r.status === 200, r);
  const mT4 = (await members(PT)).find((m) => m.provider_user_id === p4.userId)?.id as string;
  await rule(
    'handing the lead role to a member the owner has not confirmed',
    { reason: 'r', changes: [{ op: 'transfer_lead', memberId: mT4 }] },
    409,
    'MEMBER_NOT_ACTIVE',
  );

  section('4b. The team of one: the last lead cannot be removed');
  const lMember = (await members(PL))[0] as Json;
  const before4b = await snapshot(PL);
  // p6 keeps its seat but its token is downgraded to care_team:read: a lead WITHOUT the permission.
  const p6Limited = await withPermissions(sup, p6.account, ['care_team:read'], 'w12ct');
  r = await change(PL, p6Limited, {
    reason: 'Close the team.',
    changes: [{ op: 'remove', memberId: lMember.id }],
  });
  check('lead without care_team:manage -> 403 (permission is necessary)', r.status === 403, r);
  const p6Full = await assignRoles(sup, p6.account, ['provider']);
  r = await change(PL, p6Full, {
    reason: 'Close the team.',
    changes: [{ op: 'remove', memberId: lMember.id }],
  });
  check(
    'sole lead removing themselves -> 409 LAST_LEAD',
    r.status === 409 && r.body.error?.code === 'LAST_LEAD',
    r,
  );
  check(
    'rolled back: still active and lead, no audit row',
    (await member(lMember.id)).status === 'active' &&
      (await activeLeads(PL)) === 1 &&
      changed(before4b, await snapshot(PL)).length === 0,
  );
  r = await change(PL, p6Full, {
    reason: 'Hand over then leave.',
    changes: [
      { op: 'add', providerId: p5.providerId, role: 'doctor' },
      { op: 'transfer_lead', memberId: lMember.id },
    ],
  });
  check(
    '(sanity) transferring to oneself is ALREADY_LEAD, not LAST_LEAD',
    r.status === 409 && r.body.error?.code === 'ALREADY_LEAD',
    r,
  );

  // ═══ 5. Red flag open: team changes still work ═══════════════════════════════
  section('5. An open red flag does not block a team change');
  r = await http('POST', `/profiles/${PT}/red-flags`, lead.token, {
    flag: 'major_deterioration',
    note: 'Collapsed at home.',
  });
  check('lead raises a red flag on PT (201)', r.status === 201, r);
  const ptFlag = r.body.data.id as string;
  const before5 = await snapshot(PT);
  r = await change(PT, lead.token, {
    reason: 'Add a coach while the review is open.',
    changes: [
      { op: 'add', providerId: p5.providerId, role: 'coach' },
      { op: 'change_role', memberId: mT2, role: 'doctor' },
    ],
  });
  check('team change with an open flag -> 200 (not CLINICAL_REVIEW_REQUIRED)', r.status === 200, r);
  const flagAfter = (
    await sql`SELECT * FROM profile_red_flags WHERE id = ${ptFlag}::uuid`
  )[0] as Json;
  check(
    'the flag is still open and the profile still needs review',
    flagAfter.status === 'open' && (await stateRow(PT)).review_required === true,
  );
  check(
    'only team tables changed',
    sameKeys(changed(before5, await snapshot(PT)), ['care_team_member', 'care_team_audit']),
  );

  // ═══ 6. Admin ════════════════════════════════════════════════════════════════
  section('6. An admin may change the team too');
  const adminUser = await userOf(admin.credentialId);
  r = await change(PT, admin.token, {
    reason: 'Admin correction of a role.',
    changes: [{ op: 'change_role', memberId: mT2, role: 'physiotherapist' }],
  });
  check(
    'admin changes a role (200)',
    r.status === 200 && (await member(mT2)).role === 'physiotherapist',
    r,
  );
  const aAdm = (await byChange(r.body.data.change_id)).find(
    (a) => a.action === 'team_change',
  ) as Json;
  check(
    'audit: acted_as admin, actor = the admin user, filed under the affected seat',
    aAdm.metadata.acted_as === 'admin' &&
      aAdm.actor_user_id === adminUser &&
      aAdm.membership_id === mT2,
    aAdm,
  );

  // ═══ 7. Negative matrix of the change route ═══════════════════════════════════
  section('7. Negative matrix of POST /profiles/:id/care-team/change');
  const body7 = {
    reason: 'Negative case',
    changes: [{ op: 'change_role', memberId: mT2, role: 'coach' }],
  };
  const snap7 = await snapshot(PT);
  r = await change(PT, null, body7);
  check('no token -> 401', r.status === 401, r.status);
  r = await change(PT, 'garbage.token.value', body7);
  check('garbage token -> 401', r.status === 401, r.status);
  r = await change(PT, ownerA.token, body7);
  check('the account holder -> 403', r.status === 403, r);
  r = await change(PT, p2.token, body7);
  check('a non-lead member -> 403', r.status === 403, r);
  r = await change(PT, p7.token, body7);
  check('a provider with no seat -> 404', r.status === 404, r);
  r = await change(PT, ownerB.token, body7);
  check('cross-tenant: another account holder -> 404', r.status === 404, r);
  r = await change(PB, lead.token, body7);
  check('cross-tenant: the lead of PT acting on PB -> 404', r.status === 404, r);
  r = await change(uuid(), lead.token, body7);
  check('a profile that does not exist -> 404', r.status === 404, r);
  const p6Limited2 = await withPermissions(sup, p6.account, ['care_team:read'], 'w12ct');
  r = await change(PL, p6Limited2, body7);
  check(
    'the sole lead of PL with a token lacking care_team:manage -> 403 (permission is necessary)',
    r.status === 403,
    r,
  );
  check('none of them changed a row', changed(snap7, await snapshot(PT)).length === 0);
  r = await deactivateProfile(ownerA.token, PI);
  check('owner deactivates PI', r.status === 200 || r.status === 204, r);
  r = await change(PI, p1.token, body7);
  check('inactive profile -> 404 for its lead', r.status === 404, r);
  r = await change(PI, admin.token, body7);
  check('inactive profile -> 404 for an admin', r.status === 404, r);
  await expectRevoked(p9.account, 'POST', CHANGE(P9), {
    reason: 'x',
    changes: [{ op: 'remove', memberId: uuid() }],
  });
  // 429: the limiter is 120 per minute per account on the care-team routes. p7 has no seat, so each
  // valid-bodied request is a quick 404 that still counts.
  await clearRateLimit('care-team', p7.credentialId);
  let first429 = 0;
  for (let i = 1; i <= 125 && !first429; i++) {
    const x = await change(PT, p7.token, body7);
    if (x.status === 429) first429 = i;
  }
  check('rate limit: the 121st request in a minute -> 429', first429 === 121, first429);
  await clearRateLimit('care-team', p7.credentialId);

  // ═══ 8. PR setup: plan, intake, classification, confirm ═══════════════════════
  section('8. PR: care plan, a real intake and classification, the lead confirms Reverse');
  r = await http('POST', `/profiles/${PR}/care-plans`, p1.token, withUrgentLine(PLAN_V1));
  check('lead drafts a care plan (201)', r.status === 201, r);
  const planId = r.body.data.id as string;
  r = await http('POST', `/profiles/${PR}/care-plans/${planId}/approve`, p1.token);
  check('lead approves it (200)', r.status === 200, r);
  r = await http(
    'POST',
    '/intake',
    ownerA.token,
    { conditions: ['type 2 diabetes'], symptoms: [] },
    AI,
    asProfile(PR),
  );
  check('intake submitted (real ai-content)', r.status === 201, r);
  r = await http('POST', `/profiles/${PR}/rro/domain-classification`, ownerA.token, undefined, AI);
  check('real domain classification', r.status === 200 || r.status === 201, r);
  const cls = r.body.data as Json;
  r = await http('POST', CONFIRM(PR), p1.token, {
    state: 'reverse',
    classificationId: cls.id,
    reason: 'Diabetes, metabolic domain at Reverse.',
  });
  check('lead confirms Reverse with the classification (200)', r.status === 200, r);
  const tPR = await lastTransition(PR);

  // ═══ 9. Triggers: check-ins ═══════════════════════════════════════════════════
  section('9. Reassessment trigger: check-ins (idempotent while pending, stacks again once done)');
  check('(start) PR has no reassessment yet', (await triggers(PR)).length === 0);
  const checkIn = (date: string, token = ownerA.token) =>
    http('POST', `/profiles/${PR}/check-ins`, token, {
      check_in_date: date,
      entries: [{ item_key: 'morning_walk', done_count: 1 }],
      wellbeing_score: 4,
    });
  const before9 = await snapshot(PR);
  r = await checkIn(utc(0));
  check('owner submits check-in 1 (201)', r.status === 201, r);
  const ci1 = r.body.data.id as string;
  let tg = await triggers(PR);
  check(
    'one pending reassessment: reason check_in, source_ref = that check-in id, no done fields',
    tg.length === 1 &&
      tg[0].reason === 'check_in' &&
      tg[0].source_ref === ci1 &&
      tg[0].status === 'pending' &&
      tg[0].done_at === null &&
      tg[0].done_by_user_id === null &&
      tg[0].profile_id === PR,
    tg,
  );
  check(
    'only check-in and trigger tables changed',
    sameKeys(changed(before9, await snapshot(PR)), ['care_plan_check_in', 'reassessment_trigger']),
    changed(before9, await snapshot(PR)),
  );
  const firstTriggerId = tg[0].id as string;
  r = await checkIn(utc(-1));
  check('check-in 2 (201)', r.status === 201, r);
  tg = await triggers(PR);
  check(
    'still ONE pending (events while pending do not stack), unchanged row',
    tg.length === 1 && tg[0].id === firstTriggerId && tg[0].source_ref === ci1,
    tg,
  );
  r = await http('POST', `/profiles/${PR}/check-ins`, ownerA.token, {
    check_in_date: utc(-1),
    entries: [{ item_key: 'morning_walk', done_count: 1 }],
  });
  check(
    'a rejected duplicate check-in (409) queues nothing',
    r.status === 409 && (await triggers(PR)).length === 1,
    r,
  );
  r = await http('POST', `/profiles/${PR}/check-ins`, ownerA.token, {
    check_in_date: utc(-3),
    entries: [{ item_key: 'nope', done_count: 1 }],
  });
  check(
    'a rejected unknown item (400) queues nothing',
    r.status === 400 && (await triggers(PR)).length === 1,
    r,
  );

  // Closing: the lead closes it (section 11 covers the matrix). Then the next event stacks anew.
  r = await http('POST', `${REASS(PR)}/${firstTriggerId}/done`, p1.token, {
    note: 'Looked at the first check-ins.',
  });
  check('lead closes the reassessment (200)', r.status === 200 && r.body.data.status === 'done', r);
  r = await checkIn(utc(-2));
  check('check-in 3 after done (201)', r.status === 201, r);
  const ci3 = r.body.data.id as string;
  tg = await triggers(PR, 'check_in');
  check(
    'a NEW pending reassessment is queued: 2 rows, the first done, the second pending with source = check-in 3',
    tg.length === 2 &&
      tg[0].status === 'done' &&
      tg[1].status === 'pending' &&
      tg[1].source_ref === ci3,
    tg.map((t) => [t.status, t.source_ref]),
  );

  // ═══ 10. Triggers: reports (REAL ai-content upload -> read) ═══════════════════
  section(
    '10. Reassessment trigger: a completed report (real ai-content upload -> read -> HMAC call)',
  );
  const doneBefore = await pendingTriggers(PR, 'new_report');
  check('(start) no pending new_report', doneBefore.length === 0);
  const bytes1 = await pdf(['Fasting glucose 130 mg/dL  HbA1c 7.1 %']);
  const up1 = await uploadAndRead(AI, ownerA.token, PR, bytes1, 'application/pdf');
  check(
    'report 1 is read by the real reader',
    up1.report?.processing_status === 'read',
    up1.report,
  );
  let rt = await waitFor(
    () => pendingTriggers(PR, 'new_report'),
    (x) => x.length > 0,
  );
  check(
    'a pending new_report reassessment exists with source_ref = the report id',
    rt.length === 1 && rt[0].source_ref === up1.id && rt[0].reason === 'new_report',
    rt,
  );
  const up2 = await uploadAndRead(
    AI,
    ownerA.token,
    PR,
    await pdf(['LDL 160 mg/dL']),
    'application/pdf',
  );
  check('report 2 is read', up2.report?.processing_status === 'read', up2.report);
  await Bun.sleep(600);
  rt = await pendingTriggers(PR, 'new_report');
  check(
    'a second report while pending does not stack: still ONE pending, for report 1',
    rt.length === 1 && rt[0].source_ref === up1.id,
    rt,
  );
  r = await http('POST', `${REASS(PR)}/${rt[0].id}/done`, p1.token, {});
  check('lead closes it with no note (200)', r.status === 200 && r.body.data.done_note === null, r);
  const up3 = await uploadAndRead(
    AI,
    ownerA.token,
    PR,
    await pdf(['Triglycerides 210 mg/dL']),
    'application/pdf',
  );
  check('report 3 is read', up3.report?.processing_status === 'read', up3.report);
  rt = await waitFor(
    () => pendingTriggers(PR, 'new_report'),
    (x) => x.length > 0,
  );
  check(
    'after done, a new pending is queued for report 3',
    rt.length === 1 && rt[0].source_ref === up3.id,
    rt,
  );
  const unreadable = await uploadAndRead(
    AI,
    ownerA.token,
    PR,
    new Uint8Array([1, 2, 3]),
    'application/pdf',
  );
  check(
    'an unreadable upload ends failed',
    unreadable.report?.processing_status === 'failed',
    unreadable.report,
  );
  await Bun.sleep(600);
  rt = await pendingTriggers(PR, 'new_report');
  check(
    'and it queued nothing: the pending reassessment is still the one for report 3',
    rt.length === 1 && rt[0].source_ref === up3.id,
    rt,
  );

  // ═══ 11. Internal trigger route ═══════════════════════════════════════════════
  section('11. POST /internal/profiles/:profileId/reassessment-trigger (HMAC)');
  const TRIG = (pid: string) => `/internal/profiles/${pid}/reassessment-trigger`;
  const ref = `ref-${uuid()}`;
  const before11 = await snapshot(PS);
  r = await hmac(
    'POST',
    TRIG(PS),
    { reason: 'new_report', sourceRef: ref },
    { service: 'ai-content-service' },
  );
  check(
    'signed like the service: queued (200)',
    r.status === 200 && r.body.data.queued === true && !!r.body.data.id,
    r,
  );
  const qrow = (
    await sql`SELECT * FROM reassessment_trigger WHERE id = ${r.body.data.id}::uuid`
  )[0] as Json;
  check(
    'response = row: profile, reason, source_ref, status pending',
    r.body.data.profile_id === PS &&
      qrow.profile_id === PS &&
      qrow.reason === 'new_report' &&
      qrow.source_ref === ref &&
      qrow.status === 'pending' &&
      r.body.data.reason === 'new_report' &&
      r.body.data.source_ref === ref,
    { body: r.body.data, row: qrow },
  );
  check(
    'only the trigger table changed',
    sameKeys(changed(before11, await snapshot(PS)), ['reassessment_trigger']),
  );
  r = await hmac(
    'POST',
    TRIG(PS),
    { reason: 'new_report', sourceRef: 'another' },
    { service: 'ai-content-service' },
  );
  check(
    'again while pending: 200 queued=false, id null, still one row',
    r.status === 200 &&
      r.body.data.queued === false &&
      r.body.data.id === null &&
      (await triggers(PS)).length === 1,
    r,
  );
  r = await hmac(
    'POST',
    TRIG(PS),
    { reason: 'check_in', sourceRef: 'c1' },
    { service: 'scheduler' },
  );
  check(
    'a different reason queues its own (check_in)',
    r.status === 200 && r.body.data.queued === true && (await triggers(PS)).length === 2,
    r,
  );
  r = await hmac('POST', TRIG(PS), { reason: 'observation_period', sourceRef: 'x' });
  check('observation_period cannot be queued here (only the scan): 400', r.status === 400, r);
  r = await hmac('POST', TRIG(PS), { reason: 'new_report' });
  check('missing sourceRef -> 400', r.status === 400, r);
  r = await hmac('POST', TRIG(PS), { reason: 'new_report', sourceRef: 'x', extra: 1 });
  check('unknown field -> 400', r.status === 400, r);
  r = await hmac('POST', TRIG('not-a-uuid'), { reason: 'new_report', sourceRef: 'x' });
  check('profile id not a UUID -> 400', r.status === 400, r);
  r = await hmac('POST', TRIG(uuid()), { reason: 'new_report', sourceRef: 'x' });
  check('unknown profile -> 404', r.status === 404, r);
  r = await hmac('POST', TRIG(PI), { reason: 'new_report', sourceRef: 'x' });
  check(
    'inactive profile -> 404 and nothing queued',
    r.status === 404 && (await triggers(PI)).length === 0,
    r,
  );
  r = await hmac('POST', TRIG(PS), { reason: 'new_report', sourceRef: 'x' }, { omitHeaders: true });
  check('no HMAC headers -> 401', r.status === 401, r);
  r = await hmac(
    'POST',
    TRIG(PS),
    { reason: 'new_report', sourceRef: 'x' },
    { signature: 'f'.repeat(64) },
  );
  check('bad signature -> 401', r.status === 401, r);
  r = await hmac(
    'POST',
    TRIG(PS),
    { reason: 'new_report', sourceRef: 'x' },
    { timestamp: Date.now() - 10 * 60_000 },
  );
  check('stale timestamp -> 401', r.status === 401, r);
  r = await http('POST', TRIG(PS), ownerA.token, { reason: 'new_report', sourceRef: 'x' });
  check('a user JWT on the internal route -> 401', r.status === 401, r);
  check('none of the refusals queued anything', (await triggers(PS)).length === 2);

  // ═══ 12. GET /reassessments and POST .../done ═════════════════════════════════
  section('12. GET /profiles/:id/reassessments and POST .../:rid/done');
  r = await http('GET', REASS(PR), p1.token);
  check('lead lists all (200)', r.status === 200 && Array.isArray(r.body.data), r);
  const allRows = await triggers(PR);
  const ids = r.body.data.map((x: Json) => x.id);
  check(
    'count = DB rows, newest first',
    r.body.data.length === allRows.length &&
      ids.join() ===
        [...allRows]
          .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1))
          .map((x) => x.id)
          .join(),
    { api: ids.length, db: allRows.length },
  );
  check(
    'every field of every item equals its DB row',
    r.body.data.every(
      (x: Json) => rowDiff(x, allRows.find((d) => d.id === x.id) as Json).length === 0,
    ),
    r.body.data.flatMap((x: Json) => rowDiff(x, allRows.find((d) => d.id === x.id) as Json)),
  );
  r = await http('GET', `${REASS(PR)}?status=pending`, p2.token);
  const pendDb = await pendingTriggers(PR);
  check(
    'a non-lead member lists pending only: ids = DB pending',
    r.status === 200 &&
      r.body.data.length === pendDb.length &&
      r.body.data.every((x: Json) => x.status === 'pending' && pendDb.some((d) => d.id === x.id)),
    r,
  );
  r = await http('GET', `${REASS(PR)}?status=done`, admin.token);
  check(
    'an admin lists done only',
    r.status === 200 &&
      r.body.data.length === allRows.filter((t) => t.status === 'done').length &&
      r.body.data.every((x: Json) => x.status === 'done'),
    r,
  );
  const doneRow = allRows.find((t) => t.status === 'done') as Json;
  const pend = pendDb[0] as Json;
  check(
    'a done row: done_at, done_by = the lead user, note kept',
    doneRow.done_at !== null &&
      doneRow.done_by_user_id === p1.userId &&
      doneRow.resolved_by_review_id === null,
    doneRow,
  );

  section('12b. done: happy path and the matrix');
  const before12 = await snapshot(PR);
  r = await http('POST', `${REASS(PR)}/${pend.id}/done`, p1.token, {
    note: 'Reviewed with the new results.',
  });
  check('lead closes a pending one (200)', r.status === 200, r);
  const dRow = (
    await sql`SELECT * FROM reassessment_trigger WHERE id = ${pend.id}::uuid`
  )[0] as Json;
  check(
    'response = row, status done, done_by the lead, note, done_at within the last minute',
    rowDiff(r.body.data, dRow).length === 0 &&
      dRow.status === 'done' &&
      dRow.done_by_user_id === p1.userId &&
      dRow.done_note === 'Reviewed with the new results.' &&
      Date.now() - dRow.done_at.getTime() < 60_000,
    rowDiff(r.body.data, dRow),
  );
  check(
    'identity columns unchanged (reason, source_ref, created_at)',
    dRow.reason === pend.reason &&
      dRow.source_ref === pend.source_ref &&
      dRow.created_at.getTime() === pend.created_at.getTime(),
  );
  const aDone = (await audits(PR, 'reassessment_done')).find(
    (a) => a.metadata.reassessment_id === pend.id,
  ) as Json;
  check(
    'audit reassessment_done: lead seat, actor, reason, source_ref, note',
    aDone &&
      aDone.membership_id === mR1 &&
      aDone.actor_user_id === p1.userId &&
      aDone.metadata.reason === pend.reason &&
      aDone.metadata.note === 'Reviewed with the new results.',
    aDone,
  );
  check(
    'only the trigger row and the audit changed',
    sameKeys(changed(before12, await snapshot(PR)), ['reassessment_trigger', 'care_team_audit']),
    changed(before12, await snapshot(PR)),
  );
  r = await http('POST', `${REASS(PR)}/${pend.id}/done`, p1.token, {});
  check(
    'closing it again -> 409 ALREADY_DONE',
    r.status === 409 && r.body.error?.code === 'ALREADY_DONE',
    r,
  );

  // one more pending to test refusals against
  await hmac('POST', TRIG(PR), { reason: 'new_report', sourceRef: `neg-${uuid()}` });
  const target = (await pendingTriggers(PR))[0] as Json;
  check('(setup) a pending reassessment to refuse against', !!target);
  const REASS_OK = `${REASS(PR)}/${target.id}/done`;
  const beforeNeg = await snapshot(PR);
  r = await http('POST', REASS_OK, null, {});
  check('done: no token -> 401', r.status === 401, r.status);
  r = await http('POST', REASS_OK, ownerA.token, {});
  check('done: the account holder -> 403', r.status === 403, r);
  r = await http('POST', REASS_OK, p2.token, {});
  check(
    'done: a non-lead member -> 403',
    r.status === 403 && r.body.error?.code === 'FORBIDDEN',
    r,
  );
  r = await http('POST', REASS_OK, admin.token, {});
  check('done: an admin -> 403 (the lead decides)', r.status === 403, r);
  r = await http('POST', REASS_OK, p7.token, {});
  check('done: a stranger -> 404', r.status === 404, r);
  r = await http('POST', REASS_OK, ownerB.token, {});
  check('done: cross-tenant owner -> 404', r.status === 404, r);
  r = await http('POST', `${REASS(PS)}/${target.id}/done`, p1.token, {});
  check(
    "done: this reassessment under another of the lead's profiles -> 404 (scoped to the profile)",
    r.status === 404,
    r,
  );
  r = await http('POST', `${REASS(PR)}/${uuid()}/done`, p1.token, {});
  check('done: unknown id -> 404', r.status === 404, r);
  r = await http('POST', `${REASS(PR)}/nope/done`, p1.token, {});
  check('done: id not a UUID -> 400', r.status === 400, r);
  r = await http('POST', REASS_OK, p1.token, { note: '' });
  check('done: empty note -> 400', r.status === 400, r);
  r = await http('POST', REASS_OK, p1.token, { note: 'x'.repeat(2001) });
  check('done: note over 2000 -> 400', r.status === 400, r);
  r = await http('POST', REASS_OK, p1.token, { other: 1 });
  check('done: unknown field -> 400', r.status === 400, r);
  r = await malformedJson('POST', REASS_OK, p1.token);
  check('done: malformed JSON -> 400', r.status === 400, r);
  r = await http('POST', `${REASS(PI)}/${target.id}/done`, p1.token, {});
  check('done: inactive profile -> 404', r.status === 404, r);
  check(
    'no refusal changed a row',
    changed(beforeNeg, await snapshot(PR)).length === 0,
    changed(beforeNeg, await snapshot(PR)),
  );
  await expectRevoked(p9.account, 'POST', `${REASS(P9)}/${uuid()}/done`, {});

  section('12c. GET /reassessments negatives');
  r = await http('GET', REASS(PR), null);
  check('no token -> 401', r.status === 401, r.status);
  r = await http('GET', REASS(PR), ownerA.token);
  check('the account holder -> 403 (they are told nothing)', r.status === 403, r);
  r = await http('GET', REASS(PR), p7.token);
  check('a provider with no seat -> 404', r.status === 404, r);
  r = await http('GET', REASS(PR), ownerB.token);
  check('cross-tenant owner -> 404', r.status === 404, r);
  r = await http('GET', REASS(PB), p1.token);
  check('cross-tenant: the lead of PR reading PB -> 404', r.status === 404, r);
  r = await http('GET', REASS(uuid()), p1.token);
  check('unknown profile -> 404', r.status === 404, r);
  r = await http('GET', REASS('nope'), p1.token);
  check('profile id not a UUID -> 400', r.status === 400, r);
  r = await http('GET', `${REASS(PR)}?status=bogus`, p1.token);
  check('bad status filter -> 400', r.status === 400, r);
  r = await http('GET', REASS(PI), p1.token);
  check('inactive profile -> 404', r.status === 404, r);
  await expectRevoked(p8.account, 'GET', REASS(PR));
  const limited = await withPermissions(
    sup,
    await register('limited', 'w12ct'),
    ['profiles:read'],
    'w12ct',
  );
  r = await http('GET', REASS(PR), limited);
  check('a token without reassessment:read -> 403', r.status === 403, r);

  // ═══ 13. Outcome review: GET ═════════════════════════════════════════════════
  section('13. GET /profiles/:id/outcome-review: every figure equals the database');
  r = await hmac(
    'POST',
    '/internal/outcomes/compute',
    { periodStart: utc(-27), periodEnd: utc(0), profileId: PR },
    { service: 'scheduler' },
  );
  check(
    'outcome row computed through the real internal route (200)',
    r.status === 200 && r.body.data.created === 1,
    r,
  );
  const outRow = (
    await sql`SELECT id, profile_id, period_start::text AS period_start, period_end::text AS period_end, adherence_pct, check_in_count, rro_state, domain_statuses, plan_version, computed_at FROM profile_outcome WHERE profile_id = ${PR}::uuid`
  )[0] as Json;
  await hmac('POST', TRIG(PR), { reason: 'new_report', sourceRef: `pend-${uuid()}` });
  const before13 = await snapshot(PR);
  r = await http('GET', `${REVIEW(PR)}?history=3`, p1.token);
  check('lead reads the outcome review (200)', r.status === 200 && r.body.success === true, r);
  const rv = r.body.data as Json;
  check('GET changed nothing', changed(before13, await snapshot(PR)).length === 0);
  const st = await stateRow(PR);
  const planRow = (
    await sql`SELECT current_version FROM care_plans WHERE profile_id = ${PR}::uuid AND status = 'active'`
  )[0] as Json;
  check(
    'profile, stage, plan version, review_required equal the rows',
    rv.profile_id === PR &&
      rv.current_state === st.current_state &&
      rv.plan_version === planRow.current_version &&
      rv.review_required === st.review_required,
    { rv: [rv.current_state, rv.plan_version], st: st.current_state },
  );
  check(
    'outcomes: the stored profile_outcome row, every column',
    rv.outcomes.length === 1 && rowDiff(rv.outcomes[0], outRow).length === 0,
    rowDiff(rv.outcomes[0] ?? {}, outRow),
  );
  const ciDates = (
    await sql`SELECT check_in_date::text AS d FROM care_plan_check_in WHERE profile_id = ${PR}::uuid ORDER BY check_in_date`
  ).map((x) => x.d as string);
  const windowFrom = utc(-27);
  const inWindow = ciDates.filter((d) => d >= windowFrom && d <= utc(0));
  check(
    'adherence window = the last 28 days; check_in_count = DB count',
    rv.adherence.to === utc(0) &&
      rv.adherence.from === windowFrom &&
      rv.adherence.days === 28 &&
      rv.adherence.check_in_count === inWindow.length,
    rv.adherence,
  );
  r = await http('GET', `/profiles/${PR}/adherence?from=${windowFrom}&to=${utc(0)}`, ownerA.token);
  check(
    'adherence figures equal GET /adherence for the same window (V-W11-3 code)',
    r.status === 200 &&
      r.body.data.overall_pct === rv.adherence.overall_pct &&
      r.body.data.expected_total === rv.adherence.expected_total &&
      r.body.data.done_total === rv.adherence.done_total,
    { review: rv.adherence, route: r.body.data },
  );
  check(
    'adherence overall_pct is a real number here (tasks and check-ins exist)',
    typeof rv.adherence.overall_pct === 'number' && rv.adherence.overall_pct > 0,
  );
  // streak recomputed independently from the rows: today, -1, -2 are consecutive
  let streak = 0;
  for (let i = 0; ciDates.includes(utc(-i)); i++) streak++;
  check(
    'check-in streak = consecutive days ending today, recomputed from rows (3)',
    rv.check_in_streak.current_days === streak &&
      streak === 3 &&
      rv.check_in_streak.last_check_in_date === utc(0),
    { api: rv.check_in_streak, streak },
  );
  const clsDb = (
    await aiDb`SELECT * FROM rro_classifications WHERE id = ${cls.id}::uuid`
  )[0] as Json;
  check(
    'classification: the latest stored one (id, config version, suggested state)',
    rv.classification.available === true &&
      rv.classification.id === cls.id &&
      rv.classification.config_version === clsDb.config_version &&
      rv.classification.suggested_state === clsDb.suggested_state,
    rv.classification,
  );
  const domDb =
    await sql`SELECT * FROM rro_domain_state WHERE profile_id = ${PR}::uuid ORDER BY domain`;
  check(
    'domains: one entry per domain, baseline_status / confirmed score+status from rro_domain_state',
    domDb.every((d) => {
      const x = rv.domains.find((y: Json) => y.domain === d.domain);
      return (
        x &&
        x.baseline_status === d.baseline_status &&
        x.confirmed?.score === d.score &&
        x.confirmed?.status === d.status
      );
    }),
    rv.domains,
  );
  const metab = rv.domains.find((d: Json) => d.domain === 'metabolic');
  const clsMetab = clsDb.domain_scores?.domains?.metabolic;
  check(
    'metabolic: latest classification score/status = the ai-content row; trend vs baseline computed',
    metab.latest_classification.score === clsMetab.score &&
      metab.latest_classification.status === clsMetab.status &&
      metab.trend_vs_baseline === 'unchanged',
    { metab, clsMetab },
  );
  r = await http('GET', TR(PR), p1.token);
  check(
    'transition_review summary = GET transition-review (outcome, targets)',
    rv.transition_review.outcome === r.body.data.outcome &&
      rv.transition_review.forward_target === (r.body.data.forward?.target ?? null) &&
      rv.transition_review.step_back_target === (r.body.data.step_back?.target ?? null) &&
      rv.transition_review.blocked_by_count === r.body.data.blocked_by.length,
    { rv: rv.transition_review, tr: r.body.data.outcome },
  );
  check('open_red_flags: none on PR', rv.open_red_flags.length === 0);
  const pendNow = await pendingTriggers(PR);
  check(
    'reassessments: pending count and items = DB pending rows',
    rv.reassessments.pending_count === pendNow.length &&
      rv.reassessments.pending.length === pendNow.length &&
      rv.reassessments.pending.every((x: Json) => pendNow.some((d) => d.id === x.id)),
    rv.reassessments,
  );
  check('reviews: none yet', rv.reviews.length === 0);
  r = await http('GET', REVIEW(PR), admin.token);
  check('an admin reads it too (200)', r.status === 200, r.status);
  r = await http('GET', `${REVIEW(PR)}?history=0`, p2.token);
  check(
    'a non-lead member reads it (200), history=0 -> no reviews',
    r.status === 200 && r.body.data.reviews.length === 0,
    r.status,
  );

  // ═══ 14. Outcome review: POST ═════════════════════════════════════════════════
  section('14. POST /profiles/:id/outcome-review: the lead records a decision (append-only)');
  const stateBefore = await stateRow(PR);
  const decisions = [
    'continue',
    'adjust_plan',
    'step_back_review',
    'discharge_to_optimise_monitoring',
  ] as const;
  const created: Json[] = [];
  for (const [i, decision] of decisions.entries()) {
    const note = `Review ${i + 1}: ${decision}`;
    const b = await snapshot(PR);
    r = await http('POST', REVIEW(PR), p1.token, { decision, note });
    check(`${decision}: 201`, r.status === 201 && r.body.success === true, r);
    const row = (
      await sql`SELECT * FROM care_outcome_review WHERE id = ${r.body.data.id}::uuid`
    )[0] as Json;
    check(
      `${decision}: response = row, every column`,
      rowDiff(r.body.data, row).length === 0,
      rowDiff(r.body.data, row),
    );
    check(
      `${decision}: decision, note, reviewer = the lead, stage = confirmed stage, plan version`,
      row.decision === decision &&
        row.note === note &&
        row.reviewed_by_user_id === p1.userId &&
        row.rro_state === 'reverse' &&
        row.plan_version === planRow.current_version &&
        row.resolved_reassessment_id === null &&
        row.profile_id === PR,
    );
    check(
      `${decision}: only the review and the audit changed`,
      sameKeys(changed(b, await snapshot(PR)), ['care_outcome_review', 'care_team_audit']),
      changed(b, await snapshot(PR)),
    );
    const au = (await audits(PR, 'outcome_review')).find(
      (a) => a.metadata.review_id === row.id,
    ) as Json;
    check(
      `${decision}: audit outcome_review: lead seat, actor, decision, note`,
      au &&
        au.membership_id === mR1 &&
        au.actor_user_id === p1.userId &&
        au.metadata.decision === decision &&
        au.metadata.note === note,
      au,
    );
    created.push(row);
  }
  const rp = created[0].review_point as Json;
  check(
    'review_point stores what the lead was shown: stage, adherence, check-ins, streak, classification id, transition outcome, pending count',
    rp.current_state === 'reverse' &&
      rp.adherence_pct === rv.adherence.overall_pct &&
      rp.check_in_count === rv.adherence.check_in_count &&
      rp.check_in_streak_days === 3 &&
      rp.classification_id === cls.id &&
      rp.transition_outcome === rv.transition_review.outcome &&
      rp.reassessment_pending === pendNow.length &&
      rp.plan_version === planRow.current_version &&
      Array.isArray(rp.open_red_flag_ids) &&
      rp.open_red_flag_ids.length === 0 &&
      rp.domains.length === rv.domains.length,
    rp,
  );
  const stateAfter = await stateRow(PR);
  check(
    'a review never moves the stage or touches the state row',
    stateAfter.current_state === stateBefore.current_state &&
      stateAfter.updated_at.getTime() === stateBefore.updated_at.getTime(),
  );
  r = await http('GET', `${REVIEW(PR)}?history=2`, p2.token);
  check(
    'GET lists the most recent decisions, newest first, limited by history',
    r.body.data.reviews.length === 2 &&
      r.body.data.reviews[0].id === created[3].id &&
      r.body.data.reviews[1].id === created[2].id &&
      r.body.data.reviews.every(
        (x: Json) => rowDiff(x, created.find((c) => c.id === x.id) as Json).length === 0,
      ),
    r.body.data.reviews.map((x: Json) => x.decision),
  );

  section('14b. A review can close a pending reassessment in the same step');
  const pr1 = (await pendingTriggers(PR))[0] as Json;
  const b14 = await snapshot(PR);
  r = await http('POST', REVIEW(PR), p1.token, {
    decision: 'continue',
    note: 'Reviewed after the new report.',
    reassessment_id: pr1.id,
  });
  check(
    '201 with reassessment_id',
    r.status === 201 && r.body.data.resolved_reassessment_id === pr1.id,
    r,
  );
  const trow = (
    await sql`SELECT * FROM reassessment_trigger WHERE id = ${pr1.id}::uuid`
  )[0] as Json;
  check(
    'the reassessment is done, by the lead, resolved_by_review_id = the review',
    trow.status === 'done' &&
      trow.done_by_user_id === p1.userId &&
      trow.resolved_by_review_id === r.body.data.id &&
      trow.done_at !== null,
    trow,
  );
  check(
    'changed: review, trigger, audit only',
    sameKeys(changed(b14, await snapshot(PR)), [
      'care_outcome_review',
      'reassessment_trigger',
      'care_team_audit',
    ]),
    changed(b14, await snapshot(PR)),
  );
  r = await http('POST', REVIEW(PR), p1.token, {
    decision: 'continue',
    note: 'Again.',
    reassessment_id: pr1.id,
  });
  check(
    'naming a reassessment that is already done -> 409 ALREADY_DONE, no review stored',
    r.status === 409 && r.body.error?.code === 'ALREADY_DONE' && (await reviewsOf(PR)).length === 5,
    r,
  );
  r = await http('POST', REVIEW(PR), p1.token, {
    decision: 'continue',
    note: 'Again.',
    reassessment_id: uuid(),
  });
  check(
    'an unknown reassessment -> 404, no review stored',
    r.status === 404 && (await reviewsOf(PR)).length === 5,
    r,
  );
  const foreign = (await pendingTriggers(PS))[0] as Json;
  r = await http('POST', REVIEW(PR), p1.token, {
    decision: 'continue',
    note: 'Wrong profile.',
    reassessment_id: foreign.id,
  });
  check(
    "another profile's reassessment -> 404 and it stays pending",
    r.status === 404 &&
      (await sql`SELECT status FROM reassessment_trigger WHERE id = ${foreign.id}::uuid`)[0]
        ?.status === 'pending',
    r,
  );

  section('14c. Not blocked by an open red flag');
  r = await http('POST', `/profiles/${PR}/red-flags`, p1.token, {
    flag: 'severe_hypertension',
    note: 'BP 190/120.',
  });
  check('lead raises a red flag on PR (201)', r.status === 201, r);
  const prFlag = r.body.data.id as string;
  r = await http('POST', REVIEW(PR), p1.token, {
    decision: 'step_back_review',
    note: 'Flag open: review the plan.',
  });
  check('review with an open flag -> 201 (not CLINICAL_REVIEW_REQUIRED)', r.status === 201, r);
  const flagReview = (
    await sql`SELECT * FROM care_outcome_review WHERE id = ${r.body.data.id}::uuid`
  )[0] as Json;
  check(
    'review_point lists the open flag id',
    JSON.stringify(flagReview.review_point.open_red_flag_ids) === JSON.stringify([prFlag]),
    flagReview.review_point,
  );
  r = await http('GET', REVIEW(PR), p1.token);
  check(
    'GET shows the open flag (id, key, source, raised_at)',
    r.body.data.open_red_flags.length === 1 &&
      r.body.data.open_red_flags[0].id === prFlag &&
      r.body.data.open_red_flags[0].flag_key === 'severe_hypertension' &&
      r.body.data.open_red_flags[0].source === 'clinician' &&
      r.body.data.review_required === true,
    r.body.data.open_red_flags,
  );

  section('14d. Negative matrix of the outcome review');
  const okBody = { decision: 'continue', note: 'Negative case' };
  const bn = await snapshot(PR);
  const refuse = async (name: string, res: Awaited<ReturnType<typeof http>>, status: number) =>
    check(`${name} -> ${status}`, res.status === status, { status: res.status, body: res.body });
  await refuse('POST no token', await http('POST', REVIEW(PR), null, okBody), 401);
  await refuse(
    'POST garbage token',
    await http('POST', REVIEW(PR), 'garbage.token.value', okBody),
    401,
  );
  await refuse(
    'POST the account holder',
    await http('POST', REVIEW(PR), ownerA.token, okBody),
    403,
  );
  await refuse('POST a non-lead member', await http('POST', REVIEW(PR), p2.token, okBody), 403);
  await refuse('POST an admin', await http('POST', REVIEW(PR), admin.token, okBody), 403);
  await refuse(
    'POST a token without outcome_review:write',
    await http('POST', REVIEW(PR), limited, okBody),
    403,
  );
  await refuse('POST a stranger provider', await http('POST', REVIEW(PR), p7.token, okBody), 404);
  await refuse(
    'POST cross-tenant owner',
    await http('POST', REVIEW(PR), ownerB.token, okBody),
    404,
  );
  await refuse(
    'POST cross-tenant: lead of PR on PB',
    await http('POST', REVIEW(PB), p1.token, okBody),
    404,
  );
  await refuse('POST unknown profile', await http('POST', REVIEW(uuid()), p1.token, okBody), 404);
  await refuse('POST inactive profile', await http('POST', REVIEW(PI), p1.token, okBody), 404);
  await refuse(
    'POST profile id not a UUID',
    await http('POST', REVIEW('nope'), p1.token, okBody),
    400,
  );
  await refuse(
    'POST unknown decision',
    await http('POST', REVIEW(PR), p1.token, { decision: 'discharge', note: 'x' }),
    400,
  );
  await refuse(
    'POST missing decision',
    await http('POST', REVIEW(PR), p1.token, { note: 'x' }),
    400,
  );
  await refuse(
    'POST missing note',
    await http('POST', REVIEW(PR), p1.token, { decision: 'continue' }),
    400,
  );
  await refuse(
    'POST blank note',
    await http('POST', REVIEW(PR), p1.token, { decision: 'continue', note: '   ' }),
    400,
  );
  await refuse(
    'POST note over 2000 characters',
    await http('POST', REVIEW(PR), p1.token, { decision: 'continue', note: 'x'.repeat(2001) }),
    400,
  );
  await refuse(
    'POST reassessment_id not a UUID',
    await http('POST', REVIEW(PR), p1.token, { ...okBody, reassessment_id: 'x' }),
    400,
  );
  await refuse(
    'POST unknown field',
    await http('POST', REVIEW(PR), p1.token, { ...okBody, rro_state: 'optimise' }),
    400,
  );
  await refuse('POST malformed JSON', await malformedJson('POST', REVIEW(PR), p1.token), 400);
  await refuse('GET no token', await http('GET', REVIEW(PR), null), 401);
  await refuse('GET the account holder', await http('GET', REVIEW(PR), ownerA.token), 403);
  await refuse(
    'GET a token without outcome_review:read',
    await http('GET', REVIEW(PR), limited),
    403,
  );
  await refuse('GET a stranger provider', await http('GET', REVIEW(PR), p7.token), 404);
  await refuse('GET cross-tenant owner', await http('GET', REVIEW(PR), ownerB.token), 404);
  await refuse('GET cross-tenant: lead of PR on PB', await http('GET', REVIEW(PB), p1.token), 404);
  await refuse('GET unknown profile', await http('GET', REVIEW(uuid()), p1.token), 404);
  await refuse('GET inactive profile', await http('GET', REVIEW(PI), p1.token), 404);
  await refuse('GET profile id not a UUID', await http('GET', REVIEW('nope'), p1.token), 400);
  await refuse('GET history=-1', await http('GET', `${REVIEW(PR)}?history=-1`, p1.token), 400);
  await refuse('GET history=51', await http('GET', `${REVIEW(PR)}?history=51`, p1.token), 400);
  await refuse('GET history=abc', await http('GET', `${REVIEW(PR)}?history=abc`, p1.token), 400);
  await refuse('GET unknown query field', await http('GET', `${REVIEW(PR)}?x=1`, p1.token), 400);
  check(
    'no refusal changed a row',
    changed(bn, await snapshot(PR)).length === 0,
    changed(bn, await snapshot(PR)),
  );
  await expectRevoked(p9.account, 'POST', REVIEW(P9), okBody);
  await expectRevoked(p8.account, 'GET', REVIEW(PR));
  await clearRateLimit('outcome-review', p7.credentialId);
  let got429 = 0;
  for (let i = 1; i <= 125 && !got429; i++) {
    const x = await http('GET', REVIEW(PR), p7.token);
    if (x.status === 429) got429 = i;
  }
  check('rate limit: the 121st request in a minute -> 429', got429 === 121, got429);
  await clearRateLimit('outcome-review', p7.credentialId);

  // ═══ 15. Transition review gains reassessment_pending ═════════════════════════
  section('15. GET transition-review: reassessment_pending for the team, never for the owner');
  r = await http('GET', TR(PR), p1.token);
  const pendFinal = (await pendingTriggers(PR)).length;
  check(
    'lead: reassessment_pending = DB pending count; the existing keys are all still there',
    r.status === 200 &&
      r.body.data.reassessment_pending === pendFinal &&
      [
        'current_state',
        'evaluated_at',
        'outcome',
        'forward',
        'step_back',
        'blocked_by',
        'basis',
      ].every((k) => k in r.body.data),
    { got: r.body.data.reassessment_pending, db: pendFinal },
  );
  r = await http('GET', TR(PR), ownerA.token);
  check(
    'owner summary is unchanged: exactly current_state, evaluated_at, review_pending',
    Object.keys(r.body.data).sort().join() === 'current_state,evaluated_at,review_pending',
    r.body.data,
  );
  r = await http('GET', TR(PR), admin.token);
  check(
    'an admin sees reassessment_pending too',
    typeof r.body.data.reassessment_pending === 'number',
  );

  // ═══ 16. Observation-period scan (the test clock) ═════════════════════════════
  section('16. POST /internal/reassessment-scan (asOf is the TEST CLOCK, HMAC route only)');
  const SCAN = '/internal/reassessment-scan';
  const cfg = (await aiDb`SELECT config FROM rro_domain_config WHERE status = 'active'`)[0] as Json;
  const periodDays = cfg.config.observation_period_days as number;
  check(
    'the active ai-content config carries the observation period (90)',
    periodDays === 90,
    periodDays,
  );
  // PS: the lead confirms Reverse, so the profile is past intake with a real clinician transition.
  r = await http('POST', CONFIRM(PS), p1.token, {
    state: 'reverse',
    reason: 'Starting the observation period.',
  });
  check('PS: lead confirms Reverse (200)', r.status === 200, r);
  const tPS = await lastTransition(PS);
  const startPS = tPS.created_at as Date;
  const base16 = await snapshot(PS);
  const obsRows = () => triggers(PS, 'observation_period');
  r = await hmac('POST', SCAN, {}, { service: 'scheduler' });
  check(
    'scan with the real clock (200): shape and the period from ai-content',
    r.status === 200 &&
      r.body.data.observation_period_days === periodDays &&
      ['evaluated', 'due', 'queued', 'already_queued', 'not_due', 'no_reference'].every(
        (k) => typeof r.body.data[k] === 'number',
      ) &&
      typeof r.body.data.as_of === 'string',
    r,
  );
  check(
    'PS is not due on the real clock: no observation_period row',
    (await obsRows()).length === 0,
  );
  r = await hmac('POST', SCAN, { asOf: new Date(startPS.getTime() + 89 * DAY).toISOString() });
  check(
    'asOf day 89 (200): PS not due',
    r.status === 200 &&
      (await obsRows()).length === 0 &&
      r.body.data.as_of === new Date(startPS.getTime() + 89 * DAY).toISOString(),
    r,
  );
  check(
    'a scan that queued nothing for PS changed none of its rows',
    changed(base16, await snapshot(PS)).length === 0,
  );
  r = await hmac('POST', SCAN, { asOf: new Date(startPS.getTime() + 91 * DAY).toISOString() });
  check(
    'asOf day 91 (200): at least one queued, PS due',
    r.status === 200 && r.body.data.queued >= 1 && r.body.data.due >= 1,
    r,
  );
  const ob = await obsRows();
  check(
    'PS has ONE pending observation_period reassessment, source_ref = period:<start of the period>',
    ob.length === 1 &&
      ob[0].status === 'pending' &&
      ob[0].source_ref === `period:${startPS.toISOString()}` &&
      ob[0].profile_id === PS,
    ob,
  );
  check(
    'only the trigger table changed on PS',
    sameKeys(changed(base16, await snapshot(PS)), ['reassessment_trigger']),
  );
  const asOf91 = new Date(startPS.getTime() + 91 * DAY).toISOString();
  r = await hmac('POST', SCAN, { asOf: asOf91 });
  check(
    'scanning again queues nothing new for PS (idempotent)',
    r.status === 200 && (await obsRows()).length === 1,
    r,
  );
  const myIds = [PT, PL, PR, PS, PI, PB, P9];
  const intakeRows =
    await sql`SELECT * FROM reassessment_trigger WHERE reason = 'observation_period' AND profile_id = ANY(${[PT, PL, PI, PB, P9]}::uuid[])`;
  check(
    'profiles still at intake (PT, PL, PB, P9) and the inactive PI are never queued',
    intakeRows.length === 0,
    intakeRows,
  );
  // PR was confirmed and then reviewed (section 14) some minutes before PS was confirmed: at PS + 91
  // days it is due, and its period starts at its LAST REVIEW, not at its stage change.
  const prObs = await triggers(PR, 'observation_period');
  const lastPrReview = (await reviewsOf(PR)).at(-1) as Json;
  check(
    'PR: one observation_period reassessment whose period starts at its last outcome review, not at its stage change',
    prObs.length === 1 &&
      prObs[0].source_ref === `period:${lastPrReview.created_at.toISOString()}` &&
      prObs[0].source_ref !== `period:${tPR.created_at.toISOString()}`,
    prObs,
  );

  // Close it, scan again: the same period is not queued twice.
  r = await http('POST', `${REASS(PS)}/${ob[0].id}/done`, p1.token, {
    note: 'Observation period reviewed.',
  });
  check('lead closes the observation-period reassessment (200)', r.status === 200, r);
  r = await hmac('POST', SCAN, { asOf: asOf91 });
  check(
    'after done, a repeat scan of the same period queues nothing (one per period)',
    r.status === 200 && (await obsRows()).length === 1 && (await obsRows())[0].status === 'done',
    r,
  );

  // A review restarts the period: the next one is 90 days after the review.
  r = await http('POST', REVIEW(PS), p1.token, {
    decision: 'continue',
    note: 'Continue; restart the observation period.',
  });
  check('PS: lead records an outcome review (201)', r.status === 201, r);
  const revPS = (await reviewsOf(PS))[0] as Json;
  const rAt = (revPS.created_at as Date).getTime();
  const mid = new Date((startPS.getTime() + rAt) / 2 + 90 * DAY).toISOString(); // due by the transition, not by the review
  r = await hmac('POST', SCAN, { asOf: mid });
  check(
    'between (transition + 90d) and (review + 90d): not due, because the review restarted the period',
    r.status === 200 && (await obsRows()).length === 1,
    r,
  );
  r = await hmac('POST', SCAN, { asOf: new Date(rAt + 91 * DAY).toISOString() });
  const obs2 = await obsRows();
  check(
    '91 days after the review: a new observation_period reassessment, source_ref = period:<review time>',
    r.status === 200 &&
      obs2.length === 2 &&
      obs2[1].status === 'pending' &&
      obs2[1].source_ref === `period:${revPS.created_at.toISOString()}`,
    obs2,
  );

  section('16b. The scan route: negatives');
  const base16b = await snapshot(PS);
  r = await hmac('POST', SCAN, {}, { omitHeaders: true });
  check('no HMAC headers -> 401', r.status === 401, r);
  r = await hmac('POST', SCAN, {}, { signature: '0'.repeat(64) });
  check('bad signature -> 401', r.status === 401, r);
  r = await hmac('POST', SCAN, {}, { timestamp: Date.now() - 10 * 60_000 });
  check('stale timestamp -> 401', r.status === 401, r);
  r = await http('POST', SCAN, p1.token, { asOf: asOf91 });
  check('a user token (even the lead) cannot use the test clock: 401', r.status === 401, r);
  r = await http('POST', SCAN, admin.token, { asOf: asOf91 });
  check('an admin token cannot either: 401', r.status === 401, r);
  r = await hmac('POST', SCAN, { asOf: 'tomorrow' });
  check('asOf not an ISO instant -> 400', r.status === 400, r);
  r = await hmac('POST', SCAN, { now: asOf91 });
  check('unknown field -> 400', r.status === 400, r);
  check('no refusal changed a row', changed(base16b, await snapshot(PS)).length === 0);
  void myIds;

  // ═══ 17. Constraint probes (commented direct SQL: statements the database must refuse) ═══
  section('17. Constraint probes: the database refuses what the service would never send');
  // These are deliberate violations to prove the CHECKs, indexes and triggers exist; they are not setup.
  const refuses = async (name: string, run: () => Promise<unknown>, pattern: RegExp) => {
    let msg = '';
    try {
      await run();
    } catch (e) {
      msg = String((e as Error).message ?? e);
    }
    check(`DB refuses: ${name}`, pattern.test(msg), msg || 'it succeeded');
  };
  const rid = created[0].id as string;
  await refuses(
    'UPDATE on care_outcome_review (append-only)',
    () => sql`UPDATE care_outcome_review SET note = 'edited' WHERE id = ${rid}::uuid`,
    /append-only/,
  );
  await refuses(
    'DELETE on care_outcome_review (append-only)',
    () => sql`DELETE FROM care_outcome_review WHERE id = ${rid}::uuid`,
    /append-only/,
  );
  await refuses(
    'a decision outside the vocabulary',
    () =>
      sql`INSERT INTO care_outcome_review (profile_id, decision, note, reviewed_by_user_id, rro_state, review_point) VALUES (${PR}::uuid, 'discharge', 'x', ${p1.userId}::uuid, 'reverse', '{}'::jsonb)`,
    /care_outcome_review_decision_check/,
  );
  await refuses(
    'a blank note',
    () =>
      sql`INSERT INTO care_outcome_review (profile_id, decision, note, reviewed_by_user_id, rro_state, review_point) VALUES (${PR}::uuid, 'continue', '   ', ${p1.userId}::uuid, 'reverse', '{}'::jsonb)`,
    /care_outcome_review_note_check/,
  );
  await refuses(
    'a note over 2000 characters',
    () =>
      sql`INSERT INTO care_outcome_review (profile_id, decision, note, reviewed_by_user_id, rro_state, review_point) VALUES (${PR}::uuid, 'continue', ${'x'.repeat(2001)}, ${p1.userId}::uuid, 'reverse', '{}'::jsonb)`,
    /care_outcome_review_note_check/,
  );
  await refuses(
    'a review without review_point',
    () =>
      sql`INSERT INTO care_outcome_review (profile_id, decision, note, reviewed_by_user_id, rro_state) VALUES (${PR}::uuid, 'continue', 'x', ${p1.userId}::uuid, 'reverse')`,
    /review_point/,
  );
  const doneId = (await triggers(PR)).find((t) => t.status === 'done')?.id as string;
  const pendId = (await pendingTriggers(PR))[0]?.id as string;
  await refuses(
    'DELETE on reassessment_trigger',
    () => sql`DELETE FROM reassessment_trigger WHERE id = ${doneId}::uuid`,
    /append-only/,
  );
  await refuses(
    'done -> pending',
    () =>
      sql`UPDATE reassessment_trigger SET status = 'pending', done_at = NULL, done_by_user_id = NULL WHERE id = ${doneId}::uuid`,
    /only pending -> done/,
  );
  await refuses(
    'changing the reason of a pending row',
    () => sql`UPDATE reassessment_trigger SET reason = 'check_in' WHERE id = ${pendId}::uuid`,
    /only pending -> done/,
  );
  await refuses(
    'done without who and when',
    () => sql`UPDATE reassessment_trigger SET status = 'done' WHERE id = ${pendId}::uuid`,
    /reassessment_trigger_done_check/,
  );
  await refuses(
    'a reason outside the vocabulary',
    () =>
      sql`INSERT INTO reassessment_trigger (profile_id, reason, source_ref) VALUES (${PR}::uuid, 'whim', 'x')`,
    /reassessment_trigger_reason_check/,
  );
  await refuses(
    'a second pending of the same reason (partial unique index)',
    () =>
      sql`INSERT INTO reassessment_trigger (profile_id, reason, source_ref) VALUES (${PS}::uuid, 'new_report', 'dup')`,
    /reassessment_trigger_one_pending_idx/,
  );
  await refuses(
    'the same observation period twice (partial unique index)',
    () =>
      sql`INSERT INTO reassessment_trigger (profile_id, reason, source_ref, status, done_at, done_by_user_id) VALUES (${PS}::uuid, 'observation_period', ${obs2[0].source_ref}, 'done', now(), ${p1.userId}::uuid)`,
    /reassessment_trigger_period_once_idx/,
  );
  await refuses(
    'a pending row that already has done fields',
    () =>
      sql`INSERT INTO reassessment_trigger (profile_id, reason, source_ref, done_at) VALUES (${PL}::uuid, 'check_in', 'y', now())`,
    /reassessment_trigger_done_check/,
  );

  // ═══ 18. PHI access log ═══════════════════════════════════════════════════════
  section('18. phi_access_log: one row per call, refusals included');
  await Bun.sleep(700);
  for (const [action, pid] of [
    ['outcome_review.access', PR],
    ['reassessment.access', PR],
  ] as const) {
    const rows =
      await sql`SELECT * FROM phi_access_log WHERE profile_id = ${pid}::uuid AND action = ${action}`;
    check(
      `${action}: rows exist for success and refusals, success flag consistent with status`,
      rows.length > 10 &&
        rows.some((x) => x.success) &&
        rows.some((x) => !x.success) &&
        rows.every((x) => x.success === x.status_code < 400 && x.purpose === 'care_delivery'),
      { n: rows.length },
    );
  }
  const careTeamLog =
    await sql`SELECT * FROM phi_access_log WHERE profile_id = ${PT}::uuid AND action = 'care_team.access' AND path LIKE '%/care-team/change'`;
  check(
    'care-team change: audited, with refusals (403/404/429)',
    careTeamLog.some((x) => x.status_code === 200) &&
      careTeamLog.some((x) => x.status_code === 403) &&
      careTeamLog.some((x) => x.status_code === 404),
    careTeamLog.map((x) => x.status_code),
  );

  section('19. Permissions are seeded, not migrated (D11)');
  const ownerPerms = JSON.parse(
    Buffer.from(ownerA.token.split('.')[1] as string, 'base64url').toString(),
  ).permissions as string[];
  const leadPerms = JSON.parse(
    Buffer.from(p1.token.split('.')[1] as string, 'base64url').toString(),
  ).permissions as string[];
  check(
    'provider tokens carry the four new permissions',
    [
      'outcome_review:read',
      'outcome_review:write',
      'reassessment:read',
      'reassessment:resolve',
    ].every((x) => leadPerms.includes(x)),
    leadPerms,
  );
  check(
    'the account holder holds none of them',
    !ownerPerms.some((x) => x.startsWith('outcome_review:') || x.startsWith('reassessment:')),
    ownerPerms,
  );
} finally {
  await aiDb`DELETE FROM rro_classifications WHERE profile_id = ANY(${profiles}::uuid[])`.catch(
    () => {},
  );
  await aiDb`DELETE FROM intake_submissions WHERE profile_id = ANY(${profiles}::uuid[])`.catch(
    () => {},
  );
}
await finish();
