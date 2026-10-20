/**
 * Report sections, end to end (Week 10, test plan 6.1 – 6.3).
 *
 * Real services, real PostgreSQL, S3 on LocalStack. The narrative writer is the
 * deterministic one (RRO_AI_PROVIDER=rules, the default), so no model is called;
 * the model writer is covered in test/report-sections.test.ts.
 *
 * Needs user-provider :3002, booking :3003, ai-content :3004 (or TEST_BASE_URL), LocalStack.
 *
 *   set -a; source .env; set +a
 *   bun run apps/ai-content-service/test/report-sections.e2e.ts
 */
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import postgres from 'postgres';

const AI = process.env.TEST_BASE_URL ?? 'http://localhost:3004';
const USER_PROVIDER = process.env.USER_PROVIDER_SERVICE_URL ?? 'http://localhost:3002';
const BOOKING = process.env.BOOKING_SERVICE_URL ?? 'http://localhost:3003';
const S3 = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566';
const BUCKET = process.env.S3_DOCUMENTS_BUCKET ?? 'longeny-documents';

const JWT_SECRET = process.env.JWT_ACCESS_SECRET;
if (!JWT_SECRET) {
  console.error('JWT_ACCESS_SECRET missing — did you `source .env`?');
  process.exit(1);
}

const RUN = Date.now().toString(36);
const OWNER = crypto.randomUUID();
const OTHER = crypto.randomUUID();
const PROVIDER = crypto.randomUUID();
const UNBOOKED = crypto.randomUUID();

function token(sub: string, extra: Record<string, unknown> = {}) {
  return jwt.sign(
    {
      sub,
      email: `w10sec-${sub.slice(0, 8)}-${RUN}@longeny.test`,
      role: 'user',
      roles: ['user'],
      permissions: [
        'profiles:read',
        'profiles:write',
        'documents:read',
        'documents:write',
        'bookings:read',
        'bookings:write',
      ],
      jti: crypto.randomUUID(),
      ...extra,
    },
    JWT_SECRET as string,
    { expiresIn: '15m' },
  );
}
const json = { 'Content-Type': 'application/json' };
const providerPerms = ['documents:read', 'documents:write', 'profiles:read', 'bookings:read'];
const H = {
  owner: { Authorization: `Bearer ${token(OWNER)}`, ...json },
  other: { Authorization: `Bearer ${token(OTHER)}`, ...json },
  noRead: {
    Authorization: `Bearer ${token(OWNER, { permissions: ['profiles:read'] })}`,
    ...json,
  },
  provider: {
    Authorization: `Bearer ${token(PROVIDER, { role: 'provider', roles: ['provider'], permissions: providerPerms })}`,
    ...json,
  },
  unbooked: {
    Authorization: `Bearer ${token(UNBOOKED, { role: 'provider', roles: ['provider'], permissions: providerPerms })}`,
    ...json,
  },
  none: json,
};
type Who = keyof typeof H;

let passed = 0;
let failed = 0;
function check(name: string, condition: boolean, detail?: unknown) {
  if (condition) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    const shown = detail === undefined ? '' : ` — ${JSON.stringify(detail)?.slice(0, 700)}`;
    console.log(`  ✗ ${name}${shown}`);
  }
}

async function call(method: string, path: string, who: Who = 'owner', body?: unknown) {
  const profileOnly = path.startsWith('/profiles') && !/\/reports(\?|$|\/)/.test(path);
  const res = await fetch(`${profileOnly ? USER_PROVIDER : AI}${path}`, {
    method,
    headers: H[who],
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, body: parsed };
}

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

async function declare(profileId: string, bytes: Uint8Array) {
  const r = await call('POST', `/profiles/${profileId}/reports`, 'owner', {
    title: `Sections report ${RUN}`,
    fileName: 'panel.pdf',
    fileSize: bytes.byteLength,
    mimeType: 'application/pdf',
    documentType: 'lab_report',
    reportedAt: '2026-09-01',
  });
  return {
    id: r.body?.data?.report?.id as string,
    url: r.body?.data?.upload?.url as string,
    headers: r.body?.data?.upload?.headers as Record<string, string>,
  };
}

async function uploadAndRead(profileId: string, lines: string[]) {
  const bytes = await pdf(lines);
  const rep = await declare(profileId, bytes);
  await fetch(rep.url, { method: 'PUT', headers: rep.headers, body: bytes });
  await call('POST', `/reports/${rep.id}/complete`);
  const until = Date.now() + 20_000;
  let last: any;
  while (Date.now() < until) {
    last = (await call('GET', `/reports/${rep.id}`)).body?.data;
    if (last?.processing_status === 'read' || last?.processing_status === 'failed') break;
    await Bun.sleep(250);
  }
  return { id: rep.id, status: last?.processing_status as string };
}

for (const [name, url] of [
  ['ai-content', `${AI}/health`],
  ['user-provider', `${USER_PROVIDER}/health`],
  ['booking', `${BOOKING}/health`],
  ['S3', `${S3}/_localstack/health`],
] as const) {
  try {
    if (!(await fetch(url)).ok) throw new Error('not ok');
  } catch (err) {
    console.error(`${name} not reachable at ${url} — start it first.\n  ${err}`);
    process.exit(1);
  }
}
await fetch(`${S3}/${BUCKET}`, { method: 'PUT' });

const core = postgres(process.env.CORE_DATABASE_URL as string);
const ai = postgres(process.env.AI_CONTENT_DATABASE_URL as string);
const bookingDb = postgres(process.env.BOOKING_DATABASE_URL as string);

for (const [id, label] of [
  [OWNER, 'owner'],
  [OTHER, 'other'],
] as const) {
  await core`
    INSERT INTO users (auth_id, email, first_name, last_name)
    VALUES (${id}::uuid, ${`w10sec-${label}-${RUN}@longeny.test`}, 'W10', ${label})
    ON CONFLICT (auth_id) DO NOTHING
  `;
}

let r = await call('POST', '/profiles', 'owner', { relation: 'father', firstName: `Dad-${RUN}` });
const dad: string = r.body?.data?.id;
check('fixture: the owner adds their father', r.status === 201 && Boolean(dad), r);

const reportIds: string[] = [];
let bookingId = '';

try {
  // ── Setup ──────────────────────────────────────────────────────────────────
  const rep = await uploadAndRead(dad, LAB_LINES);
  reportIds.push(rep.id);
  check('fixture: the report is read', rep.status === 'read', rep);
  const early = await declare(dad, await pdf(LAB_LINES));
  reportIds.push(early.id);
  const empty = await uploadAndRead(dad, BLANK_LINES);
  reportIds.push(empty.id);
  check('fixture: a read report with no values', empty.status === 'read', empty);

  // ── Refusals before anything is written ────────────────────────────────────
  console.log('\n6.0 Generate — who is refused, and before what');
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

  // ── 6.1 One row per section, with order and type ───────────────────────────
  console.log('\n6.1 The narrative run writes one row per section, with order and type');
  r = await gen(rep.id, 'owner');
  const made: any[] = r.body?.data ?? [];
  check('200 with the sections', r.status === 200 && made.length >= 4, r);
  const rows = await ai`
    SELECT id, section_type, sort_order, marker_code, title, body, severity, model, prompt_version, profile_id
      FROM report_sections WHERE document_id = ${rep.id}::uuid ORDER BY sort_order`;
  check('one row per returned section', rows.length === made.length, {
    rows: rows.length,
    made: made.length,
  });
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
  check(
    'a marker card exists for HbA1c',
    rows.some((x) => x.section_type === 'marker_card' && x.marker_code === 'hba1c'),
  );
  check('no red flag is written by rules', !rows.some((x) => x.section_type === 'red_flag'));

  const firstIds = new Set(rows.map((x) => x.id));
  r = await gen(rep.id, 'owner');
  const again = await ai`SELECT id FROM report_sections WHERE document_id = ${rep.id}::uuid`;
  check(
    'running it again replaces the rows, never doubles them',
    r.status === 200 && again.length === rows.length && again.every((x) => !firstIds.has(x.id)),
    { before: rows.length, after: again.length },
  );

  // ── 6.2 Filter by type, data only ──────────────────────────────────────────
  console.log('\n6.2 GET /reports/:id/sections?type= returns that type only, data only');
  r = await call('GET', `/reports/${rep.id}/sections?type=flag`);
  const flags: any[] = r.body?.data ?? [];
  check('200, an array', r.status === 200 && Array.isArray(r.body?.data), r);
  check(
    'only flags, and at least one',
    flags.length > 0 && flags.every((x) => x.section_type === 'flag'),
    flags,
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
  const all: any[] = r.body?.data ?? [];
  check(
    'no filter: everything, in order',
    all.length === rows.length && all.every((x, i) => x.sort_order === i),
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

  // ── 6.3 Cross-account 404; provider access via the resolver ────────────────
  console.log('\n6.3 Cross-account 404; provider access through the resolver');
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

  const booked = await fetch(`${BOOKING}/bookings`, {
    method: 'POST',
    headers: { ...H.owner, 'X-Active-Profile-Id': dad },
    body: JSON.stringify({
      providerId: PROVIDER,
      sessionType: 'consultation',
      startTime: new Date(Date.now() + 86_400_000).toISOString(),
      endTime: new Date(Date.now() + 90_000_000).toISOString(),
      timezone: 'Asia/Kolkata',
    }),
  });
  bookingId = ((await booked.json()) as any)?.data?.id ?? '';
  check('fixture: the family books the provider for the father', booked.status === 201, bookingId);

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

  // ── PHI audit ──────────────────────────────────────────────────────────────
  console.log('\nAudit — every read and generate leaves a row');
  await Bun.sleep(500);
  const audit = await ai`
    SELECT action, actor_id, success, status_code, profile_id FROM phi_access_log
     WHERE resource_id = ${rep.id} AND action LIKE 'report_sections.%'`;
  const has = (action: string, actor: string, status: number) =>
    audit.some((a) => a.action === action && a.actor_id === actor && a.status_code === status);
  check('owner read audited', has('report_sections.list', OWNER, 200), audit.length);
  check('owner generate audited', has('report_sections.generate', OWNER, 200));
  check('provider read audited', has('report_sections.list', PROVIDER, 200));
  check('a refused stranger is audited too', has('report_sections.list', OTHER, 404));
  check(
    'audit rows name the father’s profile',
    audit.filter((a) => a.status_code === 200).every((a) => a.profile_id === dad),
  );
} finally {
  if (reportIds.length > 0) {
    const ids = reportIds.filter(Boolean);
    await ai`DELETE FROM report_sections WHERE document_id IN ${ai(ids)}`;
    await ai`DELETE FROM biomarker_readings WHERE document_id IN ${ai(ids)}`;
    await ai`DELETE FROM report_pages WHERE document_id IN ${ai(ids)}`;
    await ai`DELETE FROM documents WHERE id IN ${ai(ids)}`;
  }
  if (bookingId) await bookingDb`DELETE FROM bookings WHERE id = ${bookingId}::uuid`;
  if (dad) await fetch(`${USER_PROVIDER}/profiles/${dad}`, { method: 'DELETE', headers: H.owner });
  await core.end();
  await ai.end();
  await bookingDb.end();
}

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed === 0 ? 0 : 1);
