/**
 * End-to-end tests for care plans (Week 10, test plan §4), under the testing improvement principle
 * (prep/testing/README.md): zero mock, zero stub, zero seeding.
 *
 * Every actor is created through the real routes: accounts register and log in through
 * auth-service; providers register, are verified by an admin and receive the provider role from
 * the seeded super admin; the profile comes from POST /profiles; the care team is proposed by an
 * admin / the lead and confirmed by the account holder; the lead transfer is the real PATCH.
 * No token is signed here and no row is inserted. Every response is cross-checked against the
 * care_plans / care_plan_versions rows, state changes are confirmed in the database, and the
 * refusals are verified to have changed nothing. SQL below is read-only.
 *
 * Run:
 *   set -a; source .env; set +a
 *   bun run apps/user-provider-service/test/care-plan.e2e.ts
 * Needs auth-service (AUTH_URL), user-provider-service (TEST_BASE_URL), Postgres, Redis.
 */
import crypto from 'node:crypto';
import {
  http,
  AUTH,
  type Json,
  UP,
  URGENT_LINE_KEY,
  URGENT_LINE_TEXT,
  assignRoles,
  check,
  clearRateLimit,
  createProfile,
  deactivateProfile,
  expectRevoked,
  finish,
  hmac,
  loginSuperAdmin,
  makeAdmin,
  makeProvider,
  register,
  requireServices,
  section,
  selfProfileId,
  core as sql,
  urgentLineItem,
  userRowId,
  waitFor,
  withPermissions,
  withUrgentLine,
} from '../../../testing/real-api.js';

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
]);

// ── Fixture: all through real routes ─────────────────────────────────────────

section('setup through real routes');
const sup = await loginSuperAdmin();
const ownerA = await register('ownerA', 'cplan');
// Account B holds EVERY care-plan permission (user + provider roles), so only the service-layer
// rules can refuse it.
const ownerB = await register('ownerB', 'cplan');
await selfProfileId(ownerB.token);
const ownerBToken = await assignRoles(sup, ownerB, ['user', 'provider']);
const limited = await register('limited', 'cplan');
await selfProfileId(limited.token);
const admin = await makeAdmin('admin', 'cplan');
const p1 = await makeProvider('p1', 'cplan', { superToken: sup }); // lead
const p2 = await makeProvider('p2', 'cplan', { superToken: sup }); // nutrition
const p3 = await makeProvider('p3', 'cplan', { superToken: sup }); // doctor, becomes lead
const p4 = await makeProvider('p4', 'cplan', { superToken: sup }); // provider with no membership
const p5 = await makeProvider('p5', 'cplan', { superToken: sup }); // doctor, still pending consent
const ownerARow = await userRowId(ownerA.credentialId);

const A2 = (await createProfile(ownerA.token, 'Ramesh')).id;
const BASE_PATH = `/profiles/${A2}/care-plans`;

async function member(profileId: string, who: { providerId: string }, role: string, by: string) {
  const r = await http('POST', `/profiles/${profileId}/care-team`, by, {
    providerId: who.providerId,
    role,
  });
  check(`team: ${role} proposed (201)`, r.status === 201, r.body);
  return r.body?.data?.id as string;
}
async function confirm(profileId: string, membershipId: string) {
  const r = await http(
    'POST',
    `/profiles/${profileId}/care-team/${membershipId}/consent`,
    ownerA.token,
  );
  check('team: owner confirms (active)', r.body?.data?.status === 'active', r.body);
}
const memberP1 = await member(A2, p1, 'lead', admin.token);
await confirm(A2, memberP1);
const memberP2 = await member(A2, p2, 'nutrition', p1.token);
await confirm(A2, memberP2);
const memberP3 = await member(A2, p3, 'doctor', p1.token);
await confirm(A2, memberP3);
await member(A2, p5, 'doctor', p1.token); // left pending_consent on purpose

const bareContent = (title: string, keys: string[] = ['morning_walk', 'quad_strength_set']) => ({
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
// Every plan the suite approves carries the lead's urgent-care line; bareContent() is the plan without it.
const content = (title: string, keys?: string[]) => withUrgentLine(bareContent(title, keys));
const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);
const planRow = async (id: string) =>
  (await sql`SELECT * FROM care_plans WHERE id = ${id}::uuid`)[0] as Json;
const versionRows = (planId: string) =>
  sql`SELECT * FROM care_plan_versions WHERE care_plan_id = ${planId}::uuid ORDER BY version`;
/** A version in a response equals its row (the account holder's view omits created_by). */
function versionMatches(api: Json, row: Json, holderView = false) {
  return (
    api?.id === row?.id &&
    api?.version === row?.version &&
    api?.status === row?.status &&
    api?.title === row?.title &&
    api?.summary === row?.summary &&
    api?.notes_for_patient === row?.notes_for_patient &&
    JSON.stringify(api?.items) === JSON.stringify(row?.items) &&
    api?.approved_by === row?.approved_by &&
    iso(api?.approved_at) === iso(row?.approved_at) &&
    iso(api?.created_at) === iso(row?.created_at) &&
    (holderView || api?.created_by === row?.created_by)
  );
}
const planSnapshot = async () =>
  JSON.stringify([
    await sql`SELECT * FROM care_plans WHERE profile_id = ${A2}::uuid ORDER BY id`,
    await sql`SELECT * FROM care_plan_versions WHERE care_plan_id IN
                (SELECT id FROM care_plans WHERE profile_id = ${A2}::uuid) ORDER BY id`,
    await sql`SELECT id FROM care_team_audit WHERE profile_id = ${A2}::uuid ORDER BY id`,
  ]);

let planId = '';

// ── 4.1 draft ────────────────────────────────────────────────────────────────
section('4.1 Lead creates a plan: version 1 is a draft; the account holder sees nothing');
let r = await http('POST', BASE_PATH, p1.token, bareContent('Knee rehab, phase 1'));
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
{
  const row = await planRow(planId);
  const vr = await versionRows(planId);
  check(
    'every response field equals the care_plans and care_plan_versions rows',
    row?.profile_id === A2 &&
      r.body.data?.profile_id === A2 &&
      row?.status === 'draft' &&
      row?.current_version === 1 &&
      row?.created_by === p1.userId &&
      iso(r.body.data?.created_at) === iso(row?.created_at) &&
      iso(r.body.data?.updated_at) === iso(row?.updated_at) &&
      vr.length === 1 &&
      versionMatches(r.body.data?.versions[0], vr[0]) &&
      vr[0]?.created_by === p1.userId &&
      vr[0]?.title === 'Knee rehab, phase 1',
    { row, vr },
  );
}
r = await http('GET', BASE_PATH, ownerA.token);
check('owner list is 200 and empty', r.status === 200 && r.body.data?.length === 0, r);
r = await http('GET', `${BASE_PATH}/${planId}`, ownerA.token);
check('owner GET plan -> 404', r.status === 404, r.status);
r = await http('GET', `${BASE_PATH}/${planId}/versions/1`, ownerA.token);
check('owner GET version 1 -> 404', r.status === 404, r.status);
r = await http('GET', BASE_PATH, p1.token);
check(
  'lead sees the draft',
  r.status === 200 && r.body.data?.[0]?.versions?.[0]?.status === 'draft',
);
{
  const before = await planSnapshot();
  r = await http('POST', BASE_PATH, p1.token, content('A second plan'));
  check(
    'a second plan while one is open -> 409 CARE_PLAN_EXISTS',
    r.status === 409 && r.body.error?.code === 'CARE_PLAN_EXISTS',
    r,
  );
  r = await http('POST', `${BASE_PATH}/${planId}/approve`, ownerA.token);
  check('owner cannot approve -> 403', r.status === 403, r.status);
  check('neither refusal changed a row', (await planSnapshot()) === before);
}

// ── 4.2 approve ──────────────────────────────────────────────────────────────
section('4.2a The urgent-care line gates approval (G252)');
const URGENT = 'CARE_PLAN_URGENT_CARE_LINE_REQUIRED';
const approveNow = () => http('POST', `${BASE_PATH}/${planId}/approve`, p1.token);
const putPlan = (items: unknown[]) =>
  http('PUT', `${BASE_PATH}/${planId}`, p1.token, {
    ...bareContent('Knee rehab, phase 1'),
    items: [...bareContent('x').items, ...items],
  });
const stateBefore = await planSnapshot();
r = await approveNow();
check(
  'a plan with no urgent-care line cannot be approved: 409 URGENT_CARE_LINE_REQUIRED',
  r.status === 409 && r.body.error?.code === URGENT,
  r,
);
check('the refusal changed no plan row', (await planSnapshot()) === stateBefore);
for (const [name, line, code] of [
  [
    'the AI placeholder (clinician_to_complete, no text)',
    { ...urgentLineItem(''), instructions: undefined, clinician_to_complete: true },
    'CARE_PLAN_CLINICIAN_ITEMS_PENDING',
  ],
  [
    'a line with text but still flagged clinician_to_complete',
    { ...urgentLineItem(), clinician_to_complete: true },
    'CARE_PLAN_CLINICIAN_ITEMS_PENDING',
  ],
  ['an unflagged line with no text', { ...urgentLineItem(''), instructions: undefined }, URGENT],
  ['an unflagged line of only spaces', urgentLineItem('            '), URGENT],
  ['an unflagged line too short to mean anything', urgentLineItem('ring us'), URGENT],
] as const) {
  r = await putPlan([line]);
  check(`PUT ${name}: 200 (a draft may hold it)`, r.status === 200, r);
  r = await approveNow();
  check(`approve with ${name}: 409 ${code}`, r.status === 409 && r.body.error?.code === code, r);
}
r = await putPlan([urgentLineItem()]);
check('the lead writes the urgent-care line (PUT, 200)', r.status === 200, r);
check(
  'the draft holds the written line, not flagged',
  r.body.data?.items?.some(
    (i: Json) =>
      i.item_key === URGENT_LINE_KEY &&
      i.instructions === URGENT_LINE_TEXT &&
      i.clinician_to_complete !== true,
  ),
  r.body.data,
);

section('4.2 Lead approves: v1 approved, plan active, audit names the lead');
r = await approveNow();
check('200 OK', r.status === 200, r);
check(
  'plan active, v1 approved by p1',
  r.body.data?.status === 'active' &&
    r.body.data?.versions?.[0]?.status === 'approved' &&
    r.body.data?.versions?.[0]?.approved_by === p1.userId &&
    !!r.body.data?.versions?.[0]?.approved_at,
  r.body.data,
);
{
  const row = await planRow(planId);
  const vr = await versionRows(planId);
  check(
    'the database agrees field by field (plan active, v1 approved by p1)',
    row?.status === 'active' &&
      vr.length === 1 &&
      vr[0]?.status === 'approved' &&
      vr[0]?.approved_by === p1.userId &&
      versionMatches(r.body.data?.versions[0], vr[0]) &&
      iso(r.body.data?.updated_at) === iso(row?.updated_at),
    { row, vr },
  );
}
{
  const tk = await sql`SELECT item_key FROM care_plan_task WHERE care_plan_id = ${planId}::uuid`;
  check(
    'the approved plan shows the urgent-care line but it created no task (the other items did)',
    r.body.data?.versions?.[0]?.items?.some((i: Json) => i.item_key === URGENT_LINE_KEY) &&
      tk.length === 2 &&
      !tk.some((t: Json) => t.item_key === URGENT_LINE_KEY),
    { tk, items: r.body.data?.versions?.[0]?.items },
  );
}
let audit = await sql`
  SELECT actor_user_id, membership_id, metadata FROM care_team_audit
   WHERE profile_id = ${A2}::uuid AND action = 'care_plan_approved'`;
check(
  'audit row names p1, with plan id and version',
  audit.length === 1 &&
    audit[0]?.actor_user_id === p1.userId &&
    audit[0]?.membership_id === memberP1 &&
    audit[0]?.metadata?.care_plan_id === planId &&
    audit[0]?.metadata?.version === 1,
  audit,
);
{
  const tasks =
    await sql`SELECT item_key, status, version FROM care_plan_task WHERE profile_id = ${A2}::uuid`;
  check(
    'approving created one active task row per item (side effect)',
    tasks.length === 2 && tasks.every((t) => t.status === 'active' && t.version === 1),
    tasks,
  );
}
r = await http('GET', BASE_PATH, ownerA.token);
check(
  'owner now sees v1 only, without created_by',
  r.status === 200 &&
    r.body.data?.length === 1 &&
    r.body.data[0].versions.length === 1 &&
    r.body.data[0].versions[0].version === 1 &&
    !('created_by' in r.body.data[0].versions[0]),
  r.body.data,
);
{
  const vr = await versionRows(planId);
  check(
    'the owner’s view equals the approved row',
    versionMatches(r.body.data?.[0]?.versions?.[0], vr[0], true),
    r.body.data,
  );
}
{
  const before = await planSnapshot();
  r = await http('POST', `${BASE_PATH}/${planId}/approve`, p1.token);
  check(
    'approving again with no draft -> 409 NO_DRAFT_VERSION',
    r.status === 409 && r.body.error?.code === 'NO_DRAFT_VERSION',
    r,
  );
  check('and nothing changed', (await planSnapshot()) === before);
}

// ── 4.3 nutrition, pending, stranger ─────────────────────────────────────────
section('4.3 Nutrition cannot draft or approve; can read; outsiders get 404');
{
  const before = await planSnapshot();
  r = await http('POST', `${BASE_PATH}/${planId}/approve`, p2.token);
  check('nutrition approve -> 403', r.status === 403, r.status);
  r = await http('PUT', `${BASE_PATH}/${planId}`, p2.token, content('nope'));
  check('nutrition PUT -> 403', r.status === 403, r.status);
  r = await http('POST', BASE_PATH, p2.token, content('nope'));
  check('nutrition POST -> 403', r.status === 403, r.status);
  check('none of them changed a row', (await planSnapshot()) === before);
}
r = await http('GET', `${BASE_PATH}/${planId}/versions/1`, p2.token);
check(
  'nutrition reads the approved version -> 200',
  r.status === 200 && r.body.data?.status === 'approved',
  r,
);
r = await http('GET', BASE_PATH, p4.token);
check('provider with no membership -> 404', r.status === 404, r.status);
r = await http('GET', BASE_PATH, p5.token);
check('member still pending consent -> 404', r.status === 404, r.status);
const noReadToken = await withPermissions(sup, limited, ['users:read'], 'cplan');
r = await http('GET', BASE_PATH, noReadToken);
check('token without care_plan:read -> 403', r.status === 403, r.status);
r = await http('POST', BASE_PATH, noReadToken, content('x'));
check('token without care_plan:write -> 403', r.status === 403, r.status);

// ── 4.4 edit after approval ──────────────────────────────────────────────────
section('4.4 PUT after approval opens v2 as a draft; v1 is byte-identical');
const v1Before = await sql`
  SELECT to_jsonb(v)::text AS j FROM care_plan_versions v WHERE care_plan_id = ${planId}::uuid AND version = 1`;
r = await http(
  'PUT',
  `${BASE_PATH}/${planId}`,
  p1.token,
  content('Knee rehab, phase 2', ['morning_walk', 'swim_session']),
);
check(
  '200, version 2 draft',
  r.status === 200 && r.body.data?.version === 2 && r.body.data?.status === 'draft',
  r,
);
r = await http(
  'PUT',
  `${BASE_PATH}/${planId}`,
  p1.token,
  content('Knee rehab, phase 2 (edited)', ['morning_walk']),
);
check(
  'a second PUT replaces the draft in place (still version 2)',
  r.status === 200 &&
    r.body.data?.version === 2 &&
    r.body.data?.title === 'Knee rehab, phase 2 (edited)',
  r,
);
{
  const vr = await versionRows(planId);
  check(
    'the stored v2 draft equals the response (title, items incl. the urgent-care line) and carries p1 as author',
    vr.length === 2 &&
      versionMatches(r.body.data, vr[1]) &&
      vr[1]?.items.length === 2 &&
      vr[1]?.created_by === p1.userId,
    vr[1],
  );
}
const count =
  await sql`SELECT count(*)::int AS n FROM care_plan_versions WHERE care_plan_id = ${planId}::uuid`;
check('exactly two versions exist', count[0]?.n === 2, count);
const v1After = await sql`
  SELECT to_jsonb(v)::text AS j FROM care_plan_versions v WHERE care_plan_id = ${planId}::uuid AND version = 1`;
check('v1 row unchanged byte-for-byte', v1Before[0]?.j === v1After[0]?.j);
r = await http('GET', BASE_PATH, ownerA.token);
check(
  'owner still sees only v1',
  r.body.data?.[0]?.versions?.length === 1 && r.body.data[0].versions[0].version === 1,
  r.body.data,
);

// ── 4.5 approve v2 ───────────────────────────────────────────────────────────
section('4.5 Approving v2 supersedes v1; the account holder sees v2 only');
r = await http('POST', `${BASE_PATH}/${planId}/approve`, p1.token);
check('200 OK', r.status === 200, r);
const versions = await sql`
  SELECT version, status FROM care_plan_versions WHERE care_plan_id = ${planId}::uuid ORDER BY version`;
check(
  'v1 superseded, v2 approved',
  versions[0]?.status === 'superseded' && versions[1]?.status === 'approved',
  versions,
);
check('current_version is 2', r.body.data?.current_version === 2, r.body.data?.current_version);
check('and the plan row says 2', (await planRow(planId))?.current_version === 2);
{
  const tasks = await sql`
    SELECT item_key, status, version FROM care_plan_task WHERE profile_id = ${A2}::uuid ORDER BY version, item_key`;
  check(
    'the v1 tasks were superseded and v2 has one active task (side effect)',
    tasks.filter((t) => t.version === 1).every((t) => t.status === 'superseded') &&
      tasks.filter((t) => t.version === 2).length === 1 &&
      tasks.filter((t) => t.version === 2).every((t) => t.status === 'active'),
    tasks,
  );
}
r = await http('GET', BASE_PATH, ownerA.token);
check(
  'owner sees v2 only',
  r.body.data?.[0]?.versions?.length === 1 && r.body.data[0].versions[0].version === 2,
  r.body.data,
);
r = await http('GET', `${BASE_PATH}/${planId}/versions/1`, ownerA.token);
check('owner GET superseded v1 -> 404', r.status === 404, r.status);
r = await http('GET', `${BASE_PATH}/${planId}/versions/1`, p1.token);
check('member can still read v1', r.status === 200 && r.body.data?.status === 'superseded', r);
r = await http('GET', `${BASE_PATH}/${planId}/versions/abc`, p1.token);
check('non-numeric version -> 400', r.status === 400, r.status);
r = await http('GET', `${BASE_PATH}/${planId}/versions/99`, p1.token);
check('a version that does not exist -> 404', r.status === 404, r.status);

// ── 4.6 lead transfer ────────────────────────────────────────────────────────
section('4.6 After the lead moves to p3 (real PATCH transfer_lead), p1 cannot approve and p3 can');
r = await http('PATCH', `/profiles/${A2}/care-team/${memberP3}`, p1.token, { transfer_lead: true });
check('p1 transfers the lead to p3 -> 200', r.status === 200 && r.body?.data?.is_lead === true, r);
{
  const rows =
    await sql`SELECT id, role, is_lead FROM care_team_member WHERE id = ANY(${[memberP1, memberP3]}::uuid[])`;
  check(
    'in the database p3 is the lead and p1 is demoted to doctor',
    rows.find((x) => x.id === memberP3)?.is_lead === true &&
      rows.find((x) => x.id === memberP1)?.is_lead === false &&
      rows.find((x) => x.id === memberP1)?.role === 'doctor',
    rows,
  );
}
r = await http('PUT', `${BASE_PATH}/${planId}`, p1.token, content('Phase 3 draft'));
check('p1 (now doctor) can still draft v3', r.status === 200 && r.body.data?.version === 3, r);
{
  const before = await planSnapshot();
  r = await http('POST', `${BASE_PATH}/${planId}/approve`, p1.token);
  check('p1 approve -> 403', r.status === 403, r.status);
  check('and v3 is still a draft', (await planSnapshot()) === before);
}
r = await http('POST', `${BASE_PATH}/${planId}/approve`, p3.token);
check('p3 approve -> 200', r.status === 200, r);
audit = await sql`
  SELECT actor_user_id FROM care_team_audit
   WHERE profile_id = ${A2}::uuid AND action = 'care_plan_approved' ORDER BY created_at`;
check(
  'audit now has three rows, the last naming p3',
  audit.length === 3 && audit[2]?.actor_user_id === p3.userId,
  audit,
);

// ── 4.7 validation ───────────────────────────────────────────────────────────
section('4.7 Item validation');
await clearRateLimit('care-plans', p3.credentialId);
const item = (over: Record<string, unknown>) => ({
  title: 't',
  items: [{ item_key: 'ok_key', label: 'L', frequency: 'daily', target_count: 1, ...over }],
});
{
  const before = await planSnapshot();
  r = await http('PUT', `${BASE_PATH}/${planId}`, p3.token, {
    title: 't',
    items: [
      { item_key: 'same_key', label: 'A', frequency: 'daily', target_count: 1 },
      { item_key: 'same_key', label: 'B', frequency: 'weekly', target_count: 2 },
    ],
  });
  check('duplicate item_key -> 400', r.status === 400, r);
  r = await http('PUT', `${BASE_PATH}/${planId}`, p3.token, item({ item_key: 'Not Snake' }));
  check('item_key not snake_case -> 400', r.status === 400, r.status);
  r = await http('PUT', `${BASE_PATH}/${planId}`, p3.token, item({ item_key: 'a'.repeat(121) }));
  check('item_key over 120 chars -> 400', r.status === 400, r.status);
  r = await http('PUT', `${BASE_PATH}/${planId}`, p3.token, item({ frequency: 'hourly' }));
  check('frequency outside daily|weekly|custom -> 400', r.status === 400, r.status);
  r = await http('PUT', `${BASE_PATH}/${planId}`, p3.token, item({ target_count: 0 }));
  check('target_count 0 -> 400', r.status === 400, r.status);
  r = await http('PUT', `${BASE_PATH}/${planId}`, p3.token, { items: [] });
  check('missing title -> 400', r.status === 400, r.status);
  r = await http('PUT', `${BASE_PATH}/${planId}`, p3.token, '{"not json');
  check('unparseable JSON -> 400', r.status === 400, r.status);
  r = await http('POST', BASE_PATH, p3.token, '{"not json');
  check(
    'POST: unparseable JSON -> 400 (or 409 as a plan is already open)',
    r.status === 400 || r.status === 409,
    r.status,
  );
  check('none of the invalid bodies changed a row', (await planSnapshot()) === before);
}
r = await http(
  'PUT',
  `${BASE_PATH}/${planId}`,
  p3.token,
  item({ item_key: 'a'.repeat(120), frequency: 'custom', target_count: 3 }),
);
check('120-char key, custom frequency, count 3 -> 200', r.status === 200, r);
{
  const vr = await versionRows(planId);
  check(
    'the accepted draft is stored as sent (key, frequency, count) as version 4 by p3',
    vr.length === 4 &&
      vr[3]?.version === 4 &&
      vr[3]?.created_by === p3.userId &&
      vr[3]?.items[0]?.frequency === 'custom' &&
      vr[3]?.items[0]?.target_count === 3 &&
      vr[3]?.items[0]?.item_key === 'a'.repeat(120),
    vr[3],
  );
}

// ── 4.8 cross-account ────────────────────────────────────────────────────────
section('4.8 Another account gets 404 on every route');
await clearRateLimit('care-plans', ownerB.credentialId);
await clearRateLimit('care-plans', p4.credentialId);
{
  const before = await planSnapshot();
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
    r = await http(method, path, ownerBToken, body);
    check(
      `${method} ${path.replace(A2, ':pid').replace(planId, ':id')} -> 404`,
      r.status === 404,
      r.status,
    );
    const asOutsider = await http(method, path, p4.token, body);
    check(
      '   same for a provider with no membership',
      asOutsider.status === 404,
      asOutsider.status,
    );
    const anon = await http(method, path, null, body);
    check('   and 401 with no token', anon.status === 401, anon.status);
  }
  check('none of the cross-account calls changed a row', (await planSnapshot()) === before);
}
r = await http('GET', `/profiles/${crypto.randomUUID()}/care-plans/${planId}`, p1.token);
check('plan id under a different profile -> 404', r.status === 404, r.status);
r = await http('GET', `${BASE_PATH}/${crypto.randomUUID()}`, p3.token);
check('an unknown plan id under the right profile -> 404', r.status === 404, r.status);
r = await http('GET', `${BASE_PATH}/not-a-uuid`, p3.token);
check('a malformed plan id -> 400', r.status === 400, r.status);
r = await http('GET', '/profiles/not-a-uuid/care-plans', p1.token);
check('malformed profile id -> 400', r.status === 400, r.status);
await expectRevoked(p3.account, 'GET', BASE_PATH);
await expectRevoked(p3.account, 'POST', `${BASE_PATH}/${planId}/approve`);
await expectRevoked(p3.account, 'PUT', `${BASE_PATH}/${planId}`, content('x'));
await expectRevoked(admin, 'POST', `${BASE_PATH}/${planId}/archive`);
await expectRevoked(ownerA, 'GET', BASE_PATH);

// ── Internal route ───────────────────────────────────────────────────────────
section('Internal GET /internal/profiles/:pid/care-plan/active');
const internalPath = `/internal/profiles/${A2}/care-plan/active`;
r = await hmac('GET', internalPath, undefined, { service: 'ai-content-service' });
check(
  '200 with the approved version in effect (v3)',
  r.status === 200 &&
    r.body.data?.version === 3 &&
    r.body.data?.care_plan_id === planId &&
    Array.isArray(r.body.data?.items),
  r,
);
{
  const approved = (
    await sql`
    SELECT * FROM care_plan_versions WHERE care_plan_id = ${planId}::uuid AND status = 'approved'`
  )[0];
  check(
    'the internal answer is the approved row (title, items, version)',
    r.body.data?.title === approved?.title &&
      JSON.stringify(r.body.data?.items) === JSON.stringify(approved?.items) &&
      r.body.data?.version === approved?.version,
    { api: r.body.data, row: approved },
  );
}
r = await hmac('GET', internalPath, undefined, { omitHeaders: true });
check('no signature -> 401', r.status === 401, r.status);
r = await hmac('GET', internalPath, undefined, { signature: 'deadbeef' });
check('bad signature -> 401', r.status === 401, r.status);
r = await hmac('GET', internalPath, undefined, { timestamp: Date.now() - 3_600_000 });
check('stale timestamp -> 401', r.status === 401, r.status);
const badPath = '/internal/profiles/not-a-uuid/care-plan/active';
r = await hmac('GET', badPath);
check('malformed profile id -> 400', r.status === 400, r.status);
r = await hmac('GET', `/internal/profiles/${crypto.randomUUID()}/care-plan/active`);
check('unknown profile -> 404', r.status === 404, r.status);

// Deactivation through the real route, on a profile of its own with an active plan.
{
  const D = (await createProfile(ownerA.token, 'Deact')).id;
  const mD = await member(D, p1, 'lead', admin.token);
  await confirm(D, mD);
  const created = await http(
    'POST',
    `/profiles/${D}/care-plans`,
    p1.token,
    content('Deactivation plan'),
  );
  const approved = await http(
    'POST',
    `/profiles/${D}/care-plans/${created.body?.data?.id}/approve`,
    p1.token,
  );
  check('fixture: an active plan on a second profile', approved.status === 200, approved);
  const dPath = `/internal/profiles/${D}/care-plan/active`;
  r = await hmac('GET', dPath);
  check(
    'the internal route serves it while the profile is active (200)',
    r.status === 200,
    r.status,
  );
  const del = await deactivateProfile(ownerA.token, D);
  check('owner deactivates the profile through DELETE /profiles/:id', del.status === 200, del);
  r = await hmac('GET', dPath);
  check('deactivated profile -> 404 on the internal route', r.status === 404, r.status);
  r = await http('GET', `/profiles/${D}/care-plans`, p1.token);
  check('deactivated profile -> 404 on the public route too', r.status === 404, r.status);
  r = await http('POST', `/profiles/${D}/care-plans/${created.body?.data?.id}/archive`, p1.token);
  check('and the lead can no longer act on it (404)', r.status === 404, r.status);
  check(
    'in the database the plan was archived by the deactivation sweep',
    (await planRow(created.body?.data?.id))?.status === 'archived',
  );
}

// ── Archive ──────────────────────────────────────────────────────────────────
section('Archive: lead or admin only');
await clearRateLimit('care-plans', p1.credentialId);
await clearRateLimit('care-plans', admin.credentialId);
{
  const before = await planSnapshot();
  r = await http('POST', `${BASE_PATH}/${planId}/archive`, p1.token);
  check('p1 (no longer lead) archive -> 403', r.status === 403, r.status);
  r = await http('POST', `${BASE_PATH}/${planId}/approve`, admin.token);
  check('admin approve -> 403', r.status === 403, r.status);
  r = await http('POST', BASE_PATH, admin.token, content('x'));
  check('admin draft -> 403', r.status === 403, r.status);
  r = await http('POST', `${BASE_PATH}/${planId}/archive`, ownerA.token);
  check('the account holder cannot archive -> 403', r.status === 403, r.status);
  check('none of the refusals changed a row', (await planSnapshot()) === before);
}
r = await http('GET', BASE_PATH, admin.token);
check(
  'admin reads every version',
  r.status === 200 && r.body.data?.[0]?.versions?.length === 4,
  r.body.data?.[0]?.versions?.length,
);
r = await http('POST', `${BASE_PATH}/${planId}/archive`, admin.token);
check(
  'admin archive -> 200, plan archived',
  r.status === 200 && r.body.data?.status === 'archived',
  r,
);
check('the plan row is archived (database)', (await planRow(planId))?.status === 'archived');
audit = await sql`
  SELECT actor_user_id, metadata FROM care_team_audit
   WHERE profile_id = ${A2}::uuid AND action = 'care_plan_archived'`;
check(
  'archive audit row carries plan id and the admin as actor',
  audit.length === 1 &&
    audit[0]?.metadata?.care_plan_id === planId &&
    audit[0]?.actor_user_id === (await userRowId(admin.credentialId)),
  audit,
);
{
  const tasks =
    await sql`SELECT status FROM care_plan_task WHERE profile_id = ${A2}::uuid AND care_plan_id = ${planId}::uuid`;
  check(
    'archive leaves no active task row of that plan (side effect)',
    tasks.every((t) => t.status !== 'active'),
    tasks,
  );
}
r = await http('POST', `${BASE_PATH}/${planId}/archive`, p3.token);
check('archiving twice -> 409', r.status === 409, r.status);
r = await http('PUT', `${BASE_PATH}/${planId}`, p3.token, content('x'));
check('PUT on an archived plan -> 409', r.status === 409, r.status);
r = await http('GET', BASE_PATH, ownerA.token);
check(
  'owner no longer sees the archived plan',
  r.status === 200 && r.body.data?.length === 0,
  r.body.data,
);
r = await http('GET', BASE_PATH, p3.token);
check('members still read it', r.status === 200 && r.body.data?.length === 1, r.body.data?.length);
r = await hmac('GET', internalPath);
check('internal route -> 404 once no plan is active', r.status === 404, r.status);
r = await http('POST', BASE_PATH, p3.token, content('Fresh plan'));
check('a new plan can be opened after archive', r.status === 201, r);
const freshId = r.body?.data?.id as string;
r = await http('POST', `${BASE_PATH}/${freshId}/archive`, p3.token);
check('lead archives a never-approved draft plan', r.status === 200, r);
check('and it is archived in the database', (await planRow(freshId))?.status === 'archived');

// ── 429: the care-plan limiter ───────────────────────────────────────────────
section('429 The care-plan routes are rate limited per account');
await clearRateLimit('care-plans', p4.credentialId);
await clearRateLimit('care-plans', p2.credentialId);
{
  let limitedAt = -1;
  for (let i = 1; i <= 200 && limitedAt < 0; i++) {
    const res = await http('GET', BASE_PATH, p4.token);
    if (res.status === 429) limitedAt = i;
  }
  check('an account hammering the routes is eventually refused with 429', limitedAt > 10, {
    limitedAt,
  });
  const same = await http('GET', BASE_PATH, p4.token);
  check('and stays refused inside the window', same.status === 429, same.status);
  const neighbour = await http('GET', BASE_PATH, p2.token);
  check(
    'another account in the same window is unaffected (200)',
    neighbour.status === 200,
    neighbour.status,
  );
  await clearRateLimit('care-plans', p4.credentialId);
}

// ── 4.9 audit ────────────────────────────────────────────────────────────────
section('4.9 Every request writes a PHI audit row, refusals included');
const auditRows = async () => {
  await Bun.sleep(400);
  return sql`
    SELECT status_code, success, actor_id, path FROM phi_access_log
     WHERE profile_id = ${A2}::uuid AND resource_type = 'care_plan'`;
};
const rows = await waitFor(auditRows, (x) => x.length > 60, 8000);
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
check('401 refusals are recorded', statuses.has(401));
check('429 refusals are recorded', statuses.has(429));
check(
  'success follows the status code on every row',
  rows.every((x) => x.success === x.status_code < 400),
);
check(
  'the account holder’s reads are attributed to them',
  rows.some((x) => x.actor_id === ownerA.credentialId),
);
check(
  'a stranger’s refused read is attributed to them',
  rows.some((x) => x.actor_id === p4.account.credentialId && x.status_code === 404),
);
check(
  'a cross-account refusal is attributed to account B',
  rows.some((x) => x.actor_id === ownerB.credentialId && x.status_code === 404),
);
const beforeCount = rows.length;
await http('GET', `${BASE_PATH}/${planId}/versions/1`, p3.token);
const afterRows = await auditRows();
check('one more read adds exactly one row', afterRows.length === beforeCount + 1, {
  before: beforeCount,
  after: afterRows.length,
});
check('the account row of the owner resolved', Boolean(ownerARow));

await finish();
