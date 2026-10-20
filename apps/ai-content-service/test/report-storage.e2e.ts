/**
 * Document upload storage limits, end to end (Week 8, M-W8-2) — on the testing improvement
 * principle (prep/testing/README.md): zero mock, zero stub, zero seeding.
 *
 * Real ai-content-service, real auth-service login, real S3 API (LocalStack with signature
 * validation ON — its default is to skip it, which would make every "S3 refused it" check below
 * pass for the wrong reason):
 *
 *   docker run -d --name w8s3 -p 4566:4566 -e SERVICES=s3 \
 *     -e S3_SKIP_SIGNATURE_VALIDATION=0 localstack/localstack:3
 *
 * The account is registered and logged in through auth-service (no token is signed here). The
 * suite never talks to real AWS: it refuses to run unless the upload link points at localhost.
 *
 *   set -a; source .env; set +a
 *   bun run apps/ai-content-service/test/report-storage.e2e.ts
 */
import type { Account } from '../../../testing/real-api.js';

// The shared toolkit reads TEST_BASE_URL as "the service under test" and uses it for user-provider
// calls. Here the service under test is ai-content, so the toolkit is pointed at user-provider and
// the ai-content base is kept aside.
const BASE = process.env.TEST_BASE_URL ?? 'http://localhost:3004';
process.env.TEST_BASE_URL = process.env.USER_PROVIDER_URL ?? 'http://localhost:3002';
const {
  check,
  db,
  expectRevoked,
  finish,
  http,
  malformedJson,
  register,
  requireServices,
  section,
  UP,
  waitFor,
} = await import('../../../testing/real-api.js');

const S3 = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566';
const BUCKET = process.env.S3_DOCUMENTS_BUCKET ?? 'longeny-documents';
await requireServices([
  ['user-provider', UP],
  ['ai-content', BASE],
]);
try {
  await fetch(`${S3}/_localstack/health`);
} catch {
  console.error(`No S3 at ${S3}. Start LocalStack with signature validation on (see header).`);
  process.exit(1);
}
// Idempotent: 200 if created, 409 if it exists — either way it is there. (Infrastructure, not data.)
await fetch(`${S3}/${BUCKET}`, { method: 'PUT' });

const ai = db('AI_CONTENT_DATABASE_URL');

// ── setup: two real accounts, through the product ───────────────────────────────

const owner: Account = await register('storage', 'w8st');
const stranger: Account = await register('storage-other', 'w8st');
check('setup: both accounts hold a real login token', !!owner.token && !!stranger.token);

const declareBody = (overrides: Record<string, unknown> = {}) => ({
  title: `Panel ${owner.credentialId.slice(0, 8)}`,
  fileName: 'panel.pdf',
  fileSize: 16,
  mimeType: 'application/pdf',
  documentType: 'lab_report',
  ...overrides,
});
const declare = (overrides: Record<string, unknown> = {}, token: string | null = owner.token) =>
  http('POST', '/documents/upload', token, declareBody(overrides), BASE);
const rowsOf = async (ownerId: string) =>
  ai`SELECT id FROM documents WHERE owner_id = ${ownerId}::uuid`;

// ── 1. Refused before a link exists (negative matrix) ───────────────────────────

section('1. Refused before any link is issued');

let r = await declare({ fileSize: 50 * 1024 * 1024 + 1 });
check('one byte over 50 MB → 400', r.status === 400, r);
r = await declare({ mimeType: 'text/html', fileName: 'report.html' });
check('an HTML page → 400', r.status === 400, r);
r = await declare({ mimeType: 'application/x-msdownload', fileName: 'report.exe' });
check('an executable → 400', r.status === 400, r);
r = await declare({ fileSize: 0 });
check('an empty file → 400', r.status === 400, r);
r = await declare({ fileSize: 1.5 });
check('a fractional size → 400', r.status === 400, r);
r = await declare({ fileSize: -5 });
check('a negative size → 400', r.status === 400, r);
r = await declare({ title: '' });
check('no title → 400', r.status === 400, r);
r = await declare({ documentType: 'not_a_type' });
check('an unknown document type → 400', r.status === 400, r);
r = await declare({ fileName: undefined });
check('no file name → 400', r.status === 400, r);
r = await malformedJson('POST', '/documents/upload', owner.token, BASE);
check('a body that is not JSON → 400', r.status === 400, r);
r = await declare({}, null);
check('no token → 401', r.status === 401, r);
r = await http('POST', '/documents/upload', 'not.a.token', declareBody(), BASE);
check('a garbage token → 401', r.status === 401, r);
await expectRevoked(owner, 'POST', '/documents/upload', declareBody(), BASE);

check(
  'and no document row was created for any of them',
  (await rowsOf(owner.credentialId)).length === 0,
);
check(
  'nor for the stranger (nothing leaked across accounts)',
  (await rowsOf(stranger.credentialId)).length === 0,
);

// ── 2. The link carries the limits ──────────────────────────────────────────────

section('2. The upload link has the size and type signed into it');

const body = new TextEncoder().encode('%PDF-1.4 sixteen'); // exactly 16 bytes
r = await declare({ fileSize: body.byteLength, tags: ['storage', 'suite'] });
check('a valid declaration → 201', r.status === 201 && r.body.success === true, r);
const uploadUrl: string = r.body.data?.uploadUrl ?? '';
const documentId: string = r.body.data?.documentId;
const body201 = r.body.data;

if (!uploadUrl.startsWith('http://localhost') && !uploadUrl.startsWith('http://127.0.0.1')) {
  console.error(
    `Upload link points at ${uploadUrl.split('?')[0]} — refusing to write to real AWS.`,
  );
  process.exit(1);
}

check(
  'response shape: documentId, uploadUrl, expiresIn and nothing else',
  JSON.stringify(Object.keys(body201).sort()) ===
    JSON.stringify(['documentId', 'expiresIn', 'uploadUrl']),
  Object.keys(body201),
);
check(
  'expiresIn is a positive number',
  typeof body201.expiresIn === 'number' && body201.expiresIn > 0,
);

const [row] = await ai`SELECT * FROM documents WHERE id = ${documentId}::uuid`;
check('the document row exists', !!row);
check(
  'row owner is the logged-in account (credential id)',
  row?.owner_id === owner.credentialId,
  row?.owner_id,
);
check(
  'row owner_type user, type lab_report',
  row?.owner_type === 'user' && row?.document_type === 'lab_report',
);
check(
  'row title/file_name/mime/size equal what was declared',
  row?.title === declareBody().title &&
    row?.file_name === 'panel.pdf' &&
    row?.mime_type === 'application/pdf' &&
    Number(row?.file_size) === 16,
);
check('row is still processing (nothing uploaded yet)', row?.status === 'processing', row?.status);
check(
  'row tags carry the declared tags',
  JSON.stringify(JSON.parse(row?.tags)) === JSON.stringify(['storage', 'suite']),
  row?.tags,
); // stored as a JSON string by design (addTags parses it)
check(
  'row file_key is under the owner and ends with the file name',
  String(row?.file_key).includes(owner.credentialId) && String(row?.file_key).endsWith('panel.pdf'),
  row?.file_key,
);
check(
  'the upload link points at that key',
  uploadUrl.includes(encodeURI(row?.file_key)) || uploadUrl.includes(row?.file_key),
  uploadUrl.split('?')[0],
);
check(
  'the storage key is not echoed outside the signed link',
  !JSON.stringify({ ...body201, uploadUrl: '' }).includes(row?.file_key),
);
const [profileRow] = await ai`SELECT profile_id FROM documents WHERE id = ${documentId}::uuid`;
check(
  'the document is attached to the account’s own (self) profile',
  !!profileRow?.profile_id,
  profileRow,
);

const logs =
  await ai`SELECT accessed_by, access_type FROM document_access_log WHERE document_id = ${documentId}::uuid`;
check(
  'exactly one access-log row: upload, by the owner',
  logs.length === 1 &&
    logs[0]?.access_type === 'upload' &&
    logs[0]?.accessed_by === owner.credentialId,
  logs,
);
const rowsAfterOne = await rowsOf(owner.credentialId);
check('only that one document exists for the account', rowsAfterOne.length === 1);

const signed = new URL(uploadUrl).searchParams.get('X-Amz-SignedHeaders') ?? '';
check('content-type is a signed header', signed.split(';').includes('content-type'), signed);
check('content-length is a signed header', signed.split(';').includes('content-length'), signed);

// ── 3. S3 itself enforces them ──────────────────────────────────────────────────

section('3. S3 refuses an upload that differs from the declaration');

const dl = await http('GET', `/documents/${documentId}/download`, owner.token, undefined, BASE);
check(
  'download link issued to the owner → 200',
  dl.status === 200 && !!dl.body.data?.downloadUrl,
  dl,
);
const downloadUrl: string = dl.body.data?.downloadUrl ?? '';

const put = async (bytes: Uint8Array, contentType: string) =>
  (await fetch(uploadUrl, { method: 'PUT', headers: { 'Content-Type': contentType }, body: bytes }))
    .status;

let status = await put(body, 'text/html');
check('same size, declared PDF, sent as text/html → refused', status === 403, status);

status = await put(new TextEncoder().encode('%PDF-1.4 sixteen plus more bytes'), 'application/pdf');
check('declared 16 bytes, sent more → refused', status >= 400, status);

status = await put(new TextEncoder().encode('%PDF-1.4 short'), 'application/pdf');
check('declared 16 bytes, sent fewer → refused', status >= 400, status);

const before = await fetch(downloadUrl);
check(
  'after the three refusals the object does not exist in S3 (404)',
  before.status === 404,
  before.status,
);

status = await put(body, 'application/pdf');
check('exactly what was declared → accepted', status === 200, status);

const got = await fetch(downloadUrl);
const gotBytes = new Uint8Array(await got.arrayBuffer());
check(
  'the object is in S3 now and the bytes are exactly the ones sent',
  got.status === 200 && Buffer.compare(Buffer.from(gotBytes), Buffer.from(body)) === 0,
  got.status,
);
check(
  'S3 reports the declared content type',
  got.headers.get('content-type') === 'application/pdf',
  got.headers.get('content-type'),
);

// ── 4. The download route and cross-account isolation ───────────────────────────

section('4. Who can reach the stored document');

const dlLog = await waitFor(
  () =>
    ai`SELECT accessed_by FROM document_access_log WHERE document_id = ${documentId}::uuid AND access_type = 'download'`,
  (x) => x.length >= 1,
);
check(
  'the owner’s download wrote one download access-log row',
  dlLog.length === 1 && dlLog[0]?.accessed_by === owner.credentialId,
  dlLog,
);
check(
  'download response names the declared file and type',
  dl.body.data?.fileName === 'panel.pdf' && dl.body.data?.mimeType === 'application/pdf',
  dl.body.data,
);

r = await http('GET', `/documents/${documentId}/download`, stranger.token, undefined, BASE);
check('another account cannot get a download link → 403', r.status === 403, r);
r = await http('GET', `/documents/${documentId}`, stranger.token, undefined, BASE);
check('another account cannot read the document → 403', r.status === 403, r);
r = await http('GET', `/documents/${documentId}/download`, null, undefined, BASE);
check('download without a token → 401', r.status === 401, r);
r = await http('GET', `/documents/${crypto.randomUUID()}/download`, owner.token, undefined, BASE);
check('download of an unknown id → 404', r.status === 404, r);
r = await http('GET', '/documents', stranger.token, undefined, BASE);
check(
  'the stranger’s list does not contain it',
  r.status === 200 && !(r.body.data ?? []).some((d: { id: string }) => d.id === documentId),
  r.body,
);
r = await http('GET', '/documents', owner.token, undefined, BASE);
const listed = (r.body.data ?? []).find((d: { id: string }) => d.id === documentId);
check(
  'the owner’s list contains it with the declared fields',
  r.status === 200 &&
    listed?.title === row?.title &&
    listed?.file_size === 16 &&
    listed?.mime_type === 'application/pdf',
  listed,
);
const strangerAudit =
  await ai`SELECT 1 FROM document_access_log WHERE document_id = ${documentId}::uuid AND accessed_by = ${stranger.credentialId}::uuid`;
check('the refused stranger left no access-log row', strangerAudit.length === 0);
const [after] =
  await ai`SELECT status, title, file_size FROM documents WHERE id = ${documentId}::uuid`;
check(
  'the stranger’s attempts changed nothing on the row',
  after?.title === row?.title && Number(after?.file_size) === 16,
);

// ── Teardown: this run's own rows ───────────────────────────────────────────────

await ai`DELETE FROM document_access_log WHERE document_id = ${documentId}::uuid`;
await ai`DELETE FROM documents WHERE id = ${documentId}::uuid`;
await finish();
