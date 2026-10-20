/**
 * End-to-end tests for the multi-profile / family (RRO) API, under the testing improvement
 * principle (prep/testing/README.md): zero mock, zero stub, zero seeding.
 *
 * Every actor registers and logs in through auth-service; roles and permission sets come from the
 * real RBAC routes (no token is signed here). Each response is cross-checked against the row it
 * claims to describe (profiles, rro_state, rro_transition, caregiver_consent(+audit),
 * notification_targets, notification_log, phi_access_log) and the delivered email is read back
 * from Mailpit. SQL below is read-only; the run leaves its own rows in place (history is kept).
 *
 * Run:
 *   set -a; source .env; set +a
 *   bun run apps/user-provider-service/test/profiles-rro.e2e.ts
 * Needs auth-service (AUTH_URL), user-provider-service (TEST_BASE_URL), Postgres, Redis, Mailpit.
 */
import crypto from 'node:crypto';
import {
  http,
  AUTH,
  type Json,
  UP,
  assignRoles,
  check,
  clearRateLimit,
  core,
  createProfile,
  deactivateProfile,
  expectRevoked,
  finish,
  hmac,
  loginSuperAdmin,
  mailSearch,
  register,
  requireServices,
  section,
  selfProfileId,
  userRowId,
  waitFor,
  withPermissions,
} from '../../../testing/real-api.js';

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
]);

const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);

/** Every column the API returns for a profile equals the stored row (ciphertext never returned). */
function profileMatchesRow(api: Json, row: Json) {
  return (
    api?.id === row?.id &&
    api?.account_user_id === row?.account_user_id &&
    api?.relation === row?.relation &&
    api?.is_self === row?.is_self &&
    api?.first_name === row?.first_name &&
    api?.last_name === row?.last_name &&
    api?.email === row?.email &&
    api?.gender === row?.gender &&
    api?.avatar_url === row?.avatar_url &&
    api?.notes === row?.notes &&
    api?.status === row?.status &&
    iso(api?.created_at) === iso(row?.created_at) &&
    iso(api?.updated_at) === iso(row?.updated_at) &&
    api?.has_phone === Boolean(row?.phone_encrypted) &&
    api?.has_date_of_birth === Boolean(row?.date_of_birth_encrypted) &&
    api?.phone_hash === undefined &&
    api?.phone_encrypted === undefined &&
    api?.date_of_birth_encrypted === undefined
  );
}
const profileRow = async (id: string) =>
  (await core`SELECT * FROM profiles WHERE id = ${id}::uuid`)[0] as Json;
const stateRow = async (id: string) =>
  (await core`SELECT * FROM rro_state WHERE profile_id = ${id}::uuid`)[0] as Json;
/** A snapshot of every profile row of an account, to prove "only that row changed". */
const accountProfiles = async (accountRowId: string) =>
  JSON.stringify(
    await core`SELECT * FROM profiles WHERE account_user_id = ${accountRowId}::uuid ORDER BY id`,
  );

// ── Fixture: all through real routes ─────────────────────────────────────────

section('setup through real routes');
const sup = await loginSuperAdmin();
const owner = await register('owner', 'prro');
const other = await register('other', 'prro');
const rbac = await register('rbac', 'prro');
const limited = await register('limited', 'prro');
const matrixAcct = await register('matrix', 'prro');
const ownerRow = await userRowId(owner.credentialId);
const otherRow = await userRowId(other.credentialId);
const selfOther = await selfProfileId(other.token);
await selfProfileId(limited.token);

// ── Profiles CRUD ────────────────────────────────────────────────────────────

section('1. GET /profiles — lists profiles, auto-creates self');
let r = await http('GET', '/profiles', owner.token);
check('200 OK', r.status === 200, r);
const selfProfile = r.body.data?.find((p: Json) => p.is_self);
check('self profile exists', Boolean(selfProfile), r.body.data);
const selfId = selfProfile?.id as string;
const selfRowDb = await profileRow(selfId);
check(
  'the self profile equals its database row (relation self, active, owned by the account)',
  profileMatchesRow(selfProfile, selfRowDb) &&
    selfRowDb?.relation === 'self' &&
    selfRowDb?.status === 'active' &&
    selfRowDb?.account_user_id === ownerRow,
  { api: selfProfile, row: selfRowDb },
);
check(
  'the list is exactly the account’s active profile rows',
  r.body.data.length ===
    (
      await core`SELECT 1 FROM profiles WHERE account_user_id = ${ownerRow}::uuid AND status = 'active'`
    ).length,
);
check(
  'a fresh self profile also starts at RRO intake (database)',
  (await stateRow(selfId))?.current_state === 'intake',
);

section('2. POST /profiles — create dependent (father)');
const PHONE = `+9198${RUN8()}`;
function RUN8() {
  return String(Date.now()).slice(-8);
}
r = await http('POST', '/profiles', owner.token, {
  relation: 'father',
  firstName: 'Ramesh',
  lastName: 'Dafada',
  email: 'ramesh@example.com',
  phone: PHONE,
  dateOfBirth: '1958-04-12',
  gender: 'male',
  goal: 'Reverse type-2 diabetes',
});
check('201 Created', r.status === 201, r);
check('relation is father', r.body.data?.relation === 'father', r.body.data);
check(
  'phone never returned (encrypted at rest)',
  r.body.data?.phone_hash === undefined && r.body.data?.phone_encrypted === undefined,
  r.body.data,
);
check('has_phone flag set instead', r.body.data?.has_phone === true, r.body.data);
check(
  'RRO state starts at intake',
  r.body.data?.rroState?.current_state === 'intake',
  r.body.data?.rroState,
);
const profileId = r.body.data?.id as string;
const created = await profileRow(profileId);
check(
  'every response field equals the profiles row',
  profileMatchesRow(r.body.data, created) &&
    created?.first_name === 'Ramesh' &&
    created?.last_name === 'Dafada' &&
    created?.gender === 'male' &&
    created?.is_self === false &&
    created?.account_user_id === ownerRow,
  { api: r.body.data, row: created },
);
const createdState = await stateRow(profileId);
check(
  'rro_state row exists: intake, with the goal, matching the response',
  createdState?.current_state === 'intake' &&
    createdState?.goal === 'Reverse type-2 diabetes' &&
    r.body.data?.rroState?.id === createdState?.id &&
    r.body.data?.rroState?.goal === createdState?.goal,
  createdState,
);
const firstTransition =
  await core`SELECT * FROM rro_transition WHERE profile_id = ${profileId}::uuid`;
check(
  'one initial transition (null -> intake, source system) was written',
  firstTransition.length === 1 &&
    firstTransition[0]?.from_state === null &&
    firstTransition[0]?.to_state === 'intake' &&
    firstTransition[0]?.source === 'system',
  firstTransition,
);
check(
  'the phone and date of birth are stored as ciphertext (not the plain values)',
  Boolean(created?.phone_encrypted) &&
    !created.phone_encrypted.includes(PHONE) &&
    !String(created?.date_of_birth_encrypted).includes('1958'),
);

section('3. GET /profiles/:id — read one profile');
r = await http('GET', `/profiles/${profileId}`, owner.token);
check('200 + correct profile', r.status === 200 && r.body.data?.first_name === 'Ramesh', r);
check(
  'the response equals the row, and carries the stored rro_state',
  profileMatchesRow(r.body.data, created) && r.body.data?.rroState?.id === createdState?.id,
  r.body.data,
);

section('4. PATCH /profiles/:id — partial update');
const snapBefore = await accountProfiles(ownerRow);
const otherRowsBefore =
  await core`SELECT * FROM profiles WHERE account_user_id = ${ownerRow}::uuid AND id <> ${profileId}::uuid ORDER BY id`;
await Bun.sleep(30);
r = await http('PATCH', `/profiles/${profileId}`, owner.token, { notes: 'Prefers morning calls' });
check(
  '200 + notes persisted',
  r.status === 200 && r.body.data?.notes === 'Prefers morning calls',
  r,
);
const patched = await profileRow(profileId);
check(
  'the row changed: notes set, updated_at moved, everything else equal; the response equals the row',
  patched?.notes === 'Prefers morning calls' &&
    new Date(patched.updated_at) > new Date(created.updated_at) &&
    patched.first_name === created.first_name &&
    patched.phone_encrypted === created.phone_encrypted &&
    patched.relation === created.relation &&
    profileMatchesRow(r.body.data, patched),
  { before: created, after: patched },
);
check(
  'and only that row changed: the account’s other profiles are byte-identical',
  JSON.stringify(
    await core`SELECT * FROM profiles WHERE account_user_id = ${ownerRow}::uuid AND id <> ${profileId}::uuid ORDER BY id`,
  ) === JSON.stringify(otherRowsBefore) && snapBefore !== (await accountProfiles(ownerRow)),
);

section('5. POST /profiles/:id/activate — switch active profile');
r = await http('POST', `/profiles/${profileId}/activate`, owner.token);
check(
  '200 + activeProfileId returned',
  r.status === 200 && r.body.data?.activeProfileId === profileId,
  r,
);
check(
  'the activate payload carries the profile as stored and the account row id',
  r.body.data?.accountUserId === ownerRow &&
    profileMatchesRow(r.body.data?.profile, patched) &&
    r.body.data?.rroState?.profile_id === profileId,
  r.body.data,
);
check(
  'activate wrote nothing to the profile row',
  JSON.stringify(await profileRow(profileId)) === JSON.stringify(patched),
);

section('6. Ownership guard — foreign/unknown profile is rejected');
r = await http('GET', `/profiles/${crypto.randomUUID()}`, owner.token);
check('404, never 200 (unknown id)', r.status === 404, r.status);
r = await http('GET', `/profiles/${selfOther}`, owner.token);
check('404 for a profile that exists but belongs to another account', r.status === 404, r.status);

// ── Caregiver consent ────────────────────────────────────────────────────────

section('7. POST /profiles/:id/consent — grant');
r = await http('POST', `/profiles/${profileId}/consent`, owner.token, {
  consentType: 'health_data',
  status: 'granted',
  notes: 'Signed form',
});
check('201 + status granted', r.status === 201 && r.body.data?.status === 'granted', r);
const consentRows =
  await core`SELECT * FROM caregiver_consent WHERE profile_id = ${profileId}::uuid`;
check(
  'one caregiver_consent row; every response field equals it; granted_by is the caller',
  consentRows.length === 1 &&
    r.body.data?.id === consentRows[0]?.id &&
    r.body.data?.profile_id === profileId &&
    r.body.data?.account_user_id === consentRows[0]?.account_user_id &&
    r.body.data?.consent_type === consentRows[0]?.consent_type &&
    r.body.data?.status === consentRows[0]?.status &&
    r.body.data?.granted_by === consentRows[0]?.granted_by &&
    consentRows[0]?.granted_by === ownerRow &&
    r.body.data?.notes === 'Signed form' &&
    consentRows[0]?.notes === 'Signed form' &&
    iso(r.body.data?.granted_at) === iso(consentRows[0]?.granted_at) &&
    consentRows[0]?.revoked_at === null,
  { api: r.body.data, rows: consentRows },
);
let auditRows = await core`
  SELECT * FROM caregiver_consent_audit WHERE profile_id = ${profileId}::uuid ORDER BY created_at`;
check(
  'caregiver_consent_audit recorded the grant: action granted, actor = the caller, consent id',
  auditRows.length === 1 &&
    auditRows[0]?.action === 'granted' &&
    auditRows[0]?.actor_user_id === ownerRow &&
    auditRows[0]?.consent_id === consentRows[0]?.id,
  auditRows,
);

section('8. GET /profiles/:id/consent — read');
r = await http('GET', `/profiles/${profileId}/consent`, owner.token);
check('200 + exactly 1 record', r.status === 200 && r.body.data?.length === 1, r.body.data);
check(
  'the record equals the stored row',
  r.body.data?.[0]?.id === consentRows[0]?.id && r.body.data?.[0]?.status === 'granted',
);

section('9. POST /profiles/:id/consent — revoke upserts, does not duplicate');
r = await http('POST', `/profiles/${profileId}/consent`, owner.token, {
  consentType: 'health_data',
  status: 'revoked',
});
check(
  'status revoked + revoked_at set',
  r.body.data?.status === 'revoked' && Boolean(r.body.data?.revoked_at),
  r.body.data,
);
r = await http('GET', `/profiles/${profileId}/consent`, owner.token);
check('still 1 record (upsert, not insert)', r.body.data?.length === 1, r.body.data?.length);
const revokedRow = (
  await core`SELECT * FROM caregiver_consent WHERE profile_id = ${profileId}::uuid`
)[0];
check(
  'the same row moved to revoked with revoked_at set (database)',
  revokedRow?.id === consentRows[0]?.id &&
    revokedRow?.status === 'revoked' &&
    revokedRow?.revoked_at instanceof Date &&
    iso(revokedRow?.granted_at) === iso(consentRows[0]?.granted_at),
  revokedRow,
);
auditRows = await core`
  SELECT * FROM caregiver_consent_audit WHERE profile_id = ${profileId}::uuid ORDER BY created_at`;
check(
  'a second audit row (action updated) was appended; the first is unchanged',
  auditRows.length === 2 &&
    auditRows[0]?.action === 'granted' &&
    auditRows[1]?.action === 'updated',
  auditRows,
);

// ── Notification targets + parent notify ─────────────────────────────────────

section('10. POST /profiles/:id/notification-targets — add SMS channel');
r = await http('POST', `/profiles/${profileId}/notification-targets`, owner.token, {
  channel: 'sms',
  destination: PHONE,
});
check('201 + channel sms', r.status === 201 && r.body.data?.channel === 'sms', r);
check('destination never returned', r.body.data?.destination_encrypted === undefined, r.body.data);
const smsTarget = (
  await core`SELECT * FROM notification_targets WHERE id = ${r.body.data?.id}::uuid`
)[0];
check(
  'the target row exists: sms, active, ciphertext destination, keyed digest, this profile',
  smsTarget?.profile_id === profileId &&
    smsTarget?.channel === 'sms' &&
    smsTarget?.is_active === true &&
    !smsTarget?.destination_encrypted.includes(PHONE) &&
    /^[0-9a-f]{64}$/.test(smsTarget?.destination_hash) &&
    r.body.data?.is_active === true &&
    iso(r.body.data?.created_at) === iso(smsTarget?.created_at),
  smsTarget,
);

section('11. POST /internal/notify/profile (HMAC) — route to parent');
{
  // SMS has no transport. The row says so rather than claiming `queued`.
  const path = '/internal/notify/profile';
  r = await hmac('POST', path, {
    profileId,
    channel: 'sms',
    subject: 'Check-in',
    body: 'Time for your weekly check-in',
  });
  check('200 + one target attempted', r.status === 200 && r.body.data?.attempted === 1, r);
  check(
    'nothing was delivered — there is no SMS transport',
    r.body.data?.delivered === 0,
    r.body.data,
  );
  check(
    'the entry is failed, not queued',
    r.body.data?.entries?.[0]?.status === 'failed',
    r.body.data?.entries,
  );
  check(
    'and names the missing transport',
    String(r.body.data?.entries?.[0]?.error ?? '').includes('SMS'),
    r.body.data?.entries,
  );
  const smsLog = (
    await core`SELECT * FROM notification_log WHERE id = ${r.body.data?.entries?.[0]?.id}::uuid`
  )[0];
  check(
    'notification_log holds the same failed row: target, channel, subject, body, error, no sent_at',
    smsLog?.status === 'failed' &&
      smsLog?.target_id === smsTarget?.id &&
      smsLog?.channel === 'sms' &&
      smsLog?.subject === 'Check-in' &&
      smsLog?.body === 'Time for your weekly check-in' &&
      smsLog?.sent_at === null &&
      smsLog?.error === r.body.data?.entries?.[0]?.error &&
      smsLog?.profile_id === profileId,
    smsLog,
  );

  // Email does have a transport, and the log says `sent` only when it went out.
  const destination = `parent-${Date.now()}@family.test`;
  const emailTarget = await http(
    'POST',
    `/profiles/${profileId}/notification-targets`,
    owner.token,
    {
      channel: 'email',
      destination,
    },
  );
  check('an email target can be registered', emailTarget.status === 201, emailTarget);

  const subject = `Check-in ${Date.now()}`;
  r = await hmac('POST', path, {
    profileId,
    channel: 'email',
    subject,
    body: 'Time for your weekly check-in',
  });
  check('the email was delivered', r.body.data?.delivered === 1, r.body.data);
  check(
    'and the row says sent',
    r.body.data?.entries?.[0]?.status === 'sent',
    r.body.data?.entries,
  );
  check(
    'with the time it went out',
    Boolean(r.body.data?.entries?.[0]?.sent_at),
    r.body.data?.entries,
  );
  const emailLog = (
    await core`SELECT * FROM notification_log WHERE id = ${r.body.data?.entries?.[0]?.id}::uuid`
  )[0];
  check(
    'notification_log: sent, with sent_at, for the email target',
    emailLog?.status === 'sent' &&
      emailLog?.sent_at instanceof Date &&
      emailLog?.target_id === emailTarget.body?.data?.id &&
      emailLog?.error === null,
    emailLog,
  );
  const inbox = await waitFor(
    () => mailSearch(`to:${destination}`),
    (m) => m.length > 0,
    8000,
  );
  check(
    'Mailpit holds exactly one message for that address, with the subject and the body',
    inbox.length === 1 &&
      String(inbox[0]?.Subject).includes(subject) &&
      String(inbox[0]?.Snippet ?? '').includes('weekly check-in'),
    inbox.map((m) => m.Subject),
  );

  r = await hmac('POST', path, { profileId: crypto.randomUUID(), body: 'x', channel: 'email' });
  check('internal notify for an unknown profile -> 404', r.status === 404, r);
  r = await hmac('POST', path, { profileId: 'not-a-uuid', body: 'x' });
  check('internal notify with a malformed profile id -> 400', r.status === 400, r);
  r = await hmac('POST', path, { profileId });
  check('internal notify without a body -> 400', r.status === 400, r);
}

section('12. GET /profiles/:id/notifications — history');
r = await http('GET', `/profiles/${profileId}/notifications`, owner.token);
check(
  '200 + at least one entry',
  r.status === 200 && r.body.data?.length >= 1,
  r.body.data?.length,
);
const logRows =
  await core`SELECT id, status FROM notification_log WHERE profile_id = ${profileId}::uuid`;
check(
  'the history is exactly the notification_log rows (2: failed sms, sent email)',
  logRows.length === 2 &&
    r.body.data.length === 2 &&
    r.body.data.every((e: Json) => logRows.some((l) => l.id === e.id && l.status === e.status)),
  { api: r.body.data?.length, db: logRows.length },
);

// ── RRO state ────────────────────────────────────────────────────────────────

section('13. POST /internal/rro-state/transition (HMAC) — intake -> reverse');
r = await hmac(
  'POST',
  '/internal/rro-state/transition',
  {
    profileId,
    toState: 'reverse',
    reason: 'Clinician review: metabolic dysfunction',
    source: 'clinician',
  },
  { service: 'ai-content-service' },
);
check(
  '200 + fromState intake, toState reverse',
  r.status === 200 && r.body.data?.fromState === 'intake' && r.body.data?.toState === 'reverse',
  r,
);
const stateAfter = await stateRow(profileId);
const tRows =
  await core`SELECT * FROM rro_transition WHERE profile_id = ${profileId}::uuid ORDER BY created_at`;
check(
  'rro_state moved to reverse and a clinician transition row (the one returned) was added',
  stateAfter?.current_state === 'reverse' &&
    tRows.length === 2 &&
    tRows[1]?.id === r.body.data?.transitionId &&
    tRows[1]?.from_state === 'intake' &&
    tRows[1]?.to_state === 'reverse' &&
    tRows[1]?.source === 'clinician' &&
    tRows[1]?.reason === 'Clinician review: metabolic dysfunction',
  { stateAfter, tRows },
);
r = await hmac('POST', '/internal/rro-state/transition', {
  profileId,
  toState: 'optimise',
  reason: 'skip',
  source: 'clinician',
});
check('a skipped step (reverse -> optimise) is refused (422)', r.status === 422, r);
check(
  'the refused move changed nothing',
  (await stateRow(profileId))?.current_state === 'reverse' &&
    (await core`SELECT 1 FROM rro_transition WHERE profile_id = ${profileId}::uuid`).length === 2,
);

section('14. GET /profiles/:id/rro-state — current state + history');
r = await http('GET', `/profiles/${profileId}/rro-state`, owner.token);
check(
  '200 + current_state reverse',
  r.status === 200 && r.body.data?.current_state === 'reverse',
  r.body.data,
);
check(
  'history has both transitions',
  r.body.data?.history?.length === 2,
  r.body.data?.history?.length,
);
check(
  'every state and history field equals the database rows',
  r.body.data?.id === stateAfter?.id &&
    r.body.data?.goal === stateAfter?.goal &&
    iso(r.body.data?.entered_at) === iso(stateAfter?.entered_at) &&
    r.body.data?.history?.every((h: Json) =>
      tRows.some(
        (t) =>
          t.id === h.id &&
          t.from_state === h.from_state &&
          t.to_state === h.to_state &&
          t.source === h.source &&
          t.reason === h.reason,
      ),
    ),
  r.body.data,
);

// ── Security / negative ──────────────────────────────────────────────────────

section('15. Internal route rejects a bad HMAC signature');
const logCountBefore = (
  await core`SELECT 1 FROM notification_log WHERE profile_id = ${profileId}::uuid`
).length;
r = await hmac(
  'POST',
  '/internal/notify/profile',
  { profileId, body: 'should not go through' },
  { signature: 'deadbeef', service: 'attacker' },
);
check('401 Unauthorized', r.status === 401, r.status);

section('16. Internal route rejects missing HMAC headers');
r = await hmac(
  'POST',
  '/internal/notify/profile',
  { profileId, body: 'should not go through' },
  { omitHeaders: true },
);
check('401 Unauthorized', r.status === 401, r.status);
r = await hmac(
  'POST',
  '/internal/notify/profile',
  { profileId, body: 'should not go through' },
  { timestamp: Date.now() - 3_600_000 },
);
check('a correctly signed request with a stale timestamp is refused (401)', r.status === 401, r);
check(
  'none of the refused internal calls wrote a notification_log row',
  (await core`SELECT 1 FROM notification_log WHERE profile_id = ${profileId}::uuid`).length ===
    logCountBefore,
);

section('17. Authed route rejects a missing token');
r = await http('GET', '/profiles');
check('401 Unauthorized', r.status === 401, r.status);

section('18. DELETE /profiles/:id — deactivate dependent');
r = await http('DELETE', `/profiles/${profileId}`, owner.token);
check('200 + status inactive', r.status === 200 && r.body.data?.status === 'inactive', r);
const deactivated = await profileRow(profileId);
check(
  'the row is inactive and kept (not deleted); other columns untouched',
  deactivated?.status === 'inactive' &&
    deactivated?.first_name === patched.first_name &&
    deactivated?.phone_encrypted === patched.phone_encrypted,
  deactivated,
);
check(
  'its rro_state, consent and notification rows are kept for audit',
  (await stateRow(profileId))?.current_state === 'reverse' &&
    (await core`SELECT 1 FROM caregiver_consent WHERE profile_id = ${profileId}::uuid`).length ===
      1 &&
    (await core`SELECT 1 FROM notification_log WHERE profile_id = ${profileId}::uuid`).length === 2,
);

section('19. DELETE /profiles/:selfId — self profile is protected');
r = await http('DELETE', `/profiles/${selfId}`, owner.token);
check('400 Bad Request', r.status === 400, r);
check('the self profile is still active', (await profileRow(selfId))?.status === 'active');

// ── RBAC ─────────────────────────────────────────────────────────────────────
// The rbac account owns a dependent profile first; then real roles with exact permission sets
// are assigned through PUT /auth/roles/:id/permissions and the account logs in again.

section('20-23. RBAC with real roles');
const rbacProfile = (await createProfile(rbac.token, 'Rbac')).id;
let rbacToken = await withPermissions(sup, rbac, ['users:read'], 'prro');
r = await http('GET', '/profiles', rbacToken);
check(
  '20. authenticated token without profiles:read is refused: 403 Forbidden',
  r.status === 403,
  r,
);
check(
  '20. names the missing permission',
  String(r.body?.error?.message).includes('profiles:read'),
  r.body,
);

rbacToken = await withPermissions(sup, rbac, ['profiles:read'], 'prro');
r = await http('POST', '/profiles', rbacToken, { relation: 'mother', firstName: 'Sunita' });
check('21. profiles:read alone cannot write: 403 Forbidden', r.status === 403, r);
r = await http('GET', `/profiles/${rbacProfile}`, rbacToken);
check('21. …but profiles:read alone reads the account’s profile (200)', r.status === 200, r);
check(
  '21. the refused create wrote no profile',
  (
    await core`SELECT 1 FROM profiles WHERE account_user_id = ${await userRowId(rbac.credentialId)}::uuid AND first_name = 'Sunita'`
  ).length === 0,
);

rbacToken = await withPermissions(sup, rbac, ['profiles:read', 'profiles:write'], 'prro');
const consentsBefore = (
  await core`SELECT 1 FROM caregiver_consent WHERE profile_id = ${rbacProfile}::uuid`
).length;
r = await http('POST', `/profiles/${rbacProfile}/consent`, rbacToken, {
  consentType: 'health_data',
  granted: true,
});
check('22. consent:grant is required to record consent: 403 Forbidden', r.status === 403, r);
check(
  '22. no consent row was written',
  (await core`SELECT 1 FROM caregiver_consent WHERE profile_id = ${rbacProfile}::uuid`).length ===
    consentsBefore,
);

const providerAndUser = await assignRoles(sup, rbac, ['provider', 'user']);
r = await http('GET', '/profiles', providerAndUser);
check(
  '23. a second role on the token still grants the first role’s access (200)',
  r.status === 200,
  r.status,
);
check(
  '23. the token really carries both roles',
  JSON.parse(Buffer.from(providerAndUser.split('.')[1] as string, 'base64').toString()).roles
    ?.length === 2,
);

// ── Cross-tenant isolation ───────────────────────────────────────────────────
// profileId is deactivated now; use a live profile of the owner for the isolation checks.
const liveId = (await createProfile(owner.token, 'Tenant')).id;
const liveBefore = await profileRow(liveId);

section('24-26. Another account cannot touch this profile');
r = await http('GET', `/profiles/${liveId}`, other.token);
check(
  '24. cannot read: 404 Not Found (never 403 — that would confirm it exists)',
  r.status === 404,
  r.status,
);
r = await http('PATCH', `/profiles/${liveId}`, other.token, { notes: 'should not apply' });
check('25. cannot update: 404 Not Found', r.status === 404, r.status);
check(
  '25. and the row is unchanged',
  JSON.stringify(await profileRow(liveId)) === JSON.stringify(liveBefore),
);
r = await http('GET', `/profiles/${liveId}/rro-state`, other.token);
check('26. cannot read the RRO state: 404 Not Found', r.status === 404, r.status);

// ── Concurrency ──────────────────────────────────────────────────────────────

section('27. Concurrent reads from two accounts do not cross');
await clearRateLimit('profiles', owner.credentialId);
await clearRateLimit('profiles', other.credentialId);
const ownList = await http('GET', '/profiles', owner.token);
const otherList = await http('GET', '/profiles', other.token);
const ownCount = ownList.body.data?.length ?? -1;
const otherCount = otherList.body.data?.length ?? -2;
check(
  'the two accounts have different profile counts (a meaningful test)',
  ownCount !== otherCount,
  {
    ownCount,
    otherCount,
  },
);
let crossed = 0;
for (let round = 0; round < 5; round++) {
  const [a1, b1, a2, b2] = await Promise.all([
    http('GET', '/profiles', owner.token),
    http('GET', '/profiles', other.token),
    http('GET', '/profiles', owner.token),
    http('GET', '/profiles', other.token),
  ]);
  for (const [res, expected, acct] of [
    [a1, ownCount, ownerRow],
    [b1, otherCount, otherRow],
    [a2, ownCount, ownerRow],
    [b2, otherCount, otherRow],
  ] as const) {
    if (
      (res.body.data?.length ?? -1) !== expected ||
      !res.body.data.every((p: Json) => p.account_user_id === acct)
    )
      crossed++;
  }
}
check('20 interleaved reads all returned the calling account’s own profiles', crossed === 0, {
  crossedResponses: crossed,
});

section('28. Concurrent writes land under the account that made them');
const tag = `CONC-${Date.now()}`;
const make = (token: string, name: string) =>
  http('POST', '/profiles', token, { relation: 'other', firstName: name });
const writes = await Promise.all([
  make(owner.token, `${tag}-own-1`),
  make(other.token, `${tag}-other-1`),
  make(owner.token, `${tag}-own-2`),
  make(other.token, `${tag}-other-2`),
]);
check(
  'all four creates succeeded',
  writes.every((w) => w.status === 201),
  writes.map((w) => w.status),
);
const [ownAfter, otherAfter] = await Promise.all([
  http('GET', '/profiles', owner.token),
  http('GET', '/profiles', other.token),
]);
const ownNames = new Set((ownAfter.body.data ?? []).map((p: Json) => p.first_name));
const otherNames = new Set((otherAfter.body.data ?? []).map((p: Json) => p.first_name));
check(
  'each profile is owned by the account that created it, and by no other',
  ownNames.has(`${tag}-own-1`) &&
    ownNames.has(`${tag}-own-2`) &&
    !ownNames.has(`${tag}-other-1`) &&
    !ownNames.has(`${tag}-other-2`) &&
    otherNames.has(`${tag}-other-1`) &&
    otherNames.has(`${tag}-other-2`) &&
    !otherNames.has(`${tag}-own-1`) &&
    !otherNames.has(`${tag}-own-2`),
  { own: [...ownNames], other: [...otherNames] },
);
const stored =
  await core`SELECT first_name, account_user_id FROM profiles WHERE first_name LIKE ${`${tag}-%`}`;
check(
  'the database agrees: 2 rows per account, each under its creator',
  stored.length === 4 &&
    stored.filter((s) => s.account_user_id === ownerRow).length === 2 &&
    stored.filter((s) => s.account_user_id === otherRow).length === 2 &&
    stored.every((s) =>
      String(s.first_name).includes(s.account_user_id === ownerRow ? '-own-' : '-other-'),
    ),
  stored,
);
for (const w of writes) {
  const mine = String(w.body.data?.first_name).includes('-own-') ? owner.token : other.token;
  if (w.body.data?.id) await deactivateProfile(mine, w.body.data.id);
}

// ── Regression: the V-W7-7 defects ───────────────────────────────────────────

section('29. A deactivated profile is gone from every route, not just the list');
{
  const goneId = (
    await createProfile(owner.token, {
      relation: 'sibling',
      firstName: 'Deleted',
      lastName: 'Person',
    })
  ).id;
  const del = await deactivateProfile(owner.token, goneId);
  check('deactivated', del.status === 200, del);
  const goneRowBefore = JSON.stringify(await profileRow(goneId));

  const probes: Array<[string, string, string, unknown?]> = [
    ['GET   /profiles/:id', 'GET', `/profiles/${goneId}`],
    ['PATCH /profiles/:id', 'PATCH', `/profiles/${goneId}`, { notes: 'should not be writable' }],
    ['GET   /profiles/:id/rro-state', 'GET', `/profiles/${goneId}/rro-state`],
    [
      'POST  /profiles/:id/consent',
      'POST',
      `/profiles/${goneId}/consent`,
      { consentType: 'health_data' },
    ],
    ['GET   /profiles/:id/consent', 'GET', `/profiles/${goneId}/consent`],
    [
      'POST  /profiles/:id/notification-targets',
      'POST',
      `/profiles/${goneId}/notification-targets`,
      { channel: 'email', destination: 'ghost@family.test' },
    ],
    ['GET   /profiles/:id/notifications', 'GET', `/profiles/${goneId}/notifications`],
    ['POST  /profiles/:id/activate', 'POST', `/profiles/${goneId}/activate`],
  ];
  for (const [label, method, path, body] of probes) {
    const res = await http(method, path, owner.token, body);
    check(`${label} → 404`, res.status === 404, res);
  }
  check(
    'none of the refused calls changed the row or created consent/target rows',
    JSON.stringify(await profileRow(goneId)) === goneRowBefore &&
      (await core`SELECT 1 FROM caregiver_consent WHERE profile_id = ${goneId}::uuid`).length ===
        0 &&
      (await core`SELECT 1 FROM notification_targets WHERE profile_id = ${goneId}::uuid`).length ===
        0,
  );
  const listed = await http('GET', '/profiles', owner.token);
  check('and it is absent from the list', !listed.body.data.some((p: Json) => p.id === goneId));

  // Deleting twice must stay idempotent.
  const delAgain = await deactivateProfile(owner.token, goneId);
  check('DELETE is still idempotent (200, not 404)', delAgain.status === 200, delAgain);
}

section('30. A message to a deactivated profile is not delivered');
{
  const goneId = (
    await createProfile(owner.token, {
      relation: 'other',
      firstName: 'Unreachable',
      lastName: 'Person',
    })
  ).id;
  const destination = `removed-${Date.now()}@family.test`;
  const target = await http('POST', `/profiles/${goneId}/notification-targets`, owner.token, {
    channel: 'email',
    destination,
  });
  check('email target registered while active', target.status === 201, target);
  await deactivateProfile(owner.token, goneId);

  const notify = await hmac('POST', '/internal/notify/profile', {
    profileId: goneId,
    channel: 'email',
    subject: 'Should never arrive',
    body: 'This account holder removed this person.',
  });
  check('internal notify refuses a deactivated profile (404)', notify.status === 404, notify);
  check('and reports nothing delivered', notify.body?.data?.delivered === undefined, notify.body);
  check(
    'notification_log has no row for the removed person',
    (await core`SELECT 1 FROM notification_log WHERE profile_id = ${goneId}::uuid`).length === 0,
  );
  // Ask the mail server, not the API: a 404 that still sent the message would pass the checks above.
  await Bun.sleep(500);
  check(
    'the mail server received nothing for the removed person',
    (await mailSearch(`to:${destination}`)).length === 0,
  );
}

section('31. A malformed id is a 400, never a 500');
{
  const bad = 'not-a-uuid';
  const routes: Array<[string, string, string, unknown?]> = [
    ['GET   /profiles/:id', 'GET', `/profiles/${bad}`],
    ['PATCH /profiles/:id', 'PATCH', `/profiles/${bad}`, { notes: 'x' }],
    ['DELETE /profiles/:id', 'DELETE', `/profiles/${bad}`],
    ['POST  /profiles/:id/activate', 'POST', `/profiles/${bad}/activate`],
    ['GET   /profiles/:id/rro-state', 'GET', `/profiles/${bad}/rro-state`],
    [
      'POST  /profiles/:id/consent',
      'POST',
      `/profiles/${bad}/consent`,
      { consentType: 'health_data' },
    ],
    ['GET   /profiles/:id/consent', 'GET', `/profiles/${bad}/consent`],
    [
      'POST  /profiles/:id/notification-targets',
      'POST',
      `/profiles/${bad}/notification-targets`,
      { channel: 'email', destination: 'a@b.test' },
    ],
    ['GET   /profiles/:id/notifications', 'GET', `/profiles/${bad}/notifications`],
  ];
  for (const [name, method, path, body] of routes) {
    const res = await http(method, path, owner.token, body);
    check(`${name} → 400`, res.status === 400, res);
  }
}

section('32. An untouched optional field arrives as "" and is treated as absent');
{
  const made = await http('POST', '/profiles', owner.token, {
    relation: 'child',
    firstName: 'Blank',
    lastName: '',
    email: '',
    phone: '',
    dateOfBirth: '',
    avatarUrl: '',
  });
  check('201 with empty optional fields', made.status === 201, made);
  check('email stored as absent, not ""', !made.body.data?.email, made.body.data?.email);
  check('has_phone is false', made.body.data?.has_phone === false, made.body.data);
  const blankId = made.body.data?.id;
  const row = await profileRow(blankId);
  check(
    'the row holds no email, phone, date of birth or avatar (database)',
    !row?.email &&
      row?.phone_encrypted === null &&
      row?.phone_hash === null &&
      row?.date_of_birth_encrypted === null &&
      !row?.avatar_url,
    row,
  );
  const consent = await http('POST', `/profiles/${blankId}/consent`, owner.token, {
    consentType: 'health_data',
    documentUrl: '',
    notes: '',
  });
  check('consent accepts an empty documentUrl', consent.status === 201, consent);
  const patchedBlank = await http('PATCH', `/profiles/${blankId}`, owner.token, {
    email: '',
    avatarUrl: '',
  });
  check('PATCH accepts empty optional fields', patchedBlank.status === 200, patchedBlank);
  await deactivateProfile(owner.token, blankId);
}

section('33. consent_type is a closed taxonomy, at the API and in the column');
{
  const consentProfileId = (
    await createProfile(owner.token, {
      relation: 'mother',
      firstName: 'Consent',
      lastName: 'Fixture',
    })
  ).id;
  const bad = await http('POST', `/profiles/${consentProfileId}/consent`, owner.token, {
    consentType: 'banana_pudding',
  });
  check('an off-list consent type is rejected (400)', bad.status === 400, bad);
  check(
    'and no consent or audit row was written for it',
    (await core`SELECT 1 FROM caregiver_consent WHERE profile_id = ${consentProfileId}::uuid`)
      .length === 0 &&
      (
        await core`SELECT 1 FROM caregiver_consent_audit WHERE profile_id = ${consentProfileId}::uuid`
      ).length === 0,
  );
  for (const type of ['care_coordination', 'health_data', 'ai_analysis', 'notifications']) {
    const ok = await http('POST', `/profiles/${consentProfileId}/consent`, owner.token, {
      consentType: type,
    });
    check(`${type} is accepted`, ok.status === 201, ok);
  }
  check(
    'the four types are four rows, one audit row each',
    (await core`SELECT 1 FROM caregiver_consent WHERE profile_id = ${consentProfileId}::uuid`)
      .length === 4 &&
      (
        await core`SELECT 1 FROM caregiver_consent_audit WHERE profile_id = ${consentProfileId}::uuid`
      ).length === 4,
  );
  const [{ data_type: columnType }] = await core`
    SELECT udt_name AS data_type FROM information_schema.columns
     WHERE table_name = 'caregiver_consent' AND column_name = 'consent_type'`;
  check(
    'the column is the caregiver_consent_type enum, not varchar',
    columnType === 'caregiver_consent_type',
    columnType,
  );
  const [{ count: strays }] = await core`
    SELECT count(*)::int AS count FROM caregiver_consent
     WHERE consent_type::text NOT IN
       ('care_coordination', 'health_data', 'ai_analysis', 'notifications')`;
  check('no row holds a value outside the taxonomy', strays === 0, strays);
  await deactivateProfile(owner.token, consentProfileId);
}

section('34. Every generated Swagger example executes as sent');
{
  await clearRateLimit('profiles', owner.credentialId);
  const spec = (await (await fetch(`${UP}/docs/json`)).json()) as Json;
  const docsProfileId = (
    await createProfile(owner.token, {
      relation: 'spouse',
      firstName: 'Swagger',
      lastName: 'Fixture',
    })
  ).id;
  const cases: Array<[string, string, string]> = [
    ['POST', '/profiles', 'create profile'],
    ['PATCH', '/profiles/{id}', 'update profile'],
    ['POST', '/profiles/{id}/consent', 'record consent'],
    ['POST', '/profiles/{id}/notification-targets', 'add notification target'],
  ];
  for (const [method, route, label] of cases) {
    const op = spec.paths?.[route]?.[method.toLowerCase()];
    const example =
      op?.requestBody?.content?.['application/json']?.example ??
      op?.requestBody?.content?.['application/json']?.schema?.example;
    check(`${label}: the spec carries a request example`, Boolean(example), { route, method });
    if (!example) continue;
    const sent = await http(method, route.replace('{id}', docsProfileId), owner.token, example);
    check(
      `${label}: the example is accepted as sent (${sent.status})`,
      sent.status === 200 || sent.status === 201,
      sent,
    );
    if (route === '/profiles' && sent.body?.data?.id) {
      const row = await profileRow(sent.body.data.id);
      check(`${label}: the example created a stored row`, profileMatchesRow(sent.body.data, row));
      await deactivateProfile(owner.token, sent.body.data.id);
    }
  }
  await deactivateProfile(owner.token, docsProfileId);
}

// ── Negative matrix: every route ─────────────────────────────────────────────

section('35. Negative matrix per route: 401, revoked, 403, 404 cross-tenant, 404 inactive, 400');
{
  await clearRateLimit('profiles', matrixAcct.credentialId);
  const mxRow = await userRowId(matrixAcct.credentialId);
  await selfProfileId(matrixAcct.token);
  const mx = (await createProfile(matrixAcct.token, 'Matrix')).id;
  const mxGone = (await createProfile(matrixAcct.token, 'MatrixGone')).id;
  await deactivateProfile(matrixAcct.token, mxGone);
  // limited holds only users:read; the permission guard runs before the ownership check.
  const noProfilePerms = await withPermissions(sup, limited, ['users:read'], 'prro');
  const snapshot = async () =>
    JSON.stringify([
      await core`SELECT * FROM profiles WHERE account_user_id = ${mxRow}::uuid ORDER BY id`,
      await core`SELECT id FROM caregiver_consent WHERE account_user_id = ${mxRow}::uuid ORDER BY id`,
      await core`SELECT id FROM notification_targets WHERE profile_id = ANY(${[mx, mxGone]}::uuid[]) ORDER BY id`,
      await core`SELECT id FROM rro_transition WHERE profile_id = ANY(${[mx, mxGone]}::uuid[]) ORDER BY id`,
    ]);
  // DELETE on an inactive profile is the documented idempotent exception: 200 (it re-stamps
  // updated_at, so it runs before the snapshot the refused calls are compared with).
  const delGone = await http('DELETE', `/profiles/${mxGone}`, matrixAcct.token);
  check(
    'DELETE /profiles/:id on an inactive profile is idempotent -> 200',
    delGone.status === 200,
    delGone,
  );
  const frozen = await snapshot();

  type Route = {
    name: string;
    method: string;
    path: (id: string) => string;
    body?: unknown;
    badBody?: unknown;
    idRoute: boolean;
    inactive404: boolean;
  };
  const routes: Route[] = [
    {
      name: 'GET /profiles',
      method: 'GET',
      path: () => '/profiles',
      idRoute: false,
      inactive404: false,
    },
    {
      name: 'POST /profiles',
      method: 'POST',
      path: () => '/profiles',
      body: { relation: 'other', firstName: 'Mx' },
      badBody: { relation: 'banana' },
      idRoute: false,
      inactive404: false,
    },
    {
      name: 'GET /profiles/:id',
      method: 'GET',
      path: (i) => `/profiles/${i}`,
      idRoute: true,
      inactive404: true,
    },
    {
      name: 'PATCH /profiles/:id',
      method: 'PATCH',
      path: (i) => `/profiles/${i}`,
      body: { notes: 'mx' },
      badBody: { gender: 'zzz' },
      idRoute: true,
      inactive404: true,
    },
    {
      name: 'DELETE /profiles/:id',
      method: 'DELETE',
      path: (i) => `/profiles/${i}`,
      idRoute: true,
      inactive404: false,
    },
    {
      name: 'POST /profiles/:id/activate',
      method: 'POST',
      path: (i) => `/profiles/${i}/activate`,
      idRoute: true,
      inactive404: true,
    },
    {
      name: 'POST /profiles/:id/consent',
      method: 'POST',
      path: (i) => `/profiles/${i}/consent`,
      body: { consentType: 'health_data' },
      badBody: { consentType: 'banana_pudding' },
      idRoute: true,
      inactive404: true,
    },
    {
      name: 'GET /profiles/:id/consent',
      method: 'GET',
      path: (i) => `/profiles/${i}/consent`,
      idRoute: true,
      inactive404: true,
    },
    {
      name: 'GET /profiles/:id/rro-state',
      method: 'GET',
      path: (i) => `/profiles/${i}/rro-state`,
      idRoute: true,
      inactive404: true,
    },
    {
      name: 'POST /profiles/:id/notification-targets',
      method: 'POST',
      path: (i) => `/profiles/${i}/notification-targets`,
      body: { channel: 'email', destination: 'mx@family.test' },
      badBody: { channel: 'pigeon', destination: 'x' },
      idRoute: true,
      inactive404: true,
    },
    {
      name: 'GET /profiles/:id/notifications',
      method: 'GET',
      path: (i) => `/profiles/${i}/notifications`,
      idRoute: true,
      inactive404: true,
    },
  ];
  for (const rt of routes) {
    const p = rt.path(mx);
    let res = await http(rt.method, p, null, rt.body);
    check(`${rt.name}: no token -> 401`, res.status === 401, res.status);
    res = await http(rt.method, p, noProfilePerms, rt.body);
    check(
      `${rt.name}: token without the profile permission -> 403`,
      res.status === 403,
      res.status,
    );
    if (rt.idRoute) {
      res = await http(rt.method, p, other.token, rt.body);
      check(`${rt.name}: another account -> 404 (cross-tenant)`, res.status === 404, res.status);
      if (rt.inactive404) {
        res = await http(rt.method, rt.path(mxGone), matrixAcct.token, rt.body);
        check(`${rt.name}: inactive profile -> 404`, res.status === 404, res.status);
      }
      res = await http(rt.method, rt.path('not-a-uuid'), matrixAcct.token, rt.body);
      check(`${rt.name}: malformed profile id -> 400`, res.status === 400, res.status);
    }
    if (rt.badBody !== undefined) {
      res = await http(rt.method, p, matrixAcct.token, rt.badBody);
      check(`${rt.name}: malformed body -> 400`, res.status === 400, res);
      res = await http(rt.method, p, matrixAcct.token, '{"not json');
      check(`${rt.name}: unparseable JSON -> 400`, res.status === 400, res.status);
    }
    await expectRevoked(matrixAcct, rt.method, p, rt.body);
  }
  // The DELETE route would have deactivated mx if one of the "refused" calls had passed.
  check(
    'the matrix changed no profile, consent, target or transition row',
    (await snapshot()) === frozen,
  );
  check(
    'mx is still active after every refused DELETE',
    (await profileRow(mx))?.status === 'active',
  );

  const audit = await waitFor(
    () => core`SELECT status_code, success FROM phi_access_log
                 WHERE profile_id = ${mx}::uuid OR actor_id = ${matrixAcct.credentialId}`,
    (rows) => rows.length >= 40,
    8000,
  );
  check(
    'the matrix left audit rows for successes and refusals (200, 400, 401, 403, 404)',
    [200, 400, 401, 403, 404].every((c) => audit.some((a) => a.status_code === c)),
    [...new Set(audit.map((a) => a.status_code))],
  );
  check(
    'success follows the status code on every audited row',
    audit.every((a) => a.success === a.status_code < 400),
  );
}

await finish();
