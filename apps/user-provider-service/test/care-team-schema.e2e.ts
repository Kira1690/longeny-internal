/**
 * Schema-level tests for the Week 10 care team and care plan tables.
 *
 * No routes exist yet, so rows go in directly. What is under test is the
 * database's own rules — the partial unique indexes — and the deactivation
 * hook, which is the one piece of service behaviour this card ships.
 *
 * Covers test plan 1.2–1.5 and 2.9
 * (prep/testing/week-10-care-team-tests.md).
 *
 * Real PostgreSQL, no mocks. Requires the 0005 migration applied
 * (`bun run db:migrate`).
 *
 * Run:
 *   set -a; source .env; set +a
 *   bun run apps/user-provider-service/test/care-team-schema.e2e.ts
 *
 * Re-runnable: every run creates its own account, profiles and providers and
 * removes them at the end.
 *
 * Exits non-zero if any check fails.
 */
import crypto from 'node:crypto';
import postgres from 'postgres';
import type { MailerService } from '../src/services/mailer.service.js';
import { ProfileService } from '../src/services/profile.service.js';

const DB_URL = process.env.CORE_DATABASE_URL;
if (!DB_URL) {
  console.error('CORE_DATABASE_URL missing — did you `source .env`?');
  process.exit(1);
}

const sql = postgres(DB_URL);
// deactivateProfile never sends mail, so the mailer is never touched.
const service = new ProfileService(
  process.env.ENCRYPTION_KEY ?? 'x'.repeat(32),
  null as unknown as MailerService,
);

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean, detail?: unknown) {
  if (condition) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
  }
}

/** The Postgres error code an insert fails with, or null when it succeeds. */
async function failureCode(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (err) {
    return (err as { code?: string }).code ?? 'unknown';
  }
}

const UNIQUE_VIOLATION = '23505';

// ── Fixture ──────────────────────────────────────────────────────────────────

const authId = crypto.randomUUID();
const [account] = await sql<{ id: string }[]>`
  INSERT INTO users (auth_id, email, first_name, last_name)
  VALUES (${authId}::uuid, ${`care-team-${authId}@longeny.com`}, 'Care', 'Owner')
  RETURNING id
`;
const accountId = account.id;

async function makeProfile(firstName: string, isSelf = false) {
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO profiles (account_user_id, relation, is_self, first_name)
    VALUES (${accountId}::uuid, ${isSelf ? 'self' : 'father'}, ${isSelf}, ${firstName})
    RETURNING id
  `;
  return row.id;
}

const profileA = await makeProfile('Ramesh');
const profileB = await makeProfile('Sunita');
const [p1, p2, p3] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
const adminUser = crypto.randomUUID();

function addMember(
  profileId: string,
  providerId: string,
  opts: { role?: string; isLead?: boolean; status?: string } = {},
) {
  return sql<{ id: string }[]>`
    INSERT INTO care_team_member (profile_id, provider_user_id, role, is_lead, status, added_by)
    VALUES (${profileId}::uuid, ${providerId}::uuid, ${opts.role ?? 'doctor'}::care_team_role,
            ${opts.isLead ?? false}, ${opts.status ?? 'active'}::care_team_status,
            ${adminUser}::uuid)
    RETURNING id
  `;
}

function addPlan(profileId: string, status: string) {
  return sql<{ id: string }[]>`
    INSERT INTO care_plans (profile_id, status, created_by)
    VALUES (${profileId}::uuid, ${status}::care_plan_status, ${p1}::uuid)
    RETURNING id
  `;
}

try {
  // ── 1.2 one active lead per profile ────────────────────────────────────────

  console.log('\n1.2 One active lead per profile');
  await addMember(profileA, p1, { role: 'lead', isLead: true });
  check(
    'second active lead on the same profile is rejected',
    (await failureCode(() => addMember(profileA, p2, { role: 'lead', isLead: true }))) ===
      UNIQUE_VIOLATION,
  );
  check(
    'a lead on a different profile is allowed',
    (await failureCode(() => addMember(profileB, p2, { role: 'lead', isLead: true }))) === null,
  );
  check(
    'a pending lead does not count against the one-lead rule',
    (await failureCode(() =>
      addMember(profileA, p3, { role: 'lead', isLead: true, status: 'pending_consent' }),
    )) === null,
  );

  // ── 1.3 one live seat per provider per profile ─────────────────────────────

  console.log('\n1.3 Same provider twice on one profile');
  check(
    'a second non-removed seat for the same provider is rejected',
    (await failureCode(() => addMember(profileA, p1, { role: 'nutrition' }))) === UNIQUE_VIOLATION,
  );
  const [coach] = await addMember(profileA, adminUser, { role: 'coach', status: 'removed' });
  check(
    'a removed seat does not block re-adding the same provider',
    (await failureCode(() => addMember(profileA, adminUser, { role: 'coach' }))) === null,
    coach,
  );

  // ── 1.4 one active care plan per profile ───────────────────────────────────

  console.log('\n1.4 One active care plan per profile');
  await addPlan(profileA, 'active');
  check(
    'second active plan on the same profile is rejected',
    (await failureCode(() => addPlan(profileA, 'active'))) === UNIQUE_VIOLATION,
  );
  check(
    'draft and archived plans alongside the active one are allowed',
    (await failureCode(() => addPlan(profileA, 'draft'))) === null &&
      (await failureCode(() => addPlan(profileA, 'archived'))) === null,
  );
  check(
    'an active plan on another profile is allowed',
    (await failureCode(() => addPlan(profileB, 'active'))) === null,
  );

  // ── 1.5 (care_plan_id, version) unique ─────────────────────────────────────

  console.log('\n1.5 Plan version uniqueness');
  const [plan] = await addPlan(profileB, 'draft');
  const addVersion = (version: number) => sql`
    INSERT INTO care_plan_versions (care_plan_id, version, title, created_by)
    VALUES (${plan.id}::uuid, ${version}, 'Plan', ${p1}::uuid)
  `;
  await addVersion(1);
  check(
    'duplicate (care_plan_id, version) is rejected',
    (await failureCode(() => addVersion(1))) === UNIQUE_VIOLATION,
  );
  check('the next version is allowed', (await failureCode(() => addVersion(2))) === null);

  // ── 2.9 deactivation ends the team and archives the plan ───────────────────

  console.log('\n2.9 Deactivating a profile');
  const before = await sql`
    SELECT status FROM care_team_member WHERE profile_id = ${profileA}::uuid
  `;
  check(
    'fixture holds live memberships before deactivation',
    before.some((m) => m.status === 'active') && before.some((m) => m.status === 'pending_consent'),
    before,
  );

  const result = await service.deactivateProfile(authId, profileA);
  check('deactivateProfile returns inactive', result.status === 'inactive', result);

  const live = await sql`
    SELECT id FROM care_team_member
     WHERE profile_id = ${profileA}::uuid AND status <> 'removed'
  `;
  check('no active or pending membership survives', live.length === 0, live);

  const ended = await sql`
    SELECT removed_reason, removed_by, removed_at FROM care_team_member
     WHERE profile_id = ${profileA}::uuid AND removed_reason = 'profile_deactivated'
  `;
  check(
    'ended memberships carry reason profile_deactivated, the caller and a timestamp',
    ended.length === 3 &&
      ended.every((m) => m.removed_by === accountId && m.removed_at instanceof Date),
    ended,
  );

  const audit = await sql`
    SELECT action, actor_user_id FROM care_team_audit WHERE profile_id = ${profileA}::uuid
  `;
  check(
    'one removed audit row per ended membership, actor is the caller',
    audit.length === 3 &&
      audit.every((a) => a.action === 'removed' && a.actor_user_id === accountId),
    audit,
  );

  const plans = await sql`
    SELECT status FROM care_plans WHERE profile_id = ${profileA}::uuid
  `;
  check(
    'the active plan is archived, none left active',
    plans.every((p) => p.status !== 'active') && plans.length === 3,
    plans,
  );

  const other = await sql`
    SELECT status FROM care_team_member WHERE profile_id = ${profileB}::uuid
  `;
  const otherPlans = await sql`
    SELECT status FROM care_plans WHERE profile_id = ${profileB}::uuid
  `;
  check(
    'another profile on the same account is untouched',
    other.length === 1 &&
      other[0].status === 'active' &&
      otherPlans.some((p) => p.status === 'active'),
    { other, otherPlans },
  );

  await service.deactivateProfile(authId, profileA);
  const auditAgain = await sql`
    SELECT 1 FROM care_team_audit WHERE profile_id = ${profileA}::uuid
  `;
  check('deactivating twice is idempotent and writes no extra audit', auditAgain.length === 3);
} finally {
  // ── Cleanup ────────────────────────────────────────────────────────────────
  const profileIds = [profileA, profileB];
  await sql`DELETE FROM care_plan_versions WHERE care_plan_id IN
              (SELECT id FROM care_plans WHERE profile_id = ANY(${profileIds}::uuid[]))`;
  await sql`DELETE FROM care_plans WHERE profile_id = ANY(${profileIds}::uuid[])`;
  await sql`DELETE FROM care_team_audit WHERE profile_id = ANY(${profileIds}::uuid[])`;
  await sql`DELETE FROM care_team_member WHERE profile_id = ANY(${profileIds}::uuid[])`;
  await sql`DELETE FROM profiles WHERE account_user_id = ${accountId}::uuid`;
  await sql`DELETE FROM users WHERE id = ${accountId}::uuid`;
  await sql.end();
}

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed === 0 ? 0 : 1);
