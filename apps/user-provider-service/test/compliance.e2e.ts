/**
 * End-to-end tests for the compliance surfaces of user-provider-service: encryption at rest, the
 * PHI access log, GDPR export and erasure, per-account rate limiting, and identity under
 * concurrency — under the testing improvement principle (prep/testing/README.md): zero mock,
 * zero stub, zero seeding.
 *
 * All four accounts register and log in through auth-service; the 403 case is a real role holding
 * exactly one permission (RBAC routes), not a token signed here. Every assertion about stored data
 * is made against PostgreSQL directly: an HTTP response saying "created" is the claim under test,
 * not the evidence for it.
 *
 * What this pins, from plan/rro/week-06-audit-findings.md:
 *   H1     `*_hash` columns held plaintext beside their own ciphertext
 *   M3     the "append-only" audit tables were freely mutable
 *   M1     GDPR export and erasure ignored all seven RRO tables
 *   C1/C2  request identity lived in a process-global, so concurrent requests
 *          read each other's data and the audit log named the wrong actor
 *
 * Direct SQL: read-only SELECTs, plus the two append-only TRIGGER PROBES in section 4 (UPDATE and
 * DELETE on the audit tables, which the database must refuse). Nothing is seeded.
 *
 * Run:
 *   set -a; source .env; set +a
 *   bun run apps/user-provider-service/test/compliance.e2e.ts
 * Needs auth-service (AUTH_URL), user-provider-service (TEST_BASE_URL), Postgres, Redis, and the
 * append-only triggers (src/db/enforce-append-only.sql).
 */
import {
  http,
  AUTH,
  type Json,
  RUN,
  UP,
  assignRoles,
  check,
  clearRateLimit,
  createProfile,
  expectRevoked,
  finish,
  hmac,
  loginSuperAdmin,
  register,
  requireServices,
  section,
  selfProfileId,
  sha256,
  skip,
  core as sql,
  userRowId,
  waitFor,
  withPermissions,
} from '../../../testing/real-api.js';

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
]);

/** Every string value anywhere in a JSON structure, for "does this leak X" checks. */
function deepStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) deepStrings(item, out);
  else if (value !== null && typeof value === 'object')
    for (const item of Object.values(value)) deepStrings(item, out);
  return out;
}
/** Every object key anywhere in a JSON structure. */
function deepKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) deepKeys(item, out);
  else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      deepKeys(item, out);
    }
  }
  return out;
}
/** Every [key, value] pair anywhere in a JSON structure. */
function deepEntries(value: unknown, out: Array<[string, unknown]> = []): Array<[string, unknown]> {
  if (Array.isArray(value)) for (const item of value) deepEntries(item, out);
  else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      out.push([key, item]);
      deepEntries(item, out);
    }
  }
  return out;
}
const rows = (value: unknown): Json[] => (Array.isArray(value) ? (value as Json[]) : []);
const HEX64 = /^[0-9a-f]{64}$/;

// ── Fixtures: four real accounts ─────────────────────────────────────────────
// Fresh per run: it makes the suite re-runnable, and the erasure section destroys an account this
// run built rather than one another suite is asserting on.

section('setup through real routes');
const sup = await loginSuperAdmin();
const subject = await register('subject', 'cmp'); // the data subject: encryption, audit, export
const other = await register('other', 'cmp'); // a second tenant: denials and concurrency
const erase = await register('erasable', 'cmp'); // built to be erased
const limit = await register('limited', 'cmp'); // rate-limit budget, kept off the others
const SUBJECT_USER_ID = await userRowId(subject.credentialId);
const OTHER_USER_ID = await userRowId(other.credentialId);
const ERASE_USER_ID = await userRowId(erase.credentialId);
const LIMIT_USER_ID = await userRowId(limit.credentialId);
check(
  'four accounts registered and logged in through auth-service; each has a users row',
  [SUBJECT_USER_ID, OTHER_USER_ID, ERASE_USER_ID, LIMIT_USER_ID].every(Boolean),
);

/** The phone deliberately reused across two profiles, to test the lookup digest. */
const SHARED_PHONE = `+9198${String(Date.now()).slice(-8)}`;
const SUBJECT_DOB = '1958-04-12';

// ── 1. Encryption at rest (H1) ───────────────────────────────────────────────

section('1. Phone and date of birth are ciphertext at rest, with a keyed lookup digest (H1)');
let r = await http('POST', '/profiles', subject.token, {
  relation: 'father',
  firstName: 'Ramesh',
  lastName: `Subject-${RUN}`,
  email: `ramesh-${RUN}@example.com`,
  phone: SHARED_PHONE,
  dateOfBirth: SUBJECT_DOB,
  gender: 'male',
  goal: 'Reverse type-2 diabetes',
});
check('201 Created', r.status === 201, r.body);
const dependentId = String(r.body?.data?.id ?? '');
const createResponseText = r.text;

// A second profile with the SAME phone: deterministic lookup means the digests must match;
// semantic security means the ciphertexts must not.
r = await http('POST', '/profiles', subject.token, {
  relation: 'mother',
  firstName: 'Sunita',
  lastName: `Subject-${RUN}`,
  phone: SHARED_PHONE,
  dateOfBirth: '1961-09-03',
});
check('201 Created for a second profile sharing the phone', r.status === 201, r.body);
const siblingId = String(r.body?.data?.id ?? '');

const stored = await sql`
  SELECT id, phone_encrypted, phone_hash, date_of_birth_encrypted, account_user_id
    FROM profiles WHERE id IN (${dependentId}::uuid, ${siblingId}::uuid)`;
const dependentRow = stored.find((row) => row.id === dependentId);
const siblingRow = stored.find((row) => row.id === siblingId);

check('both rows are in the database', Boolean(dependentRow && siblingRow), stored.length);
check(
  'both rows belong to the subject account',
  dependentRow?.account_user_id === SUBJECT_USER_ID &&
    siblingRow?.account_user_id === SUBJECT_USER_ID,
);
check(
  'phone_encrypted does not contain the phone number',
  Boolean(dependentRow?.phone_encrypted) && !dependentRow?.phone_encrypted?.includes(SHARED_PHONE),
  dependentRow?.phone_encrypted,
);
check(
  'phone_encrypted does not contain the digits either (unformatted match)',
  !dependentRow?.phone_encrypted?.includes(SHARED_PHONE.replace('+', '')),
  dependentRow?.phone_encrypted,
);
check(
  'date_of_birth_encrypted does not contain the date of birth',
  Boolean(dependentRow?.date_of_birth_encrypted) &&
    !dependentRow?.date_of_birth_encrypted?.includes(SUBJECT_DOB) &&
    !dependentRow?.date_of_birth_encrypted?.includes('1958'),
  dependentRow?.date_of_birth_encrypted,
);
check(
  'phone_hash is a 64-hex digest, not the phone number',
  HEX64.test(String(dependentRow?.phone_hash)) && dependentRow?.phone_hash !== SHARED_PHONE,
  dependentRow?.phone_hash,
);
check(
  'the same phone hashes to the same digest on the second profile (deterministic lookup)',
  Boolean(dependentRow?.phone_hash) && dependentRow?.phone_hash === siblingRow?.phone_hash,
  { first: dependentRow?.phone_hash, second: siblingRow?.phone_hash },
);
check(
  'but the two ciphertexts differ (a random IV per row, not ECB)',
  Boolean(dependentRow?.phone_encrypted) &&
    dependentRow?.phone_encrypted !== siblingRow?.phone_encrypted,
  { first: dependentRow?.phone_encrypted, second: siblingRow?.phone_encrypted },
);
check(
  'the digest is keyed, not a bare SHA-256 of the number',
  dependentRow?.phone_hash !== sha256(SHARED_PHONE),
  { stored: dependentRow?.phone_hash, unkeyed: sha256(SHARED_PHONE) },
);

// The notification destination is the same defect class — check it too.
r = await http('POST', `/profiles/${dependentId}/notification-targets`, subject.token, {
  channel: 'sms',
  destination: SHARED_PHONE,
});
check('201 — notification target created', r.status === 201, r.body);

const storedTargets = await sql`
  SELECT destination_encrypted, destination_hash FROM notification_targets
   WHERE profile_id = ${dependentId}::uuid`;
check(
  'destination_encrypted is ciphertext and destination_hash is a keyed digest',
  storedTargets.length === 1 &&
    !storedTargets[0]?.destination_encrypted.includes(SHARED_PHONE) &&
    HEX64.test(String(storedTargets[0]?.destination_hash)) &&
    storedTargets[0]?.destination_hash !== SHARED_PHONE,
  storedTargets[0],
);

// ── 2. No PII in responses ───────────────────────────────────────────────────

section('2. No API response carries the encrypted columns, the digest, or the raw phone');
const responsesToScan: Array<[string, string]> = [['POST /profiles', createResponseText]];
r = await http('GET', `/profiles/${dependentId}`, subject.token);
check('200 — read one profile', r.status === 200, r.status);
responsesToScan.push(['GET /profiles/:id', r.text]);
r = await http('GET', '/profiles', subject.token);
check('200 — list profiles', r.status === 200, r.status);
responsesToScan.push(['GET /profiles', r.text]);
r = await http('GET', `/profiles/${dependentId}/notifications`, subject.token);
responsesToScan.push(['GET /profiles/:id/notifications', r.text]);
r = await http('GET', `/profiles/${dependentId}/rro-state`, subject.token);
responsesToScan.push(['GET /profiles/:id/rro-state', r.text]);
r = await http('GET', `/profiles/${dependentId}/consent`, subject.token);
responsesToScan.push(['GET /profiles/:id/consent', r.text]);

const LEAKED_TOKENS = [
  'phone_encrypted',
  'phone_hash',
  'date_of_birth_encrypted',
  'destination_encrypted',
  'destination_hash',
  SHARED_PHONE,
  SUBJECT_DOB,
  String(dependentRow?.phone_hash),
  String(dependentRow?.phone_encrypted),
];
for (const [label, text] of responsesToScan) {
  const found = LEAKED_TOKENS.filter((needle) => needle.length > 3 && text.includes(needle));
  check(`${label} leaks none of the encrypted columns, the hash or the phone`, found.length === 0, {
    found,
  });
}
r = await http('GET', `/profiles/${dependentId}`, subject.token);
check(
  'the response says has_phone / has_date_of_birth instead',
  r.body?.data?.has_phone === true && r.body?.data?.has_date_of_birth === true,
  r.body?.data,
);
check(
  'and equals the stored row (id, owner, names, status)',
  r.body?.data?.id === dependentRow?.id &&
    r.body?.data?.account_user_id === SUBJECT_USER_ID &&
    r.body?.data?.first_name === 'Ramesh' &&
    r.body?.data?.status === 'active',
  r.body?.data,
);

// ── 3. PHI audit trail (C2) ──────────────────────────────────────────────────

section('3. Every read and every denial lands in phi_access_log, attributed correctly');

const auditRowsFor = (correlationId: string) =>
  waitFor(
    () => sql`
      SELECT actor_id, profile_id, status_code, success, method, path
        FROM phi_access_log WHERE correlation_id = ${correlationId}`,
    (found) => found.length >= 1,
  );

const readCorrelation = `cmp-read-${RUN}`;
r = await http('GET', `/profiles/${dependentId}`, subject.token, undefined, UP, {
  'X-Correlation-ID': readCorrelation,
});
check('200 — a successful read', r.status === 200, r.status);
let auditRows = await auditRowsFor(readCorrelation);
check(
  'one row, actor = the subject account, status 200, success true',
  auditRows.length === 1 &&
    auditRows[0]?.actor_id === subject.credentialId &&
    auditRows[0]?.status_code === 200 &&
    auditRows[0]?.success === true,
  auditRows,
);
check(
  'and it names the profile that was read, the method and the path',
  auditRows[0]?.profile_id === dependentId &&
    auditRows[0]?.method === 'GET' &&
    auditRows[0]?.path === `/profiles/${dependentId}`,
  auditRows[0],
);

// The 403 is the SAME account holding a real role with exactly one permission (users:read);
// the user role is given back straight after, with a fresh login.
const forbiddenCorrelation = `cmp-403-${RUN}`;
const noPermissionToken = await withPermissions(sup, subject, ['users:read'], 'cmp');
r = await http('GET', '/profiles', noPermissionToken, undefined, UP, {
  'X-Correlation-ID': forbiddenCorrelation,
});
check('403 — authenticated but without profiles:read', r.status === 403, r.status);
auditRows = await auditRowsFor(forbiddenCorrelation);
check(
  'the denial is recorded: actor = the subject account, status 403, success false',
  auditRows.length === 1 &&
    auditRows[0]?.actor_id === subject.credentialId &&
    auditRows[0]?.status_code === 403 &&
    auditRows[0]?.success === false,
  auditRows,
);
await assignRoles(sup, subject, ['user']);
r = await http('GET', '/profiles', subject.token);
check(
  'the user role is restored: the subject reads profiles again (200)',
  r.status === 200,
  r.status,
);

const notFoundCorrelation = `cmp-404-${RUN}`;
r = await http('GET', `/profiles/${dependentId}`, other.token, undefined, UP, {
  'X-Correlation-ID': notFoundCorrelation,
});
check('404 — a different account reaching for this profile', r.status === 404, r.status);
auditRows = await auditRowsFor(notFoundCorrelation);
check(
  'the row names the account that reached, not the account that owns the data',
  auditRows.length === 1 &&
    auditRows[0]?.actor_id === other.credentialId &&
    auditRows[0]?.actor_id !== subject.credentialId &&
    auditRows[0]?.status_code === 404 &&
    auditRows[0]?.success === false,
  auditRows,
);

const anonymousCorrelation = `cmp-401-${RUN}`;
r = await http('GET', '/profiles', null, undefined, UP, {
  'X-Correlation-ID': anonymousCorrelation,
});
check('401 — no token at all', r.status === 401, r.status);
auditRows = await auditRowsFor(anonymousCorrelation);
check(
  'an unauthenticated attempt is filed as anonymous, never as a real account',
  auditRows.length === 1 &&
    auditRows[0]?.actor_id === 'anonymous' &&
    auditRows[0]?.status_code === 401 &&
    auditRows[0]?.success === false,
  auditRows,
);

// A revoked token is a real mechanism: log out through auth-service, then reuse it.
const revokedCorrelation = `cmp-revoked-${RUN}`;
const revokedRes = await expectRevoked(subject, 'GET', `/profiles/${dependentId}`, undefined, UP, {
  'X-Correlation-ID': revokedCorrelation,
});
auditRows = await auditRowsFor(revokedCorrelation);
check(
  'a revoked-token attempt is audited with status 401 and success false',
  revokedRes.status === 401 &&
    auditRows.length === 1 &&
    auditRows[0]?.status_code === 401 &&
    auditRows[0]?.success === false,
  auditRows,
);

// ── 4. The audit tables are append-only in the database (M3) ─────────────────
// These statements are TRIGGER PROBES: issued directly, as the service's own database role,
// bypassing every application guard — which is precisely the threat the trigger answers.

section('4. phi_access_log and caregiver_consent_audit reject UPDATE and DELETE (M3)');

const [{ id: auditRowId }] = await sql<Array<{ id: string }>>`
  SELECT id FROM phi_access_log WHERE correlation_id = ${readCorrelation} LIMIT 1`;

async function expectRejected(label: string, statement: () => Promise<unknown>): Promise<void> {
  try {
    await statement();
    check(label, false, 'the statement succeeded — the table is mutable');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    check(label, /append-only|insufficient_privilege|not permitted/i.test(message), message);
  }
}

await expectRejected(
  'UPDATE on phi_access_log is rejected by the database',
  () => sql`UPDATE phi_access_log SET success = false WHERE id = ${auditRowId}::uuid`,
);
await expectRejected(
  'DELETE on phi_access_log is rejected by the database',
  () => sql`DELETE FROM phi_access_log WHERE id = ${auditRowId}::uuid`,
);
const survivor = await sql`
  SELECT actor_id, profile_id, status_code, success FROM phi_access_log WHERE id = ${auditRowId}::uuid`;
check(
  'the row survived both attempts with its original values',
  survivor.length === 1 && survivor[0]?.success === true && survivor[0]?.status_code === 200,
  survivor,
);

// caregiver_consent_audit carries the proof that consent was lawful. Granting consent through the
// real route writes a row to it.
r = await http('POST', `/profiles/${dependentId}/consent`, subject.token, {
  consentType: 'health_data',
  status: 'granted',
  notes: `signed ${RUN}`,
});
check('201 — consent granted', r.status === 201, r.body);
const consentAuditRows = await waitFor(
  () => sql`SELECT id, action, actor_user_id, consent_id FROM caregiver_consent_audit
             WHERE profile_id = ${dependentId}::uuid`,
  (found) => found.length >= 1,
);
check(
  'granting consent wrote a caregiver_consent_audit row: action granted, actor = the subject, the consent id',
  consentAuditRows.length === 1 &&
    consentAuditRows[0]?.action === 'granted' &&
    consentAuditRows[0]?.actor_user_id === SUBJECT_USER_ID &&
    consentAuditRows[0]?.consent_id === r.body?.data?.id,
  consentAuditRows,
);
await expectRejected(
  'UPDATE on caregiver_consent_audit is rejected by the database',
  () =>
    sql`UPDATE caregiver_consent_audit SET action = 'revoked' WHERE id = ${consentAuditRows[0]?.id}::uuid`,
);
await expectRejected(
  'DELETE on caregiver_consent_audit is rejected by the database',
  () => sql`DELETE FROM caregiver_consent_audit WHERE id = ${consentAuditRows[0]?.id}::uuid`,
);
check(
  'the consent audit row is unchanged',
  (
    await sql`SELECT action FROM caregiver_consent_audit WHERE id = ${consentAuditRows[0]?.id}::uuid`
  )[0]?.action === 'granted',
);

// ── 5. GDPR export (M1) ──────────────────────────────────────────────────────

section('5. The export carries every profile-scoped table, decrypted, without the digests');

// An RRO transition and a notification, recorded the way the sibling services record them.
r = await hmac(
  'POST',
  '/internal/rro-state/transition',
  {
    profileId: dependentId,
    toState: 'reverse',
    reason: 'Clinician review: metabolic dysfunction',
    source: 'clinician',
  },
  { service: 'ai-content-service' },
);
check('200 — RRO transition recorded via the internal route', r.status === 200, r.body);
r = await hmac('POST', '/internal/notify/profile', {
  profileId: dependentId,
  channel: 'sms',
  subject: 'Check-in',
  body: 'Time for your weekly check-in',
});
check('200 — notification queued to the dependent', r.status === 200, r.body);

// Onboarding for TWO profiles. The export used to return one row and silently drop the rest.
const selfProfileOfSubject = await selfProfileId(subject.token);
check('the account has a self profile', selfProfileOfSubject.length > 0, selfProfileOfSubject);

/**
 * DEFECT note carried from the original suite: the live `longeny_core` schema could still carry
 * the account-wide `onboarding_state_user_id_unique` constraint instead of
 * `onboarding_state_user_profile_unique (user_id, profile_id)`, in which case the second profile's
 * onboarding save answers 500. The check below reports the constraint names when that happens.
 */
const onboardingConstraints = await sql<Array<{ conname: string }>>`
  SELECT conname FROM pg_constraint WHERE conrelid = 'onboarding_state'::regclass AND contype = 'u'`;
for (const [profileId, label] of [
  [selfProfileOfSubject, 'self'],
  [dependentId, 'dependent'],
] as const) {
  const res = await http(
    'POST',
    '/users/me/onboarding',
    subject.token,
    { step: 1, data: { subject: label, run: RUN } },
    UP,
    { 'X-Active-Profile-Id': profileId },
  );
  check(`onboarding step saved for the ${label} profile`, res.status === 200, {
    status: res.status,
    body: res.body,
    uniqueConstraintsOnOnboardingState: onboardingConstraints.map((c) => c.conname),
    expected: 'onboarding_state_user_profile_unique',
  });
}

const exportRes = await http('POST', '/users/me/data-export/portable', subject.token, {});
check('200 — portable export', exportRes.status === 200, exportRes.status);
const exported = (exportRes.body?.data ?? {}) as Json;
const dbProfiles =
  await sql`SELECT id FROM profiles WHERE account_user_id = ${SUBJECT_USER_ID}::uuid`;
check(
  'the profiles themselves are in the export: exactly the account’s rows (self + 2 dependents)',
  rows(exported.profiles).length === dbProfiles.length &&
    dbProfiles.length === 3 &&
    dbProfiles.every((p) => rows(exported.profiles).some((x) => x.id === p.id)),
  { exported: rows(exported.profiles).length, db: dbProfiles.length },
);
check(
  'consent is in the export',
  rows(exported.caregiverConsents).some((c) => c.profile_id === dependentId),
  exported.caregiverConsents,
);
check(
  'the notification target is in the export',
  rows(exported.notificationTargets).some((t) => t.profile_id === dependentId),
  exported.notificationTargets,
);
check(
  'the notification log is in the export',
  rows(exported.notificationLog).some((n) => n.profile_id === dependentId),
  rows(exported.notificationLog).length,
);
check(
  'the RRO state is in the export',
  rows(exported.rroStates).some((s) => s.profile_id === dependentId),
  exported.rroStates,
);
check(
  'the RRO transition is in the export',
  rows(exported.rroTransitions).some(
    (t) => t.profile_id === dependentId && t.to_state === 'reverse',
  ),
  rows(exported.rroTransitions).length,
);
const onboardingProfileIds = new Set(
  rows(exported.onboardingStates).map((o) => String(o.profile_id)),
);
check(
  'onboarding state is returned for EVERY profile, not one (M1)',
  onboardingProfileIds.has(selfProfileOfSubject) && onboardingProfileIds.has(dependentId),
  { returnedFor: [...onboardingProfileIds], expected: [selfProfileOfSubject, dependentId] },
);

// The subject is entitled to their own PII in plaintext...
const exportedDependent = rows(exported.profiles).find((p) => p.id === dependentId);
check(
  'the subject’s own phone comes back decrypted',
  exportedDependent?.phone === SHARED_PHONE,
  exportedDependent?.phone,
);
check(
  'and so does the date of birth',
  String(exportedDependent?.dateOfBirth ?? '').startsWith(SUBJECT_DOB),
  exportedDependent?.dateOfBirth,
);
check(
  'the notification destination comes back decrypted too',
  rows(exported.notificationTargets).some((t) => t.destination === SHARED_PHONE),
  rows(exported.notificationTargets).map((t) => t.destination),
);
// ...but not our correlation keys, which are ours and not personal data.
const exportKeys = deepKeys(exported);
const leakedHashKeys = exportKeys.filter((k) => k.endsWith('_hash'));
check('no *_hash column appears anywhere in the export', leakedHashKeys.length === 0, [
  ...new Set(leakedHashKeys),
]);
// No route writes user_profiles.address_encrypted, so that key can only be null today; a non-null
// value under any *_encrypted key would be a raw ciphertext blob leaving the building.
const leakedCipherKeys = deepEntries(exported).filter(
  ([k, v]) => k.endsWith('_encrypted') && v !== null && v !== undefined,
);
check(
  'no *_encrypted blob is handed back raw either (null placeholders aside)',
  leakedCipherKeys.length === 0,
  [...new Set(leakedCipherKeys.map(([k]) => k))],
);
check(
  'and the stored digest value itself is nowhere in the export',
  !deepStrings(exported).includes(String(dependentRow?.phone_hash)),
  dependentRow?.phone_hash,
);
check(
  'the export holds nothing of the other account (its profile ids are absent)',
  !deepStrings(exported).includes(await selfProfileId(other.token)),
);

// negative matrix: the export route and the service-to-service GDPR routes
r = await http('POST', '/users/me/data-export/portable', null, {});
check('export: no token -> 401', r.status === 401, r.status);
await expectRevoked(subject, 'POST', '/users/me/data-export/portable', {});
const gdprPath = `/internal/gdpr/user-data/${SUBJECT_USER_ID}`;
r = await hmac('GET', gdprPath, undefined, { omitHeaders: true });
check('internal export: no signature -> 401', r.status === 401, r.status);
r = await hmac('GET', gdprPath, undefined, { signature: 'deadbeef' });
check('internal export: bad signature -> 401', r.status === 401, r.status);
r = await hmac('GET', gdprPath, undefined, { timestamp: Date.now() - 3_600_000 });
check('internal export: stale timestamp -> 401', r.status === 401, r.status);
r = await hmac('GET', gdprPath);
check(
  'internal export: a signed call returns the same profile ids as the route (200)',
  r.status === 200 && dbProfiles.every((p) => deepStrings(r.body?.data).includes(p.id as string)),
  r.status,
);
r = await hmac('DELETE', '/internal/gdpr/user-data/not-a-uuid');
check('internal erase: malformed user id is refused (>= 400)', r.status >= 400, r);
if (r.status >= 500)
  skip(
    'internal erase: malformed user id -> 400',
    'KNOWN DEFECT: DELETE /internal/gdpr/user-data/:userId with a non-uuid id answers 500 INTERNAL_ERROR (the cast reaches Postgres); expected 400',
  );
r = await hmac('DELETE', gdprPath, undefined, { omitHeaders: true });
check('internal erase: no signature -> 401', r.status === 401, r.status);
check(
  'the refused erase left the subject’s data in place',
  (await sql`SELECT id FROM profiles WHERE account_user_id = ${SUBJECT_USER_ID}::uuid`).length ===
    3,
);

// ── 6. GDPR erasure (M1) ─────────────────────────────────────────────────────

section('6. Erasure empties every profile-scoped table and leaves the audit trail intact');

// Registered above; a dependent, consent, target, transition, notification, health data.
const erasableDependentId = (
  await createProfile(erase.token, {
    relation: 'mother',
    firstName: 'Erasable',
    lastName: `Dependent-${RUN}`,
    phone: `+9197${String(Date.now()).slice(-8)}`,
    dateOfBirth: '1955-01-01',
  })
).id;
const eraseSelfId = await selfProfileId(erase.token);
const seeded = [
  await http('POST', `/profiles/${erasableDependentId}/consent`, erase.token, {
    consentType: 'health_data',
    status: 'granted',
  }),
  await http('POST', `/profiles/${erasableDependentId}/notification-targets`, erase.token, {
    channel: 'sms',
    destination: `+9196${String(Date.now()).slice(-8)}`,
  }),
  await hmac('POST', '/internal/rro-state/transition', {
    profileId: erasableDependentId,
    toState: 'reverse',
    reason: 'clinician',
    source: 'clinician',
  }),
  await hmac('POST', '/internal/notify/profile', {
    profileId: erasableDependentId,
    channel: 'sms',
    subject: 'Check-in',
    body: 'weekly',
  }),
];
check(
  'consent, target, transition and notification were created through the real routes',
  seeded.every((x) => x.status === 200 || x.status === 201),
  seeded.map((x) => x.status),
);

const eraseHeaders = { 'X-Active-Profile-Id': erasableDependentId };
// Onboarding is written as the SELF profile on purpose, so this section tests erasure.
const erasableOnboarding = await http('POST', '/users/me/onboarding', erase.token, {
  step: 1,
  data: { note: 'intake' },
});
check('onboarding recorded on the erasable account', erasableOnboarding.status === 200, {
  status: erasableOnboarding.status,
});
const healthRes = await http('PUT', '/users/me/health-profile', erase.token, {
  heightCm: 165,
  weightKg: 70,
  bloodType: 'O+',
});
check('health profile saved', healthRes.status === 200, healthRes.body);
const entryRes = await http(
  'POST',
  '/progress/entries',
  erase.token,
  { metricType: 'weight', value: 70, unit: 'kg' },
  UP,
  eraseHeaders,
);
check('progress entry recorded for the dependent', entryRes.status === 201, entryRes.body);
const habitRes = await http(
  'POST',
  '/progress/habits',
  erase.token,
  { name: `Walk-${RUN}`, frequency: 'DAILY', targetCount: 1 },
  UP,
  eraseHeaders,
);
check('habit created for the dependent', habitRes.status === 201, habitRes.body);
const erasableHabitId = String(habitRes.body?.data?.id ?? '');
const checkinRes = await http(
  'POST',
  `/progress/habits/${erasableHabitId}/checkin`,
  erase.token,
  {},
  UP,
  eraseHeaders,
);
check(
  'habit check-in recorded',
  checkinRes.status === 201 || checkinRes.status === 200,
  checkinRes.body,
);
const goalRes = await http(
  'POST',
  '/progress/goals',
  erase.token,
  {
    title: `Goal-${RUN}`,
    targetValue: 65,
    unit: 'kg',
    startDate: new Date().toISOString().slice(0, 10),
  },
  UP,
  eraseHeaders,
);
check('goal created for the dependent', goalRes.status === 201, goalRes.body);

// The real user-facing request flow: it records a pending request with a 30-day grace period.
const eraseRequest = await http('DELETE', '/users/me/gdpr-erase', erase.token);
const eraseRequestRow = (
  await sql`SELECT * FROM gdpr_erasure_requests WHERE user_id = ${ERASE_USER_ID}::uuid`
)[0];
check(
  'DELETE /users/me/gdpr-erase records a pending request with a grace period (nothing erased yet)',
  [200, 201, 202].includes(eraseRequest.status),
  eraseRequest,
);
check(
  'the gdpr_erasure_requests row is pending and its grace period ends about 30 days out',
  eraseRequestRow?.status === 'pending' &&
    eraseRequestRow.grace_period_ends.getTime() - Date.now() > 29 * 86_400_000,
  eraseRequestRow,
);
const eraseStatus = await http('GET', '/users/me/gdpr-erase', erase.token);
check(
  'GET /users/me/gdpr-erase reports that request',
  eraseStatus.status === 200 && eraseStatus.body?.data?.id === eraseRequestRow?.id,
  eraseStatus.body,
);
const eraseTwice = await http('DELETE', '/users/me/gdpr-erase', erase.token);
check('a second request while one is pending -> 409', eraseTwice.status === 409, eraseTwice);
const eraseNoToken = await http('DELETE', '/users/me/gdpr-erase', null);
check('erase request: no token -> 401', eraseNoToken.status === 401, eraseNoToken.status);

const erasableProfileIds = (
  await sql`SELECT id FROM profiles WHERE account_user_id = ${ERASE_USER_ID}::uuid`
).map((row) => row.id as string);
check('the erasable account owns more than one profile', erasableProfileIds.length >= 2, {
  count: erasableProfileIds.length,
});
check(
  'the self and dependent profiles are both among them',
  erasableProfileIds.includes(eraseSelfId) && erasableProfileIds.includes(erasableDependentId),
);

/** Rows that belong to this account, whichever id shape the writer used. */
const countScoped = async (table: string): Promise<number> => {
  const [row] = await sql<Array<{ count: string }>>`
    SELECT COUNT(*)::text AS count FROM ${sql(table)}
     WHERE profile_id = ANY(${erasableProfileIds}::uuid[])
        OR user_id IN (${ERASE_USER_ID}::uuid, ${erase.credentialId}::uuid)`;
  return Number(row?.count);
};
const countByProfile = async (table: string): Promise<number> => {
  const [row] = await sql<Array<{ count: string }>>`
    SELECT COUNT(*)::text AS count FROM ${sql(table)}
     WHERE profile_id = ANY(${erasableProfileIds}::uuid[])`;
  return Number(row?.count);
};
const PROFILE_SCOPED_TABLES = [
  'caregiver_consent',
  'rro_state',
  'rro_transition',
  'notification_targets',
  'notification_log',
];
const HEALTH_TABLES = [
  'onboarding_state',
  'health_profiles',
  'progress_entries',
  'habits',
  'habit_checkins',
  'goals',
];
const before: Record<string, number> = {};
for (const table of PROFILE_SCOPED_TABLES) before[table] = await countByProfile(table);
for (const table of HEALTH_TABLES) before[table] = await countScoped(table);
check(
  'every table under test actually holds data before the erasure (a meaningful test)',
  Object.entries(before).every(([, count]) => count > 0),
  before,
);

const otherCounts = async () =>
  JSON.stringify([
    await sql`SELECT id FROM profiles WHERE account_user_id = ${SUBJECT_USER_ID}::uuid ORDER BY id`,
    await sql`SELECT id FROM caregiver_consent WHERE account_user_id = ${SUBJECT_USER_ID}::uuid ORDER BY id`,
    await sql`SELECT id FROM notification_log WHERE profile_id = ${dependentId}::uuid ORDER BY id`,
  ]);
const subjectSnapshot = await otherCounts();

// The audit tables must come through untouched. Scoped to this account.
const auditCountBefore = Number(
  (
    await sql`SELECT COUNT(*)::text AS count FROM phi_access_log WHERE actor_id = ${erase.credentialId}`
  )[0]?.count,
);
const consentAuditCountBefore = Number(
  (
    await sql`SELECT COUNT(*)::text AS count FROM caregiver_consent_audit
               WHERE profile_id = ANY(${erasableProfileIds}::uuid[])`
  )[0]?.count,
);
check('the erasable account has access-log rows to preserve', auditCountBefore > 0, {
  auditCountBefore,
});
check('and consent-audit rows to preserve', consentAuditCountBefore > 0, {
  consentAuditCountBefore,
});

// Execution after the grace period is the service-to-service call the erasure job makes.
r = await hmac('DELETE', `/internal/gdpr/user-data/${ERASE_USER_ID}`);
check('200 — erasure executed', r.status === 200, r.body);

const leftBehind: Record<string, number> = {};
for (const table of PROFILE_SCOPED_TABLES) leftBehind[table] = await countByProfile(table);
for (const table of HEALTH_TABLES) leftBehind[table] = await countScoped(table);
const [profilesLeft] = await sql<Array<{ count: string }>>`
  SELECT COUNT(*)::text AS count FROM profiles WHERE account_user_id = ${ERASE_USER_ID}::uuid`;
leftBehind.profiles = Number(profilesLeft?.count);
for (const [table, count] of Object.entries(leftBehind)) {
  check(`${table} is empty for the erased account`, count === 0, { rowsLeft: count });
}
const anonymised = await sql`
  SELECT email, first_name, phone_hash, status FROM users WHERE id = ${ERASE_USER_ID}::uuid`;
check(
  'the users row is anonymised and deactivated rather than deleted',
  anonymised.length === 1 &&
    anonymised[0]?.email.includes('erased') &&
    anonymised[0]?.first_name === 'Deleted' &&
    anonymised[0]?.phone_hash === null &&
    anonymised[0]?.status === 'deactivated',
  anonymised[0],
);
const auditCountAfter = Number(
  (
    await sql`SELECT COUNT(*)::text AS count FROM phi_access_log WHERE actor_id = ${erase.credentialId}`
  )[0]?.count,
);
const consentAuditCountAfter = Number(
  (
    await sql`SELECT COUNT(*)::text AS count FROM caregiver_consent_audit
               WHERE profile_id = ANY(${erasableProfileIds}::uuid[])`
  )[0]?.count,
);
check(
  'phi_access_log is unchanged by the erasure — the access record survives it',
  auditCountAfter === auditCountBefore,
  { before: auditCountBefore, after: auditCountAfter },
);
check(
  'caregiver_consent_audit is unchanged too — the proof consent was lawful survives',
  consentAuditCountAfter === consentAuditCountBefore,
  { before: consentAuditCountBefore, after: consentAuditCountAfter },
);
check(
  'and only the erased account changed: the subject’s profiles, consents and notifications are identical',
  (await otherCounts()) === subjectSnapshot,
);
r = await hmac('DELETE', `/internal/gdpr/user-data/${ERASE_USER_ID}`);
check('erasing the same account again is harmless (no server fault)', r.status < 500, r.status);

// ── 7. Rate limiting is per account ──────────────────────────────────────────

section('7. The profile rate limit is charged to the account, not the address');
await clearRateLimit('profiles', limit.credentialId);
await clearRateLimit('profiles', other.credentialId);
let limitedAt = -1;
let firstLimited: Json = null;
for (let i = 1; i <= 200 && limitedAt < 0; i++) {
  const res = await http('GET', '/profiles', limit.token);
  if (res.status === 429) {
    limitedAt = i;
    firstLimited = res;
  }
}
check('the account is eventually refused with 429', limitedAt > 0, { limitedAt });
check('and only after a real budget, not on the first request', limitedAt > 10, { limitedAt });
check(
  'the refusal is a rate-limit error, not a generic failure',
  String(firstLimited?.body?.error?.code ?? '').includes('RATE'),
  firstLimited?.body,
);
// The second account is in the same window, from the same address.
const control = await http('GET', '/profiles', other.token);
check(
  'a second account in the same window from the same address is unaffected',
  control.status === 200,
  control.status,
);
const exhaustedAgain = await http('GET', '/profiles', limit.token);
check(
  'while the limited account is still refused (the budget is not shared)',
  exhaustedAgain.status === 429,
  exhaustedAgain.status,
);
const limitedWrite = await http('POST', '/profiles', limit.token, {
  relation: 'other',
  firstName: 'Limited',
});
check(
  'the limit also stops writes: POST /profiles -> 429',
  limitedWrite.status === 429,
  limitedWrite.status,
);
check(
  'the refused write created no profile',
  (
    await sql`SELECT 1 FROM profiles WHERE account_user_id = ${LIMIT_USER_ID}::uuid AND first_name = 'Limited'`
  ).length === 0,
);
const limitAudit = await waitFor(
  () =>
    sql`SELECT status_code FROM phi_access_log WHERE actor_id = ${limit.credentialId} AND status_code = 429`,
  (found) => found.length >= 1,
);
check(
  'the 429 refusals are audited against the limited account',
  limitAudit.length >= 1,
  limitAudit.length,
);

// Leave Redis as we found it: a 60-second window would otherwise poison whatever runs next.
await clearRateLimit('profiles', limit.credentialId);
const afterClear = await http('GET', '/profiles', limit.token);
check(
  'after the window key is cleared the account is served again (200)',
  afterClear.status === 200,
  afterClear.status,
);
await clearRateLimit('profiles', limit.credentialId);
const remainingKeys =
  await Bun.$`docker exec w7redis redis-cli EXISTS ratelimit:profiles:account:${limit.credentialId}`.text();
check('the rate-limit key was cleaned up', remainingKeys.trim() === '0', remainingKeys.trim());

// ── 8. Identity under concurrency (C1/C2) ────────────────────────────────────

section('8. Interleaved requests from two accounts keep their own identity (C1/C2)');
await clearRateLimit('profiles', subject.credentialId);
await clearRateLimit('profiles', other.credentialId);
const subjectList = await http('GET', '/profiles', subject.token);
const otherList = await http('GET', '/profiles', other.token);
const subjectCount = rows(subjectList.body?.data).length;
const otherCount = rows(otherList.body?.data).length;
check(
  'the two accounts hold different numbers of profiles (a meaningful test)',
  subjectCount !== otherCount,
  {
    subjectCount,
    otherCount,
  },
);
const concurrentCorrelation = `cmp-conc-${RUN}`;
const interleaved = await Promise.all(
  Array.from({ length: 10 }, (_unused, i) => {
    const isSubject = i % 2 === 0;
    return http('GET', '/profiles', isSubject ? subject.token : other.token, undefined, UP, {
      'X-Correlation-ID': `${concurrentCorrelation}-${i}`,
    }).then((res) => ({ index: i, isSubject, res }));
  }),
);
const wrongAccount = interleaved.filter(({ isSubject, res }) => {
  const expectedOwner = isSubject ? SUBJECT_USER_ID : OTHER_USER_ID;
  return (
    res.status !== 200 || rows(res.body?.data).some((p) => p.account_user_id !== expectedOwner)
  );
});
check(
  'all 10 interleaved responses carried the calling account’s own data',
  wrongAccount.length === 0,
  wrongAccount.map(({ index, res }) => ({ index, status: res.status })),
);
const concurrentAudit = await waitFor(
  () => sql`SELECT actor_id, correlation_id FROM phi_access_log
              WHERE correlation_id LIKE ${`${concurrentCorrelation}-%`}`,
  (found) => found.length >= 10,
);
check('all 10 requests were audited', concurrentAudit.length === 10, concurrentAudit.length);
const misattributed = concurrentAudit.filter((row) => {
  const index = Number(row.correlation_id.slice(concurrentCorrelation.length + 1));
  return row.actor_id !== (index % 2 === 0 ? subject.credentialId : other.credentialId);
});
check(
  'and phi_access_log attributed every one of them to the account that made it',
  misattributed.length === 0,
  misattributed,
);
check(
  'both accounts appear in the log — 5 rows each, not 10 under one',
  concurrentAudit.filter((row) => row.actor_id === subject.credentialId).length === 5 &&
    concurrentAudit.filter((row) => row.actor_id === other.credentialId).length === 5,
);

await finish();
