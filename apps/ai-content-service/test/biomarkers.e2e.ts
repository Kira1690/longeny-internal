/**
 * Lab values and benchmarks, end to end (Week 9) — on the testing improvement principle
 * (prep/testing/README.md): zero mock, zero stub, zero seeding.
 *
 * Real services, real PostgreSQL, S3 on LocalStack. OCR is the `fake` provider. The sample report
 * has a clean text layer, so the parser reads it and the model is never called: the model path is
 * exercised separately (test/live, and real-pipeline.e2e.ts against the real model).
 *
 * Accounts, providers, the profile and the booking come from the real routes; the report goes
 * declare → PUT to the presigned URL → complete → reader worker; the care stage moves through the
 * service-to-service transition route. The marker dictionary and reference tiers are reference
 * data the product loads itself (seed-reference), and are only read here.
 *
 * Needs auth, user-provider, booking, ai-content, the gateway, LocalStack.
 *
 *   set -a; source .env; set +a
 *   GATEWAY_URL=http://localhost:3010 bun run apps/ai-content-service/test/biomarkers.e2e.ts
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
  hmac,
  http,
  loginSuperAdmin,
  makeProvider,
  register,
  requireServices,
  section,
  selfProfileId,
  waitFor,
  withPermissions,
} = await import('../../../testing/real-api.js');
const { declareReport, putBytes, setStage, waitReport } = await import('./support/real-reports.js');

const GATEWAY = `${process.env.GATEWAY_URL ?? 'http://localhost:3000'}/api/v1`;
const S3 = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566';
const BUCKET = process.env.S3_DOCUMENTS_BUCKET ?? 'longeny-documents';

await requireServices([
  ['user-provider', UP],
  ['ai-content', AI],
  ['booking', BOOKING],
]);
try {
  if (!(await fetch(`${GATEWAY.replace('/api/v1', '')}/health/live`)).ok)
    throw new Error('gateway');
  if (!(await fetch(`${S3}/_localstack/health`)).ok) throw new Error('S3');
} catch (err) {
  console.error(`gateway or S3 not reachable: ${err}`);
  process.exit(1);
}
await fetch(`${S3}/${BUCKET}`, { method: 'PUT' }); // infrastructure: the bucket exists

const ai = db('AI_CONTENT_DATABASE_URL');
const core = db('CORE_DATABASE_URL');
const bookingDb = db('BOOKING_DATABASE_URL');

// ── actors, all through the product ─────────────────────────────────────────────

const sup = await loginSuperAdmin();
const owner = await register('owner', 'w9bio');
const other = await register('other', 'w9bio');
const readOnlyAcc = await register('readonly', 'w9bio');
const noDocsAcc = await register('nodocs', 'w9bio');
const doctor: Provider = await makeProvider('doc', 'w9bio', { superToken: sup });
const doctor2: Provider = await makeProvider('doc2', 'w9bio', { superToken: sup });
const readOnlyToken = await withPermissions(
  sup,
  readOnlyAcc,
  ['profiles:read', 'documents:read'],
  'w9bio-ro',
);
const noDocsToken = await withPermissions(sup, noDocsAcc, ['profiles:read'], 'w9bio-nodocs');
const T: Record<string, string | null> = {
  owner: owner.token,
  other: other.token,
  readOnly: readOnlyToken,
  noDocs: noDocsToken,
  provider: doctor.token,
  unbooked: doctor2.token,
  none: null,
};
type Who = keyof typeof T;

let via = AI;
const call = (method: string, path: string, who: Who = 'owner', body?: unknown) =>
  http(method, path, T[who], body, via);
let r: Json;

// ── Fixture report: a clean text layer ──────────────────────────────────────────

const LAB_LINES = [
  'City Diagnostics Laboratory',
  'Patient: Test Father    Sample date: 01/09/2026',
  'Test Name                          Result   Unit     Reference Range',
  'HbA1c (Glycosylated Haemoglobin)   6.2      %        4.0 - 5.6',
  'Fasting Blood Sugar                104      mg/dL    70 - 100',
  'Insulin - Fasting                  14.2     uU/mL    2.6 - 24.9',
  'Fructosamine                       250      umol/L   205 - 285',
];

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
const otherSelf = await selfProfileId(other.token);
await setStage(dad, 'intake', 'reverse');
const stageOf = async () =>
  (await core`SELECT current_state FROM rro_state WHERE profile_id = ${dad}::uuid`)[0]
    ?.current_state;
check('the father’s stage is reverse', (await stageOf()) === 'reverse');
const RUNL = owner.credentialId.slice(0, 6);

const iso = (v: unknown) =>
  v === null || v === undefined ? null : new Date(v as string).getTime();
const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
/** A reading as the API says it against the biomarker_readings row. */
function sameReading(label: string, item: Json, d: Json) {
  check(
    `${label}: every stored field equals the database row`,
    !!d &&
      item.id === d.id &&
      item.profile_id === d.profile_id &&
      item.report_id === d.document_id &&
      item.page_number === d.page_number &&
      item.source_snippet === d.source_snippet &&
      item.printed_name === d.printed_name &&
      item.marker_code === d.marker_code &&
      item.raw_value === d.raw_value &&
      item.comparator === d.comparator &&
      item.value === Number(d.value) &&
      item.unit === d.unit &&
      item.normalised_value === n(d.normalised_value) &&
      item.normalised_unit === d.normalised_unit &&
      item.lab_range?.low === n(d.lab_range_low) &&
      item.lab_range?.high === n(d.lab_range_high) &&
      item.lab_range?.text === d.lab_range_text &&
      iso(item.measured_at) === iso(d.measured_at) &&
      item.status === d.status &&
      item.entry_method === d.entry_method &&
      item.extraction_method === d.extraction_method &&
      item.confidence === n(d.confidence) &&
      item.uncertain === d.uncertain &&
      item.rro_state_at_reading === d.rro_state_at_reading &&
      iso(item.reviewed_at) === iso(d.reviewed_at) &&
      item.supersedes_id === d.supersedes_id &&
      iso(item.created_at) === iso(d.created_at) &&
      item.provisional === (d.status !== 'confirmed'),
    { item, d },
  );
}
const readingRow = async (id: string) =>
  (await ai`SELECT * FROM biomarker_readings WHERE id = ${id}::uuid`)[0];

const reportIds: string[] = [];
let bookingId = '';
const decl = (bytes: Uint8Array, extra: Record<string, unknown> = {}) =>
  declareReport(AI, owner.token, dad, bytes, 'application/pdf', {
    title: `Biomarker report ${RUNL}`,
    fileName: 'panel.pdf',
    reportedAt: '2026-09-01',
    ...extra,
  });

try {
  // ── 1. Setup: a read report ──────────────────────────────────────────────────

  section('1. A report with a text layer is uploaded and read');
  const bytes = await pdf(LAB_LINES);
  const rep = await decl(bytes);
  reportIds.push(rep.id);
  check('declared (201)', rep.status === 201, rep.body);
  check('the bytes were accepted by storage', (await putBytes(rep, bytes)) === 200);
  r = await call('POST', `/reports/${rep.id}/complete`);
  check('confirmed (200)', r.status === 200, r);
  const read = await waitReport(AI, owner.token, rep.id);
  check('the report is read', read?.processing_status === 'read', read);

  const early = await decl(bytes);
  reportIds.push(early.id);

  // ── 2. Refusals before extraction ────────────────────────────────────────────

  section('2. Extraction — who is refused, and before what');
  const refused = async (label: string, who: Who, id: string, expect: number) => {
    const res = await call('POST', `/reports/${id}/extract`, who);
    check(`${label} → ${expect}`, res.status === expect, res);
  };
  await refused('no token', 'none', rep.id, 401);
  await refused('a token without documents:write', 'readOnly', rep.id, 403);
  await refused('a token without any documents permission', 'noDocs', rep.id, 403);
  await refused('another account', 'other', rep.id, 404);
  await refused(
    'a provider, even a booked one would be refused: not yet booked',
    'provider',
    rep.id,
    404,
  );
  await refused('a report that is not read yet', 'owner', early.id, 409);
  await refused('a report id that does not exist', 'owner', crypto.randomUUID(), 404);
  r = await call('POST', '/reports/not-a-uuid/extract');
  check('a malformed id → 400', r.status === 400, r);
  await expectRevoked(owner, 'POST', `/reports/${rep.id}/extract`, undefined, AI);
  const [{ n: none }] =
    await ai`SELECT count(*)::int AS n FROM biomarker_readings WHERE profile_id = ${dad}::uuid`;
  check('none of those saved a reading', none === 0, none);

  // ── 3. Extraction ────────────────────────────────────────────────────────────

  section('3. The owner extracts — through the gateway');
  via = GATEWAY;
  r = await call('POST', `/reports/${rep.id}/extract`);
  const sum = r.body?.data;
  check('202 with a summary', r.status === 202 && sum?.readingsProposed >= 4, r);
  check(
    'the parser read it; the model was not needed',
    sum?.byMethod?.parser >= 4 && sum?.byMethod?.model === 0,
    sum,
  );
  check('no page fell back to the model', sum?.pagesFallback === 0, sum);
  const rowsAfter = await ai`SELECT * FROM biomarker_readings WHERE profile_id = ${dad}::uuid`;
  check('the summary count equals the rows saved', rowsAfter.length === sum?.readingsProposed, {
    rows: rowsAfter.length,
    sum,
  });
  check(
    'every saved row is proposed, extracted by the parser, owned by this report and this account',
    rowsAfter.every(
      (x) =>
        x.status === 'proposed' &&
        x.extraction_method === 'parser' &&
        x.entry_method === 'extracted' &&
        x.document_id === rep.id &&
        x.created_by_auth_id === owner.credentialId &&
        x.reviewed_at === null &&
        x.model_id === null,
    ),
    rowsAfter[0],
  );
  check(
    'no model was called: no model usage row exists for the report',
    (await ai`SELECT 1 FROM ai_usage WHERE document_id = ${rep.id}::uuid AND kind = 'model'`)
      .length === 0,
  );

  via = AI;
  r = await call('GET', `/reports/${rep.id}/readings`);
  const readings: Json[] = r.body?.data ?? [];
  check('readings are listed for the report', r.status === 200 && readings.length >= 4, r);
  check(
    'the list holds exactly the saved rows',
    readings.length === rowsAfter.length &&
      readings.every((x) => rowsAfter.some((d) => d.id === x.id)),
  );
  for (const x of readings) sameReading(`reading ${x.printed_name}`, x, await readingRow(x.id));
  const hba1c = readings.find((x) => x.marker_code === 'hba1c');
  check(
    'HbA1c found with the printed value and unit',
    hba1c?.value === 6.2 && hba1c?.unit === '%',
    hba1c,
  );
  check(
    'it is proposed and provisional',
    hba1c?.status === 'proposed' && hba1c?.provisional === true,
    hba1c,
  );
  check(
    'it carries its page and the exact line',
    hba1c?.page_number === 1 && /6\.2/.test(hba1c?.source_snippet ?? ''),
    hba1c,
  );
  check(
    'the lab’s printed range is kept apart from the value',
    hba1c?.lab_range?.low === 4 && hba1c?.lab_range?.high === 5.6,
    hba1c?.lab_range,
  );
  check('the method is recorded', hba1c?.extraction_method === 'parser', hba1c);
  check('the care stage at reading is recorded', hba1c?.rro_state_at_reading === 'reverse', hba1c);
  check(
    'above the lab’s range → tier high, decided by the lab',
    hba1c?.benchmark?.tier === 'high' && hba1c?.benchmark?.source === 'lab_printed',
    hba1c?.benchmark,
  );
  check(
    'the Optimal band and the gap are given',
    hba1c?.benchmark?.optimal_band?.min === 5.2 &&
      hba1c?.benchmark?.distance_to_optimal?.direction === 'above',
    hba1c?.benchmark,
  );
  const fbs = readings.find(
    (x) =>
      x.marker_code?.includes('fasting_blood_sugar') || x.printed_name === 'Fasting Blood Sugar',
  );
  check('fasting sugar found', fbs?.value === 104, fbs);
  check(
    'values are exactly as printed, never converted',
    readings.every((x) => String(x.value) === String(Number(x.raw_value))),
    readings.map((x) => [x.raw_value, x.value]),
  );

  section('3b. Running it again changes nothing');
  const snapshot =
    await ai`SELECT id, status, value, created_at FROM biomarker_readings WHERE profile_id = ${dad}::uuid ORDER BY id`;
  r = await call('POST', `/reports/${rep.id}/extract`);
  const snapshotAfter =
    await ai`SELECT id, status, value, created_at FROM biomarker_readings WHERE profile_id = ${dad}::uuid ORDER BY id`;
  check(
    'a second extraction saves nothing new and changes no row',
    r.status === 202 && JSON.stringify(snapshot) === JSON.stringify(snapshotAfter),
    { body: r.body },
  );

  // ── 4. Cross-tenant ──────────────────────────────────────────────────────────

  section('4. Every read, against every kind of stranger');
  const readingId: string = hba1c?.id;
  const paths = [
    `/reports/${rep.id}/readings`,
    `/profiles/${dad}/benchmarks`,
    `/profiles/${dad}/readings`,
    `/profiles/${dad}/readings?marker=hba1c`,
  ];
  for (const p of paths) {
    const label = p.replace(dad, ':p').replace(rep.id, ':r');
    r = await call('GET', p, 'other');
    check(`another account: GET ${label} → 404`, r.status === 404, r);
    r = await call('GET', p, 'unbooked');
    check('an unbooked provider: same → 404', r.status === 404, r);
    r = await call('GET', p, 'none');
    check('no token: same → 401', r.status === 401, r);
    r = await call('GET', p, 'noDocs');
    check('a token without documents:read: same → 403', r.status === 403, r);
    await expectRevoked(owner, 'GET', p, undefined, AI);
  }
  const otherBody = JSON.stringify((await call('GET', paths[1] as string, 'other')).body);
  const noneBody = JSON.stringify(
    (await call('GET', `/profiles/${crypto.randomUUID()}/benchmarks`, 'other')).body,
  );
  check(
    'a real profile and an invented one answer identically',
    otherBody.replace(/"timestamp":"[^"]+"/, '') === noneBody.replace(/"timestamp":"[^"]+"/, ''),
    [otherBody, noneBody],
  );
  check(
    'the stranger’s own profile has none of the father’s values',
    !JSON.stringify(
      (await call('GET', `/profiles/${otherSelf}/benchmarks`, 'other')).body,
    ).includes('hba1c'),
  );
  r = await call('GET', '/profiles/not-a-uuid/benchmarks');
  check('a malformed profile id → 400', r.status === 400, r);
  r = await call('GET', '/reports/not-a-uuid/readings');
  check('a malformed report id → 400', r.status === 400, r);
  r = await call('GET', `/profiles/${otherSelf}/benchmarks`, 'owner');
  check('the owner asking for someone else’s profile → 404', r.status === 404, r);

  const decisions: [string, string][] = [
    ['PATCH', `/readings/${readingId}`],
    ['POST', `/readings/${readingId}/confirm`],
    ['POST', `/readings/${readingId}/reject`],
  ];
  const beforeDecisions = JSON.stringify(
    await ai`SELECT id, status, value, reviewed_at FROM biomarker_readings WHERE profile_id = ${dad}::uuid ORDER BY id`,
  );
  for (const [method, path] of decisions) {
    const what = path.split('/').pop() === readingId ? 'reading' : path.split('/').pop();
    for (const who of ['other', 'unbooked'] as const) {
      r = await call(method, path, who, method === 'PATCH' ? { value: 5 } : undefined);
      check(`${who}: ${method} ${what} → 404`, r.status === 404, r);
    }
    r = await call(method, path, 'none', method === 'PATCH' ? { value: 5 } : undefined);
    check(`no token: ${method} ${what} → 401`, r.status === 401, r);
    r = await call(method, path, 'readOnly', method === 'PATCH' ? { value: 5 } : undefined);
    check(`documents:read only: ${method} ${what} → 403`, r.status === 403, r);
    await expectRevoked(owner, method, path, method === 'PATCH' ? { value: 5 } : undefined, AI);
    r = await call(
      method,
      path.replace(readingId, 'not-a-uuid'),
      'owner',
      method === 'PATCH' ? { value: 5 } : undefined,
    );
    check(`${method} ${what}: a malformed id → 400`, r.status === 400, r);
    r = await call(
      method,
      path.replace(readingId, crypto.randomUUID()),
      'owner',
      method === 'PATCH' ? { value: 5 } : undefined,
    );
    check(`${method} ${what}: an unknown id → 404`, r.status === 404, r);
  }
  check(
    'and not one reading changed',
    beforeDecisions ===
      JSON.stringify(
        await ai`SELECT id, status, value, reviewed_at FROM biomarker_readings WHERE profile_id = ${dad}::uuid ORDER BY id`,
      ),
  );

  // ── 5. The table API ─────────────────────────────────────────────────────────

  section('5. The table API — latest value per marker, by panel');
  r = await call('GET', `/profiles/${dad}/benchmarks`);
  const panels: Json[] = r.body?.data?.panels ?? [];
  const diabetes = panels.find((p) => p.panel === 'Diabetes');
  check('200 and grouped by panel', r.status === 200 && Boolean(diabetes), r.body?.data);
  check(
    'the diabetes markers are under Diabetes',
    (diabetes?.markers?.length ?? 0) >= 4,
    diabetes?.markers?.map((m: Json) => m.marker_code),
  );
  const tableIds = panels.flatMap((p) => p.markers.map((m: Json) => m.id));
  check(
    'every marker on the table is one of the saved readings',
    tableIds.length > 0 && tableIds.every((id: string) => rowsAfter.some((d) => d.id === id)),
  );
  const hbOnTable = panels.flatMap((p) => p.markers).find((m: Json) => m.marker_code === 'hba1c');
  sameReading('table row HbA1c', hbOnTable, await readingRow(hbOnTable?.id));
  r = await call('GET', `/profiles/${dad}/benchmarks?panel=Diabetes`);
  check(
    'panel filter narrows',
    r.status === 200 && r.body?.data?.panels?.length === 1,
    r.body?.data?.panels?.map((p: Json) => p.panel),
  );
  r = await call('GET', `/profiles/${dad}/benchmarks?sex=other`);
  check('an invalid sex → 400', r.status === 400, r);
  r = await call('GET', `/profiles/${dad}/benchmarks?bogus=1`);
  check('an unknown query key is ignored, not an error', r.status === 200, r.status);
  r = await call('GET', `/profiles/${dad}/readings?marker=hba1c`);
  check(
    'history by marker',
    r.status === 200 && r.body?.data?.every((x: Json) => x.marker_code === 'hba1c'),
    r,
  );
  check(
    'history rows equal the database',
    r.body?.data?.length === 1 && r.body.data[0].id === hba1c?.id,
  );
  r = await call('GET', `/profiles/${dad}/readings?marker=NOT-A-CODE`);
  check('a malformed marker → 400', r.status === 400, r);
  r = await call('GET', `/profiles/${dad}/readings?limit=0`);
  check('limit=0 → 400', r.status === 400, r);
  r = await call('GET', `/profiles/${dad}/readings?limit=1`);
  check(
    'limit=1 returns one reading',
    r.status === 200 && r.body?.data?.length === 1,
    r.body?.data?.length,
  );

  // ── 6. Reference data ────────────────────────────────────────────────────────

  section('6. The client’s reference tiers (reference data the product loads itself — read only)');
  r = await call('GET', '/biomarkers/panels');
  check(
    'panels listed',
    r.status === 200 && r.body?.data?.some((p: Json) => p.panel === 'Diabetes'),
    r,
  );
  r = await call('GET', '/biomarkers/reference?panel=Diabetes');
  const hbRef = r.body?.data?.find((x: Json) => x.marker_code === 'hba1c');
  check(
    'HbA1c has five tiers, lowest value first',
    hbRef?.tiers?.length === 5 && hbRef?.review_status === 'ok',
    hbRef,
  );
  const [hbRefRow] =
    await ai`SELECT tiers, review_status FROM biomarker_reference WHERE marker_code = 'hba1c' AND retired_at IS NULL LIMIT 1`;
  check(
    'and equal the reference table',
    JSON.stringify(hbRefRow?.tiers) === JSON.stringify(hbRef?.tiers) &&
      hbRefRow?.review_status === hbRef?.review_status,
  );
  r = await call('GET', '/biomarkers/reference');
  const flagged = r.body?.data?.filter((x: Json) => x.review_status === 'needs_review') ?? [];
  const flaggedDb = (
    await ai`SELECT count(*)::int AS n FROM biomarker_reference WHERE review_status = 'needs_review' AND retired_at IS NULL`
  )[0]?.n;
  check(
    'ambiguous rows are flagged with a reason, not fixed',
    flagged.length > 0 && flagged.every((x: Json) => x.review_note),
    flagged.length,
  );
  check('the flagged count equals the table', flagged.length === flaggedDb, {
    api: flagged.length,
    db: flaggedDb,
  });
  r = await call('GET', '/biomarkers/panels', 'none');
  check('reference data needs a token', r.status === 401, r);
  r = await call('GET', '/biomarkers/reference', 'none');
  check('the reference list needs a token too', r.status === 401, r);
  await expectRevoked(owner, 'GET', '/biomarkers/panels', undefined, AI);
  await expectRevoked(owner, 'GET', '/biomarkers/reference', undefined, AI);

  // ── 7. Clinical decisions ────────────────────────────────────────────────────

  section('7. Confirm, reject, correct — a booked provider only');
  r = await call('POST', `/readings/${readingId}/confirm`, 'owner');
  check('the owning account cannot confirm its own reading → 403', r.status === 403, r);
  r = await call('PATCH', `/readings/${readingId}`, 'owner', { value: 5 });
  check('…nor correct it → 403', r.status === 403, r);
  r = await call('POST', `/readings/${readingId}/reject`, 'owner');
  check('…nor reject it → 403', r.status === 403, r);
  check(
    'the reading is untouched',
    (await readingRow(readingId))?.status === 'proposed' &&
      Number((await readingRow(readingId))?.value) === 6.2,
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

  r = await call('GET', `/profiles/${dad}/benchmarks`, 'provider');
  check('booked provider can read the benchmarks', r.status === 200, r);
  r = await call('GET', `/profiles/${otherSelf}/benchmarks`, 'provider');
  check('…but only for the booked profile', r.status === 404, r);
  r = await call('POST', `/reports/${rep.id}/extract`, 'provider');
  check('a booked provider still cannot start extraction → 404', r.status === 404, r);

  r = await call('PATCH', `/readings/${readingId}`, 'provider', {});
  check('a correction with nothing to change → 400', r.status === 400, r);
  r = await call('PATCH', `/readings/${readingId}`, 'provider', { value: 5.4, profileId: dad });
  check('an unknown field → 400', r.status === 400, r);
  r = await call('PATCH', `/readings/${readingId}`, 'provider', { markerCode: 'not_a_marker' });
  check('an unknown marker → 409', r.status === 409, r);
  r = await call('PATCH', `/readings/${readingId}`, 'provider', '{"not json');
  check('a body that is not JSON → 400', r.status === 400, r);
  const readingsBefore =
    await ai`SELECT id FROM biomarker_readings WHERE profile_id = ${dad}::uuid`;
  check('those refusals created no reading', readingsBefore.length === rowsAfter.length);

  const othersBefore = JSON.stringify(
    await ai`SELECT id, status, value, reviewed_at FROM biomarker_readings WHERE profile_id = ${dad}::uuid AND id <> ${readingId}::uuid ORDER BY id`,
  );
  r = await call('PATCH', `/readings/${readingId}`, 'provider', {
    value: 5.3,
    note: 'Misread decimal',
  });
  const fixed = r.body?.data;
  check(
    'a correction returns a new, confirmed reading',
    r.status === 200 &&
      fixed?.status === 'confirmed' &&
      fixed?.value === 5.3 &&
      fixed?.id !== readingId,
    r,
  );
  check('…that replaces the original', fixed?.supersedes_id === readingId, fixed);
  check(
    '…and now sits in the Optimal band',
    fixed?.benchmark?.tier === 'optimal',
    fixed?.benchmark,
  );
  const fixedRow = await readingRow(fixed?.id);
  sameReading('corrected reading', fixed, fixedRow);
  check(
    'the corrected row is confirmed by the provider, reviewed now, same report, profile and marker',
    fixedRow?.reviewed_by_auth_id === doctor.credentialId &&
      fixedRow?.reviewed_at !== null &&
      fixedRow?.document_id === rep.id &&
      fixedRow?.profile_id === dad &&
      fixedRow?.marker_code === 'hba1c',
    fixedRow,
  );
  const [old] =
    await ai`SELECT value, status, reviewed_at, reviewed_by_auth_id FROM biomarker_readings WHERE id = ${readingId}::uuid`;
  check(
    'the original is kept, unedited',
    Number(old?.value) === 6.2 &&
      old?.status === 'proposed' &&
      old?.reviewed_at === null &&
      old?.reviewed_by_auth_id === null,
    old,
  );
  check(
    'no other reading changed',
    othersBefore ===
      JSON.stringify(
        await ai`SELECT id, status, value, reviewed_at FROM biomarker_readings WHERE profile_id = ${dad}::uuid AND id <> ${readingId}::uuid AND id <> ${fixed?.id}::uuid ORDER BY id`,
      ),
  );
  r = await call('GET', `/profiles/${dad}/readings?marker=hba1c`);
  check(
    'history shows only the latest version',
    r.body?.data?.length === 1 && r.body?.data?.[0]?.id === fixed?.id,
    r.body?.data?.map((x: Json) => x.id),
  );
  r = await call('POST', `/readings/${readingId}/confirm`, 'provider');
  check('the superseded reading can no longer be decided → 404', r.status === 404, r);

  const fbsId: string = readings.find((x) => x.printed_name === 'Fasting Blood Sugar')?.id;
  const otherBeforeConfirm = JSON.stringify(
    await ai`SELECT id, status FROM biomarker_readings WHERE profile_id = ${dad}::uuid AND id <> ${fbsId}::uuid ORDER BY id`,
  );
  r = await call('POST', `/readings/${fbsId}/confirm`, 'provider');
  check(
    'confirm a proposed reading → 200 confirmed',
    r.status === 200 && r.body?.data?.status === 'confirmed' && r.body?.data?.provisional === false,
    r,
  );
  const fbsRow = await readingRow(fbsId);
  sameReading('confirmed reading', r.body?.data, fbsRow);
  check(
    'the row records who confirmed and when',
    fbsRow?.reviewed_by_auth_id === doctor.credentialId &&
      fbsRow?.reviewed_at !== null &&
      fbsRow?.status === 'confirmed',
    fbsRow,
  );
  check(
    'only that row changed',
    otherBeforeConfirm ===
      JSON.stringify(
        await ai`SELECT id, status FROM biomarker_readings WHERE profile_id = ${dad}::uuid AND id <> ${fbsId}::uuid ORDER BY id`,
      ),
  );
  r = await call('POST', `/readings/${fbsId}/confirm`, 'provider');
  check('confirm again → 409', r.status === 409, r);
  r = await call('POST', `/readings/${fbsId}/reject`, 'provider');
  check('reject a confirmed reading → 409', r.status === 409, r);
  check('and the row is still confirmed', (await readingRow(fbsId))?.status === 'confirmed');

  const insId: string = readings.find((x) => x.printed_name === 'Insulin - Fasting')?.id;
  r = await call('POST', `/readings/${insId}/reject`, 'provider');
  check(
    'reject a proposed reading → 200',
    r.status === 200 && r.body?.data?.status === 'rejected',
    r,
  );
  const insRow = await readingRow(insId);
  check(
    'the row is rejected, reviewed by the provider',
    insRow?.status === 'rejected' &&
      insRow?.reviewed_by_auth_id === doctor.credentialId &&
      insRow?.reviewed_at !== null,
    insRow,
  );
  r = await call('POST', `/readings/${insId}/confirm`, 'provider');
  check('confirming a rejected reading → 409', r.status === 409, r);
  r = await call('GET', `/profiles/${dad}/benchmarks`);
  const all = (r.body?.data?.panels ?? []).flatMap((p: Json) => p.markers);
  check(
    'a rejected reading disappears from benchmarks',
    !all.some((m: Json) => m.id === insId),
    all.map((m: Json) => m.marker_code),
  );
  check(
    'a confirmed reading is no longer provisional on the table',
    all.find((m: Json) => m.id === fbsId)?.provisional === false,
  );

  // ── 8. Database rules ────────────────────────────────────────────────────────

  section(
    '8. Rules the database enforces on its own (constraint probes — direct INSERTs are the point)',
  );
  // Each statement must be REFUSED by a CHECK / UNIQUE / NOT NULL constraint. They are probes of
  // the schema, not seed data; nothing is kept (a probe that is wrongly accepted is deleted below).
  const trial = async (label: string, run: () => Promise<unknown>) => {
    try {
      await run();
      check(label, false, 'was accepted');
    } catch {
      check(label, true);
    }
  };
  const OWNER = owner.credentialId;
  await trial(
    'a reading with no source document is refused',
    () => ai`INSERT INTO biomarker_readings (profile_id, printed_name, raw_value, value, unit, entry_method, created_by_auth_id)
       VALUES (${dad}::uuid, 'x', '1', 1, 'u', 'manual', ${OWNER}::uuid)`,
  );
  await trial(
    'an extracted reading with no page or snippet is refused',
    () => ai`INSERT INTO biomarker_readings (profile_id, document_id, printed_name, raw_value, value, unit, entry_method, created_by_auth_id)
       VALUES (${dad}::uuid, ${rep.id}::uuid, 'x', '1', 1, 'u', 'extracted', ${OWNER}::uuid)`,
  );
  await trial(
    'an unmapped reading cannot be confirmed',
    () => ai`INSERT INTO biomarker_readings (profile_id, document_id, printed_name, raw_value, value, unit, entry_method, status, reviewed_at, created_by_auth_id)
       VALUES (${dad}::uuid, ${rep.id}::uuid, 'x', '1', 1, 'u', 'manual', 'confirmed', now(), ${OWNER}::uuid)`,
  );
  await trial(
    'a model reading with no model or prompt version is refused',
    () => ai`INSERT INTO biomarker_readings (profile_id, document_id, page_number, source_snippet, printed_name, marker_code, raw_value, value, unit, entry_method, extraction_method, created_by_auth_id)
       VALUES (${dad}::uuid, ${rep.id}::uuid, 1, 's', 'x', 'hba1c', '1', 1, 'u', 'extracted', 'model', ${OWNER}::uuid)`,
  );
  await trial(
    'two readings cannot supersede the same one',
    () => ai`INSERT INTO biomarker_readings (profile_id, document_id, printed_name, marker_code, raw_value, value, unit, entry_method, status, reviewed_at, created_by_auth_id, supersedes_id)
       VALUES (${dad}::uuid, ${rep.id}::uuid, 'x', 'hba1c', '1', 1, 'u', 'manual', 'confirmed', now(), ${OWNER}::uuid, ${readingId}::uuid)`,
  );
  await trial(
    'a proposed reading cannot carry a review time',
    () => ai`INSERT INTO biomarker_readings (profile_id, document_id, printed_name, raw_value, value, unit, entry_method, status, reviewed_at, created_by_auth_id)
       VALUES (${dad}::uuid, ${rep.id}::uuid, 'x', '1', 1, 'u', 'manual', 'proposed', now(), ${OWNER}::uuid)`,
  );
  await trial(
    'a comparator other than = < > is refused',
    () => ai`INSERT INTO biomarker_readings (profile_id, document_id, printed_name, raw_value, comparator, value, unit, entry_method, created_by_auth_id)
       VALUES (${dad}::uuid, ${rep.id}::uuid, 'x', '1', '~', 1, 'u', 'manual', ${OWNER}::uuid)`,
  );
  await ai`DELETE FROM biomarker_readings WHERE profile_id = ${dad}::uuid AND printed_name = 'x'`;
  check(
    'no probe row survived',
    (
      await ai`SELECT 1 FROM biomarker_readings WHERE profile_id = ${dad}::uuid AND printed_name = 'x'`
    ).length === 0,
  );

  // ── 9. Audit ─────────────────────────────────────────────────────────────────

  section('9. The audit trail');
  const wanted = [
    'readings.extract',
    'readings.report',
    'readings.benchmarks',
    'readings.history',
    'readings.confirm',
    'readings.correct',
    'readings.reject',
  ];
  const audit = await waitFor(
    () =>
      ai`SELECT action, success, profile_id, actor_id FROM phi_access_log WHERE profile_id = ${dad}::uuid AND action LIKE 'readings.%'`,
    (x) => wanted.every((w) => x.some((a) => a.action === w)),
  );
  const actions = new Set(audit.map((a) => a.action));
  for (const a of wanted) check(`${a} is recorded`, actions.has(a), [...actions]);
  check(
    'refused attempts are recorded too, against the father',
    audit.some((a) => a.success === false),
    audit.length,
  );
  check(
    'the booked provider’s confirm is attributed to the provider',
    audit.some(
      (a) => a.action === 'readings.confirm' && a.success && a.actor_id === doctor.credentialId,
    ),
  );
  check(
    'the owner’s refused confirm is attributed to the owner',
    audit.some(
      (a) => a.action === 'readings.confirm' && !a.success && a.actor_id === owner.credentialId,
    ),
  );
  check(
    'the stranger’s refused reads are attributed to the stranger',
    audit.some((a) => !a.success && a.actor_id === other.credentialId),
  );

  // ── 10. Care stage ───────────────────────────────────────────────────────────

  section('10. A benchmark never moves a person between stages');
  check(
    'the father is still in the stage he started in',
    (await stageOf()) === 'reverse',
    await stageOf(),
  );
  check(
    'and no transition was written beyond the setup',
    (await core`SELECT count(*)::int AS n FROM rro_transition WHERE profile_id = ${dad}::uuid`)[0]
      ?.n === 2,
  );

  // ── 11. Gateway and the signed internal route ────────────────────────────────

  section('11. Through the gateway, and the service-to-service route');
  via = GATEWAY;
  r = await call('GET', `/profiles/${dad}/benchmarks`);
  check('benchmarks reachable', r.status === 200, r);
  r = await call('GET', `/reports/${rep.id}/readings`);
  check('report readings reachable', r.status === 200, r);
  r = await call('GET', '/biomarkers/panels');
  check('reference reachable', r.status === 200, r);
  r = await call('POST', `/readings/${fbsId}/confirm`, 'other');
  check('a stranger through the gateway → 404', r.status === 404, r);
  r = await call('GET', `/profiles/${dad}/benchmarks`, 'none');
  check('no token through the gateway → 401', r.status === 401, r);
  const internal = await http(
    'POST',
    `/internal/reports/${rep.id}/extract`,
    owner.token,
    {},
    GATEWAY,
  );
  check(
    'the signed internal route is not reachable through the gateway',
    internal.status === 404,
    internal.status,
  );
  via = AI;
  const direct = await http(
    'POST',
    `/internal/reports/${rep.id}/extract`,
    owner.token,
    { profileId: dad, actorAuthId: owner.credentialId },
    AI,
  );
  check(
    'the internal route refuses a user’s login token (unsigned)',
    direct.status === 401 || direct.status === 403,
    direct.status,
  );
  const signed = await hmac(
    'POST',
    `/internal/reports/${rep.id}/extract`,
    { profileId: dad, actorAuthId: owner.credentialId },
    { service: 'user-provider-service' },
    AI,
  );
  check(
    'a signed service call → 202 and finds the readings already saved',
    signed.status === 202,
    signed,
  );
  const afterSigned = (
    await ai`SELECT count(*)::int AS n FROM biomarker_readings WHERE profile_id = ${dad}::uuid AND document_id = ${rep.id}::uuid AND supersedes_id IS NULL`
  )[0]?.n;
  check(
    'the confirmed and the corrected readings were not duplicated (3 already stored)',
    signed.body?.data?.alreadyStored === 3,
    signed.body?.data,
  );
  check(
    'only the reading the clinician REJECTED came back, once, as a new proposal (by design)',
    signed.body?.data?.readingsProposed === 1 && afterSigned === rowsAfter.length + 1,
    { afterSigned, was: rowsAfter.length },
  );
  // By design (extraction.service.ts: "readings already stored (not rejected)"): a rejected value may be proposed again.
  // Worth a product decision: a clinician-rejected misread comes back as a new proposal on re-extraction.
  const badSig = await hmac(
    'POST',
    `/internal/reports/${rep.id}/extract`,
    { profileId: dad, actorAuthId: owner.credentialId },
    { signature: 'deadbeef' },
    AI,
  );
  check('a bad signature → 401', badSig.status === 401, badSig);
  const wrongProfile = await hmac(
    'POST',
    `/internal/reports/${rep.id}/extract`,
    { profileId: otherSelf, actorAuthId: owner.credentialId },
    {},
    AI,
  );
  check(
    'a signed call naming a profile the report does not belong to → 404',
    wrongProfile.status === 404,
    wrongProfile,
  );
  const badBody = await hmac(
    'POST',
    `/internal/reports/${rep.id}/extract`,
    { profileId: 'x' },
    {},
    AI,
  );
  check(
    'a signed call with a malformed body → 4xx',
    badBody.status >= 400 && badBody.status < 500,
    badBody,
  );

  // ── 12. Limiter ──────────────────────────────────────────────────────────────

  section('12. Extract is 10 per minute per account');
  await clearRateLimit('readings.extract', owner.credentialId);
  let okCount = 0;
  for (let i = 0; i < 10; i++)
    if ((await call('POST', `/reports/${rep.id}/extract`)).status === 202) okCount++;
  check('ten extractions are answered normally (idempotent)', okCount === 10, okCount);
  r = await call('POST', `/reports/${rep.id}/extract`);
  check('the eleventh within the minute → 429', r.status === 429, r);
  await clearRateLimit('readings.extract', owner.credentialId);

  // ── 13. A removed report ─────────────────────────────────────────────────────

  section('13. A removed report');
  r = await call('DELETE', `/reports/${rep.id}`);
  check('the owner removes the report', r.status === 204, r);
  r = await call('POST', `/reports/${rep.id}/extract`);
  check('extraction on a removed report → 404', r.status === 404, r);
  r = await call('GET', `/reports/${rep.id}/readings`);
  check('its readings are gone too → 404', r.status === 404, r);
  check(
    'but the rows are kept for the record',
    (
      await ai`SELECT count(*)::int AS n FROM biomarker_readings WHERE document_id = ${rep.id}::uuid`
    )[0]?.n >= rowsAfter.length,
  );
  r = await call('GET', `/profiles/${dad}/benchmarks`);
  check(
    'and the removed report’s values no longer reach the table',
    r.status === 200 && !JSON.stringify(r.body?.data).includes(fbsId),
    r.body?.data,
  );

  // ── 14. Inactive profile ─────────────────────────────────────────────────────

  section('14. A deactivated profile');
  const del = await deactivateProfile(owner.token, dad);
  check('the profile is deactivated through DELETE /profiles/:id', del.status === 200, del);
  for (const [method, path, who] of [
    ['GET', `/profiles/${dad}/benchmarks`, 'owner'],
    ['GET', `/profiles/${dad}/readings`, 'owner'],
    ['GET', `/profiles/${dad}/benchmarks`, 'provider'],
    ['POST', `/readings/${fbsId}/confirm`, 'provider'],
    ['PATCH', `/readings/${fbsId}`, 'provider'],
    ['POST', `/readings/${fbsId}/reject`, 'provider'],
  ] as [string, string, Who][]) {
    r = await call(method, path, who, method === 'PATCH' ? { value: 5 } : undefined);
    check(
      `inactive profile: ${who} ${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')} → 404`,
      r.status === 404,
      r,
    );
  }
} finally {
  // ── Teardown: this run's own rows ──
  const ids = reportIds.filter(Boolean);
  if (ids.length > 0) {
    await ai`DELETE FROM biomarker_readings WHERE document_id IN ${ai(ids)}`;
    await ai`DELETE FROM ai_usage WHERE document_id IN ${ai(ids)}`;
    await ai`DELETE FROM report_pages WHERE document_id IN ${ai(ids)}`;
    await ai`DELETE FROM documents WHERE id IN ${ai(ids)}`;
  }
  if (bookingId) await bookingDb`DELETE FROM bookings WHERE id = ${bookingId}::uuid`;
}
await finish();
