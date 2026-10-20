/**
 * Usage metering over HTTP (Week 9, M-W9-2) — on the testing improvement principle
 * (prep/testing/README.md): zero mock, zero stub, zero seeding.
 *
 * What is real here: accounts (auth register + login), the profile (user-provider), two scanned
 * reports declared, uploaded to LocalStack S3 and read by the running service, which writes its
 * own OCR usage rows. OCR is the `fake` provider locally: those pages are recorded with provider
 * 'fake' and cost 0, shown as `fakePages`, and never part of a cost total (P-W11-10). Against a real
 * Textract the same checks expect provider 'textract' and $0.015 a page. Every usage figure the internal routes return is cross-checked against
 * the `ai_usage` rows and the aggregate views.
 *
 * NOT here: model-call rows. Only the Bedrock providers write `kind = 'model'` rows, and a local
 * run never calls Bedrock. They used to be INSERTed by this suite (seeding), which the principle
 * forbids. Their recording is covered by usage-metering.test.ts and, against the real model, by
 * real-pipeline.e2e.ts (which checks the rows it produces and their cost).
 *
 *   set -a; source .env; set +a
 *   GATEWAY_URL=http://localhost:3000 bun run apps/ai-content-service/test/usage.e2e.ts
 */
import { signRequest } from '@longeny/middleware';

import type { Json } from '../../../testing/real-api.js';

// The shared toolkit reads TEST_BASE_URL as "the service under test" and uses it for user-provider
// calls. Here the service under test is ai-content, so the toolkit is pointed at user-provider and
// the ai-content base is kept aside.
const AIB = process.env.TEST_BASE_URL ?? 'http://localhost:3004';
process.env.TEST_BASE_URL = process.env.USER_PROVIDER_URL ?? 'http://localhost:3002';
const {
  HMAC_SECRET,
  UP,
  check,
  createProfile,
  db,
  deactivateProfile,
  expectRevoked,
  finish,
  http,
  register,
  requireServices,
  section,
  waitFor,
} = await import('../../../testing/real-api.js');
const { ONE_PIXEL_PNG, declareReport, putBytes, waitReport } = await import(
  './support/real-reports.js'
);

const GATEWAY = `${process.env.GATEWAY_URL ?? 'http://localhost:3000'}/api/v1`;
const S3 = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566';
const BUCKET = process.env.S3_DOCUMENTS_BUCKET ?? 'longeny-documents';

await requireServices([
  ['user-provider', UP],
  ['ai-content', AIB],
]);
try {
  const gw = await fetch(`${GATEWAY.replace('/api/v1', '')}/health/live`);
  if (!gw.ok) throw new Error(String(gw.status));
} catch (e) {
  console.error(`gateway not reachable: ${e}`);
  process.exit(1);
}
await fetch(`${S3}/${BUCKET}`, { method: 'PUT' }); // infrastructure: the bucket exists

const ai = db('AI_CONTENT_DATABASE_URL');
const startedAt = new Date(Date.now() - 2000);

/** An internal call, signed over path + query like every real service client. */
async function internal(path: string, headers?: Record<string, string>) {
  const res = await fetch(`${AIB}${path}`, {
    headers: headers ?? signRequest('w9-usage-e2e', HMAC_SECRET, 'GET', path, ''),
  });
  const text = await res.text();
  let parsed: Json = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}
const near = (a: unknown, b: number) => Math.abs(Number(a) - b) < 1e-9;
// Set after the first upload: the provider the service really used, read from its own rows.
let FAKE = false;
const PRICE = () => (FAKE ? 0 : 0.015);

// ── setup: real accounts and a real profile ─────────────────────────────────────

const owner = await register('usage', 'w9usage');
const other = await register('usage-other', 'w9usage');
const dadP = await createProfile(owner.token, 'Dad');
const dad = dadP.id;
const emptyP = await createProfile(owner.token, 'Empty');
check('fixture: two profiles exist for the owner', Boolean(dad && emptyP.id));

const reportIds: string[] = [];

section('1. Two scanned reports are read; the service meters its own OCR');
// A one-page image: goes to OCR, so exactly one page is sent per report.
const makeScan = async (title: string) => {
  const d = await declareReport(GATEWAY, owner.token, dad, ONE_PIXEL_PNG, 'image/png', {
    title,
    fileName: 'scan.png',
    reportedAt: '2026-09-01',
  });
  reportIds.push(d.id);
  check(`${title}: declare the upload`, d.status === 201 && Boolean(d.id), d.body);
  check(`${title}: upload the bytes`, (await putBytes(d, ONE_PIXEL_PNG)) === 200);
  const c = await http('POST', `/reports/${d.id}/complete`, owner.token, undefined, GATEWAY);
  check(`${title}: confirmed`, c.status === 200, c);
  const rep = await waitReport(GATEWAY, owner.token, d.id);
  check(`${title}: the report is read`, rep?.processing_status === 'read', rep);
  return d.id;
};
const titleA = `Usage A ${owner.credentialId.slice(0, 6)}`;
const titleB = `Usage B ${owner.credentialId.slice(0, 6)}`;
const reportA = await makeScan(titleA);
const reportB = await makeScan(titleB);

const usageRows = await waitFor(
  () => ai`SELECT * FROM ai_usage WHERE document_id IN (${reportA}::uuid, ${reportB}::uuid)`,
  (x) => x.length >= 2,
);
check('exactly one metering row per report', usageRows.length === 2, usageRows.length);
FAKE = usageRows[0]?.provider === 'fake';
check(
  'both rows name their provider, and it is the configured OCR (fake locally, textract when real)',
  usageRows.every((x) => x.provider === usageRows[0]?.provider) &&
    (process.env.REPORT_OCR_PROVIDER === undefined ||
      usageRows[0]?.provider === process.env.REPORT_OCR_PROVIDER),
  { providers: usageRows.map((x) => x.provider), env: process.env.REPORT_OCR_PROVIDER },
);
for (const id of [reportA, reportB]) {
  const row = usageRows.find((x) => x.document_id === id);
  check(
    `${id.slice(0, 8)}: a textract row — 1 page, status ok, purpose report_ocr, no model fields`,
    row?.kind === 'textract' &&
      row?.pages === 1 &&
      row?.status === 'ok' &&
      row?.purpose === 'report_ocr' &&
      row?.model_id === null &&
      Number(row?.input_tokens ?? 0) === 0 &&
      Number(row?.output_tokens ?? 0) === 0 &&
      row?.error_code === null,
    row,
  );
  check(
    `${id.slice(0, 8)}: cost stored (fake OCR $0, Textract $0.015), tied to the father’s profile`,
    near(row?.cost_usd, PRICE()) && row?.profile_id === dad,
    row,
  );
  check(
    `${id.slice(0, 8)}: the actor is recorded as an id only (or the system)`,
    row?.actor_auth_id === null || row?.actor_auth_id === owner.credentialId,
    row?.actor_auth_id,
  );
}

section('2. A report’s usage, over the signed internal route');
let u = await internal(`/internal/usage/reports/${reportA}`);
check('signed call → 200', u.status === 200 && u.body.success === true, u);
const d = u.body?.data;
const [viewA] = await ai`SELECT * FROM ai_usage_by_report WHERE document_id = ${reportA}::uuid`;
check(
  'one OCR page: a fake page is fakePages with no cost; a Textract page is textractPages at $0.015',
  d?.textractPages === (FAKE ? 0 : 1) &&
    d?.fakePages === (FAKE ? 1 : 0) &&
    near(d?.textractCostUsd, PRICE()),
  d,
);
check(
  'no model calls; total equals the paid OCR cost (so a fake page is never in a cost total)',
  d?.modelCalls === 0 &&
    near(d?.totalCostUsd, PRICE()) &&
    d?.failedCalls === 0 &&
    d?.unpricedCalls === 0,
  d,
);
check(
  'every figure equals the ai_usage_by_report view row',
  d?.reportId === reportA &&
    d?.textractPages === Number(viewA?.textract_pages) &&
    near(d?.textractCostUsd, Number(viewA?.textract_cost_usd)) &&
    near(d?.totalCostUsd, Number(viewA?.total_cost_usd)) &&
    d?.fakePages === Number(viewA?.fake_pages) &&
    d?.modelCalls === Number(viewA?.model_calls) &&
    new Date(d?.firstAt).getTime() === new Date(viewA?.first_at).getTime() &&
    new Date(d?.lastAt).getTime() === new Date(viewA?.last_at).getTime(),
  { d, viewA },
);
check(
  'the response says which price list it used',
  typeof d?.pricingVersion === 'string' && d.pricingVersion.length > 0,
  d,
);
check(
  'numbers only: no text, no file name, no title',
  !JSON.stringify(u.body).includes('scan.png') && !JSON.stringify(u.body).includes('Usage '),
  u.body,
);

section('3. The profile and the whole system');
const since = startedAt.toISOString();
u = await internal(`/internal/usage/profiles/${dad}?since=${encodeURIComponent(since)}`);
check('profile usage → 200', u.status === 200, u);
const tot = u.body?.data?.totals;
check(
  'profile total = both reports (paid cost 2 x price, 2 pages split into textract / fake, 0 model calls)',
  near(tot?.totalCostUsd, 2 * PRICE()) &&
    tot?.textractPages === (FAKE ? 0 : 2) &&
    tot?.fakePages === (FAKE ? 2 : 0) &&
    tot?.modelCalls === 0 &&
    tot?.failedCalls === 0,
  u.body,
);
const [sumDb] =
  await ai`SELECT coalesce(sum(cost_usd) FILTER (WHERE provider <> 'fake'), 0)::float8 AS c,
                   coalesce(sum(pages) FILTER (WHERE provider <> 'fake'), 0)::int AS p,
                   coalesce(sum(pages) FILTER (WHERE provider = 'fake'), 0)::int AS f
            FROM ai_usage WHERE profile_id = ${dad}::uuid`;
check(
  'and equals the sum of the paid ai_usage rows, with fake pages counted apart',
  near(tot?.totalCostUsd, sumDb?.c) &&
    tot?.textractPages === sumDb?.p &&
    tot?.fakePages === sumDb?.f,
  { tot, sumDb },
);
check(
  'one day of usage, today',
  u.body?.data?.perDay?.length === 1 &&
    u.body.data.perDay[0].day === new Date().toISOString().slice(0, 10),
  u.body?.data?.perDay,
);
check(
  'profile id echoed, since echoed',
  u.body?.data?.profileId === dad && u.body?.data?.since === since,
  u.body?.data,
);

u = await internal(`/internal/usage/profiles/${emptyP.id}?since=${encodeURIComponent(since)}`);
check(
  'a profile with no usage → 200 with zeros and no days',
  u.status === 200 && u.body?.data?.totals?.totalCostUsd === 0 && u.body.data.perDay.length === 0,
  u.body,
);
u = await internal(
  `/internal/usage/profiles/${dad}?since=${encodeURIComponent(new Date(Date.now() + 86_400_000 * 2).toISOString())}`,
);
check(
  'a since in the future excludes today’s usage',
  u.status === 200 && u.body?.data?.perDay?.length === 0,
  u.body,
);

u = await internal(`/internal/usage/summary?since=${encodeURIComponent(since)}`);
check('summary → 200', u.status === 200, u);
const [kindDb] =
  await ai`SELECT count(*)::int AS calls, coalesce(sum(pages), 0)::int AS pages FROM ai_usage WHERE kind = 'textract' AND provider <> 'fake' AND occurred_at >= ${since}::timestamptz`;
const [fakeDb] =
  await ai`SELECT coalesce(sum(pages), 0)::int AS pages, count(*)::int AS calls FROM ai_usage WHERE provider = 'fake' AND occurred_at >= ${since}::timestamptz`;
const [paidDb] =
  await ai`SELECT coalesce(sum(cost_usd), 0)::float8 AS c FROM ai_usage WHERE provider <> 'fake' AND occurred_at >= ${since}::timestamptz`;
const tx = (u.body?.data?.byKind ?? []).find((k: Json) => k.kind === 'textract');
if (FAKE) {
  check(
    'summary: fake pages are NOT in the textract kind or its cost; they are fakePages / the fake provider',
    // Other suites may be writing paid rows at the same time, so the paid side is compared with
    // the database, never with a constant; the fake side must show at least this run's two pages.
    (tx?.pages ?? 0) === kindDb?.pages &&
      u.body?.data?.fakePages >= 2 &&
      u.body.data.fakePages <= fakeDb?.pages + 5 &&
      u.body.data.fakeCalls >= 2 &&
      (u.body.data.byProvider ?? []).some(
        (p: Json) =>
          p.provider === 'fake' && p.kind === 'textract' && p.pages >= 2 && p.costUsd === 0,
      ),
    {
      tx,
      kindDb,
      fake: { pages: u.body?.data?.fakePages, calls: u.body?.data?.fakeCalls },
      fakeDb,
    },
  );
} else {
  check(
    'summary splits cost by kind; textract covers at least these two pages',
    typeof u.body?.data?.costUsdByKind?.textract === 'number' &&
      u.body.data.costUsdByKind.textract >= 0.03 - 1e-9 &&
      tx?.calls >= 2 &&
      tx?.pages >= 2 &&
      tx?.calls <= kindDb?.calls + 5 &&
      tx?.pages <= kindDb?.pages + 5,
    { tx, kindDb },
  );
}
check(
  'summary total counts paid rows only: it equals the database sum over provider <> fake (within concurrent writes)',
  Math.abs(Number(u.body?.data?.totalCostUsd) - paidDb?.c) < 0.05 &&
    (u.body?.data?.byProvider ?? [])
      .filter((p: Json) => p.provider === 'fake')
      .every((p: Json) => p.costUsd === 0),
  { total: u.body?.data?.totalCostUsd, paidDb },
);
check(
  'summary has failures as a list and the total as a number',
  Array.isArray(u.body?.data?.failures) && typeof u.body?.data?.totalCostUsd === 'number',
  u.body?.data,
);
check(
  'this run’s two metering rows are both ok, so they add no failure of their own',
  usageRows.every((x) => x.status === 'ok'),
);

section('4. Refusals');
check('unsigned → 401', (await internal(`/internal/usage/reports/${reportA}`, {})).status === 401);
const wrong = signRequest(
  'w9-usage-e2e',
  'wrong-secret-wrong-secret-wrong-secret',
  'GET',
  '/internal/usage/summary',
  '',
);
check('wrong secret → 401', (await internal('/internal/usage/summary', wrong)).status === 401);
check(
  'a user token is not a signature → 401',
  (await internal('/internal/usage/summary', { Authorization: `Bearer ${owner.token}` })).status ===
    401,
);
const signedForOther = signRequest(
  'w9-usage-e2e',
  HMAC_SECRET,
  'GET',
  '/internal/usage/summary',
  '',
);
check(
  'a signature for another path → 401',
  (await internal(`/internal/usage/reports/${reportA}`, signedForOther)).status === 401,
);
const oldTs = signRequest('w9-usage-e2e', HMAC_SECRET, 'GET', '/internal/usage/summary', '');
const stale = { ...oldTs, 'X-Timestamp': String(Date.now() - 3_600_000) };
check(
  'a stale timestamp (signature no longer matches) → 401',
  (await internal('/internal/usage/summary', stale)).status === 401,
);
check(
  'a since that is not a date → 400, not "everything"',
  (await internal('/internal/usage/summary?since=yesterday')).status === 400,
);
check(
  'profile route: a since that is not a date → 400',
  (await internal(`/internal/usage/profiles/${dad}?since=yesterday`)).status === 400,
);
check(
  'unknown report → 404',
  (await internal(`/internal/usage/reports/${crypto.randomUUID()}`)).status === 404,
);
check(
  'a non-uuid report id → 4xx',
  (await internal('/internal/usage/reports/not-a-uuid')).status >= 400,
);
check(
  'a non-uuid profile id → 4xx',
  (await internal('/internal/usage/profiles/not-a-uuid')).status >= 400,
);
const viaGw = await http('GET', '/internal/usage/summary', owner.token, undefined, GATEWAY);
check('not exposed through the gateway → 404', viaGw.status === 404, viaGw);
const direct = await fetch(`${AIB}/internal/usage/summary`, {
  headers: { Authorization: `Bearer ${owner.token}` },
});
check('the owner’s real login token on the service itself is refused (401)', direct.status === 401);
check(
  'another account’s token is refused the same way',
  (
    await fetch(`${AIB}/internal/usage/reports/${reportA}`, {
      headers: { Authorization: `Bearer ${other.token}` },
    })
  ).status === 401,
);

section('5. Who may see the reports that were metered (user-facing side)');
let r = await http('GET', `/reports/${reportA}`, other.token, undefined, GATEWAY);
check('another account cannot open the metered report (404)', r.status === 404, r);
r = await http('GET', `/reports/${reportA}`, null, undefined, GATEWAY);
check('no token → 401', r.status === 401, r);
await expectRevoked(owner, 'GET', `/reports/${reportA}`, undefined, GATEWAY);
r = await http(
  'POST',
  `/profiles/${dad}/reports`,
  other.token,
  {
    title: 'x',
    fileName: 'x.png',
    fileSize: 10,
    mimeType: 'image/png',
    documentType: 'lab_report',
  },
  GATEWAY,
);
check(
  'another account cannot declare on the father (404) and so meters nothing',
  r.status === 404,
  r,
);
const strayUsage =
  await ai`SELECT 1 FROM ai_usage WHERE actor_auth_id = ${other.credentialId}::uuid`;
check('no usage row for the other account', strayUsage.length === 0);

section('6. Append-only from the application');
const { Glob } = await import('bun');
const offenders: string[] = [];
for await (const f of new Glob('src/**/*.ts').scan({
  cwd: new URL('..', import.meta.url).pathname,
})) {
  const text = await Bun.file(new URL(`../${f}`, import.meta.url)).text();
  if (
    /\.(update|delete)\(\s*ai_usage\b/.test(text) ||
    /(UPDATE|DELETE FROM)\s+ai_usage\b/i.test(text)
  )
    offenders.push(f);
}
check('no application code updates or deletes ai_usage', offenders.length === 0, offenders);

// ── Teardown: this run's own rows ───────────────────────────────────────────────

await ai`DELETE FROM ai_usage WHERE document_id IN ${ai(reportIds)}`;
await ai`DELETE FROM report_pages WHERE document_id IN ${ai(reportIds)}`;
await ai`DELETE FROM documents WHERE id IN ${ai(reportIds)}`;
await deactivateProfile(owner.token, dad);
await deactivateProfile(owner.token, emptyP.id);
await finish();
