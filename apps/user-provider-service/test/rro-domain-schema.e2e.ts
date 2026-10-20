/**
 * Schema and service tests for the domain-level RRO model (card V-W10-7).
 *
 * No routes exist yet, so rows go in directly and the one piece of behaviour
 * the card ships, RroDomainService, is called as a library.
 *
 * Covers test plan 1.1, 1.2 and 1.4 (prep/testing/week-11-rro-domain-tests.md)
 * plus the score CHECK, the new rro_state columns and the transition history.
 *
 * Needs only PostgreSQL with migration 0006 applied; no services must be
 * running. Real PostgreSQL, no mocks.
 *
 * Run:
 *   set -a; source .env; set +a
 *   bun run apps/user-provider-service/test/rro-domain-schema.e2e.ts
 *
 * Re-runnable: creates its own account and profiles and removes them at the end.
 * Exits non-zero if any check fails.
 */
import crypto from 'node:crypto';
import { RRO_DOMAINS } from '@longeny/types';
import postgres from 'postgres';
import type { MailerService } from '../src/services/mailer.service.js';
import { ProfileService } from '../src/services/profile.service.js';
import { RroDomainService } from '../src/services/rro-domain.service.js';

const DB_URL = process.env.CORE_DATABASE_URL;
if (!DB_URL) {
  console.error('CORE_DATABASE_URL missing — did you `source .env`?');
  process.exit(1);
}

const sql = postgres(DB_URL);
const profileService = new ProfileService(
  process.env.ENCRYPTION_KEY ?? 'x'.repeat(32),
  null as unknown as MailerService,
);
const domains = new RroDomainService(profileService);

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

/** The Postgres error code a statement fails with, or null when it succeeds. */
async function failureCode(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (err) {
    return (err as { code?: string }).code ?? 'unknown';
  }
}

async function failureName(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (err) {
    return (err as Error).constructor.name;
  }
}

const UNIQUE_VIOLATION = '23505';
const CHECK_VIOLATION = '23514';
const INVALID_ENUM = '22P02';

// ── Fixture ──────────────────────────────────────────────────────────────────

const authId = crypto.randomUUID();
const [account] = await sql<{ id: string }[]>`
  INSERT INTO users (auth_id, email, first_name, last_name)
  VALUES (${authId}::uuid, ${`rro-domain-${authId}@longeny.com`}, 'Domain', 'Owner')
  RETURNING id
`;
const accountId = account.id;

async function makeProfile(firstName: string) {
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO profiles (account_user_id, relation, is_self, first_name)
    VALUES (${accountId}::uuid, 'father', false, ${firstName})
    RETURNING id
  `;
  return row.id;
}

const profileA = await makeProfile('Ramesh');
const profileB = await makeProfile('Sunita');
const profileC = await makeProfile('Legacy');
const profileIds = [profileA, profileB, profileC];

function insertDomain(profileId: string, domain: string, score: number | null = 1) {
  return sql`
    INSERT INTO rro_domain_state (profile_id, domain, score, status)
    VALUES (${profileId}::uuid, ${domain}::rro_domain, ${score}, 'restore')
  `;
}

try {
  // ── 1.1 eight domains, a ninth is rejected ─────────────────────────────────

  console.log('\n1.1 Domain enum');
  const enumRows = await sql<{ enumlabel: string }[]>`
    SELECT enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
     WHERE t.typname = 'rro_domain' ORDER BY e.enumsortorder
  `;
  check(
    'rro_domain holds exactly the eight shared-taxonomy values',
    enumRows.length === 8 &&
      [...RRO_DOMAINS].sort().join() ===
        enumRows
          .map((r) => r.enumlabel)
          .sort()
          .join(),
    enumRows,
  );
  check(
    'a ninth domain value is rejected by the database',
    (await failureCode(() => insertDomain(profileA, 'dental'))) === INVALID_ENUM,
  );
  check(
    'a status outside the enum is rejected by the database',
    (await failureCode(
      () => sql`
        INSERT INTO rro_domain_state (profile_id, domain, status)
        VALUES (${profileA}::uuid, 'gut', 'unknown'::rro_domain_status)`,
    )) === INVALID_ENUM,
  );

  // ── 1.2 one row per profile per domain ─────────────────────────────────────

  console.log('\n1.2 One row per profile per domain');
  check('first insert succeeds', (await failureCode(() => insertDomain(profileA, 'gut'))) === null);
  check(
    'duplicate (profile, domain) is rejected',
    (await failureCode(() => insertDomain(profileA, 'gut'))) === UNIQUE_VIOLATION,
  );
  check(
    'same domain on another profile is allowed',
    (await failureCode(() => insertDomain(profileB, 'gut'))) === null,
  );
  check(
    'another domain on the same profile is allowed',
    (await failureCode(() => insertDomain(profileA, 'liver'))) === null,
  );
  const [def] = await sql`
    SELECT score, status, baseline_status, status_90d, goal_status, basis, set_by
      FROM rro_domain_state WHERE profile_id = ${profileB}::uuid AND domain = 'gut'`;
  check(
    'optional columns default to null and set_by defaults to system',
    def.set_by === 'system' && def.baseline_status === null && def.basis === null,
    def,
  );
  const [bare] = await sql`
    INSERT INTO rro_domain_state (profile_id, domain)
    VALUES (${profileB}::uuid, 'metabolic'::rro_domain) RETURNING score, status`;
  check(
    'default row is score null, status insufficient_data',
    bare.score === null && bare.status === 'insufficient_data',
    bare,
  );

  // ── score CHECK ────────────────────────────────────────────────────────────

  console.log('\nScore range');
  check(
    'score 5 is rejected',
    (await failureCode(() => insertDomain(profileA, 'sleep_recovery', 5))) === CHECK_VIOLATION,
  );
  check(
    'score -1 is rejected',
    (await failureCode(() => insertDomain(profileA, 'sleep_recovery', -1))) === CHECK_VIOLATION,
  );
  check(
    'scores 0 and 4 are accepted',
    (await failureCode(() => insertDomain(profileA, 'sleep_recovery', 0))) === null &&
      (await failureCode(() => insertDomain(profileA, 'brain_mental', 4))) === null,
  );

  // ── rro_state additions ────────────────────────────────────────────────────

  console.log('\nrro_state columns');
  await sql`INSERT INTO rro_state (profile_id, current_state) VALUES (${profileC}::uuid, 'restore')`;
  const [st] = await sql`SELECT * FROM rro_state WHERE profile_id = ${profileC}::uuid`;
  check(
    'new columns default to review_required=false and null suggestion fields',
    st.review_required === false &&
      st.review_reason === null &&
      st.suggested_state === null &&
      st.suggested_by === null &&
      st.suggested_at === null,
    st,
  );
  check(
    'existing columns on the row are untouched',
    st.current_state === 'restore' && st.goal === null && st.entered_at instanceof Date,
  );
  const [legacy] = await sql<{ n: number; bad: number }[]>`
    SELECT count(*)::int AS n,
           count(*) FILTER (WHERE review_required IS DISTINCT FROM false)::int AS bad
      FROM rro_state`;
  check('every pre-existing rro_state row has review_required=false', legacy.bad === 0, legacy);
  check(
    'suggested_state accepts a valid state and rejects an invalid one',
    (await failureCode(
      () =>
        sql`UPDATE rro_state SET suggested_state = 'reverse' WHERE profile_id = ${profileC}::uuid`,
    )) === null &&
      (await failureCode(
        () =>
          sql`UPDATE rro_state SET suggested_state = 'bogus' WHERE profile_id = ${profileC}::uuid`,
      )) === INVALID_ENUM,
  );

  // ── service: transitions ───────────────────────────────────────────────────

  console.log('\nupsertDomainState transition history');
  const transitions = (profileId: string, domain: string) =>
    sql`SELECT from_status, to_status, from_score, to_score, source, reason
          FROM rro_domain_transition
         WHERE profile_id = ${profileId}::uuid AND domain = ${domain}::rro_domain
         ORDER BY created_at`;

  const first = await domains.upsertDomainState(profileB, 'cardiovascular', {
    score: 2,
    status: 'restore',
    source: 'clinician',
    reason: 'first classification',
    basis: { inputs: ['apob'] },
  });
  let t = await transitions(profileB, 'cardiovascular');
  check(
    'first write inserts the row and one transition from null',
    first.score === 2 &&
      t.length === 1 &&
      t[0].from_status === null &&
      t[0].to_status === 'restore' &&
      t[0].from_score === null &&
      t[0].to_score === 2 &&
      t[0].source === 'clinician',
    t,
  );

  await domains.upsertDomainState(profileB, 'cardiovascular', {
    score: 2,
    status: 'restore',
    source: 'system',
  });
  t = await transitions(profileB, 'cardiovascular');
  check('an identical write records no transition', t.length === 1, t);

  const changed = await domains.upsertDomainState(profileB, 'cardiovascular', {
    score: 3,
    status: 'reverse',
    source: 'system',
    reason: 'rescored',
  });
  t = await transitions(profileB, 'cardiovascular');
  check(
    'a change updates the row and appends a transition with from/to',
    changed.status === 'reverse' &&
      changed.score === 3 &&
      t.length === 2 &&
      t[1].from_status === 'restore' &&
      t[1].to_status === 'reverse' &&
      t[1].from_score === 2 &&
      t[1].to_score === 3,
    t,
  );
  check(
    'basis is kept when a later write does not supply one',
    JSON.stringify(changed.basis) === JSON.stringify({ inputs: ['apob'] }),
    changed.basis,
  );

  await domains.upsertDomainState(profileB, 'cardiovascular', {
    score: 3,
    status: 'reverse',
    source: 'system',
    baselineStatus: 'reverse',
  });
  t = await transitions(profileB, 'cardiovascular');
  check(
    'a score-only change also records a transition',
    await (async () => {
      await domains.upsertDomainState(profileB, 'cardiovascular', {
        score: 4,
        status: 'reverse',
        source: 'system',
      });
      const after = await transitions(profileB, 'cardiovascular');
      return after.length === t.length + 1 && after.at(-1)?.from_score === 3;
    })(),
  );
  const states = await domains.getDomainStates(profileB);
  check(
    'getDomainStates returns the profile rows only',
    states.every((s) => s.profile_id === profileB) && states.length >= 2,
    states.length,
  );

  // ── 1.4 deactivated profile: readable, not writable ────────────────────────

  console.log('\n1.4 Deactivated profile');
  await profileService.deactivateProfile(authId, profileA);
  const readable = await domains.getDomainStates(profileA);
  check('domain rows stay readable after deactivation', readable.length >= 4, readable.length);
  const before =
    await sql`SELECT count(*)::int AS n FROM rro_domain_transition WHERE profile_id = ${profileA}::uuid`;
  check(
    'upsert on a deactivated profile is refused (NotFoundError)',
    (await failureName(() =>
      domains.upsertDomainState(profileA, 'gut', {
        score: 0,
        status: 'optimise',
        source: 'system',
      }),
    )) === 'NotFoundError',
  );
  const [gut] =
    await sql`SELECT score, status FROM rro_domain_state WHERE profile_id = ${profileA}::uuid AND domain = 'gut'`;
  const after =
    await sql`SELECT count(*)::int AS n FROM rro_domain_transition WHERE profile_id = ${profileA}::uuid`;
  check(
    'the refused write changed nothing',
    gut.score === 1 && gut.status === 'restore' && after[0].n === before[0].n,
    { gut, before, after },
  );
} finally {
  // ── Cleanup ────────────────────────────────────────────────────────────────
  await sql`DELETE FROM rro_domain_transition WHERE profile_id = ANY(${profileIds}::uuid[])`;
  await sql`DELETE FROM rro_domain_state WHERE profile_id = ANY(${profileIds}::uuid[])`;
  await sql`DELETE FROM rro_state WHERE profile_id = ANY(${profileIds}::uuid[])`;
  await sql`DELETE FROM profiles WHERE account_user_id = ${accountId}::uuid`;
  await sql`DELETE FROM users WHERE id = ${accountId}::uuid`;
  await sql.end();
}

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed === 0 ? 0 : 1);
