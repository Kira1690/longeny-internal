/**
 * End-to-end tests for the profile reports timeline (Week 7, card W7-7) — on the testing
 * improvement principle (prep/testing/README.md): zero mock, zero stub, zero seeding.
 *
 * Real services, real PostgreSQL. Needs auth-service, user-provider-service, booking-service
 * (it decides provider access) and ai-content-service. Every account is registered and logged in
 * through auth-service; the provider is registered, verified and given its role through the real
 * routes; the profile is created through user-provider; the booking through booking-service
 * and is cancelled through its cancel route. No token is signed here.
 *
 * Run:
 *   set -a; source .env; set +a
 *   bun run apps/ai-content-service/test/reports-timeline.e2e.ts
 *
 * The rule under test: a provider sees a profile's reports through an active booking and
 * through nothing else, and a provider with no engagement gets the same answer as a stranger.
 */
import type { Json, Provider } from '../../../testing/real-api.js';

// The shared toolkit reads TEST_BASE_URL as "the service under test" and uses it for user-provider
// calls (providers, profiles). Here the service under test is ai-content, so the toolkit is pointed
// at user-provider and the ai-content base is kept aside.
const BASE = process.env.TEST_BASE_URL ?? 'http://localhost:3004';
process.env.TEST_BASE_URL = process.env.USER_PROVIDER_URL ?? 'http://localhost:3002';
const {
  BOOKING,
  check,
  createProfile,
  db,
  deactivateProfile,
  expectRevoked,
  finish,
  http,
  loginSuperAdmin,
  makeProvider,
  register,
  requireServices,
  section,
  selfProfileId,
  UP,
  waitFor,
  withPermissions,
} = await import('../../../testing/real-api.js');

await requireServices([
  ['user-provider', UP],
  ['ai-content', BASE],
  ['booking', BOOKING],
]);

const ai = db('AI_CONTENT_DATABASE_URL');
const bookingDb = db('BOOKING_DATABASE_URL');

// ── setup: everything through the product ───────────────────────────────────────

const sup = await loginSuperAdmin();
const owner = await register('own', 'w7rep');
const other = await register('other', 'w7rep');
const noDocs = await register('nodocs', 'w7rep');
const doctor: Provider = await makeProvider('doc', 'w7rep', { superToken: sup });
const doctor2: Provider = await makeProvider('doc2', 'w7rep', { superToken: sup });
const noDocsToken = await withPermissions(sup, noDocs, ['profiles:read'], 'w7rep-nodocs');

const dad = await createProfile(owner.token, 'Dad');
const dadId = dad.id;
check('fixture profile created through user-provider', Boolean(dadId));
const selfId = await selfProfileId(owner.token);
check('the account’s own profile exists', Boolean(selfId));
// a second profile, deactivated later through the real route to test the inactive-profile case
const gone = await createProfile(owner.token, 'Gone');
const dadStranger = await createProfile(other.token, 'Dad');

// ── 1. An uploaded report belongs to a subject of care ──────────────────────────

section('1. Upload is scoped to the active profile');

const upload = (token: string, profileId: string, title: string, reportedAt: string) =>
  http(
    'POST',
    '/documents/upload',
    token,
    {
      title,
      fileName: `${title.replace(/\s+/g, '-')}.pdf`,
      fileSize: 2048,
      mimeType: 'application/pdf',
      documentType: 'lab_report',
      reportedAt,
    },
    BASE,
    { 'X-Active-Profile-Id': profileId },
  );

const RUNL = owner.credentialId.slice(0, 8);
const older = new Date(Date.now() - 90 * 86_400_000).toISOString();
const newer = new Date(Date.now() - 7 * 86_400_000).toISOString();

// Uploaded oldest-first so upload order and report order disagree — the point of
// ordering by report date is that these two are not the same thing.
let r = await upload(owner.token, dadId, `HbA1c ${RUNL}`, older);
check('201 Created', r.status === 201, r);
const firstDocId: string = r.body.data?.documentId;
r = await upload(owner.token, dadId, `Lipids ${RUNL}`, newer);
const secondDocId: string = r.body.data?.documentId;
check('second report uploaded', r.status === 201, r);
r = await upload(owner.token, selfId, `Own bloods ${RUNL}`, newer);
const ownDocId: string = r.body.data?.documentId;
check('the own-profile report uploaded', r.status === 201, r);

r = await upload(other.token, dadId, `Not yours ${RUNL}`, newer);
check('uploading against a profile that is not yours is refused (404)', r.status === 404, r);
const strayRows = await ai`SELECT id FROM documents WHERE title = ${`Not yours ${RUNL}`}`;
check('and wrote no document row', strayRows.length === 0, strayRows);
r = await upload(owner.token, gone.id, `Gone ${RUNL}`, newer);
check('a second active profile of the same account accepts an upload (201)', r.status === 201, r);
const goneDocId: string = r.body.data?.documentId;

const rows = await ai`
  SELECT id, profile_id, reported_at, owner_id FROM documents
  WHERE id IN (${firstDocId}::uuid, ${secondDocId}::uuid, ${ownDocId}::uuid)
`;
check(
  'all three rows carry a profile',
  rows.every((row) => Boolean(row.profile_id)),
  rows,
);
check(
  'the father’s two are his',
  rows.filter((row) => row.profile_id === dadId).length === 2,
  rows,
);
check(
  'and the account owner’s is separate',
  rows.some((row) => row.profile_id === selfId),
  rows,
);
check(
  'the report date was stored, not just the upload date',
  rows.every((row) => Boolean(row.reported_at)),
  rows,
);
check(
  'every row is owned by the logged-in account',
  rows.every((row) => row.owner_id === owner.credentialId),
  rows,
);

// ── 2. The timeline ─────────────────────────────────────────────────────────────

section('2. GET /profiles/:id/reports');

r = await http('GET', `/profiles/${dadId}/reports`, owner.token, undefined, BASE);
check('200 OK', r.status === 200 && r.body.success === true, r);
check('two reports for the father', (r.body.data ?? []).length === 2, r.body.data);
check(
  'newest report date first, not newest upload first',
  r.body.data?.[0]?.title === `Lipids ${RUNL}`,
  r.body.data?.map((d: Json) => d.title),
);
check(
  'the account owner’s own report is not in the father’s timeline',
  !(r.body.data ?? []).some((d: Json) => d.id === ownDocId),
);
check(
  'pagination meta: page 1, limit 20, total 2',
  r.body.meta?.page === 1 &&
    r.body.meta?.limit === 20 &&
    r.body.meta?.total === 2 &&
    r.body.meta?.totalPages === 1,
  r.body.meta,
);

// every field of every entry against its row
for (const item of r.body.data ?? []) {
  const [d] = await ai`SELECT * FROM documents WHERE id = ${item.id}::uuid`;
  check(
    `${item.title}: id, profile, title, type, file, size, mime match the row`,
    item.profile_id === d?.profile_id &&
      item.title === d?.title &&
      item.document_type === d?.document_type &&
      item.file_name === d?.file_name &&
      Number(item.file_size) === Number(d?.file_size) &&
      item.mime_type === d?.mime_type,
    { item, d },
  );
  check(
    `${item.title}: reported_at, processing fields and care stage match the row`,
    new Date(item.reported_at).getTime() === new Date(d?.reported_at).getTime() &&
      item.processing_status === d?.processing_status &&
      (item.read_method ?? null) === (d?.read_method ?? null) &&
      (item.rro_state_at_upload ?? null) === (d?.rro_state_at_upload ?? null) &&
      new Date(item.created_at).getTime() === new Date(d?.created_at).getTime(),
    { item, d },
  );
  check(
    `${item.title}: no storage key leaks`,
    !('file_key' in item) && !JSON.stringify(item).includes(d?.file_key),
  );
}

r = await http('GET', `/profiles/${selfId}/reports`, owner.token, undefined, BASE);
check(
  'and the account owner’s timeline holds only theirs',
  (r.body.data ?? []).length === 1 && r.body.data[0].id === ownDocId,
  r.body.data,
);

section('2b. Filters and pagination');
r = await http('GET', `/profiles/${dadId}/reports?limit=1`, owner.token, undefined, BASE);
check(
  'limit=1 returns one, total stays 2, two pages',
  r.status === 200 &&
    r.body.data.length === 1 &&
    r.body.meta.total === 2 &&
    r.body.meta.totalPages === 2,
  r.body,
);
r = await http('GET', `/profiles/${dadId}/reports?limit=1&page=2`, owner.token, undefined, BASE);
check('page 2 is the older one', r.body.data?.[0]?.id === firstDocId, r.body.data);
r = await http(
  'GET',
  `/profiles/${dadId}/reports?documentType=prescription`,
  owner.token,
  undefined,
  BASE,
);
check(
  'documentType filter with no match → 200 and empty',
  r.status === 200 && r.body.data.length === 0,
  r.body,
);
r = await http(
  'GET',
  `/profiles/${dadId}/reports?documentType=lab_report`,
  owner.token,
  undefined,
  BASE,
);
check('documentType=lab_report keeps both', r.body.data?.length === 2, r.body.data);
const dayOf = (iso: string) => iso.slice(0, 10);
r = await http(
  'GET',
  `/profiles/${dadId}/reports?from=${dayOf(newer)}`,
  owner.token,
  undefined,
  BASE,
);
check(
  'from=<newer date> keeps only the newer',
  r.body.data?.length === 1 && r.body.data[0].id === secondDocId,
  r.body.data,
);
r = await http(
  'GET',
  `/profiles/${dadId}/reports?to=${dayOf(older)}`,
  owner.token,
  undefined,
  BASE,
);
check(
  'to=<older date> keeps only the older',
  r.body.data?.length === 1 && r.body.data[0].id === firstDocId,
  r.body.data,
);
r = await http('GET', `/profiles/${dadId}/reports?status=read`, owner.token, undefined, BASE);
check('status=read with none read → empty', r.status === 200 && r.body.data.length === 0, r.body);

section('2c. 400 on malformed input');
for (const [label, qs] of [
  ['limit=0', 'limit=0'],
  ['limit=101', 'limit=101'],
  ['page=0', 'page=0'],
  ['an unknown documentType', 'documentType=selfie'],
  ['an unknown status', 'status=cooked'],
  ['a non-date from', 'from=yesterday'],
  ['from after to', 'from=2026-12-31&to=2026-01-01'],
  ['an unknown query field', 'colour=blue'],
] as const) {
  r = await http('GET', `/profiles/${dadId}/reports?${qs}`, owner.token, undefined, BASE);
  check(`${label} → 400`, r.status === 400, r);
}
r = await http('GET', '/profiles/not-a-uuid/reports', owner.token, undefined, BASE);
check('a profile id that is not a uuid → 400', r.status === 400, r);

// ── 3. Negative matrix for the timeline ─────────────────────────────────────────

section('3. Another account, no token, wrong permission, inactive profile');

r = await http('GET', `/profiles/${dadId}/reports`, other.token, undefined, BASE);
check('another account: 404, never 403', r.status === 404, r);
r = await http('GET', `/profiles/${crypto.randomUUID()}/reports`, owner.token, undefined, BASE);
check('a profile that does not exist: 404 (same answer)', r.status === 404, r);
r = await http('GET', `/profiles/${dadStranger.id}/reports`, owner.token, undefined, BASE);
check('the other family’s profile id with this account’s token: 404', r.status === 404, r);
r = await http('GET', `/profiles/${dadId}/reports`, noDocsToken, undefined, BASE);
check('a token without documents:read → 403', r.status === 403, r);
r = await http('GET', `/profiles/${dadId}/reports`, null, undefined, BASE);
check('no token → 401', r.status === 401, r);
await expectRevoked(owner, 'GET', `/profiles/${dadId}/reports`, undefined, BASE);

r = await http('GET', `/documents/${firstDocId}/download`, other.token, undefined, BASE);
check('another account cannot presign a download for it', r.status === 403 || r.status === 404, r);
const noDownloadLog =
  await ai`SELECT 1 FROM document_access_log WHERE document_id = ${firstDocId}::uuid AND accessed_by = ${other.credentialId}::uuid`;
check('and left no access-log row on the document', noDownloadLog.length === 0);

// An inactive profile: the real DELETE /profiles/:id flow on a profile that has a report.
const del = await deactivateProfile(owner.token, gone.id);
check('the profile is deactivated through DELETE /profiles/:id', del.status === 200, del);
r = await http('GET', `/profiles/${gone.id}/reports`, owner.token, undefined, BASE);
check('an inactive profile’s timeline → 404', r.status === 404, r);

// ── 4. Provider access comes from a booking, and only from that ─────────────────

section('4. A provider reads a profile’s reports only through an active booking');

r = await http('GET', `/profiles/${dadId}/reports`, doctor.token, undefined, BASE);
check('before any booking, the provider gets 404 — same as a stranger', r.status === 404, r);

const slot = {
  providerId: doctor.credentialId,
  sessionType: 'consultation',
  startTime: new Date(Date.now() + 86_400_000).toISOString(),
  endTime: new Date(Date.now() + 90_000_000).toISOString(),
  timezone: 'Asia/Kolkata',
};
r = await http('POST', '/bookings', owner.token, slot, BOOKING, { 'X-Active-Profile-Id': dadId });
check('the family books that provider', r.status === 201, r);
const bookingId: string = r.body.data?.id;
const [bk] =
  await bookingDb`SELECT status, profile_id, provider_id FROM bookings WHERE id = ${bookingId}::uuid`;
check(
  'the booking row names the father’s profile and the provider',
  bk?.profile_id === dadId && bk?.provider_id === doctor.credentialId && bk?.status !== 'cancelled',
  bk,
);

r = await http('GET', `/profiles/${dadId}/reports`, doctor.token, undefined, BASE);
check('now the provider can read the timeline', r.status === 200, r);
check('and sees the same two reports', (r.body.data ?? []).length === 2, r.body.data);

r = await http('GET', `/profiles/${selfId}/reports`, doctor.token, undefined, BASE);
check('the booking does not reach the account owner’s own profile (404)', r.status === 404, r);
r = await http('GET', `/profiles/${dadId}/reports`, doctor2.token, undefined, BASE);
check('a different provider still cannot', r.status === 404, r);

const cancel = await http(
  'PATCH',
  `/bookings/${bookingId}/cancel`,
  owner.token,
  { reason: 'suite' },
  BOOKING,
);
check('the family cancels through the real cancel route', cancel.status === 200, cancel);
const [bk2] = await bookingDb`SELECT status FROM bookings WHERE id = ${bookingId}::uuid`;
check('the booking row is cancelled', bk2?.status === 'cancelled', bk2);
r = await http('GET', `/profiles/${dadId}/reports`, doctor.token, undefined, BASE);
check('cancelling the booking closes the access again', r.status === 404, r);

// ── 5. The access is audited ────────────────────────────────────────────────────

section('5. Reads and refusals are both recorded');

const auditRows = await waitFor(
  () => ai`
    SELECT actor_id, status_code, success FROM phi_access_log
    WHERE profile_id = ${dadId}::uuid AND action = 'reports.timeline'
    ORDER BY occurred_at`,
  (x) =>
    x.some((row) => row.actor_id === doctor.credentialId && row.success === true) &&
    x.filter((row) => row.actor_id === doctor.credentialId && row.success === false).length >= 2 &&
    x.some((row) => row.actor_id === other.credentialId),
);
check('the timeline reads are logged', auditRows.length > 0, auditRows.length);
check(
  'the provider’s successful read is attributed to the provider',
  auditRows.some(
    (row) =>
      row.actor_id === doctor.credentialId && row.success === true && row.status_code === 200,
  ),
  auditRows,
);
check(
  'the provider’s refused reads (before the booking, after the cancel) are logged',
  auditRows.filter((row) => row.actor_id === doctor.credentialId && row.success === false).length >=
    2,
  auditRows,
);
check(
  'the refusals are logged too',
  auditRows.some((row) => row.success === false),
);
check(
  'the other account’s refusal is attributed to that account, not to the family',
  auditRows.some(
    (row) =>
      row.actor_id === other.credentialId && row.success === false && row.status_code === 404,
  ),
  auditRows.filter((row) => row.actor_id === other.credentialId),
);
check(
  'the owner’s reads are logged as the owner',
  auditRows.some((row) => row.actor_id === owner.credentialId && row.success === true),
);

// ── Teardown: this run's own rows ───────────────────────────────────────────────

await ai`DELETE FROM document_access_log WHERE document_id IN (${firstDocId}::uuid, ${secondDocId}::uuid, ${ownDocId}::uuid, ${goneDocId}::uuid)`;
await ai`DELETE FROM documents WHERE id IN (${firstDocId}::uuid, ${secondDocId}::uuid, ${ownDocId}::uuid, ${goneDocId}::uuid)`;
await bookingDb`DELETE FROM bookings WHERE id = ${bookingId}::uuid`;
await deactivateProfile(owner.token, dadId);
await finish();
