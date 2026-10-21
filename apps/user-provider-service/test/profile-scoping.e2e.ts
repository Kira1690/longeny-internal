/**
 * End-to-end tests for multi-profile data isolation on the /progress surface, under the testing
 * improvement principle (prep/testing/README.md): zero mock, zero stub, zero seeding.
 *
 * The contract under test (docs/09-auth-permissions-and-profile-context.md §3): health data
 * belongs to a PROFILE, not to the account. One account owns many profiles;
 * `X-Active-Profile-Id` names which one a request acts as; omitting it acts as the account
 * owner's `self` profile; a profile the account does not own answers 404, never 403.
 *
 * Both accounts register and log in through auth-service; the profiles come from POST /profiles.
 * Every response is cross-checked against the progress_entries / habits / goals rows, deletes
 * are confirmed row by row, and each route has its negative matrix (401, revoked, 403, 404,
 * 400, inactive profile). SQL below is read-only.
 *
 * Run:
 *   set -a; source .env; set +a
 *   bun run apps/user-provider-service/test/profile-scoping.e2e.ts
 * Needs auth-service (AUTH_URL) and user-provider-service (TEST_BASE_URL).
 */
import crypto from 'node:crypto';
import {
  http,
  AUTH,
  type Json,
  UP,
  check,
  core,
  createProfile,
  deactivateProfile,
  expectRevoked,
  finish,
  loginSuperAdmin,
  register,
  requireServices,
  section,
  selfProfileId,
  skip,
  userRowId,
  waitFor,
  withPermissions,
} from '../../../testing/real-api.js';

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
]);

/** Headers naming the profile a request acts as. */
const asProfile = (profileId?: string): Record<string, string> =>
  profileId === undefined ? {} : { 'X-Active-Profile-Id': profileId };
const api = (
  method: string,
  path: string,
  token: string | null,
  profileId?: string,
  body?: unknown,
) => http(method, path, token, body, UP, asProfile(profileId));

/** True when a response payload contains a row with this id. */
const hasId = (rows: unknown, id: string) =>
  Array.isArray(rows) && (rows as Array<{ id?: string }>).some((row) => row?.id === id);
const idsOf = (rows: unknown): string[] =>
  Array.isArray(rows) ? (rows as Array<{ id: string }>).map((row) => row.id) : [];

// ── Fixture: two real accounts, three profiles ───────────────────────────────

section('setup through real routes');
const sup = await loginSuperAdmin();
const owner = await register('owner', 'scoping');
const other = await register('outsider', 'scoping');
const limited = await register('limited', 'scoping');
const noProgress = await register('noprogress', 'scoping');
const ownerRow = await userRowId(owner.credentialId);
const otherRow = await userRowId(other.credentialId);
await selfProfileId(owner.token);

const selfId = await selfProfileId(owner.token);
const otherSelfId = await selfProfileId(other.token);
await selfProfileId(limited.token);
await selfProfileId(noProgress.token);
const fatherId = (
  await createProfile(owner.token, { relation: 'father', firstName: 'Ramesh', lastName: 'Scoping' })
).id;
const motherId = (
  await createProfile(owner.token, { relation: 'mother', firstName: 'Sunita', lastName: 'Scoping' })
).id;
const goneId = (
  await createProfile(owner.token, { relation: 'other', firstName: 'Gone', lastName: 'Scoping' })
).id;
check(
  'father, mother and self are three distinct profiles of one account',
  new Set([fatherId, motherId, selfId]).size === 3,
  { selfId, fatherId, motherId },
);
check(
  'the profile rows belong to the owner account and the outsider owns none of them',
  (
    await core`SELECT id FROM profiles WHERE account_user_id = ${ownerRow}::uuid AND id = ANY(${[fatherId, motherId, selfId]}::uuid[])`
  ).length === 3 &&
    (
      await core`SELECT id FROM profiles WHERE account_user_id = ${otherRow}::uuid AND id = ANY(${[fatherId, motherId]}::uuid[])`
    ).length === 0,
);

// ── 2. Write health data while acting as the father ──────────────────────────

section('2. Write progress data acting as the father profile');
// Baseline: what the self profile owns BEFORE the father writes anything. /progress/entries
// upserts on (subject, metric, date); if that were keyed on the account, the father's write would
// take over the self profile's row of the same metric.
let r = await api('POST', '/progress/entries', owner.token, selfId, {
  metricType: 'weight',
  value: 70,
  unit: 'kg',
  notes: 'self weight',
});
check('self: POST /progress/entries 201 (seeds the takeover check)', r.status === 201, r);
const selfEntryId = r.body.data?.id as string;
r = await api('GET', '/progress/entries?limit=100', owner.token);
const selfEntryIdsBefore = idsOf(r.body.data);
check('self entry is listed before the father writes', selfEntryIdsBefore.includes(selfEntryId));

r = await api('POST', '/progress/entries', owner.token, fatherId, {
  metricType: 'weight',
  value: 82.5,
  unit: 'kg',
  notes: "father's weight",
});
check('POST /progress/entries 201', r.status === 201, r);
const fatherEntryId = r.body.data?.id as string;
const [entryRow] = await core`SELECT * FROM progress_entries WHERE id = ${fatherEntryId}::uuid`;
check(
  'every response field equals the progress_entries row',
  r.body.data?.user_id === entryRow?.user_id &&
    r.body.data?.profile_id === entryRow?.profile_id &&
    r.body.data?.type === entryRow?.type &&
    r.body.data?.metric === entryRow?.metric &&
    r.body.data?.value === entryRow?.value &&
    r.body.data?.unit === entryRow?.unit &&
    r.body.data?.notes === entryRow?.notes &&
    r.body.data?.date === new Date(entryRow?.date).toISOString().slice(0, 10) &&
    new Date(r.body.data?.created_at).getTime() === new Date(entryRow?.created_at).getTime(),
  { api: r.body.data, row: entryRow },
);
check(
  'the row is stored under the father profile and the owner (progress tables key user_id on the auth credential id)',
  entryRow?.profile_id === fatherId && entryRow?.user_id === owner.credentialId,
  entryRow,
);

r = await api('POST', '/progress/habits', owner.token, fatherId, {
  name: 'Morning walk (father)',
  frequency: 'DAILY',
  targetCount: 1,
});
check('POST /progress/habits 201', r.status === 201, r);
const fatherHabitId = r.body.data?.id as string;
const [habitRow] = await core`SELECT * FROM habits WHERE id = ${fatherHabitId}::uuid`;
check(
  'every habit response field equals the habits row',
  r.body.data?.user_id === habitRow?.user_id &&
    r.body.data?.profile_id === habitRow?.profile_id &&
    r.body.data?.title === habitRow?.title &&
    r.body.data?.frequency === habitRow?.frequency &&
    r.body.data?.target_count === habitRow?.target_count &&
    r.body.data?.is_active === habitRow?.is_active &&
    r.body.data?.streak === habitRow?.streak &&
    r.body.data?.total_completions === habitRow?.total_completions &&
    habitRow?.profile_id === fatherId &&
    habitRow?.user_id === owner.credentialId &&
    habitRow?.title === 'Morning walk (father)',
  { api: r.body.data, row: habitRow },
);

r = await api('POST', '/progress/goals', owner.token, fatherId, {
  title: 'Reverse type-2 diabetes (father)',
  startDate: new Date().toISOString().split('T')[0],
  targetValue: 75,
  unit: 'kg',
});
check('POST /progress/goals 201', r.status === 201, r);
const fatherGoalId = r.body.data?.id as string;
const [goalRow] = await core`SELECT * FROM goals WHERE id = ${fatherGoalId}::uuid`;
check(
  'every goal response field equals the goals row',
  r.body.data?.user_id === goalRow?.user_id &&
    r.body.data?.profile_id === goalRow?.profile_id &&
    r.body.data?.title === goalRow?.title &&
    r.body.data?.target_value === goalRow?.target_value &&
    r.body.data?.current_value === goalRow?.current_value &&
    r.body.data?.unit === goalRow?.unit &&
    r.body.data?.status === goalRow?.status &&
    r.body.data?.start_date === new Date(goalRow?.start_date).toISOString().slice(0, 10) &&
    goalRow?.profile_id === fatherId &&
    goalRow?.user_id === owner.credentialId,
  { api: r.body.data, row: goalRow },
);

// ── 2b. negative matrix for the writers ──────────────────────────────────────

section('2b. Negative matrix for POST /progress/{entries,habits,goals}');
const writers: Array<[string, unknown, unknown]> = [
  ['/progress/entries', { metricType: 'weight', value: 1, unit: 'kg' }, { metricType: 'weight' }],
  ['/progress/habits', { name: 'x', frequency: 'DAILY', targetCount: 1 }, { frequency: 'DAILY' }],
  ['/progress/goals', { title: 'x', startDate: '2026-10-20' }, { targetValue: 5 }],
];
const countsFor = async () =>
  (
    await core`SELECT
      (SELECT count(*)::int FROM progress_entries WHERE profile_id = ${fatherId}::uuid) AS e,
      (SELECT count(*)::int FROM habits WHERE profile_id = ${fatherId}::uuid) AS h,
      (SELECT count(*)::int FROM goals WHERE profile_id = ${fatherId}::uuid) AS g`
  )[0] as Json;
const writeBase = await countsFor();
const readOnlyToken = await withPermissions(
  sup,
  limited,
  ['profiles:read', 'progress:read'],
  'scoping',
);
for (const [path, good, bad] of writers) {
  const name = `POST ${path}`;
  r = await api('POST', path, null, fatherId, good);
  check(`${name}: no token -> 401`, r.status === 401, r);
  r = await api('POST', path, readOnlyToken, undefined, good);
  check(`${name}: token without progress:write -> 403`, r.status === 403, r);
  r = await api('POST', path, other.token, fatherId, good);
  check(`${name}: another account naming the father -> 404`, r.status === 404, r);
  r = await api('POST', path, owner.token, goneId, good);
  check(
    `${name}: the owner writes a fixture row into the profile that section 8b deactivates (201)`,
    [201].includes(r.status),
    r,
  );
  r = await api('POST', path, owner.token, fatherId, bad);
  check(`${name}: malformed/missing fields -> 400`, r.status === 400, r);
  r = await api('POST', path, owner.token, fatherId, '{"not json');
  check(`${name}: unparseable JSON -> 400`, r.status === 400, r);
  r = await api('POST', path, owner.token, 'not-a-uuid', good);
  check(`${name}: malformed X-Active-Profile-Id -> 404 (never 500)`, r.status === 404, r);
  await expectRevoked(owner, 'POST', path, good, UP, asProfile(fatherId));
}
const writeAfter = await countsFor();
check(
  'none of the refused writes added a row to the father profile',
  JSON.stringify(writeAfter) === JSON.stringify(writeBase),
  { writeBase, writeAfter },
);

// ── 2c. review and reminder writers: an empty or malformed body is a 400, never a 500 (G182) ───

section('2c. POST/PUT /progress/{reviews,reminders}: bad bodies answer 400 (G182)');
{
  const remindersOf = async () =>
    Number(
      (await core`SELECT count(*)::int AS n FROM reminders WHERE user_id = ${ownerRow}::uuid`)[0]
        ?.n,
    );
  const reviewsOf = async () =>
    Number(
      (
        await core`SELECT count(*)::int AS n FROM reviews WHERE user_id = ${owner.credentialId}::uuid`
      )[0]?.n,
    );
  const remBefore = await remindersOf();
  const revBefore = await reviewsOf();
  const okReminder = {
    title: 'Drink water',
    reminderType: 'wellness',
    scheduledAt: '2030-01-01T09:00:00Z',
  };
  const bads: Array<[string, string, unknown]> = [
    ['POST /progress/reviews', 'no body', undefined],
    ['POST /progress/reviews', 'empty object', {}],
    [
      'POST /progress/reviews',
      'rating out of range',
      { providerId: crypto.randomUUID(), rating: 9 },
    ],
    ['POST /progress/reviews', 'rating but no target', { rating: 5 }],
    [
      'POST /progress/reviews',
      'targetId not a uuid',
      { targetType: 'PROVIDER', targetId: 'x', rating: 4 },
    ],
    ['POST /progress/reminders', 'no body', undefined],
    ['POST /progress/reminders', 'empty object', {}],
    ['POST /progress/reminders', 'scheduledAt not a date', { ...okReminder, scheduledAt: 'nope' }],
    ['POST /progress/reminders', 'unknown reminderType', { ...okReminder, reminderType: 'zzz' }],
    ['POST /progress/reminders', 'blank title', { ...okReminder, title: '  ' }],
    ['POST /progress/reminders', 'unparseable JSON', '{"not json'],
  ];
  for (const [route, why, body] of bads) {
    const [method, path] = route.split(' ') as [string, string];
    r = await api(method, path, owner.token, selfId, body);
    check(`${route}: ${why} -> 400`, r.status === 400, { status: r.status, body: r.body });
  }
  check(
    'none of the refused writes added a review or a reminder',
    (await remindersOf()) === remBefore && (await reviewsOf()) === revBefore,
  );
  r = await api('POST', '/progress/reminders', owner.token, selfId, okReminder);
  check('POST /progress/reminders with a valid body -> 201', r.status === 201, r);
  const reminderId = r.body?.data?.id as string;
  r = await api('PUT', `/progress/reminders/${reminderId}`, owner.token, selfId);
  check('PUT /progress/reminders/:id with no body -> 400', r.status === 400, r);
  r = await api('PUT', `/progress/reminders/${reminderId}`, owner.token, selfId, {
    scheduledAt: 'nope',
  });
  check('PUT /progress/reminders/:id with a bad date -> 400', r.status === 400, r);
  r = await api('PUT', `/progress/reminders/${reminderId}`, owner.token, selfId, {
    isActive: false,
  });
  check('PUT /progress/reminders/:id with a valid partial body -> 200', r.status === 200, r);
  r = await api('PUT', `/progress/reviews/${crypto.randomUUID()}`, owner.token, selfId);
  check('PUT /progress/reviews/:id with no body -> 400', r.status === 400, r);
  r = await api('POST', '/progress/reviews', owner.token, selfId, {
    targetType: 'PROGRAM',
    targetId: crypto.randomUUID(),
    rating: 5,
    comment: 'G182 check',
  });
  check('POST /progress/reviews with a valid body -> 201 (not the old 500)', r.status === 201, r);
  r = await api('POST', '/progress/reviews', owner.token, selfId, {
    targetType: 'PROGRAM',
    targetId: crypto.randomUUID(),
    rating: 'five',
  });
  check('POST /progress/reviews with a string rating -> 400', r.status === 400, r);
}

// ── 3. The father reads back his own rows ────────────────────────────────────

section('3. The father profile reads back its own rows');
r = await api('GET', '/progress/entries', owner.token, fatherId);
check('father sees his entry', r.status === 200 && hasId(r.body.data, fatherEntryId), r.body);
const listed = r.body.data?.find((e: Json) => e.id === fatherEntryId);
check(
  'the listed entry equals the stored row',
  listed?.value === entryRow?.value &&
    listed?.profile_id === fatherId &&
    listed?.notes === entryRow?.notes,
  listed,
);
const dbEntryIds = (
  await core`SELECT id FROM progress_entries WHERE profile_id = ${fatherId}::uuid`
).map((x) => x.id);
check(
  'and the list is exactly the father’s rows in the database',
  idsOf(r.body.data).sort().join() === dbEntryIds.sort().join(),
  { api: idsOf(r.body.data), db: dbEntryIds },
);
r = await api('GET', '/progress/habits', owner.token, fatherId);
check('father sees his habit', r.status === 200 && hasId(r.body.data, fatherHabitId), r.body);
r = await api('GET', '/progress/goals', owner.token, fatherId);
check('father sees his goal', r.status === 200 && hasId(r.body.data, fatherGoalId), r.body);

// ── 4. Sibling profile under the SAME account sees none of it ────────────────

section('4. The mother profile — same account — sees none of the father’s rows');
r = await api('GET', '/progress/entries', owner.token, motherId);
check('entries: 200', r.status === 200, r.status);
check("entries: father's entry absent", !hasId(r.body.data, fatherEntryId), r.body.data);
r = await api('GET', '/progress/habits', owner.token, motherId);
check('habits: 200', r.status === 200, r.status);
check("habits: father's habit absent", !hasId(r.body.data, fatherHabitId), r.body.data);
r = await api('GET', '/progress/goals', owner.token, motherId);
check('goals: 200', r.status === 200, r.status);
check("goals: father's goal absent", !hasId(r.body.data, fatherGoalId), r.body.data);

// ── 5. No header at all = the account owner's self profile ───────────────────

section('5. No X-Active-Profile-Id — acts as self, and self is not the father');
r = await api('GET', '/progress/entries', owner.token);
check('entries: 200 (header is optional)', r.status === 200, r.status);
check("entries: father's entry absent", !hasId(r.body.data, fatherEntryId), r.body.data);
check('entries: self entry present', hasId(r.body.data, selfEntryId), r.body.data);
r = await api('GET', '/progress/habits', owner.token);
check('habits: 200', r.status === 200, r.status);
check("habits: father's habit absent", !hasId(r.body.data, fatherHabitId), r.body.data);
r = await api('GET', '/progress/goals', owner.token);
check('goals: 200', r.status === 200, r.status);
check("goals: father's goal absent", !hasId(r.body.data, fatherGoalId), r.body.data);

r = await api('GET', '/progress/entries?limit=100', owner.token);
const selfEntryIdsAfter = idsOf(r.body.data);
const stolen = selfEntryIdsBefore.filter((id) => !selfEntryIdsAfter.includes(id));
check("the father's write did not take over any of self's rows", stolen.length === 0, stolen);
const [selfRow] =
  await core`SELECT profile_id, value, notes FROM progress_entries WHERE id = ${selfEntryId}::uuid`;
check(
  'in the database the self row is untouched (still self, still 70 kg)',
  selfRow?.profile_id === selfId && selfRow?.value === 70 && selfRow?.notes === 'self weight',
  selfRow,
);

r = await api('GET', '/progress/entries', owner.token, selfId);
check(
  'explicit self id behaves the same as no header',
  r.status === 200 && !hasId(r.body.data, fatherEntryId) && hasId(r.body.data, selfEntryId),
  r.body,
);

// ── 6. Dashboard reflects only the acting profile ────────────────────────────

section('6. GET /progress/dashboard is scoped to the acting profile');
r = await api('GET', '/progress/dashboard', owner.token, fatherId);
check('father dashboard 200', r.status === 200, r.status);
check(
  "father dashboard shows the father's entry",
  hasId(r.body.data?.recentEntries, fatherEntryId),
  r.body.data?.recentEntries,
);
check(
  "father dashboard shows the father's habit",
  hasId(r.body.data?.activeHabits, fatherHabitId),
  r.body.data?.activeHabits,
);
check(
  'every dashboard row belongs to the father in the database',
  [...(r.body.data?.recentEntries ?? []), ...(r.body.data?.activeHabits ?? [])].every(
    (x: Json) => x.profile_id === fatherId,
  ),
);
for (const [label, token, pid] of [
  ['mother', owner.token, motherId],
  ['self', owner.token, undefined],
] as const) {
  r = await api('GET', '/progress/dashboard', token, pid);
  check(`${label} dashboard 200`, r.status === 200, r.status);
  check(
    `${label} dashboard hides the father's entry`,
    !hasId(r.body.data?.recentEntries, fatherEntryId),
    r.body.data?.recentEntries,
  );
  check(
    `${label} dashboard hides the father's habit`,
    !hasId(r.body.data?.activeHabits, fatherHabitId),
    r.body.data?.activeHabits,
  );
}

// ── 7. A different account sees nothing, and cannot confirm existence ────────

section('7. A second account (a different real login) is isolated');
r = await api('GET', '/progress/entries', other.token);
check('other account: entries 200 for its own self profile', r.status === 200, r);
check("other account: father's entry absent", !hasId(r.body.data, fatherEntryId), r.body.data);
r = await api('GET', '/progress/habits', other.token);
check("other account: father's habit absent", !hasId(r.body.data, fatherHabitId), r.body.data);
r = await api('GET', '/progress/goals', other.token);
check("other account: father's goal absent", !hasId(r.body.data, fatherGoalId), r.body.data);
for (const path of [
  '/progress/entries',
  '/progress/habits',
  '/progress/goals',
  '/progress/dashboard',
]) {
  r = await api('GET', path, other.token, fatherId);
  check(
    `other account naming the father's profile id on GET ${path} -> 404, never 403`,
    r.status === 404,
    {
      status: r.status,
      body: r.body,
    },
  );
}
r = await api('POST', '/progress/entries', other.token, fatherId, {
  metricType: 'weight',
  value: 1,
  unit: 'kg',
});
check('…and cannot write into it -> 404', r.status === 404, { status: r.status, body: r.body });
check(
  'the refused write created no row for the father or the outsider',
  (await countsFor()).e === writeAfter.e &&
    (
      await core`SELECT 1 FROM progress_entries WHERE user_id = ${other.credentialId}::uuid AND value = 1`
    ).length === 0,
);
for (const path of [
  '/progress/entries',
  '/progress/habits',
  '/progress/goals',
  '/progress/dashboard',
]) {
  r = await api('GET', path, null, fatherId);
  check(`GET ${path}: no token -> 401`, r.status === 401, r.status);
  r = await api('GET', path, readOnlyToken, undefined);
  check(
    `GET ${path}: a token with progress:read only reads fine -> 200`,
    r.status === 200,
    r.status,
  );
}
const noPermToken = await withPermissions(sup, noProgress, ['profiles:read'], 'scoping');
for (const path of [
  '/progress/entries',
  '/progress/habits',
  '/progress/goals',
  '/progress/dashboard',
]) {
  r = await api('GET', path, noPermToken, undefined);
  check(`GET ${path}: token without progress:read -> 403`, r.status === 403, r.status);
  await expectRevoked(owner, 'GET', path, undefined, UP, asProfile(fatherId));
}
check(
  'the outsider’s own self profile is unaffected by all of it',
  (await api('GET', '/progress/entries', other.token, otherSelfId)).status === 200,
);

// ── 8. Bad profile ids are 404, never 500 ────────────────────────────────────

section('8. Malformed / unknown / empty X-Active-Profile-Id');
r = await api('GET', '/progress/entries', owner.token, 'not-a-uuid');
check('malformed id -> 404, not 500', r.status === 404, { status: r.status, body: r.body });
r = await api('GET', '/progress/entries', owner.token, crypto.randomUUID());
check('non-existent id -> 404', r.status === 404, { status: r.status, body: r.body });
r = await api('GET', '/progress/dashboard', owner.token, '');
check('empty header falls back to self -> 200', r.status === 200, r.status);

// ── 8b. inactive profile ─────────────────────────────────────────────────────

section('8b. A deactivated profile is not an acting profile');
r = await api('GET', '/progress/entries', owner.token, goneId);
const goneBefore = idsOf(r.body.data);
check(
  'the soon-to-be-deactivated profile holds the entry written above',
  goneBefore.length >= 1,
  r.body,
);
const deact = await deactivateProfile(owner.token, goneId);
check('owner deactivates it through the real route', deact.status === 200, deact);
for (const path of [
  '/progress/entries',
  '/progress/habits',
  '/progress/goals',
  '/progress/dashboard',
]) {
  r = await api('GET', path, owner.token, goneId);
  check(`GET ${path} acting as the deactivated profile -> 404`, r.status === 404, r);
}
r = await api('POST', '/progress/entries', owner.token, goneId, {
  metricType: 'weight',
  value: 3,
  unit: 'kg',
});
check('POST /progress/entries as the deactivated profile -> 404', r.status === 404, r);
check(
  'its stored rows are kept (history), and no new row appeared',
  (await core`SELECT id FROM progress_entries WHERE profile_id = ${goneId}::uuid`).length ===
    goneBefore.length,
);

// ── 9. Cross-profile delete must not delete ──────────────────────────────────

section('9. Deleting the father’s entry while acting as someone else');
const rowsBeforeDelete =
  await core`SELECT id FROM progress_entries WHERE user_id = ${owner.credentialId}::uuid ORDER BY id`;
r = await api('DELETE', `/progress/entries/${fatherEntryId}`, owner.token, motherId);
check('mother cannot delete it -> 404', r.status === 404, { status: r.status, body: r.body });
check(
  'the row is still in the database after the mother’s attempt',
  (await core`SELECT 1 FROM progress_entries WHERE id = ${fatherEntryId}::uuid`).length === 1,
);
r = await api('DELETE', `/progress/entries/${fatherEntryId}`, other.token);
check('other account cannot delete it -> 404', r.status === 404, {
  status: r.status,
  body: r.body,
});
r = await api('DELETE', `/progress/entries/${fatherEntryId}`, other.token, fatherId);
check('other account naming the father cannot delete it -> 404', r.status === 404, r.status);
r = await api('DELETE', `/progress/entries/${fatherEntryId}`, null, fatherId);
check('no token -> 401', r.status === 401, r.status);
r = await api('DELETE', `/progress/entries/${fatherEntryId}`, readOnlyToken);
check('token without progress:write -> 403', r.status === 403, r.status);
r = await api('DELETE', '/progress/entries/not-a-uuid', owner.token, fatherId);
check('malformed entry id -> 400 and deletes nothing', r.status === 400, r);
await expectRevoked(
  owner,
  'DELETE',
  `/progress/entries/${fatherEntryId}`,
  undefined,
  UP,
  asProfile(fatherId),
);
check(
  'every refused delete left all rows of the account untouched',
  JSON.stringify(
    await core`SELECT id FROM progress_entries WHERE user_id = ${owner.credentialId}::uuid ORDER BY id`,
  ) === JSON.stringify(rowsBeforeDelete),
);
r = await api('GET', '/progress/entries', owner.token, fatherId);
check(
  'entry still readable by the father afterwards',
  r.status === 200 && hasId(r.body.data, fatherEntryId),
  r.body,
);

r = await api('DELETE', `/progress/entries/${fatherEntryId}`, owner.token, fatherId);
check('the father profile itself can delete it -> 200', r.status === 200, {
  status: r.status,
  body: r.body,
});
check(
  'the row is gone from the database, and only that row: every other entry of the account remains',
  (await core`SELECT 1 FROM progress_entries WHERE id = ${fatherEntryId}::uuid`).length === 0 &&
    JSON.stringify(
      await core`SELECT id FROM progress_entries WHERE user_id = ${owner.credentialId}::uuid ORDER BY id`,
    ) === JSON.stringify(rowsBeforeDelete.filter((x) => x.id !== fatherEntryId)),
);
r = await api('GET', '/progress/entries', owner.token, fatherId);
check('entry gone after the in-profile delete', !hasId(r.body.data, fatherEntryId), r.body.data);
r = await api('DELETE', `/progress/entries/${fatherEntryId}`, owner.token, fatherId);
check('deleting it again -> 404', r.status === 404, r.status);
check(
  'the father’s habit and goal rows were not touched by the entry delete',
  (await core`SELECT 1 FROM habits WHERE id = ${fatherHabitId}::uuid`).length === 1 &&
    (await core`SELECT 1 FROM goals WHERE id = ${fatherGoalId}::uuid`).length === 1,
);

// ── 10. Every attempt is audited under the acting profile ────────────────────

section('10. PHI audit rows for the progress surface');
const audit = await waitFor(
  () => core`SELECT actor_id, status_code, success FROM phi_access_log
              WHERE profile_id = ${fatherId}::uuid AND path LIKE '/progress/%'`,
  (rows) => rows.length >= 20,
);
check(
  'audit rows exist under the father profile for the owner’s successful reads and writes (200, 201)',
  audit.some((a) => a.actor_id === owner.credentialId && a.status_code === 201) &&
    audit.some((a) => a.actor_id === owner.credentialId && a.status_code === 200),
  [...new Set(audit.map((a) => a.status_code))],
);
const denials = await waitFor(
  () => core`SELECT actor_id, status_code, success FROM phi_access_log
               WHERE actor_id = ANY(${[other.credentialId, noProgress.credentialId, limited.credentialId]}) AND path LIKE '/progress/%'`,
  (rows) => rows.some((a) => a.status_code === 404) && rows.some((a) => a.status_code === 403),
);
check(
  'refusals are audited and attributed to the account that made them (outsider 404, limited tokens 403)',
  denials.some(
    (a) => a.actor_id === other.credentialId && a.status_code === 404 && a.success === false,
  ) && denials.some((a) => a.status_code === 403 && a.success === false),
  denials,
);
check(
  'success follows the status code on every audited row',
  [...audit, ...denials].every((a) => a.success === a.status_code < 400),
);

// Cleanup: deactivate the profiles this run created (rows are kept for audit).
await deactivateProfile(owner.token, fatherId);
await deactivateProfile(owner.token, motherId);

await finish();
