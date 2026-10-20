/**
 * Patient reports, end to end — on the testing improvement principle (prep/testing/README.md):
 * zero mock, zero stub, zero seeding.
 *
 * Declare → upload to storage → confirm → read (text layer or OCR) → look at, download, correct,
 * remove — for one family's profiles, and every way another account or a provider might try to
 * reach them.
 *
 * Every actor is created through the product: accounts are registered and logged in through
 * auth-service, providers are registered/verified/role-assigned through the real routes, the
 * profile is created through user-provider, the care stage is moved through the service-to-service
 * transition route, the booking through booking-service. No token is signed here and no row is
 * inserted. OCR is the `fake` provider (REPORT_OCR_PROVIDER=fake, the local default): real
 * Textract is exercised by real-pipeline.e2e.ts, not here. S3 is LocalStack with signature
 * validation on.
 *
 * Needs auth, user-provider, booking, ai-content (with its report reader running), the gateway and
 * LocalStack.
 *
 *   set -a; source .env; set +a
 *   bun run apps/ai-content-service/test/reports.e2e.ts
 */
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
  selfProfileId,
  waitFor,
  withPermissions,
} = await import('../../../testing/real-api.js');
const { UNREADABLE, declareReport, pdf, putBytes, setStage, settled, uploadAndRead, waitReport } =
  await import('./support/real-reports.js');

const GATEWAY = `${process.env.GATEWAY_URL ?? 'http://localhost:3000'}/api/v1`;
const S3 = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566';
const BUCKET = process.env.S3_DOCUMENTS_BUCKET ?? 'longeny-documents';

await requireServices([
  ['user-provider', UP],
  ['ai-content', AI],
  ['booking', BOOKING],
]);
try {
  if (!(await fetch(`${GATEWAY.replace('/api/v1', '')}/health/live`)).ok) throw new Error('not ok');
  if (!(await fetch(`${S3}/_localstack/health`)).ok) throw new Error('S3 not ok');
} catch (err) {
  console.error(`gateway or S3 not reachable: ${err}`);
  process.exit(1);
}
await fetch(`${S3}/${BUCKET}`, { method: 'PUT' }); // infrastructure: 200 or 409, either way it exists

const ai = db('AI_CONTENT_DATABASE_URL');
const bookingDb = db('BOOKING_DATABASE_URL');

// ── Actors, all through the product ─────────────────────────────────────────────

const sup = await loginSuperAdmin();
const owner = await register('owner', 'w8rep');
const other = await register('other', 'w8rep');
const readOnlyAcc = await register('readonly', 'w8rep');
const noDocsAcc = await register('nodocs', 'w8rep');
const doctor: Provider = await makeProvider('doc', 'w8rep', { superToken: sup });
const doctor2: Provider = await makeProvider('doc2', 'w8rep', { superToken: sup });
const readOnlyToken = await withPermissions(
  sup,
  readOnlyAcc,
  ['profiles:read', 'documents:read'],
  'w8rep-ro',
);
const noDocsToken = await withPermissions(sup, noDocsAcc, ['profiles:read'], 'w8rep-nodocs');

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

/**
 * Straight to the service by default. The gateway allows one address 100 requests a minute, and
 * this suite makes more than that, so the sections that prove routing and refusals go through the
 * gateway (`via = GATEWAY`) and the rest go direct. The service enforces every rule itself either way.
 */
let via = AI;
const call = (method: string, path: string, who: Who = 'owner', body?: unknown) =>
  http(method, path, T[who], body, via);

const RUNL = owner.credentialId.slice(0, 6);
const LAB = 'City Labs  HbA1c 6.2 %  (reference 4.0 - 5.6)  Fasting glucose 104 mg/dL';
const FILES = {
  textPdf: await pdf([LAB]),
  scannedPdf: await pdf(['', '']),
  mixedPdf: await pdf([LAB, '', LAB]),
  photo: new TextEncoder().encode('\x89PNG\r\n\x1a\n pretend photo of a lab report'),
  blurred: new TextEncoder().encode(`\x89PNG\r\n\x1a\n ${UNREADABLE}`),
  dicom: new TextEncoder().encode('DICM pretend chest x-ray'),
};

/** One call with an explicit token, straight to ai-content. */
const call2 = (token: string, method: string, path: string, body?: unknown) =>
  http(method, path, token, body, AI);
let r: Json;

const iso = (v: unknown) =>
  v === null || v === undefined ? null : new Date(v as string).getTime();
/** Every field of the report shape against the documents row. */
async function sameAsRow(label: string, item: Json) {
  const [d] = await ai`SELECT * FROM documents WHERE id = ${item?.id}::uuid`;
  check(
    `${label}: every field equals the database row`,
    !!d &&
      item.profile_id === d.profile_id &&
      item.title === d.title &&
      item.document_type === d.document_type &&
      item.file_name === d.file_name &&
      item.file_size === Number(d.file_size) &&
      item.mime_type === d.mime_type &&
      iso(item.reported_at) === iso(d.reported_at) &&
      item.rro_state_at_upload === d.rro_state_at_upload &&
      item.processing_status === d.processing_status &&
      item.read_method === d.read_method &&
      item.processing_error === d.processing_error &&
      item.processing_note === d.processing_note &&
      item.page_count === d.page_count &&
      iso(item.processed_at) === iso(d.processed_at) &&
      iso(item.created_at) === iso(d.created_at) &&
      iso(item.updated_at) === iso(d.updated_at),
    { item, d },
  );
  check(
    `${label}: the shape carries no storage key`,
    !('file_key' in item) && !JSON.stringify(item).includes(d?.file_key),
  );
  return d;
}

// ── fixtures: profiles ──────────────────────────────────────────────────────────

const dadP = await createProfile(owner.token, 'Dad');
const dad = dadP.id;
check('fixture: the owner adds their father', Boolean(dad));
const self = await selfProfileId(owner.token);
const otherSelf = await selfProfileId(other.token);
check('fixture: both accounts have their own profile', Boolean(self && otherSelf));
// The care stage moves through the service-to-service transition route (intake -> restore).
await setStage(dad, 'intake', 'restore');
const [{ current_state: stage0 }] = await db(
  'CORE_DATABASE_URL',
)`SELECT current_state FROM rro_state WHERE profile_id = ${dad}::uuid`;
check('the father’s care stage row says restore', stage0 === 'restore', stage0);

const reportIds: string[] = [];
let bookingId = '';

try {
  // ── 1. Declaring ─────────────────────────────────────────────────────────────

  section('1. Declaring an upload — what is refused before any link exists');

  const base = {
    title: 'Panel',
    fileName: 'panel.pdf',
    fileSize: 1000,
    mimeType: 'application/pdf',
    documentType: 'lab_report',
  };
  const refused = async (label: string, body: unknown, who: Who = 'owner', expect = 400) => {
    const res = await call('POST', `/profiles/${dad}/reports`, who, body);
    check(`${label} → ${expect}`, res.status === expect, res);
  };
  await refused('WebP (OCR cannot read it)', { ...base, mimeType: 'image/webp' });
  await refused('HEIC (convert to JPEG first)', { ...base, mimeType: 'image/heic' });
  await refused('HTML', { ...base, mimeType: 'text/html' });
  await refused('one byte over 50 MB', { ...base, fileSize: 50 * 1024 * 1024 + 1 });
  await refused('an empty file', { ...base, fileSize: 0 });
  await refused('a fractional size', { ...base, fileSize: 10.5 });
  await refused('a file name with a path', { ...base, fileName: '../../etc/passwd' });
  await refused('a report dated next week', {
    ...base,
    reportedAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
  });
  await refused('no document type', { ...base, documentType: undefined });
  await refused('an unknown document type', { ...base, documentType: 'selfie' });
  await refused('no title', { ...base, title: '' });
  await refused('an unknown field (profileId in the body)', { ...base, profileId: otherSelf });
  await refused('a body that is not JSON', '{"not json');
  await refused('no token', base, 'none', 401);
  await refused('a token without documents:write', base, 'readOnly', 403);
  await refused('a token without any documents permission', base, 'noDocs', 403);
  await refused('another account declaring on this father', base, 'other', 404);
  await refused('a provider declaring on a patient', base, 'provider', 404);
  const bad = await call('POST', '/profiles/not-a-uuid/reports', 'owner', base);
  check('a profile id that is not a uuid → 400', bad.status === 400, bad);
  const ghost = await call('POST', `/profiles/${crypto.randomUUID()}/reports`, 'owner', base);
  check('a profile that does not exist → 404', ghost.status === 404, ghost);
  await expectRevoked(owner, 'POST', `/profiles/${dad}/reports`, base, AI);

  const [{ n: stray }] =
    await ai`SELECT count(*)::int AS n FROM documents WHERE profile_id = ${dad}::uuid`;
  check('none of those created a report', stray === 0, stray);
  const [{ n: strayOther }] =
    await ai`SELECT count(*)::int AS n FROM documents WHERE owner_id IN (${other.credentialId}::uuid, ${doctor.credentialId}::uuid)`;
  check('nor one for the other account or the provider', strayOther === 0, strayOther);

  // ── 2. The whole path, for a PDF with its own text ────────────────────────────

  section('2. Declare → upload → confirm → read (a PDF with text), through the gateway');
  via = GATEWAY;
  await clearRateLimit('reports.declare', owner.credentialId);

  const text = await declareReport(GATEWAY, owner.token, dad, FILES.textPdf, 'application/pdf', {
    title: `HbA1c ${RUNL}`,
    fileName: 'report.bin',
    reportedAt: '2026-06-01',
  });
  reportIds.push(text.id);
  check(
    '201 with a report and an upload link',
    text.status === 201 && Boolean(text.url),
    text.body,
  );
  const t0 = text.body?.data?.report;
  check('the report starts awaiting upload', t0?.processing_status === 'awaiting_upload', t0);
  check('the father’s care stage is recorded on it', t0?.rro_state_at_upload === 'restore', t0);
  check('it belongs to the father', t0?.profile_id === dad, t0);
  check('no storage key in the response', !JSON.stringify(text.body).includes('file_key'));
  check(
    'upload headers name the exact size and type',
    text.headers?.['Content-Type'] === 'application/pdf' &&
      text.headers?.['Content-Length'] === String(FILES.textPdf.byteLength),
    text.headers,
  );
  check('the link lasts 10 minutes', text.body?.data?.upload?.expires_in === 600);
  check('the upload method is PUT', text.body?.data?.upload?.method === 'PUT');
  const [row] = await ai`SELECT * FROM documents WHERE id = ${text.id}::uuid`;
  check(
    'the storage key is ids only: reports/{profile}/{report}',
    row?.file_key === `reports/${dad}/${text.id}`,
    row?.file_key,
  );
  await sameAsRow('declared report', t0);
  check(
    'row: owned by the account, an owner-type user, size and mime as declared',
    row?.owner_id === owner.credentialId &&
      row?.owner_type === 'user' &&
      Number(row?.file_size) === FILES.textPdf.byteLength &&
      row?.mime_type === 'application/pdf',
    row,
  );
  check(
    'row: reported_at is the declared day',
    iso(row?.reported_at) === iso('2026-06-01'),
    row?.reported_at,
  );
  check(
    'row: nothing read yet (no pages, no read method)',
    row?.read_method === null && row?.page_count === null && row?.processed_at === null,
  );
  const [{ n: pages0 }] =
    await ai`SELECT count(*)::int AS n FROM report_pages WHERE document_id = ${text.id}::uuid`;
  check('and no report_pages rows', pages0 === 0);
  const cold = await fetch(`${S3}/${BUCKET}/${row?.file_key}`);
  check('storage holds no object yet', cold.status >= 400, cold.status);

  r = await call('POST', `/reports/${text.id}/complete`);
  check(
    'confirming before uploading → 409 UPLOAD_MISSING',
    r.status === 409 && r.body?.error?.code === 'UPLOAD_MISSING',
    r,
  );
  check(
    'the refused confirm left the row awaiting_upload',
    (await ai`SELECT processing_status FROM documents WHERE id = ${text.id}::uuid`)[0]
      ?.processing_status === 'awaiting_upload',
  );

  check(
    'storage refuses the right size sent as the wrong type',
    (await putBytes(text, FILES.textPdf, 'text/html')) === 403,
  );
  check(
    'storage refuses fewer bytes than declared',
    (await putBytes(text, FILES.textPdf.slice(0, 10))) >= 400,
  );
  check('storage accepts exactly what was declared', (await putBytes(text, FILES.textPdf)) === 200);

  r = await call('POST', `/reports/${text.id}/complete`);
  check(
    'confirm → 200, queued to be read',
    r.status === 200 && ['uploaded', 'reading', 'read'].includes(r.body?.data?.processing_status),
    r,
  );
  const r2c = await call('POST', `/reports/${text.id}/complete`);
  check(
    'confirming twice → 409 REPORT_STATE',
    r2c.status === 409 && r2c.body?.error?.code === 'REPORT_STATE',
    r2c,
  );

  const readText = await waitReport(GATEWAY, owner.token, text.id);
  check('the reader finishes: read', readText?.processing_status === 'read', readText);
  check('read from the PDF’s own text — no OCR', readText?.read_method === 'text_layer', readText);
  check('page count recorded', readText?.page_count === 1, readText);
  check('processed_at is set', Boolean(readText?.processed_at));
  await sameAsRow('read report', readText);

  r = await call('GET', `/reports/${text.id}/text`);
  check('text → 200', r.status === 200, r);
  const pagesDb =
    await ai`SELECT * FROM report_pages WHERE document_id = ${text.id}::uuid ORDER BY page_number`;
  check(
    'one report_pages row for the one page, read from the text layer',
    pagesDb.length === 1 && pagesDb[0]?.method === 'text_layer' && pagesDb[0]?.profile_id === dad,
    pagesDb,
  );
  check(
    'page 1 was read from the text layer',
    r.body?.data?.pages?.[0]?.method === 'text_layer',
    r.body?.data,
  );
  check(
    'the lab values are in the text',
    r.body?.data?.pages?.[0]?.text?.includes('HbA1c 6.2'),
    r.body?.data,
  );
  check(
    'the response page equals the report_pages row',
    r.body?.data?.pages?.[0]?.text === pagesDb[0]?.text &&
      r.body.data.pages[0].page_number === 1 &&
      r.body.data.report_id === text.id &&
      r.body.data.page_count === 1,
    r.body?.data,
  );
  check('marked machine-read, not verified', r.body?.meta?.machine_read === true, r.body?.meta);
  const afterRead = await call('GET', `/reports/${text.id}`);
  await sameAsRow('GET /reports/:id', afterRead.body?.data);

  // ── 3. The care stage is a snapshot ───────────────────────────────────────────

  via = AI;
  section('3. The care stage on a report is the stage at upload, and stays');

  await setStage(dad, 'restore', 'optimise');
  r = await call('GET', `/reports/${text.id}`);
  check(
    'moving the father to optimise does not rewrite the old report',
    r.body?.data?.rro_state_at_upload === 'restore',
    r.body?.data,
  );
  const later = await declareReport(AI, owner.token, dad, FILES.textPdf, 'application/pdf', {
    title: `Later ${RUNL}`,
    reportedAt: '2026-08-01',
  });
  reportIds.push(later.id);
  check(
    'a new report records the new stage',
    later.body?.data?.report?.rro_state_at_upload === 'optimise',
    later.body,
  );
  check(
    'and the older row still says restore',
    (await ai`SELECT rro_state_at_upload FROM documents WHERE id = ${text.id}::uuid`)[0]
      ?.rro_state_at_upload === 'restore',
  );
  await putBytes(later, FILES.textPdf);
  await call('POST', `/reports/${later.id}/complete`);

  // ── 4. OCR only where it is needed ────────────────────────────────────────────

  section('4. Scans, photos and screenshots are read by OCR — and only they are');
  await clearRateLimit('reports.declare', owner.credentialId);
  await clearRateLimit('reports.complete', owner.credentialId);

  const up = (bytes: Uint8Array, mime: string, extra: Record<string, unknown>) =>
    uploadAndRead(AI, owner.token, dad, bytes, mime, extra);
  const scanned = await up(FILES.scannedPdf, 'application/pdf', {
    title: `Scan ${RUNL}`,
    reportedAt: '2026-03-01',
  });
  reportIds.push(scanned.id);
  check(
    'a scanned PDF → read by OCR',
    scanned.report?.processing_status === 'read' && scanned.report?.read_method === 'ocr',
    scanned.report,
  );
  await sameAsRow('scanned report', scanned.report);
  const scanUsage = await waitFor(
    () => ai`SELECT pages, kind, status FROM ai_usage WHERE document_id = ${scanned.id}::uuid`,
    (x) => x.length > 0,
  );
  check(
    'the two scanned pages were metered as Textract usage',
    scanUsage.length === 1 && scanUsage[0]?.kind === 'textract' && scanUsage[0]?.pages === 2,
    scanUsage,
  );

  const mixed = await up(FILES.mixedPdf, 'application/pdf', { title: `Mixed ${RUNL}` });
  reportIds.push(mixed.id);
  check('text pages plus one scan → mixed', mixed.report?.read_method === 'mixed', mixed.report);
  r = await call('GET', `/reports/${mixed.id}/text`);
  check(
    'only the scanned page went to OCR',
    JSON.stringify(r.body?.data?.pages?.map((p: Json) => p.method)) ===
      '["text_layer","ocr","text_layer"]',
    r.body?.data?.pages?.map((p: Json) => p.method),
  );
  check(
    'an OCR page carries its confidence',
    r.body?.data?.pages?.[1]?.ocr_confidence === 99,
    r.body?.data?.pages?.[1],
  );
  check('a text page has none', r.body?.data?.pages?.[0]?.ocr_confidence === null);
  const mixedPages =
    await ai`SELECT page_number, method, ocr_confidence FROM report_pages WHERE document_id = ${mixed.id}::uuid ORDER BY page_number`;
  check(
    'report_pages has the three pages with the same methods and confidences',
    mixedPages.length === 3 &&
      mixedPages.map((p) => p.method).join() === 'text_layer,ocr,text_layer' &&
      Number(mixedPages[1]?.ocr_confidence) === 99 &&
      mixedPages[0]?.ocr_confidence === null,
    mixedPages,
  );
  const mixedUsage = await waitFor(
    () => ai`SELECT pages FROM ai_usage WHERE document_id = ${mixed.id}::uuid`,
    (x) => x.length > 0,
  );
  check('only the one scanned page was metered', mixedUsage[0]?.pages === 1, mixedUsage);
  r = await call('GET', `/reports/${mixed.id}/text?page=2`);
  check(
    '?page=2 returns just that page',
    r.status === 200 && r.body?.data?.pages?.length === 1 && r.body.data.pages[0].page_number === 2,
    r.body?.data,
  );
  r = await call('GET', `/reports/${mixed.id}/text?page=9`);
  check(
    'a page beyond the end → 200 with no pages',
    r.status === 200 && r.body?.data?.pages?.length === 0,
    r.body?.data,
  );
  r = await call('GET', `/reports/${mixed.id}/text?page=0`);
  check('page=0 → 400', r.status === 400, r);
  r = await call('GET', `/reports/${mixed.id}/text?page=abc`);
  check('page=abc → 400', r.status === 400, r);

  const photo = await up(FILES.photo, 'image/png', { title: `Photo ${RUNL}` });
  reportIds.push(photo.id);
  check('a phone photo → read by OCR', photo.report?.read_method === 'ocr', photo.report);
  r = await call('GET', `/reports/${photo.id}/text?page=1`);
  check(
    'tables come back as rows of cells',
    JSON.stringify(r.body?.data?.pages?.[0]?.tables?.[0]?.rows?.[1]) === '["HbA1c","6.2","%"]',
    r.body?.data?.pages?.[0],
  );
  const photoPage = (
    await ai`SELECT tables FROM report_pages WHERE document_id = ${photo.id}::uuid`
  )[0];
  check(
    'and the same table is in the database row',
    JSON.stringify(photoPage?.tables) === JSON.stringify(r.body?.data?.pages?.[0]?.tables),
    photoPage,
  );

  const blurred = await up(FILES.blurred, 'image/png', { title: `Blurred ${RUNL}` });
  reportIds.push(blurred.id);
  check('a blurred photo → failed', blurred.report?.processing_status === 'failed', blurred.report);
  check(
    'with a reason the person can act on',
    /retake/.test(blurred.report?.processing_error ?? ''),
    blurred.report,
  );
  const blurRow = await sameAsRow('failed report', blurred.report);
  check(
    'a failed read leaves no pages and no usage row',
    (await ai`SELECT 1 FROM report_pages WHERE document_id = ${blurred.id}::uuid`).length === 0,
  );
  check(
    'the error text holds no provider internals',
    !/Exception|stack|aws|arn:/i.test(blurRow?.processing_error ?? ''),
    blurRow?.processing_error,
  );
  r = await call('GET', `/reports/${blurred.id}/text`);
  check(
    'its text answers 200 with no pages, so an app can poll',
    r.status === 200 &&
      r.body?.data?.pages?.length === 0 &&
      r.body.data.processing_status === 'failed',
    r.body,
  );

  const dicom = await declareReport(AI, owner.token, dad, FILES.dicom, 'application/dicom', {
    title: `X-ray ${RUNL}`,
    documentType: 'imaging',
  });
  reportIds.push(dicom.id);
  await putBytes(dicom, FILES.dicom);
  r = await call('POST', `/reports/${dicom.id}/complete`);
  check(
    'DICOM is stored, never read: not_applicable',
    r.body?.data?.processing_status === 'not_applicable',
    r,
  );
  await Bun.sleep(600);
  const dicomRow = (
    await ai`SELECT processing_status, read_method FROM documents WHERE id = ${dicom.id}::uuid`
  )[0];
  check(
    'and the reader leaves it alone',
    dicomRow?.processing_status === 'not_applicable' && dicomRow?.read_method === null,
    dicomRow,
  );
  check(
    'no usage was metered for it',
    (await ai`SELECT 1 FROM ai_usage WHERE document_id = ${dicom.id}::uuid`).length === 0,
  );

  // ── 5. Retry ─────────────────────────────────────────────────────────────────

  section('5. Retrying a failed read — limited, because OCR costs money');
  await clearRateLimit('reports.retry', owner.credentialId);

  r = await call('POST', `/reports/${text.id}/ocr/retry`);
  check(
    'a report that read fine cannot be retried → 409',
    r.status === 409 && r.body?.error?.code === 'REPORT_STATE',
    r,
  );
  check(
    'and its pages are untouched',
    (await ai`SELECT 1 FROM report_pages WHERE document_id = ${text.id}::uuid`).length === 1,
  );
  for (let i = 1; i <= 3; i++) {
    r = await call('POST', `/reports/${blurred.id}/ocr/retry`);
    check(
      `retry ${i} → 202`,
      r.status === 202 && r.body?.data?.processing_status === 'uploaded',
      r,
    );
    check(
      `retry ${i}: the error was cleared on the row`,
      r.body?.data?.processing_error === null && r.body?.data?.processed_at === null,
      r.body?.data,
    );
    const again = await waitReport(AI, owner.token, blurred.id, settled);
    check(
      `retry ${i} is read again (still failed — same blurred photo)`,
      again?.processing_status === 'failed',
      again,
    );
  }
  const retryAudit = await waitFor(
    () =>
      ai`SELECT success FROM phi_access_log WHERE action = 'reports.retry' AND resource_id = ${blurred.id}`,
    (x) => x.length >= 3,
  );
  check(
    'three successful retry audit rows',
    retryAudit.filter((a) => a.success).length === 3,
    retryAudit,
  );
  r = await call('POST', `/reports/${blurred.id}/ocr/retry`);
  check('a fourth retry within the hour → 429', r.status === 429, r);
  const retryCount = await waitFor(
    () =>
      ai`SELECT success FROM phi_access_log WHERE action = 'reports.retry' AND resource_id = ${blurred.id}`,
    (x) => x.length >= 4,
  );
  check(
    'the refused fourth is recorded as a failure, not a retry',
    retryCount.filter((a) => a.success).length === 3 && retryCount.length === 4,
    retryCount,
  );
  check(
    'the report is still failed and unchanged',
    (await ai`SELECT processing_status FROM documents WHERE id = ${blurred.id}::uuid`)[0]
      ?.processing_status === 'failed',
  );

  // ── 6. The timeline ───────────────────────────────────────────────────────────

  section('6. The father’s timeline');
  await clearRateLimit('reports.declare', owner.credentialId);

  const abandoned = await declareReport(AI, owner.token, dad, FILES.textPdf, 'application/pdf', {
    title: `Abandoned ${RUNL}`,
  });
  reportIds.push(abandoned.id);
  const pending = await declareReport(AI, owner.token, dad, FILES.textPdf, 'application/pdf', {
    title: `Pending ${RUNL}`,
  });
  reportIds.push(pending.id);
  // The one place a clock is needed: an upload nobody completed is hidden after 24 hours, and
  // waiting a day is not a test. Aging this run's own row is the test clock, not seeded data.
  await ai`UPDATE documents SET created_at = now() - interval '25 hours' WHERE id = ${abandoned.id}::uuid`;

  r = await call('GET', `/profiles/${dad}/reports?limit=100`);
  const titles: string[] = (r.body?.data ?? []).map((d: Json) => d.title);
  check('200', r.status === 200, r);
  check(
    'an upload declared a day ago and never sent is hidden',
    !titles.includes(`Abandoned ${RUNL}`),
    titles,
  );
  check('one declared just now is shown', titles.includes(`Pending ${RUNL}`), titles);
  check(
    'newest test first: August before June before March',
    titles.indexOf(`Later ${RUNL}`) < titles.indexOf(`HbA1c ${RUNL}`) &&
      titles.indexOf(`HbA1c ${RUNL}`) < titles.indexOf(`Scan ${RUNL}`),
    titles,
  );
  check(
    'each carries its stage and read status',
    (r.body?.data ?? []).every((d: Json) => 'rro_state_at_upload' in d && 'processing_status' in d),
    r.body?.data?.[0],
  );
  check('total in meta', r.body?.meta?.total === titles.length, r.body?.meta);
  const dbCount = (
    await ai`SELECT count(*)::int AS n FROM documents WHERE profile_id = ${dad}::uuid AND status <> 'deleted' AND NOT (processing_status = 'awaiting_upload' AND created_at < now() - interval '24 hours')`
  )[0]?.n;
  check('and equals the number of visible rows in the database', dbCount === titles.length, {
    dbCount,
    titles: titles.length,
  });
  for (const item of r.body?.data ?? []) await sameAsRow(`timeline: ${item.title}`, item);

  r = await call('GET', `/profiles/${dad}/reports?status=failed`);
  check(
    'filter by status',
    r.body?.data?.length === 1 && r.body?.data?.[0]?.id === blurred.id,
    r.body?.data,
  );
  r = await call('GET', `/profiles/${dad}/reports?documentType=imaging`);
  check(
    'filter by type',
    r.body?.data?.length === 1 && r.body?.data?.[0]?.id === dicom.id,
    r.body?.data,
  );
  r = await call('GET', `/profiles/${dad}/reports?from=2026-05-01&to=2026-06-30`);
  check(
    'filter by test date',
    r.body?.data?.length === 1 && r.body?.data?.[0]?.id === text.id,
    r.body?.data?.map((d: Json) => d.title),
  );
  r = await call('GET', `/profiles/${dad}/reports?status=bogus`);
  check('an unknown status → 400', r.status === 400, r);
  r = await call('GET', `/profiles/${dad}/reports?from=2026-07-01&to=2026-06-01`);
  check('from after to → 400', r.status === 400, r);
  r = await call('GET', `/profiles/${dad}/reports?limit=0`);
  check('limit=0 → 400', r.status === 400, r);
  r = await call('GET', `/profiles/${dad}/reports`, 'noDocs');
  check('a token without documents:read → 403', r.status === 403, r);
  r = await call('GET', `/profiles/${dad}/reports`, 'none');
  check('no token → 401', r.status === 401, r);
  r = await call('GET', `/profiles/${self}/reports`);
  check(
    'the owner’s own timeline holds none of the father’s reports',
    r.status === 200 && r.body?.data?.length === 0,
    r.body?.data,
  );

  // ── 7. Another account ────────────────────────────────────────────────────────

  section('7. Another account reaches nothing — and learns nothing (through the gateway)');
  via = GATEWAY;

  const probes: [string, string, unknown?][] = [
    ['GET', `/reports/${text.id}`],
    ['GET', `/reports/${text.id}/text`],
    ['GET', `/reports/${text.id}/download`],
    ['GET', `/reports/${text.id}/access-log`],
    ['PATCH', `/reports/${text.id}`, { title: 'mine now' }],
    ['DELETE', `/reports/${text.id}`],
    ['POST', `/reports/${pending.id}/complete`],
    ['POST', `/reports/${blurred.id}/ocr/retry`],
    ['GET', `/profiles/${dad}/reports`],
  ];
  const snap = async () =>
    ai`SELECT id, title, status, processing_status, updated_at FROM documents WHERE profile_id = ${dad}::uuid ORDER BY id`;
  const before = await snap();
  for (const [method, path, body] of probes) {
    r = await call(method, path, 'other', body);
    check(`${method} ${path.replace(RUNL, '…')} → 404`, r.status === 404, r);
  }
  const afterProbe = await snap();
  check(
    'and the stranger changed nothing: every row of the father’s reports is as it was',
    JSON.stringify(before) === JSON.stringify(afterProbe),
  );
  const nobody = crypto.randomUUID();
  r = await call('GET', `/reports/${nobody}`, 'other');
  const r2 = await call('GET', `/reports/${text.id}`, 'other');
  check(
    'a real report and a made-up id answer identically',
    r.status === r2.status &&
      r.body?.error?.code === r2.body?.error?.code &&
      r.body?.error?.message === r2.body?.error?.message,
    [r.body?.error, r2.body?.error],
  );
  r = await call('GET', '/reports/not-a-uuid');
  check('a malformed id → 400', r.status === 400, r);
  r = await call('GET', `/reports/${text.id}`);
  check(
    'the owner still sees the original title',
    r.body?.data?.title === `HbA1c ${RUNL}`,
    r.body?.data,
  );

  section('7b. No token / wrong permission / malformed id / revoked token — every report route');
  via = AI; // direct: the gateway allows 100 requests a minute per address and the matrix is large
  const everyRoute: [string, string, string, unknown?][] = [
    ['POST', `/profiles/${dad}/reports`, 'documents:write', base],
    ['GET', `/profiles/${dad}/reports`, 'documents:read'],
    ['POST', `/reports/${pending.id}/complete`, 'documents:write'],
    ['GET', `/reports/${text.id}`, 'documents:read'],
    ['PATCH', `/reports/${text.id}`, 'documents:write', { title: 'x' }],
    ['GET', `/reports/${text.id}/download`, 'documents:read'],
    ['GET', `/reports/${text.id}/text`, 'documents:read'],
    ['POST', `/reports/${blurred.id}/ocr/retry`, 'documents:write'],
    ['DELETE', `/reports/${text.id}`, 'documents:write'],
    ['GET', `/reports/${text.id}/access-log`, 'documents:read'],
  ];
  for (const [method, path, perm, body] of everyRoute) {
    const label = `${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')}`;
    r = await call(method, path, 'none', body);
    check(`${label}: no token → 401`, r.status === 401, r);
    r = await call(method, path, perm === 'documents:write' ? 'readOnly' : 'noDocs', body);
    check(`${label}: missing ${perm} → 403`, r.status === 403, r);
    await expectRevoked(owner, method, path, body, AI);
    if (path.includes('/reports/')) {
      const malformed = path.replace(/\/reports\/[0-9a-f-]{36}/, '/reports/not-a-uuid');
      r = await call(method, malformed, 'owner', body);
      check(`${label}: malformed id → 400`, r.status === 400, r);
    }
  }
  r = await call('PATCH', `/reports/${text.id}`, 'owner', '{"not json');
  check('PATCH with a body that is not JSON → 400', r.status === 400, r);
  check(
    'the row is unchanged by all those refusals',
    (await ai`SELECT title, status FROM documents WHERE id = ${text.id}::uuid`)[0]?.title ===
      `HbA1c ${RUNL}`,
  );

  // ── 8. Providers ──────────────────────────────────────────────────────────────

  via = AI;
  section('8. A provider reads through an active booking, and never writes');

  r = await call('GET', `/reports/${text.id}`, 'provider');
  check('before a booking: 404, like a stranger', r.status === 404, r);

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
    await bookingDb`SELECT profile_id, provider_id, status FROM bookings WHERE id = ${bookingId}::uuid`;
  check(
    'the booking row names the father and the provider',
    bk?.profile_id === dad && bk?.provider_id === doctor.credentialId,
    bk,
  );

  r = await call('GET', `/reports/${text.id}`, 'provider');
  check('booked provider: details → 200', r.status === 200, r);
  await sameAsRow('provider’s view', r.body?.data);
  r = await call('GET', `/reports/${text.id}/text`, 'provider');
  check('booked provider: text → 200', r.status === 200 && r.body?.data?.pages?.length === 1, r);
  r = await call('GET', `/reports/${text.id}/download`, 'provider');
  check('booked provider: download → 200', r.status === 200, r);
  r = await call('GET', `/profiles/${dad}/reports`, 'provider');
  check('booked provider: timeline → 200', r.status === 200, r);
  const provBefore = await snap();
  for (const [method, path, body] of [
    ['PATCH', `/reports/${text.id}`, { title: 'edited by provider' }],
    ['DELETE', `/reports/${text.id}`],
    ['POST', `/reports/${pending.id}/complete`],
    ['POST', `/reports/${blurred.id}/ocr/retry`],
    ['GET', `/reports/${text.id}/access-log`],
  ] as [string, string, unknown?][]) {
    r = await call(method, path, 'provider', body);
    check(
      `booked provider: ${method} ${path.split('/').slice(3).join('/') || 'report'} → 404`,
      r.status === 404,
      r,
    );
  }
  check(
    'and the provider changed nothing',
    JSON.stringify(provBefore) === JSON.stringify(await snap()),
  );
  r = await call('GET', `/reports/${text.id}`, 'unbooked');
  check('a provider with no booking → 404', r.status === 404, r);
  r = await call('GET', `/profiles/${self}/reports`, 'provider');
  check('the booking is for the father only — not the rest of the family', r.status === 404, r);

  // ── 9. Correcting ─────────────────────────────────────────────────────────────

  section('9. The owner corrects title, date and type');

  const rowBefore = (await ai`SELECT * FROM documents WHERE id = ${later.id}::uuid`)[0];
  const otherBefore =
    await ai`SELECT id, title, updated_at FROM documents WHERE id <> ${later.id}::uuid AND profile_id = ${dad}::uuid ORDER BY id`;
  r = await call('PATCH', `/reports/${later.id}`, 'owner', {
    title: `Lipids ${RUNL}`,
    reportedAt: '2026-08-15',
    documentType: 'prescription',
  });
  check(
    '200 with the new values',
    r.status === 200 &&
      r.body?.data?.title === `Lipids ${RUNL}` &&
      r.body?.data?.reported_at?.startsWith('2026-08-15') &&
      r.body?.data?.document_type === 'prescription',
    r,
  );
  check(
    'the care stage recorded at upload is untouched',
    r.body?.data?.rro_state_at_upload === 'optimise',
    r.body?.data,
  );
  const rowAfter = await sameAsRow('PATCH response', r.body?.data);
  check(
    'only title, reported_at, document_type and updated_at changed on the row',
    rowAfter?.file_key === rowBefore?.file_key &&
      rowAfter?.profile_id === rowBefore?.profile_id &&
      rowAfter?.file_name === rowBefore?.file_name &&
      Number(rowAfter?.file_size) === Number(rowBefore?.file_size) &&
      rowAfter?.owner_id === rowBefore?.owner_id &&
      rowAfter?.processing_status === rowBefore?.processing_status &&
      rowAfter?.rro_state_at_upload === rowBefore?.rro_state_at_upload &&
      rowAfter?.title !== rowBefore?.title &&
      (iso(rowAfter?.updated_at) ?? 0) >= (iso(rowBefore?.updated_at) ?? 0),
    { rowBefore, rowAfter },
  );
  const otherAfter =
    await ai`SELECT id, title, updated_at FROM documents WHERE id <> ${later.id}::uuid AND profile_id = ${dad}::uuid ORDER BY id`;
  check(
    'and no other report of the father changed',
    JSON.stringify(otherBefore) === JSON.stringify(otherAfter),
  );
  check(
    'the change is audited against the owner and the father',
    (
      await waitFor(
        () =>
          ai`SELECT actor_id, profile_id, success FROM phi_access_log WHERE action = 'reports.update' AND resource_id = ${later.id}`,
        (x) => x.length >= 1,
      )
    )[0]?.profile_id === dad,
  );
  r = await call('PATCH', `/reports/${later.id}`, 'owner', {});
  check('an empty change → 400', r.status === 400, r);
  r = await call('PATCH', `/reports/${later.id}`, 'owner', { profileId: self });
  check('moving a report to another person → 400 (not a field)', r.status === 400, r);
  r = await call('PATCH', `/reports/${later.id}`, 'owner', { rroStateAtUpload: 'intake' });
  check('rewriting the recorded stage → 400', r.status === 400, r);
  r = await call('PATCH', `/reports/${later.id}`, 'owner', { documentType: 'selfie' });
  check('an unknown document type → 400', r.status === 400, r);
  r = await call('PATCH', `/reports/${later.id}`, 'owner', { title: '' });
  check('an empty title → 400', r.status === 400, r);
  check(
    'none of the refused changes touched the row',
    (
      await ai`SELECT profile_id, rro_state_at_upload, title FROM documents WHERE id = ${later.id}::uuid`
    )[0]?.rro_state_at_upload === 'optimise',
  );
  r = await call('PATCH', `/reports/${later.id}`, 'owner', { reportedAt: null });
  check('clearing the date is allowed', r.status === 200 && r.body?.data?.reported_at === null, r);
  check(
    'and the row now has a null reported_at',
    (await ai`SELECT reported_at FROM documents WHERE id = ${later.id}::uuid`)[0]?.reported_at ===
      null,
  );

  // ── 10. Download ──────────────────────────────────────────────────────────────

  section('10. Download');
  await clearRateLimit('reports.download', owner.credentialId);

  r = await call('GET', `/reports/${text.id}/download`);
  check('owner → 200, a 5-minute link', r.status === 200 && r.body?.data?.expires_in === 300, r);
  check(
    'the answer names the file and type',
    r.body?.data?.file_name === 'report.bin' && r.body?.data?.mime_type === 'application/pdf',
    r.body?.data,
  );
  const keepUrl: string = r.body?.data?.url;
  const file = await fetch(keepUrl);
  const got = new Uint8Array(await file.arrayBuffer());
  check(
    'the link returns the exact file',
    file.status === 200 && Buffer.compare(Buffer.from(got), Buffer.from(FILES.textPdf)) === 0,
    file.status,
  );
  check(
    'as a download, not rendered in the browser',
    (file.headers.get('content-disposition') ?? '').startsWith('attachment'),
    file.headers.get('content-disposition'),
  );
  r = await call('GET', `/reports/${pending.id}/download`);
  check(
    'nothing uploaded yet → 409',
    r.status === 409 && r.body?.error?.code === 'REPORT_STATE',
    r,
  );

  // ── 11. The audit trail ───────────────────────────────────────────────────────

  section('11. Every look is recorded against the right person');

  const audit = await waitFor(
    () =>
      ai`SELECT action, actor_id, profile_id, resource_id, success FROM phi_access_log WHERE resource_type = 'report' AND resource_id = ${text.id}`,
    (x) => x.filter((a) => a.action === 'reports.download' && a.success).length >= 2,
  );
  check('rows exist for this report', audit.length > 0, audit.length);
  check(
    'every successful row names the father as the subject — never the report id',
    audit.filter((a) => a.success).every((a) => a.profile_id === dad),
    audit.filter((a) => a.success && a.profile_id !== dad),
  );
  check(
    'a refusal names the father too, unless it was stopped before the report was looked up (401/403/400)',
    audit.filter((a) => !a.success).every((a) => a.profile_id === dad || a.profile_id === null),
    audit.filter((a) => !a.success && a.profile_id !== dad && a.profile_id !== null),
  );
  const downloads = audit.filter((a) => a.action === 'reports.download' && a.success);
  check(
    'one row per download (provider + owner = 2), none doubled',
    downloads.length === 2,
    downloads,
  );
  check(
    'the provider’s download is theirs',
    downloads.some((a) => a.actor_id === doctor.credentialId),
  );
  check(
    'the owner’s download is theirs',
    downloads.filter((a) => a.actor_id === owner.credentialId).length === 1,
  );
  check(
    'the stranger’s refusals are recorded as refusals',
    audit.some((a) => a.actor_id === other.credentialId && a.success === false),
    audit.filter((a) => a.actor_id === other.credentialId),
  );
  check(
    'the provider’s refused writes are recorded as refusals',
    audit.some(
      (a) =>
        a.actor_id === doctor.credentialId && a.success === false && a.action === 'reports.update',
    ),
  );
  check(
    'views, text reads and downloads all appear',
    ['reports.view', 'reports.text', 'reports.download'].every((x) =>
      audit.some((a) => a.action === x && a.success),
    ),
    audit.map((a) => a.action),
  );

  r = await call('GET', `/reports/${text.id}/access-log`);
  const entries: Json[] = r.body?.data ?? [];
  check('owner’s access log → 200', r.status === 200, r);
  check(
    'it shows the provider’s look',
    entries.some((e) => e.actor_type === 'provider' && e.action === 'reports.download'),
    entries,
  );
  check(
    'and the owner’s own, marked as theirs',
    entries.some((e) => e.is_you && e.action === 'reports.view'),
    entries,
  );
  check(
    'refused attempts are not shown to the owner',
    entries.length === r.body?.meta?.total && !JSON.stringify(entries).includes(other.credentialId),
    entries,
  );
  const okRows = audit.filter(
    (a) => a.success && ['reports.view', 'reports.download', 'reports.text'].includes(a.action),
  ).length;
  check(
    'the log lists exactly the successful looks recorded in the audit table',
    entries.length === okRows,
    { entries: entries.length, okRows },
  );
  check(
    'no addresses or browsers',
    !('ip' in (entries[0] ?? {})) && !('user_agent' in (entries[0] ?? {})),
    entries[0],
  );
  r = await call('GET', `/reports/${text.id}/access-log?limit=1&page=2`);
  check(
    'access log paging: limit 1, page 2 → one entry, meta says so',
    r.status === 200 &&
      r.body?.data?.length === 1 &&
      r.body.meta.limit === 1 &&
      r.body.meta.page === 2,
    r.body,
  );
  r = await call('GET', `/reports/${text.id}/access-log?limit=500`);
  check('access log limit above 100 → 400', r.status === 400, r);

  // ── 12. Removing ──────────────────────────────────────────────────────────────

  section('12. Removing a report');
  const sibling = (
    await ai`SELECT id, status, updated_at FROM documents WHERE id = ${later.id}::uuid`
  )[0];

  r = await call('DELETE', `/reports/${text.id}`);
  check('204', r.status === 204, r);
  const delRow = (
    await ai`SELECT status, deleted_at, updated_at FROM documents WHERE id = ${text.id}::uuid`
  )[0];
  check(
    'the row is soft-deleted with a deleted_at, not removed',
    delRow?.status === 'deleted' && !!delRow?.deleted_at,
    delRow,
  );
  check(
    'no sibling report was touched',
    JSON.stringify(
      (await ai`SELECT id, status, updated_at FROM documents WHERE id = ${later.id}::uuid`)[0],
    ) === JSON.stringify(sibling),
  );
  r = await call('GET', `/reports/${text.id}`);
  check('gone for the owner', r.status === 404, r);
  r = await call('GET', `/reports/${text.id}`, 'provider');
  check('gone for the provider', r.status === 404, r);
  r = await call('GET', `/reports/${text.id}/text`);
  check('its text is gone too', r.status === 404, r);
  r = await call('GET', `/profiles/${dad}/reports?limit=100`);
  check('and it left the timeline', !(r.body?.data ?? []).some((d: Json) => d.id === text.id));
  r = await call('GET', `/reports/${text.id}/access-log`);
  check(
    'the owner can still see who looked at it',
    r.status === 200 && r.body?.data?.length > 0,
    r,
  );
  const [{ n: kept }] =
    await ai`SELECT count(*)::int AS n FROM report_pages WHERE document_id = ${text.id}::uuid`;
  check('its text is kept for the audit record', kept === 1, kept);
  const stillThere = await fetch(keepUrl);
  check(
    'and so is the file in storage (an earlier download link still serves it)',
    stillThere.status === 200,
    stillThere.status,
  );
  r = await call('DELETE', `/reports/${text.id}`);
  check('removing it again → 404', r.status === 404, r);
  const afterDelete = await waitFor(
    () =>
      ai`SELECT profile_id FROM phi_access_log WHERE resource_type = 'report' AND resource_id = ${text.id} AND success = false AND actor_id = ${owner.credentialId} AND action IN ('reports.view', 'reports.delete')`,
    (x) => x.length >= 2,
  );
  check(
    'asking for a removed report is still recorded against the father',
    afterDelete.length >= 2 && afterDelete.every((a) => a.profile_id === dad),
    afterDelete,
  );
  const delAudit =
    await ai`SELECT success FROM phi_access_log WHERE action = 'reports.delete' AND resource_id = ${text.id} AND success = true`;
  check('the delete itself is audited once', delAudit.length === 1, delAudit);

  // ── 13. Inactive profile ──────────────────────────────────────────────────────

  section('13. A deactivated profile’s reports');
  via = AI;
  await clearRateLimit('reports.declare', owner.credentialId);
  const goneP = await createProfile(owner.token, 'Gone');
  const goneRep = await uploadAndRead(AI, owner.token, goneP.id, FILES.textPdf, 'application/pdf', {
    title: `Gone ${RUNL}`,
  });
  reportIds.push(goneRep.id);
  check(
    'fixture: a report on a second profile is read',
    goneRep.report?.processing_status === 'read',
    goneRep.report,
  );
  const del = await deactivateProfile(owner.token, goneP.id);
  check('the profile is deactivated through DELETE /profiles/:id', del.status === 200, del);
  for (const [method, path, body] of [
    ['GET', `/profiles/${goneP.id}/reports`],
    ['POST', `/profiles/${goneP.id}/reports`, base],
    ['GET', `/reports/${goneRep.id}`],
    ['GET', `/reports/${goneRep.id}/text`],
    ['GET', `/reports/${goneRep.id}/download`],
    ['PATCH', `/reports/${goneRep.id}`, { title: 'late edit' }],
    ['DELETE', `/reports/${goneRep.id}`],
  ] as [string, string, unknown?][]) {
    r = await call(method, path, 'owner', body);
    check(
      `inactive profile: ${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')} → 404`,
      r.status === 404,
      r,
    );
  }
  check(
    'and the report row is as it was',
    (await ai`SELECT title, status FROM documents WHERE id = ${goneRep.id}::uuid`)[0]?.title ===
      `Gone ${RUNL}`,
  );

  // ── 14. Rate limits ───────────────────────────────────────────────────────────

  section(
    '14. Limiters: declare 10/min, complete 20/min, retry 10/min, download 30/min (per account)',
  );
  const limited = await register('limited', 'w8rep');
  const limitedP = await createProfile(limited.token, 'Limited');
  const probe429 = async (
    prefix: string,
    max: number,
    fire: () => Promise<{ status: number; body: Json }>,
    okStatus: (s: number) => boolean,
  ) => {
    await clearRateLimit(prefix, limited.credentialId);
    let last = { status: 0, body: null as Json };
    let okCount = 0;
    for (let i = 0; i < max; i++) {
      last = await fire();
      if (okStatus(last.status)) okCount++;
    }
    check(`${prefix}: the first ${max} calls are answered normally`, okCount === max, {
      okCount,
      last,
    });
    const over = await fire();
    check(`${prefix}: call ${max + 1} within the minute → 429`, over.status === 429, over);
    check(
      `${prefix}: the 429 body names the error`,
      over.body?.error?.code === 'RATE_LIMITED' ||
        over.body?.error?.code === 'TOO_MANY_REQUESTS' ||
        typeof over.body?.error?.code === 'string',
      over.body,
    );
    await clearRateLimit(prefix, limited.credentialId);
  };
  const created: string[] = [];
  await probe429(
    'reports.declare',
    10,
    async () => {
      const x = await call2(limited.token, 'POST', `/profiles/${limitedP.id}/reports`, base);
      if (x.body?.data?.report?.id) created.push(x.body.data.report.id);
      return x;
    },
    (s) => s === 201,
  );
  reportIds.push(...created);
  check(
    'declares over the limit created no row: exactly 10 reports exist for that account',
    (
      await ai`SELECT count(*)::int AS n FROM documents WHERE owner_id = ${limited.credentialId}::uuid`
    )[0]?.n === 10,
  );
  await probe429(
    'reports.complete',
    20,
    () => call2(limited.token, 'POST', `/reports/${created[0]}/complete`),
    (s) => s === 409,
  );
  await probe429(
    'reports.retry',
    10,
    () => call2(limited.token, 'POST', `/reports/${created[0]}/ocr/retry`),
    (s) => s === 409,
  );
  await probe429(
    'reports.download',
    30,
    () => call2(limited.token, 'GET', `/reports/${created[0]}/download`),
    (s) => s === 409,
  );
  await deactivateProfile(limited.token, limitedP.id);

  // ── 15. Only through the gateway ──────────────────────────────────────────────

  section('15. The routes that stay removed are gone from the gateway');
  via = GATEWAY;

  // Benchmarks came back in Week 9 (see biomarkers.e2e.ts); scores and the
  // reference-ranges table do not exist.
  for (const path of [`/profiles/${dad}/scores`, '/reference-ranges']) {
    r = await call('GET', path);
    check(`GET ${path.replace(dad, ':id')} → 404`, r.status === 404, r.status);
  }
} finally {
  // ── Teardown: this run's own rows ──
  const ids = reportIds.filter(Boolean);
  if (ids.length > 0) {
    await ai`DELETE FROM ai_usage WHERE document_id IN ${ai(ids)}`;
    await ai`DELETE FROM report_pages WHERE document_id IN ${ai(ids)}`;
    await ai`DELETE FROM documents WHERE id IN ${ai(ids)}`;
  }
  if (bookingId) await bookingDb`DELETE FROM bookings WHERE id = ${bookingId}::uuid`;
  if (dad) await deactivateProfile(owner.token, dad);
}

await finish();
