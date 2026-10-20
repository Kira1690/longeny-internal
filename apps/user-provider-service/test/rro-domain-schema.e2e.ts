/**
 * Schema and behaviour tests for the domain-level RRO model (card V-W10-7), under the testing
 * improvement principle (prep/testing/README.md).
 *
 * The domain rows are written by the one real path that writes them: the lead physician's
 * POST /profiles/:id/rro-state/confirm (which calls RroDomainService.upsertDomainState inside its
 * transaction). Accounts, the lead provider, profiles and the care team come from the real
 * routes with tokens from auth-service. Direct INSERT/UPDATE statements are CONSTRAINT PROBES
 * (the database refusing a value no route can send) and are marked as such.
 *
 * Covers test plan 1.1, 1.2 and 1.4 (prep/testing/week-11-rro-domain-tests.md) plus the score
 * CHECK, the rro_state columns and the domain transition history.
 *
 * Run:
 *   set -a; source .env; set +a
 *   bun run apps/user-provider-service/test/rro-domain-schema.e2e.ts
 * Needs auth-service (AUTH_URL) and user-provider-service (TEST_BASE_URL).
 */
import crypto from 'node:crypto';
import { RRO_DOMAINS } from '@longeny/types';
import {
  http,
  AUTH,
  type Json,
  UP,
  addTeamMember,
  check,
  createProfile,
  expectRevoked,
  finish,
  hmac,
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

/** The Postgres error code a probe statement fails with, or null when it succeeds. */
async function failureCode(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (err) {
    return (err as { code?: string }).code ?? 'unknown';
  }
}
const UNIQUE_VIOLATION = '23505';
const CHECK_VIOLATION = '23514';
const INVALID_ENUM = '22P02';

// ── Fixture: all through real routes ─────────────────────────────────────────

section('setup through real routes');
const sup = await loginSuperAdmin();
const owner = await register('owner', 'rrodom');
const stranger = await register('stranger', 'rrodom');
const limited = await register('limited', 'rrodom');
const admin = await makeAdmin('admin', 'rrodom');
const lead = await makeProvider('lead', 'rrodom', { superToken: sup });
const member = await makeProvider('member', 'rrodom', { superToken: sup });
const accountId = await userRowId(owner.credentialId);
await selfProfileId(stranger.token);
await selfProfileId(limited.token);

const profileA = (await createProfile(owner.token, 'Ramesh')).id;
const profileB = (await createProfile(owner.token, 'Sunita')).id;
const profileC = (await createProfile(owner.token, 'Legacy')).id;
for (const pid of [profileA, profileB]) {
  await addTeamMember(pid, lead, 'lead', admin.token, owner.token);
}
await addTeamMember(profileA, member, 'doctor', lead.token, owner.token);
check(
  'profiles A, B (lead seated) and C (no team) exist',
  Boolean(profileA && profileB && profileC),
);

const probeDomainRows: Array<[string, string]> = [];

/** The lead's confirm, the one real writer of rro_domain_state. */
const confirm = (
  profileId: string,
  domains: Array<{ domain: string; status: string; score?: number }>,
  token = lead.token,
  extra: Record<string, unknown> = {},
  state = 'reverse',
) =>
  http('POST', `/profiles/${profileId}/rro-state/confirm`, token, {
    state,
    reason: 'domain schema suite',
    domains,
    ...extra,
  });
const domainRows = (pid: string) =>
  sql`SELECT * FROM rro_domain_state WHERE profile_id = ${pid}::uuid ORDER BY domain`;
const transitions = (profileId: string, domain: string) =>
  sql`SELECT from_status, to_status, from_score, to_score, source, reason
        FROM rro_domain_transition
       WHERE profile_id = ${profileId}::uuid AND domain = ${domain}::rro_domain
       ORDER BY created_at, id`;

/** Every field of every returned domain row equals the DB row. */
function domainsMatchDb(returned: Json[], rows: Json[]) {
  if (returned.length !== rows.length) return false;
  return rows.every((row) => {
    const got = returned.find((d) => d.domain === row.domain);
    return (
      got &&
      got.id === row.id &&
      got.profile_id === row.profile_id &&
      got.score === row.score &&
      got.status === row.status &&
      got.baseline_status === row.baseline_status &&
      got.status_90d === row.status_90d &&
      got.goal_status === row.goal_status &&
      got.set_by === row.set_by &&
      new Date(got.set_at).getTime() === new Date(row.set_at).getTime()
    );
  });
}

try {
  // ── 1.1 eight domains, a ninth is rejected ─────────────────────────────────

  section('1.1 Domain enum');
  const enumRows = await sql<{ enumlabel: string }[]>`
    SELECT enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
     WHERE t.typname = 'rro_domain' ORDER BY e.enumsortorder`;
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
  let r = await confirm(profileA, [{ domain: 'dental', status: 'restore', score: 1 }]);
  check('a ninth domain through the route is refused (400)', r.status === 400, r);
  check(
    'a ninth domain value is rejected by the database (probe)',
    (await failureCode(
      () => sql`INSERT INTO rro_domain_state (profile_id, domain, score, status)
                VALUES (${profileA}::uuid, 'dental'::rro_domain, 1, 'restore')`,
    )) === INVALID_ENUM,
  );
  r = await confirm(profileA, [{ domain: 'gut', status: 'unknown' }]);
  check('a status outside the enum through the route is refused (400)', r.status === 400, r);
  check(
    'a status outside the enum is rejected by the database (probe)',
    (await failureCode(
      () => sql`INSERT INTO rro_domain_state (profile_id, domain, status)
                VALUES (${profileA}::uuid, 'gut', 'unknown'::rro_domain_status)`,
    )) === INVALID_ENUM,
  );
  check(
    'the refused attempts wrote nothing',
    (await domainRows(profileA)).length === 0 &&
      (await sql`SELECT 1 FROM rro_domain_transition WHERE profile_id = ${profileA}::uuid`)
        .length === 0,
  );

  // ── 1.2 one row per profile per domain ─────────────────────────────────────

  section('1.2 One row per profile per domain');
  r = await confirm(profileA, [{ domain: 'gut', status: 'restore', score: 1 }]);
  check('first write through the confirm route succeeds (200)', r.status === 200, r);
  const gutA = (await domainRows(profileA)).find((d) => d.domain === 'gut');
  check(
    'the row exists with the confirmed values, set_by clinician, baseline set to the first status',
    gutA?.score === 1 &&
      gutA?.status === 'restore' &&
      gutA?.set_by === 'clinician' &&
      gutA?.baseline_status === 'restore' &&
      gutA?.basis === null,
    gutA,
  );
  check(
    'the response domains match the database rows field by field',
    domainsMatchDb(r.body?.data?.domains ?? [], await domainRows(profileA)),
    r.body?.data?.domains,
  );
  check(
    'duplicate (profile, domain) is rejected by the unique key (probe)',
    (await failureCode(
      () => sql`INSERT INTO rro_domain_state (profile_id, domain, score, status)
                VALUES (${profileA}::uuid, 'gut'::rro_domain, 1, 'restore')`,
    )) === UNIQUE_VIOLATION,
  );
  r = await confirm(profileB, [{ domain: 'gut', status: 'restore', score: 1 }]);
  check('same domain on another profile is allowed (200)', r.status === 200, r);
  r = await confirm(profileA, [
    { domain: 'gut', status: 'restore', score: 1 },
    { domain: 'liver', status: 'restore', score: 1 },
  ]);
  check('another domain on the same profile is allowed (200)', r.status === 200, r);
  check(
    'profile A now holds gut and liver only; profile B holds gut only',
    (await domainRows(profileA))
      .map((d) => d.domain)
      .sort()
      .join() === 'gut,liver' &&
      (await domainRows(profileB))
        .map((d) => d.domain)
        .sort()
        .join() === 'gut',
  );

  // Column defaults are the database's own; no route writes a row without them.
  // PROBE: a bare insert on profile C (no lead), removed straight after.
  const [def] = await sql`
    INSERT INTO rro_domain_state (profile_id, domain)
    VALUES (${profileC}::uuid, 'metabolic'::rro_domain)
    RETURNING score, status, set_by, baseline_status, status_90d, goal_status, basis`;
  probeDomainRows.push([profileC, 'metabolic']);
  check(
    'a bare row defaults to score null, status insufficient_data, set_by system, no baselines or basis',
    def?.score === null &&
      def?.status === 'insufficient_data' &&
      def?.set_by === 'system' &&
      def?.baseline_status === null &&
      def?.status_90d === null &&
      def?.goal_status === null &&
      def?.basis === null,
    def,
  );
  await sql`DELETE FROM rro_domain_state WHERE profile_id = ${profileC}::uuid`;

  // ── score CHECK ────────────────────────────────────────────────────────────

  section('Score range');
  for (const bad of [5, -1]) {
    r = await confirm(profileA, [{ domain: 'sleep_recovery', status: 'restore', score: bad }]);
    check(`score ${bad} through the route is refused (400)`, r.status === 400, r);
    check(
      `score ${bad} is rejected by the database CHECK (probe)`,
      (await failureCode(
        () => sql`INSERT INTO rro_domain_state (profile_id, domain, score, status)
                  VALUES (${profileA}::uuid, 'sleep_recovery'::rro_domain, ${bad}, 'restore')`,
      )) === CHECK_VIOLATION,
    );
  }
  check(
    'the refused scores left no sleep_recovery row',
    (await domainRows(profileA)).every((d) => d.domain !== 'sleep_recovery'),
  );
  r = await confirm(profileA, [
    { domain: 'sleep_recovery', status: 'restore', score: 0 },
    { domain: 'brain_mental', status: 'optimise', score: 4 },
  ]);
  const edge = await domainRows(profileA);
  check(
    'scores 0 and 4 are accepted through the route and stored as sent',
    r.status === 200 &&
      edge.find((d) => d.domain === 'sleep_recovery')?.score === 0 &&
      edge.find((d) => d.domain === 'brain_mental')?.score === 4,
    r,
  );

  // ── rro_state additions ────────────────────────────────────────────────────

  section('rro_state columns');
  const [st] = await sql`SELECT * FROM rro_state WHERE profile_id = ${profileC}::uuid`;
  check(
    'new columns default to review_required=false and null suggestion fields',
    st?.review_required === false &&
      st?.review_reason === null &&
      st?.suggested_state === null &&
      st?.suggested_by === null &&
      st?.suggested_at === null,
    st,
  );
  const readState = await http('GET', `/profiles/${profileC}/rro-state`, owner.token);
  check(
    'the route returns the same row (current_state, goal, review_required) as the database',
    readState.status === 200 &&
      readState.body?.data?.current_state === st?.current_state &&
      readState.body?.data?.goal === st?.goal &&
      readState.body?.data?.review_required === st?.review_required &&
      readState.body?.data?.id === st?.id,
    readState.body,
  );
  check(
    'existing columns on the new profile are intake, no goal, an entered_at',
    st?.current_state === 'intake' && st?.goal === null && st?.entered_at instanceof Date,
    st,
  );
  // Until V-W12-5 nothing set review_required, so every row had to be false. It is now the
  // red-flag gate's state: true exactly when the profile has an open red flag, false otherwise
  // (and review_reason is set exactly when it is true).
  const [legacy] = await sql<{ n: number; bad: number }[]>`
    SELECT count(*)::int AS n,
           count(*) FILTER (WHERE s.review_required IS DISTINCT FROM EXISTS (
                              SELECT 1 FROM profile_red_flags f
                               WHERE f.profile_id = s.profile_id AND f.status = 'open')
                            OR (s.review_required) IS DISTINCT FROM (s.review_reason IS NOT NULL))::int AS bad
      FROM rro_state s`;
  check(
    'every rro_state row: review_required is true exactly when it has an open red flag',
    legacy?.bad === 0,
    legacy,
  );

  const classificationId = crypto.randomUUID();
  const sug = await hmac('POST', '/internal/rro-state/suggestion', {
    profileId: profileC,
    suggestedState: 'reverse',
    suggestedBy: 'rules',
    classificationId,
    rationale: 'domain schema suite',
  });
  const [stAfter] = await sql`SELECT * FROM rro_state WHERE profile_id = ${profileC}::uuid`;
  check(
    'suggested_state accepts a valid state through the real internal route (recorded in the row)',
    sug.status === 200 &&
      sug.body?.data?.recorded === true &&
      stAfter?.suggested_state === 'reverse' &&
      stAfter?.suggested_by === 'rules' &&
      stAfter?.suggested_classification_id === classificationId &&
      stAfter?.current_state === 'intake',
    { sug: sug.body, row: stAfter },
  );
  const bogus = await hmac('POST', '/internal/rro-state/suggestion', {
    profileId: profileC,
    suggestedState: 'bogus',
    suggestedBy: 'rules',
    classificationId,
    rationale: 'x',
  });
  check(
    'an invalid suggested state through the route is refused (400)',
    bogus.status === 400,
    bogus,
  );
  check(
    'and the database enum rejects it too (probe UPDATE, rolled back by the error)',
    (await failureCode(
      () =>
        sql`UPDATE rro_state SET suggested_state = 'bogus' WHERE profile_id = ${profileC}::uuid`,
    )) === INVALID_ENUM,
  );
  check(
    'the suggestion survived the failed probe',
    (await sql`SELECT suggested_state FROM rro_state WHERE profile_id = ${profileC}::uuid`)[0]
      ?.suggested_state === 'reverse',
  );
  const unsigned = await hmac(
    'POST',
    '/internal/rro-state/suggestion',
    {
      profileId: profileC,
      suggestedState: 'restore',
      suggestedBy: 'rules',
      classificationId,
      rationale: 'x',
    },
    { omitHeaders: true },
  );
  check(
    'the internal suggestion route without a signature is 401',
    unsigned.status === 401,
    unsigned,
  );

  // ── domain transition history ──────────────────────────────────────────────

  section('Domain transition history (confirm -> upsertDomainState)');
  r = await confirm(profileB, [{ domain: 'cardiovascular', status: 'restore', score: 2 }]);
  check('first cardiovascular write (200)', r.status === 200, r);
  let t = await transitions(profileB, 'cardiovascular');
  const cardio = (await domainRows(profileB)).find((d) => d.domain === 'cardiovascular');
  check(
    'first write inserts the row and one transition from null',
    cardio?.score === 2 &&
      t.length === 1 &&
      t[0]?.from_status === null &&
      t[0]?.to_status === 'restore' &&
      t[0]?.from_score === null &&
      t[0]?.to_score === 2 &&
      t[0]?.source === 'clinician' &&
      t[0]?.reason === 'domain schema suite',
    t,
  );

  r = await confirm(profileB, [{ domain: 'cardiovascular', status: 'restore', score: 2 }]);
  t = await transitions(profileB, 'cardiovascular');
  check(
    'an identical write records no transition (409 NOTHING_TO_CONFIRM, nothing changed)',
    r.status === 409 && r.body?.error?.code === 'NOTHING_TO_CONFIRM' && t.length === 1,
    { status: r.status, body: r.body, transitions: t.length },
  );

  // `basis` is a column no route writes yet (a classifier will), so "a later write keeps an
  // existing basis" cannot be exercised without a hand-written UPDATE; it is reported as not
  // convertible. What the routes CAN prove is that they never invent one and keep baselines.
  const beforeChange = await domainRows(profileB);
  r = await confirm(profileB, [
    { domain: 'cardiovascular', status: 'reverse', score: 3 },
    { domain: 'gut', status: 'restore', score: 1 },
  ]);
  t = await transitions(profileB, 'cardiovascular');
  const changed = r.body?.data?.domains?.find((d: Json) => d.domain === 'cardiovascular');
  check(
    'a change updates the row and appends a transition with from/to',
    r.status === 200 &&
      changed?.status === 'reverse' &&
      changed?.score === 3 &&
      t.length === 2 &&
      t[1]?.from_status === 'restore' &&
      t[1]?.to_status === 'reverse' &&
      t[1]?.from_score === 2 &&
      t[1]?.to_score === 3,
    { body: r.body?.data?.domains, t },
  );
  check(
    'the baseline is kept and no basis is invented when a later write does not supply them',
    changed?.basis === null && changed?.baseline_status === 'restore',
    changed,
  );
  const afterChange = await domainRows(profileB);
  check(
    'only the changed domain moved: the unchanged gut row is byte-identical, and no extra gut transition',
    JSON.stringify(afterChange.find((d) => d.domain === 'gut')) ===
      JSON.stringify(beforeChange.find((d) => d.domain === 'gut')) &&
      (await transitions(profileB, 'gut')).length === 1,
  );
  check(
    'the response domains match the database rows field by field',
    domainsMatchDb(r.body?.data?.domains ?? [], afterChange),
  );

  const tBefore = (await transitions(profileB, 'cardiovascular')).length;
  r = await confirm(profileB, [{ domain: 'cardiovascular', status: 'reverse', score: 4 }]);
  const after = await transitions(profileB, 'cardiovascular');
  check(
    'a score-only change also records a transition (from_score 3 to 4, same status)',
    r.status === 200 &&
      after.length === tBefore + 1 &&
      after.at(-1)?.from_score === 3 &&
      after.at(-1)?.to_score === 4 &&
      after.at(-1)?.from_status === 'reverse' &&
      after.at(-1)?.to_status === 'reverse',
    after,
  );
  const states = r.body?.data?.domains ?? [];
  check(
    'the confirm response lists this profile’s domain rows only',
    states.every((s: Json) => s.profile_id === profileB) && states.length >= 2,
    states.length,
  );

  // ── negative matrix for the writer ─────────────────────────────────────────

  section('Negative matrix: POST /profiles/:id/rro-state/confirm');
  const snapshot = async () => JSON.stringify(await domainRows(profileB));
  const frozen = await snapshot();
  const body = {
    state: 'reverse',
    reason: 'x',
    domains: [{ domain: 'gut', status: 'optimise', score: 0 }],
  };
  r = await http('POST', `/profiles/${profileB}/rro-state/confirm`, null, body);
  check('no token -> 401', r.status === 401, r);
  r = await http('POST', `/profiles/${profileB}/rro-state/confirm`, owner.token, body);
  check('the account owner (no rro:write) -> 403', r.status === 403, r);
  r = await http('POST', `/profiles/${profileB}/rro-state/confirm`, admin.token, body);
  check('an admin who is not the lead -> 403', r.status === 403, r);
  r = await http('POST', `/profiles/${profileA}/rro-state/confirm`, member.token, body);
  check('a seated non-lead member -> 403', r.status === 403, r);
  r = await http('POST', `/profiles/${profileB}/rro-state/confirm`, member.token, body);
  check('a provider with no seat on the profile -> 404', r.status === 404, r);
  r = await http('POST', `/profiles/${profileB}/rro-state/confirm`, stranger.token, body);
  check(
    'another account (cross-tenant) -> 403 or 404, never 200',
    r.status === 403 || r.status === 404,
    r,
  );
  const limitedToken = await withPermissions(sup, limited, ['profiles:read'], 'rrodom');
  r = await http('POST', `/profiles/${profileB}/rro-state/confirm`, limitedToken, body);
  check('a token without rro:write -> 403', r.status === 403, r);
  r = await http('POST', '/profiles/not-a-uuid/rro-state/confirm', lead.token, body);
  check('malformed profile id -> 400', r.status === 400, r);
  r = await http('POST', `/profiles/${profileB}/rro-state/confirm`, lead.token, {
    state: 'reverse',
  });
  check('missing reason -> 400', r.status === 400, r);
  r = await http('POST', `/profiles/${profileB}/rro-state/confirm`, lead.token, '{"not json');
  check('unparseable body -> 400', r.status === 400, r);
  r = await http('POST', `/profiles/${profileB}/rro-state/confirm`, lead.token, {
    ...body,
    domains: [body.domains[0], body.domains[0]],
  });
  check('the same domain twice -> 400', r.status === 400, r);
  await expectRevoked(lead.account, 'POST', `/profiles/${profileB}/rro-state/confirm`, body);
  check('none of the refused calls changed a domain row', (await snapshot()) === frozen);

  // ── 1.4 deactivated profile ────────────────────────────────────────────────

  section('1.4 Deactivated profile');
  const rowsBefore = await domainRows(profileA);
  const transBefore = (
    await sql`SELECT count(*)::int AS n FROM rro_domain_transition WHERE profile_id = ${profileA}::uuid`
  )[0]?.n;
  check('profile A holds domain history to preserve', rowsBefore.length >= 4 && transBefore >= 4, {
    rows: rowsBefore.length,
    transitions: transBefore,
  });
  r = await http('DELETE', `/profiles/${profileA}`, owner.token);
  check('the owner deactivates A through the real route', r.status === 200, r);
  const kept = await domainRows(profileA);
  check(
    'domain rows are still stored after deactivation, unchanged (history is kept)',
    JSON.stringify(kept) === JSON.stringify(rowsBefore),
  );
  r = await http('GET', `/profiles/${profileA}/rro-state`, owner.token);
  check('the account-facing read of a deactivated profile is 404', r.status === 404, r);
  r = await confirm(profileA, [{ domain: 'gut', status: 'optimise', score: 0 }]);
  check(
    'a confirm on a deactivated profile is refused (404): the lead seat ended with the profile',
    r.status === 404,
    r,
  );
  const [gut] = await sql`
    SELECT score, status FROM rro_domain_state WHERE profile_id = ${profileA}::uuid AND domain = 'gut'`;
  const transAfter = (
    await sql`SELECT count(*)::int AS n FROM rro_domain_transition WHERE profile_id = ${profileA}::uuid`
  )[0]?.n;
  check(
    'the refused write changed nothing',
    gut?.score === 1 && gut?.status === 'restore' && transAfter === transBefore,
    { gut, transBefore, transAfter },
  );

  const phi = await waitFor(
    () => sql`SELECT status_code FROM phi_access_log
               WHERE profile_id = ${profileB}::uuid AND path LIKE '%/rro-state/confirm'`,
    (rows) => rows.length >= 10,
  );
  check(
    'every confirm attempt on B, refusals included, left a PHI audit row (200, 401, 403, 404, 409)',
    [200, 401, 403, 404, 409].every((c) => phi.some((x) => x.status_code === c)),
    phi.map((x) => x.status_code),
  );
  check('the account row of the owner resolved (users.id exists)', Boolean(accountId));
} finally {
  // Cleanup: only rows this run inserted by hand and has not already removed.
  for (const [pid, domain] of probeDomainRows)
    await sql`DELETE FROM rro_domain_state
               WHERE profile_id = ${pid}::uuid AND domain = ${domain}::rro_domain AND set_by = 'system'`.catch(
      () => {},
    );
  await finish();
}
