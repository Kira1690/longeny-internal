import crypto from 'node:crypto';
/**
 * Schema-level tests for the Week 10 care team and care plan tables, under the testing
 * improvement principle (prep/testing/README.md): the accounts, providers, profiles, lead
 * memberships and care plans below are all created through the real routes, with real tokens
 * from auth-service. What is under test is the database's own rules — the partial unique
 * indexes — and the deactivation sweep, which is driven through the real DELETE /profiles/:id.
 *
 * Direct INSERTs below are CONSTRAINT PROBES (the database refusing or accepting a row the
 * routes would never write); each one says so. Everything else is a read-only SELECT.
 *
 * Covers test plan 1.2–1.5 and 2.9 (prep/testing/week-10-care-team-tests.md).
 *
 * Run:
 *   set -a; source .env; set +a
 *   bun run apps/user-provider-service/test/care-team-schema.e2e.ts
 *
 * Needs auth-service (AUTH_URL) and user-provider-service (TEST_BASE_URL). Re-runnable: every
 * run registers its own accounts and removes only the probe rows it inserted.
 */
import { withUrgentLine } from '../../../testing/real-api.js';
import {
  http,
  AUTH,
  type Json,
  UP,
  addTeamMember,
  check,
  createProfile,
  deactivateProfile,
  expectRevoked,
  finish,
  loginSuperAdmin,
  makeAdmin,
  makeProvider,
  register,
  requireServices,
  section,
  selfProfileId,
  core as sql,
  userRowId,
  waitFor,
  withPermissions,
} from '../../../testing/real-api.js';

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
]);

/** The Postgres error code a probe insert fails with, or null when it succeeds. */
async function failureCode(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (err) {
    return (err as { code?: string }).code ?? 'unknown';
  }
}
const UNIQUE_VIOLATION = '23505';

// ── Fixture: all through real routes ─────────────────────────────────────────

section('setup through real routes');
const sup = await loginSuperAdmin();
const owner = await register('owner', 'ctschema');
const stranger = await register('stranger', 'ctschema');
const limited = await register('limited', 'ctschema');
const admin = await makeAdmin('admin', 'ctschema');
const p1 = await makeProvider('p1', 'ctschema', { superToken: sup });
const p2 = await makeProvider('p2', 'ctschema', { superToken: sup });
const accountId = await userRowId(owner.credentialId);
const selfId = await selfProfileId(owner.token);
await selfProfileId(stranger.token);
await selfProfileId(limited.token);

const profileA = (await createProfile(owner.token, 'Ramesh')).id;
const profileB = (await createProfile(owner.token, 'Sunita')).id;
check('two dependent profiles created through POST /profiles', Boolean(profileA && profileB));

// The first member of a team is its lead; an admin proposes it, the account holder confirms.
const leadA = await http('POST', `/profiles/${profileA}/care-team`, admin.token, {
  providerId: p1.providerId,
  role: 'lead',
});
check('admin proposes p1 as lead of A (201)', leadA.status === 201, leadA.body);
const consentA = await http(
  'POST',
  `/profiles/${profileA}/care-team/${leadA.body?.data?.id}/consent`,
  owner.token,
);
check('owner confirms the lead (active)', consentA.body?.data?.status === 'active', consentA.body);
await addTeamMember(profileB, p2, 'lead', admin.token, owner.token);

const probeMembers: string[] = [];
const probePlans: string[] = [];
const [p3, p4, adminUser] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];

/** PROBE: a care_team_member row the routes would refuse (the index is what is under test). */
async function probeMember(
  profileId: string,
  providerUserId: string,
  opts: { role?: string; isLead?: boolean; status?: string } = {},
) {
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO care_team_member (profile_id, provider_user_id, role, is_lead, status, added_by)
    VALUES (${profileId}::uuid, ${providerUserId}::uuid, ${opts.role ?? 'doctor'}::care_team_role,
            ${opts.isLead ?? false}, ${opts.status ?? 'active'}::care_team_status,
            ${adminUser}::uuid)
    RETURNING id
  `;
  probeMembers.push(row?.id as string);
  return row;
}
/** PROBE: a care_plans row with a chosen status. */
async function probePlan(profileId: string, status: string) {
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO care_plans (profile_id, status, created_by)
    VALUES (${profileId}::uuid, ${status}::care_plan_status, ${p1.userId}::uuid)
    RETURNING id
  `;
  probePlans.push(row?.id as string);
  return row;
}

// The real lead drafts and approves the active plan on A and on B.
const planContent = withUrgentLine({
  title: 'Schema plan',
  items: [{ item_key: 'morning_walk', label: 'Morning walk', frequency: 'daily', target_count: 1 }],
});
async function realActivePlan(profileId: string, leadToken: string) {
  const created = await http('POST', `/profiles/${profileId}/care-plans`, leadToken, planContent);
  const approved = await http(
    'POST',
    `/profiles/${profileId}/care-plans/${created.body?.data?.id}/approve`,
    leadToken,
  );
  check(
    'lead drafts and approves an active plan',
    created.status === 201 && approved.status === 200 && approved.body?.data?.status === 'active',
    { created: created.body, approved: approved.body },
  );
  return created.body?.data?.id as string;
}
const activePlanA = await realActivePlan(profileA, p1.token);
const activePlanB = await realActivePlan(profileB, p2.token);

try {
  // ── 1.2 one active lead per profile ────────────────────────────────────────

  section('1.2 One active lead per profile');
  const [leadRow] = await sql`
    SELECT status, is_lead, provider_user_id FROM care_team_member WHERE id = ${leadA.body?.data?.id}::uuid`;
  check(
    'the lead created through the route is stored active with the provider users.id',
    leadRow?.status === 'active' &&
      leadRow?.is_lead === true &&
      leadRow?.provider_user_id === p1.userId,
    leadRow,
  );
  check(
    'second active lead on the same profile is rejected by the index',
    (await failureCode(() => probeMember(profileA, p2.userId, { role: 'lead', isLead: true }))) ===
      UNIQUE_VIOLATION,
  );
  check(
    'the same second lead is refused by the route too (409), so the index is a second line',
    (
      await http('POST', `/profiles/${profileA}/care-team`, admin.token, {
        providerId: p2.providerId,
        role: 'lead',
      })
    ).status === 409,
  );
  check(
    'a lead on a different profile is allowed (the real lead of B exists)',
    (
      await sql`SELECT 1 FROM care_team_member WHERE profile_id = ${profileB}::uuid AND is_lead AND status = 'active'`
    ).length === 1,
  );
  check(
    'a pending lead does not count against the one-lead rule',
    (await failureCode(() =>
      probeMember(profileA, p3, { role: 'lead', isLead: true, status: 'pending_consent' }),
    )) === null,
  );

  // ── 1.3 one live seat per provider per profile ─────────────────────────────

  section('1.3 Same provider twice on one profile');
  check(
    'a second non-removed seat for the same provider is rejected',
    (await failureCode(() => probeMember(profileA, p1.userId, { role: 'nutrition' }))) ===
      UNIQUE_VIOLATION,
  );
  const coach = await probeMember(profileA, adminUser, { role: 'coach', status: 'removed' });
  check(
    'a removed seat does not block re-adding the same provider',
    (await failureCode(() => probeMember(profileA, adminUser, { role: 'coach' }))) === null,
    coach,
  );

  // ── 1.4 one active care plan per profile ───────────────────────────────────

  section('1.4 One active care plan per profile');
  check(
    'second active plan on the same profile is rejected',
    (await failureCode(() => probePlan(profileA, 'active'))) === UNIQUE_VIOLATION,
  );
  check(
    'and the route refuses a second open plan too (409)',
    (await http('POST', `/profiles/${profileA}/care-plans`, p1.token, planContent)).status === 409,
  );
  check(
    'draft and archived plans alongside the active one are allowed',
    (await failureCode(() => probePlan(profileA, 'draft'))) === null &&
      (await failureCode(() => probePlan(profileA, 'archived'))) === null,
  );
  check(
    'an active plan on another profile exists (B, created through the route)',
    (await sql`SELECT 1 FROM care_plans WHERE id = ${activePlanB}::uuid AND status = 'active'`)
      .length === 1,
  );

  // ── 1.5 (care_plan_id, version) unique ─────────────────────────────────────

  section('1.5 Plan version uniqueness');
  const planOfB = activePlanB;
  const addVersion = (version: number) => sql`
    INSERT INTO care_plan_versions (care_plan_id, version, title, created_by)
    VALUES (${planOfB}::uuid, ${version}, 'Plan', ${p2.userId}::uuid)
  `;
  check(
    'duplicate (care_plan_id, version) is rejected (version 1 exists from the real approve)',
    (await failureCode(() => addVersion(1))) === UNIQUE_VIOLATION,
  );
  check('the next version is allowed (probe)', (await failureCode(() => addVersion(2))) === null);
  await sql`DELETE FROM care_plan_versions WHERE care_plan_id = ${planOfB}::uuid AND version = 2`;

  // ── 2.9 deactivation ends the team and archives the plan ───────────────────

  section('2.9 Deactivating a profile through DELETE /profiles/:id');
  const before = await sql`
    SELECT status FROM care_team_member WHERE profile_id = ${profileA}::uuid`;
  check(
    'fixture holds live memberships before deactivation',
    before.some((m) => m.status === 'active') && before.some((m) => m.status === 'pending_consent'),
    before,
  );
  const tasksBefore = await sql`
    SELECT status FROM care_plan_task WHERE profile_id = ${profileA}::uuid`;
  check(
    'the approved plan produced active task rows to be superseded',
    tasksBefore.length === 1 && tasksBefore[0]?.status === 'active',
    tasksBefore,
  );
  const otherBefore = await sql`
    SELECT id, status, updated_at FROM care_team_member WHERE profile_id = ${profileB}::uuid`;
  const auditBeforeDeactivate = await sql`
    SELECT action FROM care_team_audit WHERE profile_id = ${profileA}::uuid`;

  // negative matrix first: none of these may change anything
  let r = await http('DELETE', `/profiles/${profileA}`, null);
  check('no token -> 401', r.status === 401, r);
  r = await http('DELETE', `/profiles/${profileA}`, stranger.token);
  check('another account -> 404 (cross-tenant)', r.status === 404, r);
  r = await http('DELETE', `/profiles/${profileA}`, p1.token);
  check(
    'the lead provider is not the owner -> 403/404, never 200',
    r.status === 403 || r.status === 404,
    r,
  );
  const limitedToken = await withPermissions(sup, limited, ['profiles:read'], 'ctschema');
  r = await http('DELETE', `/profiles/${profileA}`, limitedToken);
  check('token without profiles:write -> 403', r.status === 403, r);
  r = await http('DELETE', '/profiles/not-a-uuid', owner.token);
  check('malformed profile id -> 400', r.status === 400, r);
  r = await http('DELETE', `/profiles/${crypto.randomUUID()}`, owner.token);
  check('unknown profile id -> 404', r.status === 404, r);
  r = await http('DELETE', `/profiles/${selfId}`, owner.token);
  check('the self profile cannot be deactivated -> 400', r.status === 400, r);
  await expectRevoked(owner, 'DELETE', `/profiles/${profileA}`);
  check(
    'none of the refused attempts changed the profile or the team',
    (await sql`SELECT status FROM profiles WHERE id = ${profileA}::uuid`)[0]?.status === 'active' &&
      (
        await sql`SELECT 1 FROM care_team_member WHERE profile_id = ${profileA}::uuid AND status <> 'removed'`
      ).length === before.filter((m) => m.status !== 'removed').length,
  );

  const result = await http('DELETE', `/profiles/${profileA}`, owner.token);
  check(
    'DELETE returns 200 with status inactive and the profile id',
    result.status === 200 &&
      result.body?.data?.status === 'inactive' &&
      result.body?.data?.id === profileA,
    result.body,
  );
  const [prof] = await sql`SELECT status FROM profiles WHERE id = ${profileA}::uuid`;
  check('the profile row is inactive', prof?.status === 'inactive', prof);

  const live = await sql`
    SELECT id FROM care_team_member WHERE profile_id = ${profileA}::uuid AND status <> 'removed'`;
  check('no active or pending membership survives', live.length === 0, live);

  const ended = await sql`
    SELECT removed_reason, removed_by, removed_at FROM care_team_member
     WHERE profile_id = ${profileA}::uuid AND removed_reason = 'profile_deactivated'`;
  check(
    'ended memberships carry reason profile_deactivated, the caller and a timestamp',
    ended.length === 3 &&
      ended.every((m) => m.removed_by === accountId && m.removed_at instanceof Date),
    ended,
  );

  const audit = await sql`
    SELECT action, actor_user_id, metadata FROM care_team_audit
     WHERE profile_id = ${profileA}::uuid AND action = 'removed'`;
  check(
    'one removed audit row per ended membership, actor is the caller, reason in metadata',
    audit.length === 3 &&
      audit.every(
        (a) => a.actor_user_id === accountId && a.metadata?.reason === 'profile_deactivated',
      ),
    audit,
  );
  const auditAll =
    await sql`SELECT action FROM care_team_audit WHERE profile_id = ${profileA}::uuid`;
  check(
    'the earlier rows (added, consented) are untouched: only removed rows were appended',
    auditAll.length === auditBeforeDeactivate.length + 3,
    { before: auditBeforeDeactivate.length, after: auditAll.length },
  );

  const plans = await sql`SELECT id, status FROM care_plans WHERE profile_id = ${profileA}::uuid`;
  check(
    'the active plan is archived, none left active',
    plans.every((p) => p.status !== 'active') &&
      plans.length === 3 &&
      plans.find((p) => p.id === activePlanA)?.status === 'archived',
    plans,
  );
  const tasksAfter =
    await sql`SELECT status FROM care_plan_task WHERE profile_id = ${profileA}::uuid`;
  check(
    'the plan tasks end with it (superseded)',
    tasksAfter.length === 1 && tasksAfter[0]?.status === 'superseded',
    tasksAfter,
  );

  const other = await sql`
    SELECT id, status, updated_at FROM care_team_member WHERE profile_id = ${profileB}::uuid`;
  const otherPlans = await sql`SELECT status FROM care_plans WHERE profile_id = ${profileB}::uuid`;
  check(
    'another profile on the same account is untouched (team row identical, plan still active)',
    other.length === 1 &&
      other[0]?.status === 'active' &&
      JSON.stringify(other) === JSON.stringify(otherBefore) &&
      otherPlans.some((p) => p.status === 'active'),
    { other, otherPlans },
  );

  const phi = await waitFor(
    () => sql`SELECT status_code, success FROM phi_access_log
               WHERE profile_id = ${profileA}::uuid AND method = 'DELETE'`,
    (rows) => rows.length >= 8,
  );
  check(
    'every DELETE attempt, refusals included, left a PHI audit row',
    phi.filter((x) => x.status_code === 200).length === 1 &&
      phi.some((x) => x.status_code === 404) &&
      phi.some((x) => x.status_code === 403) &&
      phi.some((x) => x.status_code === 401),
    phi.map((x) => x.status_code),
  );

  const again = await deactivateProfile(owner.token, profileA);
  const auditAgain = await sql`SELECT 1 FROM care_team_audit WHERE profile_id = ${profileA}::uuid`;
  check(
    'deactivating twice is idempotent (200) and writes no extra audit',
    again.status === 200 && auditAgain.length === auditAll.length,
    { status: again.status, rows: auditAgain.length },
  );
  r = await http('GET', `/profiles/${profileA}/care-team`, owner.token);
  check('the deactivated profile is gone from the team route (404)', r.status === 404, r);
  r = await http('GET', `/profiles/${profileA}`, owner.token);
  check('and from the profile route (404)', r.status === 404, r);
} finally {
  // Cleanup: only the probe rows this run inserted by hand.
  if (probeMembers.length > 0)
    await sql`DELETE FROM care_team_member WHERE id = ANY(${probeMembers}::uuid[])`.catch(() => {});
  if (probePlans.length > 0)
    await sql`DELETE FROM care_plans WHERE id = ANY(${probePlans}::uuid[])`.catch(() => {});
  await finish();
}
