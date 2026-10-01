/**
 * Lab values and benchmarks, end to end (Week 9).
 *
 * Real services, real PostgreSQL, S3 on LocalStack. OCR is the `fake` provider.
 * The sample report has a clean text layer, so the parser reads it and the model
 * is never called: the model path is exercised separately (test/live).
 *
 * Needs gateway, user-provider :3002, booking :3003, ai-content :3004, LocalStack.
 *
 *   set -a; source .env; set +a
 *   GATEWAY_URL=http://localhost:3010 bun run apps/ai-content-service/test/biomarkers.e2e.ts
 */
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import postgres from 'postgres';

const GATEWAY = `${process.env.GATEWAY_URL ?? 'http://localhost:3000'}/api/v1`;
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
      email: `w9bio-${sub.slice(0, 8)}-${RUN}@longeny.test`,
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
  readOnly: {
    Authorization: `Bearer ${token(OWNER, { permissions: ['profiles:read', 'documents:read'] })}`,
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

let via = AI;
async function call(method: string, path: string, who: Who = 'owner', body?: unknown) {
  const profileOnly =
    path.startsWith('/profiles') && !/\/(reports|benchmarks|readings)(\?|$|\/)/.test(path);
  const base = via === GATEWAY ? GATEWAY : profileOnly ? USER_PROVIDER : AI;
  const res = await fetch(`${base}${path}`, {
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

// ── Fixture report: a clean text layer ───────────────────────────────────────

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

async function declare(profileId: string, bytes: Uint8Array, who: Who = 'owner') {
  const r = await call('POST', `/profiles/${profileId}/reports`, who, {
    title: `Biomarker report ${RUN}`,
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
    status: r.status,
  };
}
const put = async (d: { url: string; headers: Record<string, string> }, bytes: Uint8Array) =>
  (await fetch(d.url, { method: 'PUT', headers: d.headers, body: bytes })).status;

async function waitRead(id: string, ms = 20_000) {
  const until = Date.now() + ms;
  let last: any;
  while (Date.now() < until) {
    last = (await call('GET', `/reports/${id}`)).body?.data;
    if (last && (last.processing_status === 'read' || last.processing_status === 'failed'))
      return last;
    await Bun.sleep(250);
  }
  return last;
}

// ── Preflight ────────────────────────────────────────────────────────────────

for (const [name, url] of [
  ['gateway', `${GATEWAY.replace('/api/v1', '')}/health/live`],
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
    VALUES (${id}::uuid, ${`w9bio-${label}-${RUN}@longeny.test`}, 'W9', ${label})
    ON CONFLICT (auth_id) DO NOTHING
  `;
}

let r = await call('POST', '/profiles', 'owner', { relation: 'father', firstName: `Dad-${RUN}` });
const dad: string = r.body?.data?.id;
check('fixture: the owner adds their father', r.status === 201 && Boolean(dad), r);
r = await call('GET', '/profiles', 'other');
const otherSelf: string = r.body?.data?.find((p: any) => p.is_self)?.id;

await core`
  INSERT INTO rro_state (profile_id, current_state) VALUES (${dad}::uuid, 'reverse'::rro_state_value)
  ON CONFLICT (profile_id) DO UPDATE SET current_state = EXCLUDED.current_state
`;
const stageOf = async () =>
  (await core`SELECT current_state FROM rro_state WHERE profile_id = ${dad}::uuid`)[0]
    ?.current_state;

const reportIds: string[] = [];
let bookingId = '';

try {
  // ── 1. Setup: a read report ────────────────────────────────────────────────

  console.log('\n1. A report with a text layer is uploaded and read');
  const bytes = await pdf(LAB_LINES);
  const rep = await declare(dad, bytes);
  reportIds.push(rep.id);
  await put(rep, bytes);
  await call('POST', `/reports/${rep.id}/complete`);
  const read = await waitRead(rep.id);
  check('the report is read', read?.processing_status === 'read', read);

  const early = await declare(dad, bytes);
  reportIds.push(early.id);

  // ── 2. Refusals before extraction ──────────────────────────────────────────

  console.log('\n2. Extraction — who is refused, and before what');
  const refused = async (label: string, who: Who, id: string, expect: number) => {
    const res = await call('POST', `/reports/${id}/extract`, who);
    check(`${label} → ${expect}`, res.status === expect, res);
  };
  await refused('no token', 'none', rep.id, 401);
  await refused('a token without documents:write', 'readOnly', rep.id, 403);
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
  const [{ n: none }] =
    await ai`SELECT count(*)::int AS n FROM biomarker_readings WHERE profile_id = ${dad}::uuid`;
  check('none of those saved a reading', none === 0, none);

  // ── 3. Extraction ──────────────────────────────────────────────────────────

  console.log('\n3. The owner extracts — through the gateway');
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

  via = AI;
  r = await call('GET', `/reports/${rep.id}/readings`);
  const readings: any[] = r.body?.data ?? [];
  check('readings are listed for the report', r.status === 200 && readings.length >= 4, r);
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

  console.log('\n   Running it again changes nothing');
  const before = (
    await ai`SELECT count(*)::int AS n FROM biomarker_readings WHERE profile_id = ${dad}::uuid`
  )[0]?.n;
  r = await call('POST', `/reports/${rep.id}/extract`);
  const after = (
    await ai`SELECT count(*)::int AS n FROM biomarker_readings WHERE profile_id = ${dad}::uuid`
  )[0]?.n;
  check('a second extraction saves nothing new', r.status === 202 && after === before, {
    before,
    after,
    body: r.body,
  });

  // ── 4. Cross-tenant ────────────────────────────────────────────────────────

  console.log('\n4. Every read, against every kind of stranger');
  const readingId: string = hba1c?.id;
  const paths = [
    `/reports/${rep.id}/readings`,
    `/profiles/${dad}/benchmarks`,
    `/profiles/${dad}/readings`,
    `/profiles/${dad}/readings?marker=hba1c`,
  ];
  for (const p of paths) {
    r = await call('GET', p, 'other');
    check(
      `another account: GET ${p.replace(dad, ':p').replace(rep.id, ':r')} → 404`,
      r.status === 404,
      r,
    );
    r = await call('GET', p, 'unbooked');
    check('an unbooked provider: same → 404', r.status === 404, r);
    r = await call('GET', p, 'none');
    check('no token: same → 401', r.status === 401, r);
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
  for (const [method, path] of [
    ['PATCH', `/readings/${readingId}`],
    ['POST', `/readings/${readingId}/confirm`],
    ['POST', `/readings/${readingId}/reject`],
  ] as const) {
    for (const who of ['other', 'unbooked'] as const) {
      r = await call(method, path, who, method === 'PATCH' ? { value: 5 } : undefined);
      check(
        `${who}: ${method} ${path.split('/').pop() === readingId ? 'reading' : path.split('/').pop()} → 404`,
        r.status === 404,
        r,
      );
    }
  }

  // ── 5. The table API ───────────────────────────────────────────────────────

  console.log('\n5. The table API — latest value per marker, by panel');
  r = await call('GET', `/profiles/${dad}/benchmarks`);
  const panels: any[] = r.body?.data?.panels ?? [];
  const diabetes = panels.find((p) => p.panel === 'Diabetes');
  check('200 and grouped by panel', r.status === 200 && Boolean(diabetes), r.body?.data);
  check(
    'the diabetes markers are under Diabetes',
    (diabetes?.markers?.length ?? 0) >= 4,
    diabetes?.markers?.map((m: any) => m.marker_code),
  );
  r = await call('GET', `/profiles/${dad}/benchmarks?panel=Diabetes`);
  check(
    'panel filter narrows',
    r.status === 200 && r.body?.data?.panels?.length === 1,
    r.body?.data?.panels?.map((p: any) => p.panel),
  );
  r = await call('GET', `/profiles/${dad}/benchmarks?sex=other`);
  check('an invalid sex → 400', r.status === 400, r);
  r = await call('GET', `/profiles/${dad}/benchmarks?bogus=1`);
  check('an unknown query key is ignored, not an error', r.status === 200, r.status);
  r = await call('GET', `/profiles/${dad}/readings?marker=hba1c`);
  check(
    'history by marker',
    r.status === 200 && r.body?.data?.every((x: any) => x.marker_code === 'hba1c'),
    r,
  );
  r = await call('GET', `/profiles/${dad}/readings?marker=NOT-A-CODE`);
  check('a malformed marker → 400', r.status === 400, r);

  // ── 6. Reference data ──────────────────────────────────────────────────────

  console.log('\n6. The client’s reference tiers');
  r = await call('GET', '/biomarkers/panels');
  check(
    'panels listed',
    r.status === 200 && r.body?.data?.some((p: any) => p.panel === 'Diabetes'),
    r,
  );
  r = await call('GET', '/biomarkers/reference?panel=Diabetes');
  const hbRef = r.body?.data?.find((x: any) => x.marker_code === 'hba1c');
  check(
    'HbA1c has five tiers, lowest value first',
    hbRef?.tiers?.length === 5 && hbRef?.review_status === 'ok',
    hbRef,
  );
  r = await call('GET', '/biomarkers/reference');
  const flagged = r.body?.data?.filter((x: any) => x.review_status === 'needs_review') ?? [];
  check(
    'ambiguous rows are flagged with a reason, not fixed',
    flagged.length > 0 && flagged.every((x: any) => x.review_note),
    flagged.length,
  );
  r = await call('GET', '/biomarkers/panels', 'none');
  check('reference data needs a token', r.status === 401, r);

  // ── 7. Clinical decisions ──────────────────────────────────────────────────

  console.log('\n7. Confirm, reject, correct — a booked provider only');
  r = await call('POST', `/readings/${readingId}/confirm`, 'owner');
  check('the owning account cannot confirm its own reading → 403', r.status === 403, r);
  r = await call('PATCH', `/readings/${readingId}`, 'owner', { value: 5 });
  check('…nor correct it → 403', r.status === 403, r);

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
  const [old] =
    await ai`SELECT value, status FROM biomarker_readings WHERE id = ${readingId}::uuid`;
  check(
    'the original is kept, unedited',
    Number(old?.value) === 6.2 && old?.status === 'proposed',
    old,
  );
  r = await call('GET', `/profiles/${dad}/readings?marker=hba1c`);
  check(
    'history shows only the latest version',
    r.body?.data?.length === 1 && r.body?.data?.[0]?.id === fixed?.id,
    r.body?.data?.map((x: any) => x.id),
  );
  r = await call('POST', `/readings/${readingId}/confirm`, 'provider');
  check('the superseded reading can no longer be decided → 404', r.status === 404, r);

  const fbsId: string = readings.find((x) => x.printed_name === 'Fasting Blood Sugar')?.id;
  r = await call('POST', `/readings/${fbsId}/confirm`, 'provider');
  check(
    'confirm a proposed reading → 200 confirmed',
    r.status === 200 && r.body?.data?.status === 'confirmed' && r.body?.data?.provisional === false,
    r,
  );
  r = await call('POST', `/readings/${fbsId}/confirm`, 'provider');
  check('confirm again → 409', r.status === 409, r);
  r = await call('POST', `/readings/${fbsId}/reject`, 'provider');
  check('reject a confirmed reading → 409', r.status === 409, r);

  const insId: string = readings.find((x) => x.printed_name === 'Insulin - Fasting')?.id;
  r = await call('POST', `/readings/${insId}/reject`, 'provider');
  check(
    'reject a proposed reading → 200',
    r.status === 200 && r.body?.data?.status === 'rejected',
    r,
  );
  r = await call('GET', `/profiles/${dad}/benchmarks`);
  const all = (r.body?.data?.panels ?? []).flatMap((p: any) => p.markers);
  check(
    'a rejected reading disappears from benchmarks',
    !all.some((m: any) => m.id === insId),
    all.map((m: any) => m.marker_code),
  );

  // ── 8. Database rules ──────────────────────────────────────────────────────

  console.log('\n8. Rules the database enforces on its own');
  const trial = async (label: string, run: () => Promise<unknown>) => {
    try {
      await run();
      check(label, false, 'was accepted');
    } catch {
      check(label, true);
    }
  };
  await trial(
    'a reading with no source document is refused',
    () =>
      ai`INSERT INTO biomarker_readings (profile_id, printed_name, raw_value, value, unit, entry_method, created_by_auth_id)
       VALUES (${dad}::uuid, 'x', '1', 1, 'u', 'manual', ${OWNER}::uuid)`,
  );
  await trial(
    'an extracted reading with no page or snippet is refused',
    () =>
      ai`INSERT INTO biomarker_readings (profile_id, document_id, printed_name, raw_value, value, unit, entry_method, created_by_auth_id)
       VALUES (${dad}::uuid, ${rep.id}::uuid, 'x', '1', 1, 'u', 'extracted', ${OWNER}::uuid)`,
  );
  await trial(
    'an unmapped reading cannot be confirmed',
    () =>
      ai`INSERT INTO biomarker_readings (profile_id, document_id, printed_name, raw_value, value, unit, entry_method, status, reviewed_at, created_by_auth_id)
       VALUES (${dad}::uuid, ${rep.id}::uuid, 'x', '1', 1, 'u', 'manual', 'confirmed', now(), ${OWNER}::uuid)`,
  );
  await trial(
    'a model reading with no model or prompt version is refused',
    () =>
      ai`INSERT INTO biomarker_readings (profile_id, document_id, page_number, source_snippet, printed_name, marker_code, raw_value, value, unit, entry_method, extraction_method, created_by_auth_id)
       VALUES (${dad}::uuid, ${rep.id}::uuid, 1, 's', 'x', 'hba1c', '1', 1, 'u', 'extracted', 'model', ${OWNER}::uuid)`,
  );
  await trial(
    'two readings cannot supersede the same one',
    () =>
      ai`INSERT INTO biomarker_readings (profile_id, document_id, printed_name, marker_code, raw_value, value, unit, entry_method, status, reviewed_at, created_by_auth_id, supersedes_id)
       VALUES (${dad}::uuid, ${rep.id}::uuid, 'x', 'hba1c', '1', 1, 'u', 'manual', 'confirmed', now(), ${OWNER}::uuid, ${readingId}::uuid)`,
  );

  // ── 9. Audit ───────────────────────────────────────────────────────────────

  console.log('\n9. The audit trail');
  await Bun.sleep(400);
  const audit = await ai`
    SELECT action, success, profile_id FROM phi_access_log
     WHERE profile_id = ${dad}::uuid AND action LIKE 'readings.%'
  `;
  const actions = new Set(audit.map((a: any) => a.action));
  for (const a of [
    'readings.extract',
    'readings.report',
    'readings.benchmarks',
    'readings.history',
    'readings.confirm',
    'readings.correct',
  ]) {
    check(`${a} is recorded`, actions.has(a), [...actions]);
  }
  check(
    'refused attempts are recorded too, against the father',
    audit.some((a: any) => a.success === false),
    audit.length,
  );

  // ── 10. Care stage ─────────────────────────────────────────────────────────

  console.log('\n10. A benchmark never moves a person between stages');
  check(
    'the father is still in the stage he started in',
    (await stageOf()) === 'reverse',
    await stageOf(),
  );

  // ── 11. Gateway ────────────────────────────────────────────────────────────

  console.log('\n11. Through the gateway');
  via = GATEWAY;
  r = await call('GET', `/profiles/${dad}/benchmarks`);
  check('benchmarks reachable', r.status === 200, r);
  r = await call('GET', `/reports/${rep.id}/readings`);
  check('report readings reachable', r.status === 200, r);
  r = await call('GET', '/biomarkers/panels');
  check('reference reachable', r.status === 200, r);
  r = await call('POST', `/readings/${fbsId}/confirm`, 'other');
  check('a stranger through the gateway → 404', r.status === 404, r);
  const internal = await fetch(`${GATEWAY}/internal/reports/${rep.id}/extract`, {
    method: 'POST',
    headers: H.owner,
    body: JSON.stringify({}),
  });
  check(
    'the signed internal route is not reachable through the gateway',
    internal.status === 404,
    internal.status,
  );
  via = AI;
  const direct = await fetch(`${AI}/internal/reports/${rep.id}/extract`, {
    method: 'POST',
    headers: H.owner,
    body: JSON.stringify({ profileId: dad, actorAuthId: OWNER }),
  });
  check(
    'the internal route refuses an unsigned call',
    direct.status === 401 || direct.status === 403,
    direct.status,
  );

  // ── 12. A deleted report ───────────────────────────────────────────────────

  console.log('\n12. A removed report');
  r = await call('DELETE', `/reports/${rep.id}`);
  check('the owner removes the report', r.status === 204, r);
  r = await call('POST', `/reports/${rep.id}/extract`);
  check('extraction on a removed report → 404', r.status === 404, r);
  r = await call('GET', `/reports/${rep.id}/readings`);
  check('its readings are gone too → 404', r.status === 404, r);
} finally {
  if (reportIds.length > 0) {
    await ai`DELETE FROM biomarker_readings WHERE document_id IN ${ai(reportIds.filter(Boolean))}`;
    await ai`DELETE FROM report_pages WHERE document_id IN ${ai(reportIds.filter(Boolean))}`;
    await ai`DELETE FROM documents WHERE id IN ${ai(reportIds.filter(Boolean))}`;
  }
  if (bookingId) await bookingDb`DELETE FROM bookings WHERE id = ${bookingId}::uuid`;
  if (dad) await fetch(`${USER_PROVIDER}/profiles/${dad}`, { method: 'DELETE', headers: H.owner });
  await core.end();
  await ai.end();
  await bookingDb.end();
}

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed === 0 ? 0 : 1);
