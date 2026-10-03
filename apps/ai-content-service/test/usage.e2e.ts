/**
 * Usage metering over HTTP (Week 9, M-W9-2). Real services, real PostgreSQL.
 *
 * What is real here: a scanned report is uploaded and read by the running
 * service, which writes its own Textract usage row (OCR is the `fake` provider
 * locally, so the page count is real and the cost is the list price). What is
 * seeded: the model rows, inserted with SQL, because the local service cannot
 * reach Bedrock. Model-call recording is covered by usage-metering.test.ts and
 * by test/live/extraction-model.live.ts against real Bedrock.
 *
 *   set -a; source .env; set +a
 *   GATEWAY_URL=http://localhost:4001 bun run apps/ai-content-service/test/usage.e2e.ts
 */
import crypto from 'node:crypto';
import { signRequest } from '@longeny/middleware';
import jwt from 'jsonwebtoken';
import postgres from 'postgres';

const GATEWAY = `${process.env.GATEWAY_URL ?? 'http://localhost:3000'}/api/v1`;
const AI = process.env.TEST_BASE_URL ?? 'http://localhost:3004';
const USER_PROVIDER = process.env.USER_PROVIDER_SERVICE_URL ?? 'http://localhost:3002';
const S3 = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566';
const BUCKET = process.env.S3_DOCUMENTS_BUCKET ?? 'longeny-documents';
const HMAC = process.env.HMAC_SECRET as string;
const JWT_SECRET = process.env.JWT_ACCESS_SECRET as string;
if (!JWT_SECRET || !HMAC) {
  console.error('JWT_ACCESS_SECRET / HMAC_SECRET missing — did you `source .env`?');
  process.exit(1);
}

const RUN = Date.now().toString(36);
const OWNER = crypto.randomUUID();
const ownerHeaders = {
  'Content-Type': 'application/json',
  Authorization: `Bearer ${jwt.sign(
    {
      sub: OWNER,
      email: `w9usage-${RUN}@longeny.test`,
      role: 'user',
      roles: ['user'],
      permissions: ['profiles:read', 'profiles:write', 'documents:read', 'documents:write'],
      jti: crypto.randomUUID(),
    },
    JWT_SECRET,
    { expiresIn: '15m' },
  )}`,
};

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(
      `  ✗ ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)?.slice(0, 600)}`}`,
    );
  }
}

async function user(method: string, url: string, body?: unknown) {
  const res = await fetch(url, {
    method,
    headers: ownerHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, body: parsed };
}

/** An internal call, signed over path + query like every real service client. */
async function internal(path: string, headers?: Record<string, string>) {
  const res = await fetch(`${AI}${path}`, {
    headers: headers ?? signRequest('w9-usage-e2e', HMAC, 'GET', path, ''),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

const core = postgres(process.env.CORE_DATABASE_URL as string);
const ai = postgres(process.env.AI_CONTENT_DATABASE_URL as string);
let dad = '';
let reportId = '';

try {
  await fetch(`${S3}/${BUCKET}`, { method: 'PUT' });
  await core`
    INSERT INTO users (auth_id, email, first_name, last_name)
    VALUES (${OWNER}::uuid, ${`w9usage-${RUN}@longeny.test`}, 'W9', 'usage')
    ON CONFLICT (auth_id) DO NOTHING`;
  let r = await user('POST', `${USER_PROVIDER}/profiles`, {
    relation: 'father',
    firstName: `Dad-${RUN}`,
  });
  dad = r.body?.data?.id;
  check('fixture: a profile exists', r.status === 201 && Boolean(dad), r);

  console.log('\n1. A scanned report is read; the service meters its own OCR');
  // A one-page image: goes to OCR, so exactly one page is sent.
  const png = Uint8Array.from(
    atob(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    ),
    (c) => c.charCodeAt(0),
  );
  r = await user('POST', `${GATEWAY}/profiles/${dad}/reports`, {
    title: `Usage ${RUN}`,
    fileName: 'scan.png',
    fileSize: png.byteLength,
    mimeType: 'image/png',
    documentType: 'lab_report',
    reportedAt: '2026-09-01',
  });
  reportId = r.body?.data?.report?.id;
  const up = r.body?.data?.upload;
  check('declare the upload', r.status === 201 && Boolean(reportId), r);
  const put = await fetch(up.url, { method: 'PUT', headers: up.headers, body: png });
  check('upload the bytes', put.status === 200, put.status);
  await user('POST', `${GATEWAY}/reports/${reportId}/complete`);
  let status = '';
  for (let i = 0; i < 80 && status !== 'read' && status !== 'failed'; i++) {
    status = (await user('GET', `${GATEWAY}/reports/${reportId}`)).body?.data?.processing_status;
    await Bun.sleep(250);
  }
  check('the report is read', status === 'read', status);

  console.log('\n2. Its usage, over the signed internal route');
  let u = await internal(`/internal/usage/reports/${reportId}`);
  check('signed call → 200', u.status === 200, u);
  const d = u.body?.data;
  check(
    'one Textract page, at $0.015',
    d?.textractPages === 1 && Math.abs(d?.textractCostUsd - 0.015) < 1e-9,
    d,
  );
  check(
    'no model calls yet; total equals the OCR cost',
    d?.modelCalls === 0 && Math.abs(d?.totalCostUsd - 0.015) < 1e-9,
    d,
  );
  check('the response says which price list it used', typeof d?.pricingVersion === 'string', d);
  check(
    'numbers only: no text, no file name, no title',
    !JSON.stringify(u.body).includes('scan.png') && !JSON.stringify(u.body).includes('Usage '),
    u.body,
  );

  console.log('\n3. Model calls are added to the same report');
  await ai`
    INSERT INTO ai_usage (kind, profile_id, document_id, actor_auth_id, purpose, model_id, prompt_version,
                          input_tokens, output_tokens, cost_usd, status, duration_ms)
    VALUES ('model', ${dad}::uuid, ${reportId}::uuid, ${OWNER}::uuid, 'report_extraction',
            'global.anthropic.claude-sonnet-4-5-20250929-v1:0', 'v-e2e', 3000, 500, 0.016500, 'ok', 900),
           ('model', ${dad}::uuid, ${reportId}::uuid, ${OWNER}::uuid, 'report_extraction',
            'global.anthropic.claude-sonnet-4-5-20250929-v1:0', 'v-e2e', 0, 0, NULL, 'error', 40)`;
  u = await internal(`/internal/usage/reports/${reportId}`);
  const m = u.body?.data;
  check('two model calls, one of them failed', m?.modelCalls === 2 && m?.failedCalls === 1, m);
  check('tokens add up', m?.inputTokens === 3000 && m?.outputTokens === 500, m);
  check('model cost $0.0165 (3000×3/1M + 500×15/1M)', Math.abs(m?.modelCostUsd - 0.0165) < 1e-9, m);
  check('cost of the report = $0.0315 — one number', Math.abs(m?.totalCostUsd - 0.0315) < 1e-9, m);

  console.log('\n4. The profile and the whole system');
  const since = new Date(Date.now() - 3600_000).toISOString();
  u = await internal(`/internal/usage/profiles/${dad}?since=${encodeURIComponent(since)}`);
  check('profile usage → 200', u.status === 200, u);
  check(
    'profile total matches the report',
    Math.abs(u.body?.data?.totals?.totalCostUsd - 0.0315) < 1e-9,
    u.body,
  );
  check('one day of usage', u.body?.data?.perDay?.length === 1, u.body);
  u = await internal(`/internal/usage/summary?since=${encodeURIComponent(since)}`);
  check('summary → 200', u.status === 200, u);
  check(
    'summary lists the failure by kind, purpose, status and code',
    u.body?.data?.failures?.some(
      (f: any) => f.kind === 'model' && f.status === 'error' && f.calls >= 1,
    ),
    u.body?.data?.failures,
  );
  check(
    'summary splits cost by kind',
    typeof u.body?.data?.costUsdByKind?.textract === 'number' &&
      typeof u.body?.data?.costUsdByKind?.model === 'number',
    u.body?.data,
  );

  console.log('\n5. Refusals');
  check(
    'unsigned → 401',
    (await internal(`/internal/usage/reports/${reportId}`, {})).status === 401,
  );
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
    (await internal('/internal/usage/summary', { Authorization: ownerHeaders.Authorization }))
      .status === 401,
  );
  const signedForOther = signRequest('w9-usage-e2e', HMAC, 'GET', '/internal/usage/summary', '');
  check(
    'a signature for another path → 401',
    (await internal(`/internal/usage/reports/${reportId}`, signedForOther)).status === 401,
  );
  const bad = '/internal/usage/summary?since=yesterday';
  check('a since that is not a date → 400, not "everything"', (await internal(bad)).status === 400);
  check(
    'unknown report → 404',
    (await internal(`/internal/usage/reports/${crypto.randomUUID()}`)).status === 404,
  );
  check(
    'a non-uuid report id → 4xx',
    (await internal('/internal/usage/reports/not-a-uuid')).status >= 400,
  );
  check(
    'not exposed through the gateway → 404',
    (await user('GET', `${GATEWAY}/internal/usage/summary`)).status === 404,
  );
  check(
    'the owner token on the service itself is refused',
    (await fetch(`${AI}/internal/usage/summary`, { headers: ownerHeaders })).status === 401,
  );

  console.log('\n6. Append-only from the application');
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
} finally {
  if (reportId) {
    await ai`DELETE FROM ai_usage WHERE document_id = ${reportId}::uuid`;
    await ai`DELETE FROM report_pages WHERE document_id = ${reportId}::uuid`;
    await ai`DELETE FROM documents WHERE id = ${reportId}::uuid`;
  }
  if (dad)
    await fetch(`${USER_PROVIDER}/profiles/${dad}`, { method: 'DELETE', headers: ownerHeaders });
  await core.end();
  await ai.end();
}

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed === 0 ? 0 : 1);
