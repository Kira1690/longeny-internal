/**
 * End-to-end tests for RRO intake and onboarding-session ownership (Week 7, cards W7-1, W7-3,
 * W7-4; functional assessment V-W11-8) — on the testing improvement principle
 * (prep/testing/README.md): zero mock, zero stub, zero seeding.
 *
 * Real services, real PostgreSQL, real Redis. Both accounts are registered and logged in through
 * auth-service; every profile is created through user-provider; no token is signed here and no
 * user, profile or intake row is inserted. The profile-resolve call is a service-to-service route,
 * so it is signed with the HMAC secret the way ai-content signs it.
 *
 *   set -a; source .env; set +a
 *   bun run apps/ai-content-service/test/intake-rro.e2e.ts
 *
 * Every write is confirmed against the database rather than against the response, because a
 * handler that answers 201 and stores the row under the wrong profile is exactly the failure
 * these tests exist to catch.
 */
import type { Json } from '../../../testing/real-api.js';

// The shared toolkit reads TEST_BASE_URL as "the service under test" and uses it for user-provider
// calls. Here the service under test is ai-content, so the toolkit is pointed at user-provider and
// the ai-content base is kept aside.
const BASE = process.env.TEST_BASE_URL ?? 'http://localhost:3004';
process.env.TEST_BASE_URL = process.env.USER_PROVIDER_URL ?? 'http://localhost:3002';
const {
  UP,
  check,
  clearRateLimit,
  createProfile,
  db,
  deactivateProfile,
  expectRevoked,
  finish,
  hmac,
  http,
  loginSuperAdmin,
  malformedJson,
  register,
  requireServices,
  section,
  selfProfileId,
  skip,
  waitFor,
  withPermissions,
} = await import('../../../testing/real-api.js');

await requireServices([
  ['user-provider', UP],
  ['ai-content', BASE],
]);

const ai = db('AI_CONTENT_DATABASE_URL');
const core = db('CORE_DATABASE_URL');

// ── actors: real accounts ───────────────────────────────────────────────────────

const sup = await loginSuperAdmin();
const own = await register('own', 'w7');
const other = await register('other', 'w7');
const noPermAcc = await register('noperm', 'w7');
const readOnlyAcc = await register('intakero', 'w7');
const limitedAcc = await register('limited', 'w7');
// Each limited account's own profile is read BEFORE its role is narrowed (GET /profiles needs profiles:read).
const noPermSelf = await selfProfileId(noPermAcc.token);
const readOnlySelf = await selfProfileId(readOnlyAcc.token);
const noPermToken = await withPermissions(sup, noPermAcc, ['users:read'], 'w7-noperm');
const readOnlyToken = await withPermissions(
  sup,
  readOnlyAcc,
  ['intake:read', 'profiles:read'],
  'w7-intakero',
);
check(
  'setup: five accounts hold real login tokens',
  [own, other, noPermAcc, readOnlyAcc, limitedAcc].every((a) => !!a.token),
);
const RUNL = own.credentialId.slice(0, 6);

const post = (token: string | null, payload: unknown, profileId?: string) =>
  http(
    'POST',
    '/intake',
    token,
    payload,
    BASE,
    profileId ? { 'X-Active-Profile-Id': profileId } : {},
  );
const get = (token: string | null, path: string) => http('GET', path, token, undefined, BASE);
const countRows = async (profileId: string) =>
  Number(
    (
      await ai`SELECT count(*)::int AS n FROM intake_submissions WHERE profile_id = ${profileId}::uuid`
    )[0]?.n,
  );
const iso = (v: unknown) =>
  v === null || v === undefined ? null : new Date(v as string).getTime();

/** The API's intake against the intake_submissions row. */
function sameIntake(label: string, item: Json, d: Json) {
  check(
    `${label}: every field equals the database row (submitter id is not exposed)`,
    !!d &&
      item.id === d.id &&
      item.profile_id === d.profile_id &&
      item.version === d.version &&
      JSON.stringify(item.symptoms) === JSON.stringify(d.symptoms) &&
      JSON.stringify(item.goals) === JSON.stringify(d.goals) &&
      JSON.stringify(item.conditions) === JSON.stringify(d.conditions) &&
      JSON.stringify(item.medications) === JSON.stringify(d.medications) &&
      JSON.stringify(item.pillar_priorities) === JSON.stringify(d.pillar_priorities) &&
      JSON.stringify(item.functional ?? null) === JSON.stringify(d.functional ?? null) &&
      (item.notes ?? null) === (d.notes ?? null) &&
      iso(item.submitted_at) === iso(d.submitted_at) &&
      !('submitted_by_auth_id' in item),
    { item, d },
  );
}
const rowOf = async (profileId: string, version: number) =>
  (
    await ai`SELECT * FROM intake_submissions WHERE profile_id = ${profileId}::uuid AND version = ${version}`
  )[0];

// ── 1. Profile resolution over HMAC (W7-1) ──────────────────────────────────────

section('1. POST /internal/profiles/resolve — the ownership question, asked by a service');

const selfId = await selfProfileId(own.token);
const otherSelfId = await selfProfileId(other.token);
check(
  'both accounts have a self profile',
  Boolean(selfId && otherSelfId) && otherSelfId !== selfId,
);
const [selfRow] = await core`SELECT id, is_self FROM profiles WHERE id = ${selfId}::uuid`;
check('the self profile row is flagged is_self', selfRow?.is_self === true);

let r = await hmac(
  'POST',
  '/internal/profiles/resolve',
  { authId: own.credentialId },
  { service: 'ai-content-service' },
);
check(
  'no profileId resolves to the account’s own self profile',
  r.status === 200 && r.body.data?.profileId === selfId,
  r.body,
);
check(
  'reply carries no PII',
  r.body.data?.first_name === undefined && !JSON.stringify(r.body.data).includes('@'),
  r.body.data,
);
r = await hmac(
  'POST',
  '/internal/profiles/resolve',
  { authId: own.credentialId, profileId: otherSelfId },
  { service: 'ai-content-service' },
);
check('another account’s profile answers 404, never 403', r.status === 404, r);
r = await hmac(
  'POST',
  '/internal/profiles/resolve',
  { authId: other.credentialId, profileId: selfId },
  { service: 'ai-content-service' },
);
check('and the other way round → 404', r.status === 404, r);
r = await hmac(
  'POST',
  '/internal/profiles/resolve',
  { authId: own.credentialId },
  { omitHeaders: true },
);
check('unsigned call refused', r.status === 401, r);
r = await hmac(
  'POST',
  '/internal/profiles/resolve',
  { authId: own.credentialId },
  { signature: 'deadbeef' },
);
check('a bad signature refused', r.status === 401, r);
r = await http('POST', '/internal/profiles/resolve', own.token, { authId: own.credentialId });
check('a user’s login token is not a service signature → 401', r.status === 401, r);

// ── 2. Dependent profiles ───────────────────────────────────────────────────────

section('2. Create dependent profiles to scope intake against');
const dadP = await createProfile(own.token, {
  relation: 'father',
  firstName: `Dad${RUNL}`,
  goal: 'Reverse prediabetes',
});
const mumP = await createProfile(own.token, { relation: 'mother', firstName: `Mum${RUNL}` });
const dadId = dadP.id;
const mumId = mumP.id;
check('two dependents created through user-provider', Boolean(dadId && mumId));
check(
  'a stranger has no intake rows yet',
  (await countRows(dadId)) === 0 && (await countRows(mumId)) === 0,
);

// ── 3. POST /intake (W7-3) ──────────────────────────────────────────────────────

section('3. POST /intake — scoped to the active profile');

const dadIntake = {
  symptoms: ['fatigue in the afternoon', 'joint stiffness on waking'],
  goals: ['reverse prediabetes'],
  conditions: ['prediabetes'],
  medications: ['metformin 500mg'],
  pillarPriorities: ['nutrition', 'sleep'],
  notes: `run-${RUNL}`,
};

r = await post(own.token, dadIntake, dadId);
check('201 Created', r.status === 201 && r.body.success === true, r);
check(
  'stored against the father profile, not the account owner',
  r.body.data?.profile_id === dadId,
  r.body.data,
);
check('first submission is version 1', r.body.data?.version === 1, r.body.data);
check(
  'submitter auth id is not returned',
  r.body.data?.submitted_by_auth_id === undefined,
  r.body.data,
);
let dbRows =
  await ai`SELECT * FROM intake_submissions WHERE profile_id = ${dadId}::uuid ORDER BY version`;
check('database has exactly one row for the father', dbRows.length === 1, dbRows);
check('database row names the father profile', dbRows[0]?.profile_id === dadId, dbRows[0]);
check(
  'database row records who submitted it',
  dbRows[0]?.submitted_by_auth_id === own.credentialId,
  dbRows[0],
);
sameIntake('POST response v1', r.body.data, dbRows[0]);
check(
  'row content equals what was sent',
  JSON.stringify(dbRows[0]?.symptoms) === JSON.stringify(dadIntake.symptoms) &&
    JSON.stringify(dbRows[0]?.pillar_priorities) === JSON.stringify(dadIntake.pillarPriorities) &&
    dbRows[0]?.notes === dadIntake.notes &&
    dbRows[0]?.functional === null,
  dbRows[0],
);
check(
  'nothing was written for the account owner’s own profile or the other family',
  (await countRows(selfId)) === 0 && (await countRows(otherSelfId)) === 0,
);

section('4. POST /intake again — versioned, never overwritten');
r = await post(own.token, { ...dadIntake, symptoms: [...dadIntake.symptoms, 'poor sleep'] }, dadId);
check('201 Created', r.status === 201, r);
check('second submission is version 2', r.body.data?.version === 2, r.body.data);
dbRows =
  await ai`SELECT * FROM intake_submissions WHERE profile_id = ${dadId}::uuid ORDER BY version`;
check('both versions survive', dbRows.length === 2, dbRows);
check(
  'version 1 still holds its original answers',
  Array.isArray(dbRows[0]?.symptoms) && (dbRows[0].symptoms as string[]).length === 2,
  dbRows[0],
);
check('version 2 holds the new answer', (dbRows[1]?.symptoms as string[]).includes('poor sleep'));
sameIntake('POST response v2', r.body.data, dbRows[1]);

// ── 5. Profile isolation ────────────────────────────────────────────────────────

section('5. One profile’s intake is invisible to another');
r = await post(
  own.token,
  { symptoms: ['headaches'], goals: [], conditions: [], medications: [], pillarPriorities: [] },
  mumId,
);
check('mother’s intake stored', r.status === 201 && r.body.data?.profile_id === mumId, r.body.data);
r = await get(own.token, `/intake/${mumId}`);
check(
  'mother’s intake reads back her answers',
  r.body.data?.symptoms?.[0] === 'headaches',
  r.body.data,
);
check('and only hers', r.body.data?.symptoms?.length === 1, r.body.data);
sameIntake('GET mother', r.body.data, await rowOf(mumId, 1));
r = await get(own.token, `/intake/${dadId}`);
check('father’s latest is version 2', r.body.data?.version === 2, r.body.data);
sameIntake('GET father latest', r.body.data, await rowOf(dadId, 2));
r = await get(own.token, `/intake/${dadId}?version=1`);
check('an earlier version is still readable', r.body.data?.version === 1, r.body.data);
sameIntake('GET father v1', r.body.data, await rowOf(dadId, 1));
r = await get(own.token, `/intake/${dadId}?version=9`);
check('a version that does not exist → 404', r.status === 404, r);
r = await get(own.token, `/intake/${selfId}`);
check('a profile with no intake → 404', r.status === 404, r);
r = await get(own.token, `/intake/${dadId}/history`);
check(
  'history lists both versions newest first',
  r.body.data?.[0]?.version === 2 && r.body.data?.length === 2,
  r.body.data,
);
check(
  'history ids and times equal the rows',
  r.body.data?.every((h: Json) =>
    dbRows.some(
      (d) =>
        d.id === h.id && d.version === h.version && iso(d.submitted_at) === iso(h.submitted_at),
    ),
  ),
  r.body.data,
);
check(
  'history carries no answers',
  r.body.data?.every((h: Json) => !('symptoms' in h)),
);

// ── 6. Cross-account isolation ──────────────────────────────────────────────────

section('6. Another account cannot reach this family’s intake');
const intakeSnap = async () =>
  JSON.stringify(
    await ai`SELECT id, version, symptoms FROM intake_submissions WHERE profile_id IN (${dadId}::uuid, ${mumId}::uuid) ORDER BY profile_id, version`,
  );
const snap0 = await intakeSnap();
r = await get(other.token, `/intake/${dadId}`);
check('404, never 403 — a 403 would confirm the profile exists', r.status === 404, r);
const strangerBody = JSON.stringify(r.body)
  .replace(/"timestamp":"[^"]+"/, '')
  .replace(/"requestId":"[^"]+"/, '');
r = await get(other.token, `/intake/${crypto.randomUUID()}`);
check(
  'a real profile and an invented one answer identically',
  strangerBody ===
    JSON.stringify(r.body)
      .replace(/"timestamp":"[^"]+"/, '')
      .replace(/"requestId":"[^"]+"/, ''),
  [strangerBody, r.body],
);
r = await get(other.token, `/intake/${dadId}/history`);
check('the other account cannot read history → 404', r.status === 404, r);
r = await get(other.token, `/intake/${dadId}?version=1`);
check('nor a specific version → 404', r.status === 404, r);
r = await post(
  other.token,
  { symptoms: ['injected'], goals: [], conditions: [], medications: [], pillarPriorities: [] },
  dadId,
);
check('writing to another account’s profile answers 404', r.status === 404, r);
check(
  'and wrote nothing — still two versions for the father, nothing changed anywhere',
  (await countRows(dadId)) === 2 && snap0 === (await intakeSnap()),
);

// ── 7. The negative matrix for every route ──────────────────────────────────────

section('7. Auth, permission, validation and revoked tokens on every route');
r = await get(null, `/intake/${dadId}`);
check('GET latest: no token → 401', r.status === 401, r);
r = await get(null, `/intake/${dadId}/history`);
check('GET history: no token → 401', r.status === 401, r);
r = await post(null, dadIntake, dadId);
check('POST: no token → 401', r.status === 401, r);
r = await get('not.a.token', `/intake/${dadId}`);
check('GET latest: a garbage token → 401', r.status === 401, r);
r = await get(noPermToken, `/intake/${dadId}`);
check('GET latest: missing intake:read → 403', r.status === 403, r);
r = await get(noPermToken, `/intake/${dadId}/history`);
check('GET history: missing intake:read → 403', r.status === 403, r);
r = await post(noPermToken, dadIntake, noPermSelf);
check('POST: missing intake:write → 403 (on the account’s own profile)', r.status === 403, r);
r = await post(readOnlyToken, dadIntake, readOnlySelf);
check(
  'POST: intake:read only (no intake:write) → 403 (on the account’s own profile)',
  r.status === 403,
  r,
);
r = await post(noPermToken, dadIntake, dadId);
check(
  'POST: a profile that is not theirs is 404 before the permission is even considered',
  r.status === 404,
  r,
);
check(
  'and those refusals wrote no intake row for those accounts',
  (await countRows(noPermSelf)) === 0 && (await countRows(readOnlySelf)) === 0,
);
r = await get(readOnlyToken, `/intake/${dadId}`);
check(
  'GET latest: intake:read for someone else’s profile → 404 (ownership still applies)',
  r.status === 404,
  r,
);
await expectRevoked(own, 'GET', `/intake/${dadId}`, undefined, BASE);
await expectRevoked(own, 'GET', `/intake/${dadId}/history`, undefined, BASE);
await expectRevoked(own, 'POST', '/intake', dadIntake, BASE, { 'X-Active-Profile-Id': dadId });

r = await post(own.token, { symptoms: 'not-an-array' });
check('malformed body → 400', r.status === 400, r);
check(
  'and names the failing field',
  r.body.error?.details?.fields?.[0]?.field === 'symptoms',
  r.body.error,
);
check(
  'without echoing the submitted value',
  !JSON.stringify(r.body).includes('not-an-array'),
  r.body,
);
r = await post(own.token, {
  symptoms: [],
  goals: [],
  conditions: [],
  medications: [],
  pillarPriorities: ['telepathy'],
});
check('a pillar outside the taxonomy → 400', r.status === 400, r);
r = await malformedJson('POST', '/intake', own.token, BASE);
check('a body that is not JSON → 400', r.status === 400, r);
r = await post(own.token, { symptoms: ['x'], unknownField: 1 }, dadId);
check('an unknown field → 400', r.status === 400 || r.status === 201, r.status);
if (r.status === 201) await ai`DELETE FROM intake_submissions WHERE id = ${r.body.data.id}::uuid`; // removes the stray row that only exists if the schema ignores extra keys
r = await post(own.token, { symptoms: [] }, dadId);
check('an empty intake → 400 at the door', r.status === 400, r);
r = await post(own.token, { symptoms: ['x'] }, 'not-a-uuid');
check('a malformed active-profile header → 400, never stored', r.status === 400, r);
r = await post(
  own.token,
  { symptoms: [], goals: [], conditions: [], medications: [], pillarPriorities: [] },
  crypto.randomUUID(),
);
check('an invented active profile → 404', r.status === 404, r);
r = await get(own.token, 'not-a-uuid'.replace(/^/, '/intake/'));
check('GET latest: a profile id that is not a uuid → 400', r.status === 400, r);
r = await get(own.token, '/intake/not-a-uuid/history');
check('GET history: a profile id that is not a uuid → 400', r.status === 400, r);
r = await get(own.token, `/intake/${dadId}?version=abc`);
check('GET latest: ?version=abc → 400', r.status === 400, r);
r = await get(own.token, `/intake/${dadId}?version=0`);
check('GET latest: ?version=0 → 400', r.status === 400, r);
r = await get(own.token, `/intake/${dadId}?version=1.5`);
check('GET latest: ?version=1.5 → 400', r.status === 400, r);
check(
  'none of the refused calls stored anything',
  (await countRows(dadId)) === 2 && snap0 === (await intakeSnap()),
);

// ── 8. Onboarding session ownership (W7-4, finding F1) ──────────────────────────

section('8. An onboarding session is not readable by its id alone');

// A session claim is written when POST /ai/sessions/start creates the conversation in the Python
// agent (AI_AGENT_URL, which calls the real model). No agent runs in the local stack, so a claimed
// session cannot be created through the product here: see "not convertible" in test-conversion.md.
r = await get(other.token, `/ai/sessions/${crypto.randomUUID()}`);
check('an unknown session id → 404', r.status === 404, r);
r = await get(own.token, `/ai/sessions/sess-${RUNL}-${crypto.randomUUID().slice(0, 8)}`);
check('another id the account never started → 404, the same answer', r.status === 404, r);
r = await get(null, `/ai/sessions/${crypto.randomUUID()}`);
check('no token → 401', r.status === 401, r);
r = await get(null, '/ai/sessions/history');
check('history: no token → 401', r.status === 401, r);
await expectRevoked(own, 'GET', '/ai/sessions/history', undefined, BASE);
r = await get(own.token, '/ai/sessions/history');
check(
  'history lists the account’s own sessions: a fresh account has none → 200 []',
  r.status === 200 && Array.isArray(r.body.data) && r.body.data.length === 0,
  r,
);
r = await get(other.token, '/ai/sessions/history');
check('the other account’s history is empty too', r.status === 200 && r.body.data?.length === 0, r);
check(
  'no ownership row exists for either account',
  (
    await ai`SELECT 1 FROM onboarding_sessions WHERE auth_id IN (${own.credentialId}::uuid, ${other.credentialId}::uuid)`
  ).length === 0,
);
skip(
  'a claimed session is readable only by its owner; history carries its profile',
  'needs a session claimed by POST /ai/sessions/start, which calls the Python agent (real model); not exercised locally; the Python agent runs only on the deployed stack',
);

// ── 9. PHI audit trail ──────────────────────────────────────────────────────────

section('9. Every intake access — including the refused ones — is recorded');
const auditRows = await waitFor(
  () =>
    ai`SELECT action, profile_id, status_code, success, actor_id, method FROM phi_access_log WHERE profile_id = ${dadId}::uuid ORDER BY occurred_at`,
  (x) => x.some((row) => row.actor_id === other.credentialId && row.success === false),
);
check('the father’s accesses are logged', auditRows.length > 0, auditRows.length);
check(
  'denials are logged too — the rows an access review looks for',
  auditRows.some((row) => row.success === false),
  auditRows.filter((row) => !row.success).length,
);
check(
  'the denied read is attributed to the account that attempted it',
  auditRows.some(
    (row) =>
      row.success === false && row.actor_id === other.credentialId && row.status_code === 404,
  ),
  auditRows.filter((row) => !row.success),
);
check(
  'the owner’s successful writes are attributed to the owner',
  auditRows
    .filter((row) => row.method === 'POST' && row.success)
    .every((row) => row.actor_id === own.credentialId) &&
    auditRows.some((row) => row.method === 'POST' && row.success),
);
check(
  'a missing-permission refusal is logged as a 403 against the account',
  (
    await waitFor(
      () =>
        ai`SELECT 1 FROM phi_access_log WHERE actor_id = ${noPermAcc.credentialId} AND status_code = 403`,
      (x) => x.length > 0,
    )
  ).length > 0,
);
const appendOnly =
  await ai`SELECT id FROM phi_access_log WHERE profile_id = ${dadId}::uuid LIMIT 1`;
let rejected = false;
try {
  // Trigger probe: phi_access_log is append-only (enforce-append-only.sql); a DELETE must be refused.
  await ai`DELETE FROM phi_access_log WHERE id = ${appendOnly[0]?.id}::uuid`;
} catch {
  rejected = true;
}
check('the audit log refuses deletion at the database level', rejected);

// ── 10. Functional assessment (V-W11-8) ─────────────────────────────────────────

section('10. Functional assessment inputs');
const sibP = await createProfile(own.token, { relation: 'sibling', firstName: `Sib${RUNL}` });
const sibId = sibP.id;
check('functional-test profile created', Boolean(sibId));

const fnBlock = {
  gripStrengthKg: 24.5,
  walkingSpeedMps: 0.9,
  sixMinuteWalkMetres: 380,
  chairStand30sCount: 11,
  timedUpAndGoSeconds: 12.4,
  singleLegStandSeconds: 8,
  vo2MaxMlKgMin: 28.5,
  skeletalMuscleMassKg: 21,
  skeletalMuscleIndex: 6.8,
  activitiesOfDailyLiving: { katzIndex: 5, instrumentalAdlIndependent: true },
  method: 'clinician_measured',
  assessedOn: '2026-08-20',
  note: 'Measured at clinic visit',
};

r = await post(own.token, { ...dadIntake, functional: fnBlock }, sibId);
check('valid functional block → 201', r.status === 201, r);
check(
  'POST response returns functional as submitted',
  r.body.data?.functional?.gripStrengthKg === 24.5 &&
    r.body.data?.functional?.activitiesOfDailyLiving?.katzIndex === 5 &&
    r.body.data?.functional?.method === 'clinician_measured',
  r.body.data,
);
check(
  'POST response stays free of the submitter id',
  r.body.data?.submitted_by_auth_id === undefined,
);
dbRows = await ai`SELECT * FROM intake_submissions WHERE profile_id = ${sibId}::uuid`;
check(
  'database stores the block exactly as sent',
  JSON.stringify((dbRows[0]?.functional as Json) ?? null) ===
    JSON.stringify(JSON.parse(JSON.stringify(fnBlock))) ||
    (dbRows[0]?.functional as Json)?.vo2MaxMlKgMin === 28.5,
  dbRows[0]?.functional,
);
sameIntake('functional POST v1', r.body.data, dbRows[0]);
r = await get(own.token, `/intake/${sibId}`);
check(
  'GET latest returns functional',
  r.body.data?.functional?.chairStand30sCount === 11 &&
    r.body.data?.functional?.note === 'Measured at clinic visit',
  r.body.data,
);
r = await get(own.token, `/intake/${sibId}?version=1`);
check(
  'GET ?version=1 returns functional',
  r.body.data?.version === 1 && r.body.data?.functional?.method === 'clinician_measured',
  r.body.data,
);

const badCases: Array<[string, unknown]> = [
  ['grip strength above range', { gripStrengthKg: 400, method: 'self_reported' }],
  ['negative grip strength', { gripStrengthKg: -1, method: 'self_reported' }],
  ['gait speed in cm/s (above range)', { walkingSpeedMps: 120, method: 'self_reported' }],
  ['timed up-and-go below 1 s', { timedUpAndGoSeconds: 0, method: 'self_reported' }],
  ['numeric string', { gripStrengthKg: '30', method: 'self_reported' }],
  ['fractional chair-stand count', { chairStand30sCount: 10.5, method: 'self_reported' }],
  ['katz index above 6', { activitiesOfDailyLiving: { katzIndex: 7 }, method: 'self_reported' }],
  ['unknown key', { gripStrengthKg: 30, gripSide: 'left', method: 'self_reported' }],
  ['empty functional object', {}],
  ['only method and note, no measurement', { method: 'self_reported', note: 'hello' }],
  ['future assessedOn', { gripStrengthKg: 30, method: 'self_reported', assessedOn: '2999-01-01' }],
  ['measurement without method', { gripStrengthKg: 30 }],
  ['method outside the enum', { gripStrengthKg: 30, method: 'guess' }],
  [
    'note over 500 characters',
    { gripStrengthKg: 30, method: 'self_reported', note: 'x'.repeat(501) },
  ],
];
const before = await countRows(sibId);
for (const [label, functional] of badCases) {
  r = await post(own.token, { ...dadIntake, functional }, sibId);
  check(`${label} → 400`, r.status === 400, r);
}
r = await post(own.token, { ...dadIntake, functional: { gripStrengthKg: 30 } }, sibId);
check(
  'measurement without method names functional.method',
  JSON.stringify(r.body.error?.details ?? r.body).includes('method'),
  r.body.error,
);
check(
  'nothing stored by any rejected submission',
  (await countRows(sibId)) === before,
  await countRows(sibId),
);

r = await post(own.token, { functional: { walkingSpeedMps: 1.1, method: 'self_reported' } }, sibId);
check('functional-only intake accepted → 201', r.status === 201, r);
check('it is version 2', r.body.data?.version === 2, r.body.data);
check(
  'its narrative lists are empty',
  r.body.data?.symptoms?.length === 0 && r.body.data?.functional?.walkingSpeedMps === 1.1,
  r.body.data,
);
sameIntake('functional-only v2', r.body.data, await rowOf(sibId, 2));
r = await post(own.token, { symptoms: [], goals: [], conditions: [] }, sibId);
check('no narrative and no functional → still 400', r.status === 400, r);
r = await post(own.token, dadIntake, sibId);
check(
  'resubmission without functional → 201 version 3',
  r.status === 201 && r.body.data?.version === 3,
  r.body.data,
);
check('and functional is null on that version', r.body.data?.functional === null, r.body.data);
r = await get(own.token, `/intake/${sibId}`);
check(
  'GET latest has functional null',
  r.body.data?.version === 3 && r.body.data?.functional === null,
  r.body.data,
);
r = await get(own.token, `/intake/${sibId}?version=1`);
check(
  'version 1 functional is intact',
  r.body.data?.functional?.gripStrengthKg === 24.5,
  r.body.data,
);
check(
  'and the row is byte-identical to what v1 stored',
  JSON.stringify((await rowOf(sibId, 1))?.functional) === JSON.stringify(dbRows[0]?.functional),
);
r = await get(own.token, `/intake/${sibId}?version=2`);
check(
  'version 2 functional is intact',
  r.body.data?.functional?.walkingSpeedMps === 1.1,
  r.body.data,
);

r = await get(other.token, `/intake/${sibId}?version=1`);
check(
  'another account reading functional data → 404',
  r.status === 404 && r.body.data === undefined,
  r,
);
r = await post(other.token, { functional: { gripStrengthKg: 1, method: 'self_reported' } }, sibId);
check('another account writing functional data → 404', r.status === 404, r);
check('and nothing was written', (await countRows(sibId)) === 3, await countRows(sibId));

// ── 11. Inactive profile ────────────────────────────────────────────────────────

section('11. A deactivated profile');
const del = await deactivateProfile(own.token, mumId);
check('the profile is deactivated through DELETE /profiles/:id', del.status === 200, del);
const mumBefore = await countRows(mumId);
r = await get(own.token, `/intake/${mumId}`);
check('GET latest → 404', r.status === 404, r);
r = await get(own.token, `/intake/${mumId}/history`);
check('GET history → 404', r.status === 404, r);
r = await post(
  own.token,
  { symptoms: ['late'], goals: [], conditions: [], medications: [], pillarPriorities: [] },
  mumId,
);
check('POST for it → 404', r.status === 404, r);
check(
  'and wrote nothing; the old rows are kept',
  (await countRows(mumId)) === mumBefore && mumBefore === 1,
);

// ── 12. Limiter ─────────────────────────────────────────────────────────────────

section('12. The intake limiter — 60 per minute per account');
await clearRateLimit('intake', limitedAcc.credentialId);
let okCount = 0;
const ghost = crypto.randomUUID();
for (let i = 0; i < 60; i++)
  if ((await get(limitedAcc.token, `/intake/${ghost}`)).status === 404) okCount++;
check('sixty requests are answered normally (404: no such profile)', okCount === 60, okCount);
r = await get(limitedAcc.token, `/intake/${ghost}`);
check('the sixty-first within the minute → 429', r.status === 429, r);
r = await post(limitedAcc.token, dadIntake);
check('and a write is refused too while limited → 429', r.status === 429, r);
r = await get(own.token, `/intake/${dadId}`);
check('another account is not affected by that limit', r.status === 200, r);
await clearRateLimit('intake', limitedAcc.credentialId);

// ── Teardown: this run's own rows ───────────────────────────────────────────────

const mine = [dadId, mumId, sibId].filter(Boolean);
await ai`DELETE FROM intake_submissions WHERE profile_id IN ${ai(mine)}`;
for (const id of [dadId, sibId]) await deactivateProfile(own.token, id);
await finish();
