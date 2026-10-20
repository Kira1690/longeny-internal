/**
 * Report sections, end to end (Week 10, test plan 6.1 – 6.3) — on the testing improvement
 * principle (prep/testing/README.md): zero mock, zero stub, zero seeding.
 *
 * Real services, real PostgreSQL, S3 on LocalStack. Accounts, providers, the profile and the
 * booking come from the real routes; the report goes declare → PUT to the presigned URL →
 * complete → reader worker; readings come from POST /reports/:id/extract. The narrative writer is
 * the deterministic one (RRO_AI_PROVIDER=rules, the default), so no model is called; the model
 * writer is covered in test/report-sections.test.ts and, against the real model, by
 * real-pipeline.e2e.ts.
 *
 * Needs auth, user-provider, booking, ai-content, LocalStack.
 *
 *   set -a; source .env; set +a
 *   bun run apps/ai-content-service/test/report-sections.e2e.ts
 */
import { PDFDocument, StandardFonts } from 'pdf-lib';
import type { Json, Provider } from '../../../testing/real-api.js';

// The shared toolkit reads TEST_BASE_URL as "the service under test" and uses it for user-provider
// calls. Here the service under test is ai-content, so the toolkit is pointed at user-provider and
// the ai-content base is kept aside.
const AI = process.env.TEST_BASE_URL ?? 'http://localhost:3004';
process.env.TEST_BASE_URL = process.env.USER_PROVIDER_URL ?? 'http://localhost:3002';
const {
  BOOKING,
  UP,
  check,
  clearRateLimit,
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
  waitFor,
  withPermissions,
} = await import('../../../testing/real-api.js');
const { declareReport, putBytes, waitReport } = await import('./support/real-reports.js');

const S3 = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566';
const BUCKET = process.env.S3_DOCUMENTS_BUCKET ?? 'longeny-documents';

await requireServices([
  ['user-provider', UP],
  ['ai-content', AI],
  ['booking', BOOKING],
]);
try {
  if (!(await fetch(`${S3}/_localstack/health`)).ok) throw new Error('not ok');
} catch (err) {
  console.error(`S3 not reachable at ${S3}: ${err}`);
  process.exit(1);
}
await fetch(`${S3}/${BUCKET}`, { method: 'PUT' }); // infrastructure: the bucket exists

const ai = db('AI_CONTENT_DATABASE_URL');
const bookingDb = db('BOOKING_DATABASE_URL');

// ── actors, all through the product ─────────────────────────────────────────────

const sup = await loginSuperAdmin();
const owner = await register('owner', 'w10sec');
const other = await register('other', 'w10sec');
const noReadAcc = await register('noread', 'w10sec');
const doctor: Provider = await makeProvider('doc', 'w10sec', { superToken: sup });
const doctor2: Provider = await makeProvider('doc2', 'w10sec', { superToken: sup });
const noReadToken = await withPermissions(sup, noReadAcc, ['profiles:read'], 'w10sec-noread');
const T: Record<string, string | null> = {
  owner: owner.token,
  other: other.token,
  noRead: noReadToken,
  provider: doctor.token,
  unbooked: doctor2.token,
  none: null,
};
type Who = keyof typeof T;
const call = (method: string, path: string, who: Who = 'owner', body?: unknown) =>
  http(method, path, T[who], body, AI);

const LAB_LINES = [
  'City Diagnostics Laboratory',
  'Patient: Test Father    Sample date: 01/09/2026',
  'Test Name                          Result   Unit     Reference Range',
  'HbA1c (Glycosylated Haemoglobin)   6.2      %        4.0 - 5.6',
  'Fasting Blood Sugar                104      mg/dL    70 - 100',
  'Insulin - Fasting                  14.2     uU/mL    2.6 - 24.9',
  'Fructosamine                       250      umol/L   205 - 285',
];
const BLANK_LINES = ['City Diagnostics Laboratory', 'Patient: Test Father', 'No results enclosed.'];

async function pdf(lines: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Courier);
  const page = doc.addPage();
  lines.forEach((l, i) => page.drawText(l, { x: 30, y: 780 - i * 18, size: 10, font }));
  return doc.save();
}

const dadP = await createProfile(owner.token, 'Dad');
const dad = dadP.id;
check('fixture: the owner adds their father', Boolean(dad));
const RUNL = owner.credentialId.slice(0, 6);

async function declare(profileId: string, bytes: Uint8Array) {
  return declareReport(AI, owner.token, profileId, bytes, 'application/pdf', {
    title: `Sections report ${RUNL}`,
    fileName: 'panel.pdf',
    documentType: 'lab_report',
    reportedAt: '2026-09-01',
  });
}
async function uploadAndRead(profileId: string, lines: string[]) {
  const bytes = await pdf(lines);
  const rep = await declare(profileId, bytes);
  const put = await putBytes(rep, bytes);
  await call('POST', `/reports/${rep.id}/complete`);
  const last = await waitReport(AI, owner.token, rep.id);
  return { id: rep.id, status: last?.processing_status as string, put };
}

const reportIds: string[] = [];
let bookingId = '';
let r: Json;

try {
  section('Setup — the real upload path');
  const rep = await uploadAndRead(dad, LAB_LINES);
  reportIds.push(rep.id);
  check('fixture: the bytes were accepted by storage', rep.put === 200, rep.put);
  check('fixture: the report is read', rep.status === 'read', rep);
  const early = await declare(dad, await pdf(LAB_LINES));
  reportIds.push(early.id);
  check('fixture: a declared (not uploaded) report exists', early.status === 201);
  const empty = await uploadAndRead(dad, BLANK_LINES);
  reportIds.push(empty.id);
  check('fixture: a read report with no values', empty.status === 'read', empty);

  // ── Refusals before anything is written ──────────────────────────────────────
  section('6.0 Generate — who is refused, and before what');
  const gen = (id: string, who: Who) => call('POST', `/reports/${id}/sections/generate`, who);
  r = await gen(rep.id, 'none');
  check('no token → 401', r.status === 401, r);
  r = await gen(rep.id, 'noRead');
  check('a token without documents:read → 403', r.status === 403, r);
  r = await gen(rep.id, 'other');
  check('another account → 404', r.status === 404, r);
  r = await gen(rep.id, 'unbooked');
  check('an unbooked provider → 404', r.status === 404, r);
  r = await gen(crypto.randomUUID(), 'owner');
  check('a report id that does not exist → 404', r.status === 404, r);
  r = await call('POST', '/reports/not-a-uuid/sections/generate');
  check('a malformed id → 400', r.status === 400, r);
  await expectRevoked(owner, 'POST', `/reports/${rep.id}/sections/generate`, undefined, AI);
  r = await gen(early.id, 'owner');
  check(
    'a report that is not read yet → 409 REPORT_STATE',
    r.status === 409 && r.body?.error?.code === 'REPORT_STATE',
    r,
  );
  r = await gen(empty.id, 'owner');
  check(
    'a read report with no readings → 409 NO_READINGS',
    r.status === 409 && r.body?.error?.code === 'NO_READINGS',
    r,
  );
  const [{ n: none }] =
    await ai`SELECT count(*)::int AS n FROM report_sections WHERE document_id IN ${ai(reportIds)}`;
  check('none of those wrote a section', none === 0, none);

  r = await call('POST', `/reports/${rep.id}/extract`);
  check('fixture: readings extracted', r.status === 202 && r.body?.data?.readingsProposed >= 4, r);

  // ── 6.1 One row per section, with order and type ─────────────────────────────
  section('6.1 The narrative run writes one row per section, with order and type');
  r = await gen(rep.id, 'owner');
  const made: Json[] = r.body?.data ?? [];
  check('200 with the sections', r.status === 200 && made.length >= 4, r);
  const rows = await ai`
    SELECT * FROM report_sections WHERE document_id = ${rep.id}::uuid ORDER BY sort_order`;
  check('one row per returned section', rows.length === made.length, {
    rows: rows.length,
    made: made.length,
  });
  check(
    'every returned section equals its database row, field for field',
    made.length === rows.length &&
      made.every((m, i) => {
        const d = rows[i];
        return (
          m.id === d?.id &&
          m.report_id === d?.document_id &&
          m.profile_id === d?.profile_id &&
          m.section_type === d?.section_type &&
          m.sort_order === d?.sort_order &&
          (m.marker_code ?? null) === (d?.marker_code ?? null) &&
          m.title === d?.title &&
          m.body === d?.body &&
          (m.severity ?? null) === (d?.severity ?? null) &&
          m.model === d?.model &&
          m.prompt_version === d?.prompt_version &&
          new Date(m.created_at).getTime() === new Date(d?.created_at).getTime()
        );
      }),
    { made: made[0], row: rows[0] },
  );
  check(
    'sort_order runs 0..n-1 with no gaps',
    rows.every((x, i) => x.sort_order === i),
    rows.map((x) => x.sort_order),
  );
  const rank = ['summary', 'red_flag', 'flag', 'marker_card', 'suggestion', 'next_step'];
  check(
    'rows follow reading order by type',
    rows.every(
      (x, i) => i === 0 || rank.indexOf(rows[i - 1]?.section_type) <= rank.indexOf(x.section_type),
    ),
    rows.map((x) => x.section_type),
  );
  check('the first section is the summary', rows[0]?.section_type === 'summary', rows[0]);
  check(
    'every row carries the profile',
    rows.every((x) => x.profile_id === dad),
    rows[0],
  );
  check(
    'every row records model and prompt version',
    rows.every((x) => x.model === 'deterministic' && x.prompt_version),
    rows[0],
  );
  check(
    'every row has a title and a body',
    rows.every((x) => x.title && x.body),
  );
  const hba = rows.find((x) => x.section_type === 'flag' && x.marker_code === 'hba1c');
  check(
    'HbA1c 6.2 is flagged, with a severity, and says it is unconfirmed',
    hba?.severity === 'attention' && /not been confirmed/.test(hba?.body ?? ''),
    hba,
  );
  const [hbaReading] =
    await ai`SELECT value, status FROM biomarker_readings WHERE document_id = ${rep.id}::uuid AND marker_code = 'hba1c'`;
  check(
    'the HbA1c section matches the proposed reading in the database (6.2, unconfirmed)',
    Number(hbaReading?.value) === 6.2 &&
      hbaReading?.status === 'proposed' &&
      /6\.2/.test(hba?.body ?? ''),
    { hbaReading, body: hba?.body },
  );
  check(
    'a marker card exists for HbA1c',
    rows.some((x) => x.section_type === 'marker_card' && x.marker_code === 'hba1c'),
  );
  check('no red flag is written by rules', !rows.some((x) => x.section_type === 'red_flag'));
  const usageForSections =
    await ai`SELECT 1 FROM ai_usage WHERE document_id = ${rep.id}::uuid AND purpose = 'report_sections'`;
  check(
    'the deterministic writer calls no model, so no model usage row exists',
    usageForSections.length === 0,
  );

  const firstIds = new Set(rows.map((x) => x.id));
  const siblingBefore = (
    await ai`SELECT count(*)::int AS n FROM report_sections WHERE document_id IN (${early.id}::uuid, ${empty.id}::uuid)`
  )[0]?.n;
  r = await gen(rep.id, 'owner');
  const again = await ai`SELECT id FROM report_sections WHERE document_id = ${rep.id}::uuid`;
  check(
    'running it again replaces the rows, never doubles them',
    r.status === 200 && again.length === rows.length && again.every((x) => !firstIds.has(x.id)),
    { before: rows.length, after: again.length },
  );
  check(
    'and touches no other report’s sections',
    siblingBefore === 0 &&
      (
        await ai`SELECT count(*)::int AS n FROM report_sections WHERE document_id IN (${early.id}::uuid, ${empty.id}::uuid)`
      )[0]?.n === 0,
  );

  // ── 6.2 Filter by type, data only ────────────────────────────────────────────
  section('6.2 GET /reports/:id/sections?type= returns that type only, data only');
  const dbNow =
    await ai`SELECT * FROM report_sections WHERE document_id = ${rep.id}::uuid ORDER BY sort_order`;
  r = await call('GET', `/reports/${rep.id}/sections?type=flag`);
  const flags: Json[] = r.body?.data ?? [];
  check('200, an array', r.status === 200 && Array.isArray(r.body?.data), r);
  check(
    'only flags, and at least one',
    flags.length > 0 && flags.every((x) => x.section_type === 'flag'),
    flags,
  );
  check(
    'the flags are exactly the flag rows in the database',
    flags.length === dbNow.filter((x) => x.section_type === 'flag').length &&
      flags.every((f) =>
        dbNow.some((d) => d.id === f.id && d.title === f.title && d.body === f.body),
      ),
  );
  check(
    'data only: no layout, no template, no extra keys on the envelope',
    Object.keys(r.body).sort().join() === 'data,meta,success',
    Object.keys(r.body),
  );
  check(
    'ordered by sort_order',
    flags.every((x, i) => i === 0 || (flags[i - 1]?.sort_order ?? 0) < x.sort_order),
  );
  r = await call('GET', `/reports/${rep.id}/sections`);
  const all: Json[] = r.body?.data ?? [];
  check(
    'no filter: everything, in order, equal to the database',
    all.length === dbNow.length && all.every((x, i) => x.sort_order === i && x.id === dbNow[i]?.id),
    all.map((x) => x.sort_order),
  );
  r = await call('GET', `/reports/${rep.id}/sections?type=summary`);
  check('type=summary returns exactly one', r.body?.data?.length === 1, r.body?.data?.length);
  r = await call('GET', `/reports/${rep.id}/sections?type=red_flag`);
  check('a type with none → 200 and []', r.status === 200 && r.body?.data?.length === 0, r);
  r = await call('GET', `/reports/${rep.id}/sections?type=diagnosis`);
  check('an unknown type → 400', r.status === 400, r);
  r = await call('GET', `/reports/${early.id}/sections`);
  check(
    'a report with no narrative yet → 200 and []',
    r.status === 200 && r.body?.data?.length === 0,
    r,
  );
  r = await call('GET', '/reports/not-a-uuid/sections');
  check('a malformed id → 400', r.status === 400, r);
  r = await call('GET', `/reports/${crypto.randomUUID()}/sections`);
  check('a report that does not exist → 404', r.status === 404, r);
  await expectRevoked(owner, 'GET', `/reports/${rep.id}/sections`, undefined, AI);

  // ── 6.3 Cross-account 404; provider access via the resolver ──────────────────
  section('6.3 Cross-account 404; provider access through the resolver');
  const path = `/reports/${rep.id}/sections`;
  r = await call('GET', path, 'other');
  const otherBody = JSON.stringify(r.body).replace(/"timestamp":"[^"]+"/, '');
  check('another account: GET → 404', r.status === 404, r);
  r = await call('GET', `/reports/${crypto.randomUUID()}/sections`, 'other');
  check(
    'a real report and an invented one answer identically',
    otherBody === JSON.stringify(r.body).replace(/"timestamp":"[^"]+"/, ''),
    [otherBody, r.body],
  );
  r = await call('GET', path, 'unbooked');
  check('an unbooked provider: GET → 404', r.status === 404, r);
  r = await call('GET', path, 'none');
  check('no token: GET → 401', r.status === 401, r);
  r = await call('GET', path, 'noRead');
  check('a token without documents:read: GET → 403', r.status === 403, r);
  check(
    'none of the refusals changed the rows',
    JSON.stringify(
      (
        await ai`SELECT id, body FROM report_sections WHERE document_id = ${rep.id}::uuid ORDER BY sort_order`
      ).map((x) => x.id),
    ) === JSON.stringify(dbNow.map((x) => x.id)),
  );

  const booked = await http(
    'POST',
    '/bookings',
    owner.token,
    {
      providerId: doctor.credentialId,
      sessionType: 'consultation',
      startTime: new Date(Date.now() + 86_400_000).toISOString(),
      endTime: new Date(Date.now() + 90_000_000).toISOString(),
      timezone: 'Asia/Kolkata',
    },
    BOOKING,
    { 'X-Active-Profile-Id': dad },
  );
  bookingId = booked.body?.data?.id ?? '';
  check(
    'fixture: the family books the provider for the father',
    booked.status === 201,
    booked.body,
  );
  const [bk] =
    await bookingDb`SELECT profile_id, provider_id FROM bookings WHERE id = ${bookingId}::uuid`;
  check(
    'the booking row names the father and the provider',
    bk?.profile_id === dad && bk?.provider_id === doctor.credentialId,
    bk,
  );

  r = await call('GET', path, 'provider');
  check(
    'the booked provider reads the sections → 200',
    r.status === 200 && r.body?.data?.length === rows.length,
    r,
  );
  r = await gen(rep.id, 'provider');
  check('…and may generate them → 200', r.status === 200 && r.body?.data?.length >= 4, r);
  r = await call('GET', path, 'unbooked');
  check('an unbooked provider is still refused', r.status === 404, r);

  // ── Rate limit ───────────────────────────────────────────────────────────────
  section('Limiter — generate is 10 per minute per account');
  await clearRateLimit('report_sections.generate', owner.credentialId);
  let okCount = 0;
  for (let i = 0; i < 10; i++) if ((await gen(rep.id, 'owner')).status === 200) okCount++;
  check('ten generates are answered normally', okCount === 10, okCount);
  const idsBefore429 = (
    await ai`SELECT id FROM report_sections WHERE document_id = ${rep.id}::uuid ORDER BY sort_order`
  )
    .map((x) => x.id)
    .join();
  r = await gen(rep.id, 'owner');
  check('the eleventh within the minute → 429', r.status === 429, r);
  check(
    'and it did not rewrite the sections',
    (
      await ai`SELECT id FROM report_sections WHERE document_id = ${rep.id}::uuid ORDER BY sort_order`
    )
      .map((x) => x.id)
      .join() === idsBefore429,
  );
  await clearRateLimit('report_sections.generate', owner.credentialId);

  // ── PHI audit ────────────────────────────────────────────────────────────────
  section('Audit — every read and generate leaves a row');
  const audit = await waitFor(
    () =>
      ai`SELECT action, actor_id, success, status_code, profile_id FROM phi_access_log WHERE resource_id = ${rep.id} AND action LIKE 'report_sections.%'`,
    (a) =>
      a.some(
        (x) =>
          x.action === 'report_sections.list' &&
          x.actor_id === other.credentialId &&
          x.status_code === 404,
      ) && a.some((x) => x.status_code === 429),
  );
  const has = (action: string, actor: string, status: number) =>
    audit.some((a) => a.action === action && a.actor_id === actor && a.status_code === status);
  check('owner read audited', has('report_sections.list', owner.credentialId, 200), audit.length);
  check('owner generate audited', has('report_sections.generate', owner.credentialId, 200));
  check('provider read audited', has('report_sections.list', doctor.credentialId, 200));
  check('provider generate audited', has('report_sections.generate', doctor.credentialId, 200));
  check('a refused stranger is audited too', has('report_sections.list', other.credentialId, 404));
  check(
    'a refused unbooked provider is audited too',
    has('report_sections.list', doctor2.credentialId, 404),
  );
  check(
    'the stranger’s refused generate is audited',
    has('report_sections.generate', other.credentialId, 404),
  );
  check(
    'the 429 is audited as a refusal',
    audit.some((a) => a.status_code === 429 && a.success === false),
  );
  check(
    'audit rows name the father’s profile',
    audit.filter((a) => a.status_code === 200).every((a) => a.profile_id === dad),
  );

  // ── Inactive profile ─────────────────────────────────────────────────────────
  section('A deactivated profile’s report has no sections route');
  const del = await deactivateProfile(owner.token, dad);
  check('the profile is deactivated through DELETE /profiles/:id', del.status === 200, del);
  r = await call('GET', path, 'owner');
  check('GET sections → 404', r.status === 404, r);
  r = await gen(rep.id, 'owner');
  check('POST generate → 404', r.status === 404, r);
  r = await call('GET', path, 'provider');
  check('and for the booked provider too → 404', r.status === 404, r);
  check(
    'the stored sections were left alone',
    (
      await ai`SELECT count(*)::int AS n FROM report_sections WHERE document_id = ${rep.id}::uuid`
    )[0]?.n === rows.length,
  );
} finally {
  // ── Teardown: this run's own rows ──
  if (reportIds.length > 0) {
    const ids = reportIds.filter(Boolean);
    await ai`DELETE FROM report_sections WHERE document_id IN ${ai(ids)}`;
    await ai`DELETE FROM biomarker_readings WHERE document_id IN ${ai(ids)}`;
    await ai`DELETE FROM report_pages WHERE document_id IN ${ai(ids)}`;
    await ai`DELETE FROM documents WHERE id IN ${ai(ids)}`;
  }
  if (bookingId) await bookingDb`DELETE FROM bookings WHERE id = ${bookingId}::uuid`;
}
await finish();
