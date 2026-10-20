/**
 * End-to-end tests for care plans (Week 10, test plan §4).
 *
 * Real service, real PostgreSQL, real Redis — no mocks. Care team rows are
 * inserted directly so these checks do not depend on the care team routes.
 *
 * Requires user-provider-service running with the care plan routes loaded.
 *
 * Run:
 *   set -a; source .env; set +a
 *   TEST_BASE_URL=http://localhost:3002 bun run apps/user-provider-service/test/care-plan.e2e.ts
 *
 * Re-runnable: every run builds its own accounts, providers and profile and
 * removes them at the end. Exits non-zero if any check fails.
 */
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import postgres from 'postgres';

const BASE = process.env.TEST_BASE_URL ?? 'http://localhost:3002';
const JWT_SECRET = process.env.JWT_ACCESS_SECRET;
const HMAC_SECRET = process.env.HMAC_SECRET;
const DB_URL = process.env.CORE_DATABASE_URL;
if (!JWT_SECRET || !HMAC_SECRET || !DB_URL) {
  console.error(
    'JWT_ACCESS_SECRET / HMAC_SECRET / CORE_DATABASE_URL missing — did you `source .env`?',
  );
  process.exit(1);
}

let passed = 0;
let failed = 0;
function check(name: string, condition: boolean, detail?: unknown) {
  if (condition) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
  }
}

// ── Tokens ───────────────────────────────────────────────────────────────────

const PROVIDER_PERMISSIONS = [
  'care_team:read',
  'care_plan:read',
  'care_plan:write',
  'care_plan:approve',
  'profiles:read',
];
const USER_PERMISSIONS = ['care_team:read', 'care_plan:read', 'profiles:read'];

function headersFor(authId: string, role: string, permissions: string[]) {
  const token = jwt.sign(
    {
      sub: authId,
      email: `${authId}@longeny.test`,
      role,
      roles: [role],
      permissions,
      jti: crypto.randomUUID(),
    },
    JWT_SECRET as string,
    { expiresIn: '15m' },
  );
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
function hmacHeaders(method: string, path: string, body = '') {
  const timestamp = Date.now().toString();
  const signature = crypto
    .createHmac('sha256', HMAC_SECRET as string)
    .update(`${method}\n${path}\n${timestamp}\n${sha256(body)}`)
    .digest('hex');
  return {
    'X-Service-Name': 'ai-content-service',
    'X-Timestamp': timestamp,
    'X-Signature': signature,
    'Content-Type': 'application/json',
  };
}

async function api(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: response bodies are untyped JSON in a test
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

try {
  const health = await fetch(`${BASE}/health`);
  if (!health.ok) throw new Error(`health returned ${health.status}`);
} catch (err) {
  console.error(`Service not reachable at ${BASE} — start it first.\n  ${err}`);
  process.exit(1);
}

// ── Fixture ──────────────────────────────────────────────────────────────────

const sql = postgres(DB_URL);
const run = crypto.randomUUID().slice(0, 8);

const auth = {
  ownerA: crypto.randomUUID(),
  ownerB: crypto.randomUUID(),
  p1: crypto.randomUUID(), // lead
  p2: crypto.randomUUID(), // nutrition
  p3: crypto.randomUUID(), // doctor, becomes lead
  p4: crypto.randomUUID(), // provider with no membership
  p5: crypto.randomUUID(), // doctor, still pending consent
  admin: crypto.randomUUID(),
};
const userIds: Record<string, string> = {};
for (const [key, authId] of Object.entries(auth)) {
  if (key === 'admin') continue;
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO users (auth_id, email, first_name, last_name)
    VALUES (${authId}::uuid, ${`care-plan-${key}-${run}@longeny.test`}, ${key}, 'CarePlanTest')
    RETURNING id
  `;
  userIds[key] = row.id;
}

const [profile] = await sql<{ id: string }[]>`
  INSERT INTO profiles (account_user_id, relation, is_self, first_name)
  VALUES (${userIds.ownerA}::uuid, 'father', false, 'Ramesh') RETURNING id
`;
const A2 = profile.id;

async function addMember(key: string, role: string, isLead: boolean, status = 'active') {
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO care_team_member (profile_id, provider_user_id, role, is_lead, status, added_by)
    VALUES (${A2}::uuid, ${userIds[key]}::uuid, ${role}::care_team_role, ${isLead},
            ${status}::care_team_status, ${userIds.p1}::uuid)
    RETURNING id
  `;
  return row.id;
}
const memberP1 = await addMember('p1', 'lead', true);
await addMember('p2', 'nutrition', false);
const memberP3 = await addMember('p3', 'doctor', false);
await addMember('p5', 'doctor', false, 'pending_consent');

const H = {
  owner: headersFor(auth.ownerA, 'user', USER_PERMISSIONS),
  // Holds every care plan permission, so only the service-layer rules can refuse it.
  otherAccount: headersFor(auth.ownerB, 'user', PROVIDER_PERMISSIONS),
  p1: headersFor(auth.p1, 'provider', PROVIDER_PERMISSIONS),
  p2: headersFor(auth.p2, 'provider', PROVIDER_PERMISSIONS),
  p3: headersFor(auth.p3, 'provider', PROVIDER_PERMISSIONS),
  p4: headersFor(auth.p4, 'provider', PROVIDER_PERMISSIONS),
  p5: headersFor(auth.p5, 'provider', PROVIDER_PERMISSIONS),
  admin: headersFor(auth.admin, 'admin', PROVIDER_PERMISSIONS),
};

const BASE_PATH = `/profiles/${A2}/care-plans`;
const content = (title: string, keys: string[] = ['morning_walk', 'quad_strength_set']) => ({
  title,
  summary: 'Low-impact strengthening.',
  items: keys.map((item_key) => ({
    item_key,
    label: item_key.replace(/_/g, ' '),
    category: 'movement',
    frequency: 'daily',
    target_count: 1,
  })),
  notes_for_patient: 'Stop if the knee swells.',
});

async function auditRows() {
  // The audit write follows the response, so give it a moment to land.
  await Bun.sleep(400);
  return sql<{ status_code: number; success: boolean; actor_id: string; path: string }[]>`
    SELECT status_code, success, actor_id, path FROM phi_access_log
    WHERE profile_id = ${A2}::uuid AND resource_type = 'care_plan'
  `;
}

let planId = '';

try {
  // ── 4.1 draft ──────────────────────────────────────────────────────────────
  console.log('\n4.1 Lead creates a plan: version 1 is a draft; the account holder sees nothing');
  let r = await api('POST', BASE_PATH, H.p1, content('Knee rehab, phase 1'));
  planId = r.body.data?.id;
  check('201 Created', r.status === 201, r);
  check(
    'plan is draft, current_version 1, one draft version',
    r.body.data?.status === 'draft' &&
      r.body.data?.current_version === 1 &&
      r.body.data?.versions?.length === 1 &&
      r.body.data?.versions[0].status === 'draft' &&
      r.body.data?.versions[0].version === 1,
    r.body.data,
  );
  r = await api('GET', BASE_PATH, H.owner);
  check('owner list is 200 and empty', r.status === 200 && r.body.data?.length === 0, r);
  r = await api('GET', `${BASE_PATH}/${planId}`, H.owner);
  check('owner GET plan → 404', r.status === 404, r.status);
  r = await api('GET', `${BASE_PATH}/${planId}/versions/1`, H.owner);
  check('owner GET version 1 → 404', r.status === 404, r.status);
  r = await api('GET', BASE_PATH, H.p1);
  check(
    'lead sees the draft',
    r.status === 200 && r.body.data?.[0]?.versions?.[0]?.status === 'draft',
  );
  r = await api('POST', BASE_PATH, H.p1, content('A second plan'));
  check(
    'a second plan while one is open → 409 CARE_PLAN_EXISTS',
    r.status === 409 && r.body.error?.code === 'CARE_PLAN_EXISTS',
    r,
  );
  r = await api('POST', `${BASE_PATH}/${planId}/approve`, H.owner);
  check('owner cannot approve → 403', r.status === 403, r.status);

  // ── 4.2 approve ────────────────────────────────────────────────────────────
  console.log('\n4.2 Lead approves: v1 approved, plan active, audit names the lead');
  r = await api('POST', `${BASE_PATH}/${planId}/approve`, H.p1);
  check('200 OK', r.status === 200, r);
  check(
    'plan active, v1 approved by p1',
    r.body.data?.status === 'active' &&
      r.body.data?.versions?.[0]?.status === 'approved' &&
      r.body.data?.versions?.[0]?.approved_by === userIds.p1 &&
      !!r.body.data?.versions?.[0]?.approved_at,
    r.body.data,
  );
  let audit = await sql`
    SELECT actor_user_id, membership_id, metadata FROM care_team_audit
    WHERE profile_id = ${A2}::uuid AND action = 'care_plan_approved'`;
  check(
    'audit row names p1, with plan id and version',
    audit.length === 1 &&
      audit[0].actor_user_id === userIds.p1 &&
      audit[0].membership_id === memberP1 &&
      audit[0].metadata?.care_plan_id === planId &&
      audit[0].metadata?.version === 1,
    audit,
  );
  r = await api('GET', BASE_PATH, H.owner);
  check(
    'owner now sees v1 only, without created_by',
    r.status === 200 &&
      r.body.data?.length === 1 &&
      r.body.data[0].versions.length === 1 &&
      r.body.data[0].versions[0].version === 1 &&
      !('created_by' in r.body.data[0].versions[0]),
    r.body.data,
  );
  r = await api('POST', `${BASE_PATH}/${planId}/approve`, H.p1);
  check(
    'approving again with no draft → 409 NO_DRAFT_VERSION',
    r.status === 409 && r.body.error?.code === 'NO_DRAFT_VERSION',
    r,
  );

  // ── 4.3 nutrition, pending, stranger ───────────────────────────────────────
  console.log('\n4.3 Nutrition cannot draft or approve; can read; outsiders get 404');
  r = await api('POST', `${BASE_PATH}/${planId}/approve`, H.p2);
  check('nutrition approve → 403', r.status === 403, r.status);
  r = await api('PUT', `${BASE_PATH}/${planId}`, H.p2, content('nope'));
  check('nutrition PUT → 403', r.status === 403, r.status);
  r = await api('POST', BASE_PATH, H.p2, content('nope'));
  check('nutrition POST → 403', r.status === 403, r.status);
  r = await api('GET', `${BASE_PATH}/${planId}/versions/1`, H.p2);
  check(
    'nutrition reads the approved version → 200',
    r.status === 200 && r.body.data?.status === 'approved',
    r,
  );
  r = await api('GET', BASE_PATH, H.p4);
  check('provider with no membership → 404', r.status === 404, r.status);
  r = await api('GET', BASE_PATH, H.p5);
  check('member still pending consent → 404', r.status === 404, r.status);
  r = await api('GET', BASE_PATH, {
    ...H.owner,
    Authorization: headersFor(auth.ownerA, 'user', ['users:read']).Authorization,
  });
  check('token without care_plan:read → 403', r.status === 403, r.status);

  // ── 4.4 edit after approval ────────────────────────────────────────────────
  console.log('\n4.4 PUT after approval opens v2 as a draft; v1 is byte-identical');
  const v1Before = await sql`
    SELECT to_jsonb(v)::text AS j FROM care_plan_versions v WHERE care_plan_id = ${planId}::uuid AND version = 1`;
  r = await api(
    'PUT',
    `${BASE_PATH}/${planId}`,
    H.p1,
    content('Knee rehab, phase 2', ['morning_walk', 'swim_session']),
  );
  check(
    '200, version 2 draft',
    r.status === 200 && r.body.data?.version === 2 && r.body.data?.status === 'draft',
    r,
  );
  r = await api(
    'PUT',
    `${BASE_PATH}/${planId}`,
    H.p1,
    content('Knee rehab, phase 2 (edited)', ['morning_walk']),
  );
  check(
    'a second PUT replaces the draft in place (still version 2)',
    r.status === 200 &&
      r.body.data?.version === 2 &&
      r.body.data?.title === 'Knee rehab, phase 2 (edited)',
    r,
  );
  const count =
    await sql`SELECT count(*)::int AS n FROM care_plan_versions WHERE care_plan_id = ${planId}::uuid`;
  check('exactly two versions exist', count[0].n === 2, count);
  const v1After = await sql`
    SELECT to_jsonb(v)::text AS j FROM care_plan_versions v WHERE care_plan_id = ${planId}::uuid AND version = 1`;
  check('v1 row unchanged byte-for-byte', v1Before[0].j === v1After[0].j);
  r = await api('GET', BASE_PATH, H.owner);
  check(
    'owner still sees only v1',
    r.body.data?.[0]?.versions?.length === 1 && r.body.data[0].versions[0].version === 1,
    r.body.data,
  );

  // ── 4.5 approve v2 ─────────────────────────────────────────────────────────
  console.log('\n4.5 Approving v2 supersedes v1; the account holder sees v2 only');
  r = await api('POST', `${BASE_PATH}/${planId}/approve`, H.p1);
  check('200 OK', r.status === 200, r);
  const versions = await sql`
    SELECT version, status FROM care_plan_versions WHERE care_plan_id = ${planId}::uuid ORDER BY version`;
  check(
    'v1 superseded, v2 approved',
    versions[0].status === 'superseded' && versions[1].status === 'approved',
    versions,
  );
  check('current_version is 2', r.body.data?.current_version === 2, r.body.data?.current_version);
  r = await api('GET', BASE_PATH, H.owner);
  check(
    'owner sees v2 only',
    r.body.data?.[0]?.versions?.length === 1 && r.body.data[0].versions[0].version === 2,
    r.body.data,
  );
  r = await api('GET', `${BASE_PATH}/${planId}/versions/1`, H.owner);
  check('owner GET superseded v1 → 404', r.status === 404, r.status);
  r = await api('GET', `${BASE_PATH}/${planId}/versions/1`, H.p1);
  check('member can still read v1', r.status === 200 && r.body.data?.status === 'superseded', r);
  r = await api('GET', `${BASE_PATH}/${planId}/versions/abc`, H.p1);
  check('non-numeric version → 400', r.status === 400, r.status);

  // ── 4.6 lead transfer ──────────────────────────────────────────────────────
  console.log('\n4.6 After the lead moves to p3, p1 cannot approve and p3 can');
  await sql`UPDATE care_team_member SET is_lead = false, role = 'doctor' WHERE id = ${memberP1}::uuid`;
  await sql`UPDATE care_team_member SET is_lead = true, role = 'lead' WHERE id = ${memberP3}::uuid`;
  r = await api('PUT', `${BASE_PATH}/${planId}`, H.p1, content('Phase 3 draft'));
  check('p1 (now doctor) can still draft v3', r.status === 200 && r.body.data?.version === 3, r);
  r = await api('POST', `${BASE_PATH}/${planId}/approve`, H.p1);
  check('p1 approve → 403', r.status === 403, r.status);
  r = await api('POST', `${BASE_PATH}/${planId}/approve`, H.p3);
  check('p3 approve → 200', r.status === 200, r);
  audit = await sql`
    SELECT actor_user_id FROM care_team_audit
    WHERE profile_id = ${A2}::uuid AND action = 'care_plan_approved' ORDER BY created_at`;
  check(
    'audit now has three rows, the last naming p3',
    audit.length === 3 && audit[2].actor_user_id === userIds.p3,
    audit,
  );

  // ── 4.7 validation ─────────────────────────────────────────────────────────
  console.log('\n4.7 Item validation');
  const item = (over: Record<string, unknown>) => ({
    title: 't',
    items: [{ item_key: 'ok_key', label: 'L', frequency: 'daily', target_count: 1, ...over }],
  });
  r = await api('PUT', `${BASE_PATH}/${planId}`, H.p3, {
    title: 't',
    items: [
      { item_key: 'same_key', label: 'A', frequency: 'daily', target_count: 1 },
      { item_key: 'same_key', label: 'B', frequency: 'weekly', target_count: 2 },
    ],
  });
  check('duplicate item_key → 400', r.status === 400, r);
  r = await api('PUT', `${BASE_PATH}/${planId}`, H.p3, item({ item_key: 'Not Snake' }));
  check('item_key not snake_case → 400', r.status === 400, r.status);
  r = await api('PUT', `${BASE_PATH}/${planId}`, H.p3, item({ item_key: 'a'.repeat(121) }));
  check('item_key over 120 chars → 400', r.status === 400, r.status);
  r = await api('PUT', `${BASE_PATH}/${planId}`, H.p3, item({ frequency: 'hourly' }));
  check('frequency outside daily|weekly|custom → 400', r.status === 400, r.status);
  r = await api('PUT', `${BASE_PATH}/${planId}`, H.p3, item({ target_count: 0 }));
  check('target_count 0 → 400', r.status === 400, r.status);
  r = await api('PUT', `${BASE_PATH}/${planId}`, H.p3, { items: [] });
  check('missing title → 400', r.status === 400, r.status);
  r = await api(
    'PUT',
    `${BASE_PATH}/${planId}`,
    H.p3,
    item({ item_key: 'a'.repeat(120), frequency: 'custom', target_count: 3 }),
  );
  check('120-char key, custom frequency, count 3 → 200', r.status === 200, r);

  // ── 4.8 cross-account ──────────────────────────────────────────────────────
  console.log('\n4.8 Another account gets 404 on every route');
  const b = H.otherAccount;
  const routes: Array<[string, string, unknown?]> = [
    ['GET', BASE_PATH],
    ['POST', BASE_PATH, content('x')],
    ['GET', `${BASE_PATH}/${planId}`],
    ['GET', `${BASE_PATH}/${planId}/versions/2`],
    ['PUT', `${BASE_PATH}/${planId}`, content('x')],
    ['POST', `${BASE_PATH}/${planId}/approve`],
    ['POST', `${BASE_PATH}/${planId}/archive`],
  ];
  for (const [method, path, body] of routes) {
    r = await api(method, path, b, body);
    check(
      `${method} ${path.replace(A2, ':pid').replace(planId, ':id')} → 404`,
      r.status === 404,
      r.status,
    );
    const asOutsider = await api(method, path, H.p4, body);
    check(
      '   same for a provider with no membership',
      asOutsider.status === 404,
      asOutsider.status,
    );
  }
  r = await api('GET', `/profiles/${crypto.randomUUID()}/care-plans/${planId}`, H.p1);
  check('plan id under a different profile → 404', r.status === 404, r.status);
  r = await api('GET', '/profiles/not-a-uuid/care-plans', H.p1);
  check('malformed profile id → 400', r.status === 400, r.status);

  // ── Internal route ─────────────────────────────────────────────────────────
  console.log('\nInternal GET /internal/profiles/:pid/care-plan/active');
  const internalPath = `/internal/profiles/${A2}/care-plan/active`;
  r = await api('GET', internalPath, hmacHeaders('GET', internalPath));
  check(
    '200 with the approved version in effect (v3)',
    r.status === 200 &&
      r.body.data?.version === 3 &&
      r.body.data?.care_plan_id === planId &&
      Array.isArray(r.body.data?.items),
    r,
  );
  r = await api('GET', internalPath, { 'Content-Type': 'application/json' });
  check('no signature → 401', r.status === 401, r.status);
  r = await api('GET', internalPath, {
    ...hmacHeaders('GET', internalPath),
    'X-Signature': 'deadbeef',
  });
  check('bad signature → 401', r.status === 401, r.status);
  const badPath = '/internal/profiles/not-a-uuid/care-plan/active';
  r = await api('GET', badPath, hmacHeaders('GET', badPath));
  check('malformed profile id → 400', r.status === 400, r.status);
  await sql`UPDATE profiles SET status = 'inactive' WHERE id = ${A2}::uuid`;
  r = await api('GET', internalPath, hmacHeaders('GET', internalPath));
  check('deactivated profile → 404', r.status === 404, r.status);
  r = await api('GET', BASE_PATH, H.p1);
  check('deactivated profile → 404 on the public route too', r.status === 404, r.status);
  await sql`UPDATE profiles SET status = 'active' WHERE id = ${A2}::uuid`;

  // ── Archive ────────────────────────────────────────────────────────────────
  console.log('\nArchive: lead or admin only');
  r = await api('POST', `${BASE_PATH}/${planId}/archive`, H.p1);
  check('p1 (no longer lead) archive → 403', r.status === 403, r.status);
  r = await api('POST', `${BASE_PATH}/${planId}/approve`, H.admin);
  check('admin approve → 403', r.status === 403, r.status);
  r = await api('POST', BASE_PATH, H.admin, content('x'));
  check('admin draft → 403', r.status === 403, r.status);
  r = await api('GET', BASE_PATH, H.admin);
  check(
    'admin reads every version',
    r.status === 200 && r.body.data?.[0]?.versions?.length === 4,
    r.body.data?.[0]?.versions?.length,
  );
  r = await api('POST', `${BASE_PATH}/${planId}/archive`, H.admin);
  check(
    'admin archive → 200, plan archived',
    r.status === 200 && r.body.data?.status === 'archived',
    r,
  );
  audit = await sql`
    SELECT actor_user_id, metadata FROM care_team_audit
    WHERE profile_id = ${A2}::uuid AND action = 'care_plan_archived'`;
  check(
    'archive audit row carries plan id',
    audit.length === 1 && audit[0].metadata?.care_plan_id === planId,
    audit,
  );
  r = await api('POST', `${BASE_PATH}/${planId}/archive`, H.p3);
  check('archiving twice → 409', r.status === 409, r.status);
  r = await api('PUT', `${BASE_PATH}/${planId}`, H.p3, content('x'));
  check('PUT on an archived plan → 409', r.status === 409, r.status);
  r = await api('GET', BASE_PATH, H.owner);
  check(
    'owner no longer sees the archived plan',
    r.status === 200 && r.body.data?.length === 0,
    r.body.data,
  );
  r = await api('GET', BASE_PATH, H.p3);
  check(
    'members still read it',
    r.status === 200 && r.body.data?.length === 1,
    r.body.data?.length,
  );
  r = await api('GET', internalPath, hmacHeaders('GET', internalPath));
  check('internal route → 404 once no plan is active', r.status === 404, r.status);
  r = await api('POST', BASE_PATH, H.p3, content('Fresh plan'));
  check('a new plan can be opened after archive', r.status === 201, r);
  r = await api('POST', `${BASE_PATH}/${r.body.data?.id}/archive`, H.p3);
  check('lead archives a never-approved draft plan', r.status === 200, r);

  // ── 4.9 audit ──────────────────────────────────────────────────────────────
  console.log('\n4.9 Every request writes a PHI audit row, refusals included');
  const rows = await auditRows();
  const statuses = new Set(rows.map((x) => x.status_code));
  check('rows exist for this profile', rows.length > 40, rows.length);
  check(
    'successful reads are recorded',
    rows.some((x) => x.success && x.status_code === 200),
  );
  check('403 refusals are recorded', statuses.has(403));
  check('404 refusals are recorded', statuses.has(404));
  check('400 refusals are recorded', statuses.has(400));
  check('409 refusals are recorded', statuses.has(409));
  check(
    'the account holder’s reads are attributed to them',
    rows.some((x) => x.actor_id === auth.ownerA),
  );
  check(
    'a stranger’s refused read is attributed to them',
    rows.some((x) => x.actor_id === auth.p4 && x.status_code === 404),
  );
  const before = rows.length;
  await api('GET', `${BASE_PATH}/${planId}/versions/1`, H.p3);
  const afterRows = await auditRows();
  check('one more read adds exactly one row', afterRows.length === before + 1, {
    before,
    after: afterRows.length,
  });
} finally {
  const [{ ids }] = await sql<{ ids: string[] }[]>`
    SELECT coalesce(array_agg(id), '{}') AS ids FROM care_plans WHERE profile_id = ${A2}::uuid`;
  await sql`DELETE FROM care_plan_versions WHERE care_plan_id = ANY(${ids}::uuid[])`;
  await sql`DELETE FROM care_plans WHERE profile_id = ${A2}::uuid`;
  await sql`DELETE FROM care_team_audit WHERE profile_id = ${A2}::uuid`;
  await sql`DELETE FROM care_team_member WHERE profile_id = ${A2}::uuid`;
  await sql`DELETE FROM profiles WHERE id = ${A2}::uuid`;
  await sql`DELETE FROM users WHERE id = ANY(${Object.values(userIds)}::uuid[])`;
  await sql.end();
}

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===\n`);
process.exit(failed === 0 ? 0 : 1);
