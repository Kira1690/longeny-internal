/**
 * Admin console (V-W13-3), diagram "Shared infrastructure", under the testing improvement principle
 * (prep/testing/README.md): zero mock, zero stub, zero seeding.
 *
 * Endpoints (docs/31): GET /admin/console/summary, /providers, /audit.
 *
 * Every actor is created through the real routes (register, login, provider registration and
 * verification, role assignment by the seeded super admin, profiles, care team proposals). The
 * provider queue states (pending, rejected, suspended, verified) are produced by the real admin
 * routes; the admin_actions rows by the real admin actions. No token is signed here and no row is
 * inserted. The SQL is READ-ONLY verification written independently of the service (its own
 * counting, ordering, merging and suppression), run before and after each call and retried until
 * the database was quiet around the read.
 *
 * Run (ports of the V-W13-3 run; peers via env):
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3281 TEST_BASE_URL=http://localhost:3282 \
 *     bun run apps/user-provider-service/test/admin-console.e2e.ts
 */
import { resolve } from 'node:path';
import {
  http,
  AUTH,
  type Json,
  PASSWORD,
  RUN,
  UP,
  assignRoles,
  authHttp,
  check,
  clearRateLimit,
  createProfile,
  expectRevoked,
  finish,
  loginFull,
  loginSuperAdmin,
  makeAdmin,
  makeProvider,
  register,
  requireServices,
  section,
  skip,
  core as sql,
  waitFor,
  withPermissions,
} from '../../../testing/real-api.js';

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const today = new Date().toISOString().slice(0, 10);
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const STAGES = ['intake', 'reverse', 'restore', 'optimise'];
const PSTATES = ['pending', 'verified', 'suspended', 'rejected', 'deactivated'];
const CHANNELS = ['sms', 'email', 'calendar'];
const ACTIONS = [
  'verify_provider',
  'suspend_provider',
  'reactivate_provider',
  'suspend_user',
  'reactivate_user',
  'delete_user',
  'moderate_content',
  'update_settings',
  'export_data',
  'approve_refund',
  'reject_refund',
];

/** The suppression rule, written again here rather than imported (1..4 -> '<5', 0 stays 0). */
const mask = (n: number) => (n > 0 && n < 5 ? '<5' : n);
const maskAll = (o: Record<string, number>) =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, mask(v)]));
const counted = (keys: string[], rows: Json[]) => {
  const out: Record<string, number> = Object.fromEntries(keys.map((k) => [k, 0]));
  for (const r of rows) if (r.k in out) out[r.k] = Number(r.n);
  return out;
};

const LIM_CRED = { id: '' };
/** Run SQL, the call, SQL again; retry until the database did not move during the call. */
async function quiet<A, B>(snapshot: () => Promise<A>, call: () => Promise<B>) {
  for (let i = 0; i < 5; i++) {
    await clearRateLimit('admin-console', LIM_CRED.id);
    await sleep(350); // the access-log rows of the previous request are written after its response
    const a = await snapshot();
    const r = await call();
    const b = await snapshot();
    if (JSON.stringify(a) === JSON.stringify(b)) return { expected: a, res: r, stable: true };
  }
  const a = await snapshot();
  return { expected: a, res: await call(), stable: false };
}

// ── Independent SQL for the summary ──────────────────────────────────────────
async function summaryTruth() {
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const [accounts] = await sql`SELECT count(*)::int n FROM users`;
  const stages =
    await sql`SELECT s.current_state k, count(*)::int n FROM rro_state s JOIN profiles p ON p.id = s.profile_id WHERE p.status = 'active' GROUP BY 1`;
  const provs = await sql`SELECT status::text k, count(*)::int n FROM providers GROUP BY 1`;
  const [flags] =
    await sql`SELECT count(*)::int n FROM profile_red_flags f JOIN profiles p ON p.id = f.profile_id WHERE f.status = 'open' AND p.status = 'active'`;
  const [reass] =
    await sql`SELECT count(*)::int n FROM reassessment_trigger r JOIN profiles p ON p.id = r.profile_id WHERE r.status = 'pending' AND p.status = 'active'`;
  const [props] =
    await sql`SELECT count(*)::int n FROM care_team_member m JOIN profiles p ON p.id = m.profile_id WHERE m.status = 'pending_consent' AND p.status = 'active'`;
  // The 7 day window moves with the clock; the service and this query both cut at "now - 7 days",
  // so both are taken on the same side of any event by the quiet() retry.
  const notifs =
    await sql`SELECT channel::text k, count(*)::int n FROM notification_log WHERE status = 'failed' AND created_at >= ${since}::timestamptz GROUP BY 1`;
  const acts =
    await sql`SELECT action_type::text k, count(*)::int n FROM admin_actions WHERE created_at >= ${since}::timestamptz GROUP BY 1`;
  const [denied] =
    await sql`SELECT count(*)::int n FROM phi_access_log WHERE success = false AND occurred_at >= ${since}::timestamptz`;
  return {
    accounts: accounts.n as number,
    stages: counted(STAGES, stages),
    provs: counted(PSTATES, provs),
    flags: flags.n as number,
    reass: reass.n as number,
    props: props.n as number,
    notifs: counted(CHANNELS, notifs),
    acts: counted(ACTIONS, acts),
    denied: denied.n as number,
  };
}
type Truth = Awaited<ReturnType<typeof summaryTruth>>;
const expectedSummary = (t: Truth) => ({
  accounts: mask(t.accounts),
  profiles_by_stage: maskAll(t.stages),
  providers_by_state: maskAll(t.provs),
  open_red_flags: mask(t.flags),
  pending_reassessments: mask(t.reass),
  pending_care_team_proposals: mask(t.props),
  notification_failures_last_7d: maskAll(t.notifs),
  sensitive_events_last_7d: {
    admin_actions_by_type: maskAll(t.acts),
    access_denied: mask(t.denied),
  },
});
const pickSummary = (d: Json) => ({
  accounts: d.accounts,
  profiles_by_stage: d.profiles_by_stage,
  providers_by_state: d.providers_by_state,
  open_red_flags: d.open_red_flags,
  pending_reassessments: d.pending_reassessments,
  pending_care_team_proposals: d.pending_care_team_proposals,
  notification_failures_last_7d: d.notification_failures_last_7d,
  sensitive_events_last_7d: {
    admin_actions_by_type: d.sensitive_events_last_7d?.admin_actions_by_type,
    access_denied: d.sensitive_events_last_7d?.access_denied,
  },
});
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** jsonb returns keys in its own order; compare objects irrespective of key order. */
const canon = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canon)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.entries(v as Json)
            .sort(([x], [y]) => (x < y ? -1 : 1))
            .map(([k, x]) => [k, canon(x)]),
        )
      : v;
const sameObj = (a: unknown, b: unknown) => same(canon(a), canon(b));

// ── Fixture ──────────────────────────────────────────────────────────────────
section('setup through real routes');
const sup = await loginSuperAdmin();
const admin = await makeAdmin('admin', 'acon');
const admin2 = await makeAdmin('admin2', 'acon'); // the 429 subject, so the main admin keeps its quota
LIM_CRED.id = admin.credentialId;
const owner = await register('owner', 'acon'); // a plain user
const permOnly = await register('permonly', 'acon'); // admin_console:read but no admin role
const permOnlyToken = await withPermissions(sup, permOnly, ['admin_console:read'], 'acon');
const prov = await makeProvider('prov', 'acon', { superToken: sup }); // a verified provider (role provider)

// Pending / rejected / suspended providers through the real routes. Baseline first: the cells below
// are only small ('<5') or zero when the database holds few of them, so the test reads the truth.
const base0 = await summaryTruth();
async function pendingProvider(label: string, docs = 0) {
  const a = await register(label, 'acon');
  const reg = await http('POST', '/providers/register', a.token, {
    businessName: `acon Clinic ${label} ${RUN}`,
    specializations: ['functional medicine'],
    qualifications: ['MD'],
    phone: '+919800000000',
    address: {
      line1: '1 Test Street',
      city: 'Pune',
      state: 'MH',
      country: 'IN',
      postalCode: '411001',
    },
  });
  if (reg.status !== 201)
    throw new Error(`providers/register ${label}: ${reg.status} ${JSON.stringify(reg.body)}`);
  const providerId = reg.body.data.id as string;
  if (docs > 0) {
    // Submitting a document needs the provider role; a pending provider may hold it (it grants no clinical access).
    const tok = await assignRoles(sup, a, ['provider']);
    for (let i = 0; i < docs; i++) {
      const r = await http('POST', '/providers/me/verification', tok, {
        documentType: i === 0 ? 'license' : 'certificate',
        documentUrl: `https://files.example.test/${RUN}/${label}-${i}.pdf`,
      });
      if (r.status !== 201)
        throw new Error(`verification doc ${label}: ${r.status} ${JSON.stringify(r.body)}`);
    }
  }
  return { account: a, providerId };
}

// ── 1. Access rules ──────────────────────────────────────────────────────────
section(
  '1. access: 401, 403 (user, provider, permission without role), admin and super_admin allowed',
);
for (const path of ['/admin/console/summary', '/admin/console/providers', '/admin/console/audit']) {
  const none = await http('GET', path, null);
  check(`${path}: no token -> 401`, none.status === 401, none.body);
  const asUser = await http('GET', path, owner.token);
  check(`${path}: plain user -> 403`, asUser.status === 403, asUser.body);
  const asProv = await http('GET', path, prov.token);
  check(`${path}: provider -> 403`, asProv.status === 403, asProv.body);
  const asPerm = await http('GET', path, permOnlyToken);
  check(
    `${path}: admin_console:read without the admin role -> 403`,
    asPerm.status === 403,
    asPerm.body,
  );
  const asAdmin = await http('GET', path, admin.token);
  check(
    `${path}: admin -> 200`,
    asAdmin.status === 200 && asAdmin.body?.success === true,
    asAdmin.body,
  );
  const asSuper = await http('GET', path, sup);
  check(
    `${path}: super_admin -> 200`,
    asSuper.status === 200 && asSuper.body?.success === true,
    asSuper.body,
  );
}
const deniedRows = await waitFor(
  () =>
    sql`SELECT * FROM phi_access_log WHERE action = 'admin.console.denied' AND actor_id = ANY(${[owner.credentialId, prov.credentialId, permOnly.credentialId]})`,
  (r) => r.length >= 9,
);
check(
  'denials are in the access log: actor, 403, success=false, resource admin_console (9 rows: 3 actors x 3 paths)',
  deniedRows.length === 9 &&
    deniedRows.every(
      (x) =>
        x.status_code === 403 &&
        x.success === false &&
        x.resource_type === 'admin_console' &&
        x.purpose === 'platform_administration',
    ),
  deniedRows.map((x) => [x.actor_id, x.status_code]),
);
await expectRevoked(admin, 'GET', '/admin/console/summary');
await expectRevoked(admin, 'GET', '/admin/console/providers');
await expectRevoked(admin, 'GET', '/admin/console/audit');

// ── 2. Provider queue ────────────────────────────────────────────────────────
await clearRateLimit('admin-console', admin.credentialId);
section('2. provider verification queue (/admin/console/providers)');
const pA = await pendingProvider('pa', 2); // two documents
const pB = await pendingProvider('pb', 1);
const pC = await pendingProvider('pc', 0); // registered, nothing submitted
const pD = await pendingProvider('pd', 0);
const pE = await pendingProvider('pe', 0);
const pF = await pendingProvider('pf', 0);
const mine = [pA, pB, pC, pD, pE, pF];

// Before any state change: independent truth of the pending queue.
async function queueTruth(state: string, limit: number, offset: number) {
  const rows = await sql`
    SELECT p.id, p.business_name, p.display_name, p.status::text AS state, p.created_at,
           (SELECT min(created_at) FROM provider_verification v WHERE v.provider_id = p.id) AS submitted_at,
           (SELECT max(reviewed_at) FROM provider_verification v WHERE v.provider_id = p.id) AS last_reviewed_at,
           (SELECT count(*)::int FROM provider_verification v WHERE v.provider_id = p.id AND v.status = 'pending') AS dp,
           (SELECT count(*)::int FROM provider_verification v WHERE v.provider_id = p.id AND v.status = 'approved') AS da,
           (SELECT count(*)::int FROM provider_verification v WHERE v.provider_id = p.id AND v.status = 'rejected') AS dr
      FROM providers p WHERE p.status = ${state}::provider_status
     ORDER BY p.created_at ASC, p.id ASC LIMIT ${limit} OFFSET ${offset}`;
  const [t] =
    await sql`SELECT count(*)::int n FROM providers WHERE status = ${state}::provider_status`;
  return { rows, total: t.n as number };
}
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
const shapeTruth = (r: Json) => ({
  provider_id: r.id,
  name: r.business_name,
  display_name: r.display_name ?? null,
  state: r.state,
  registered_at: iso(r.created_at),
  submitted_at: iso(r.submitted_at),
  last_reviewed_at: iso(r.last_reviewed_at),
  documents: { pending: r.dp, approved: r.da, rejected: r.dr },
});

const q = await quiet(
  () => queueTruth('pending', 100, 0),
  () => http('GET', '/admin/console/providers?limit=100', admin.token),
);
check(
  'providers: default state is pending, 200, success envelope',
  q.res.status === 200 && q.res.body.data.state === 'pending',
  q.res.body,
);
check(
  'providers: the whole pending queue equals the independent SQL (order oldest first, every field)',
  same(q.res.body.data.items, q.expected.rows.map(shapeTruth)),
  { api: q.res.body.data.items?.length, sql: q.expected.rows.length },
);
check(
  'providers: meta.total equals COUNT(*) of pending providers',
  q.res.body.meta?.total === q.expected.total &&
    q.res.body.meta?.limit === 100 &&
    q.res.body.meta?.offset === 0,
  q.res.body.meta,
);
// The queue is oldest first and capped at 100 per page; a database that has run this suite before holds
// more pending providers than that and the fixtures (the newest) sit on a later page. Read every page.
const allPending: Json[] = [...(q.res.body.data.items as Json[])];
for (let off = 100; off < (q.res.body.meta?.total ?? 0); off += 100) {
  const more = await http('GET', `/admin/console/providers?limit=100&offset=${off}`, admin.token);
  allPending.push(...((more.body?.data?.items as Json[]) ?? []));
}
const ids = allPending.map((i) => i.provider_id);
check(
  'providers: the six fixture providers are all in the pending queue',
  mine.every((m) => ids.includes(m.providerId)),
);
const itemA = allPending.find((i) => i.provider_id === pA.providerId);
check(
  'providers: pa shows its name as registered, 2 pending documents and a submitted_at',
  itemA?.name === `acon Clinic pa ${RUN}` &&
    itemA?.documents.pending === 2 &&
    !!itemA?.submitted_at &&
    itemA?.last_reviewed_at === null,
  itemA,
);
const itemC = allPending.find((i) => i.provider_id === pC.providerId);
check(
  'providers: pc submitted nothing -> submitted_at null, zero documents',
  itemC?.submitted_at === null && itemC?.documents.pending === 0,
  itemC,
);
check(
  'providers: no email, owner account, user id or phone in the response',
  !/@longeny\.test|user_id|email|phone|9800000000/.test(q.res.text),
  q.res.text.slice(0, 200),
);
// paging
const total = q.expected.total;
const pg1 = await http('GET', '/admin/console/providers?limit=2&offset=0', admin.token);
const pg2 = await http('GET', '/admin/console/providers?limit=2&offset=2', admin.token);
const sqlPg = await queueTruth('pending', 4, 0);
check(
  'providers: pages of 2 are consecutive slices of the same order; total unchanged',
  same([...pg1.body.data.items, ...pg2.body.data.items], sqlPg.rows.map(shapeTruth)) &&
    pg1.body.meta.total === total &&
    pg2.body.meta.total === total,
  { a: pg1.body.meta, b: pg2.body.meta },
);
const beyond = await http(
  'GET',
  `/admin/console/providers?limit=5&offset=${total + 50}`,
  admin.token,
);
check(
  'providers: offset past the end -> 200, empty items, total kept',
  beyond.status === 200 && beyond.body.data.items.length === 0 && beyond.body.meta.total === total,
  beyond.body,
);

// Move providers through the real admin routes, then read the other states.
const ver = await http('POST', `/admin/providers/${pA.providerId}/verify`, sup, {
  notes: `secret-note-${RUN}`,
});
check('real route: pa verified by the super admin (200)', ver.status === 200, ver.body);
const rej = await http('PATCH', `/admin/providers/${pB.providerId}/status`, sup, {
  status: 'rejected',
  reason: `reject-reason-${RUN}`,
});
check('real route: pb rejected (200)', rej.status === 200, rej.body);
const sus = await http('PUT', `/admin/providers/${pC.providerId}/suspend`, sup, {
  reason: `suspend-reason-${RUN}`,
});
check('real route: pc suspended (200)', sus.status === 200, sus.body);
for (const state of ['verified', 'rejected', 'suspended', 'deactivated', 'pending']) {
  const qs = await quiet(
    () => queueTruth(state, 50, 0),
    () => http('GET', `/admin/console/providers?state=${state}&limit=50`, admin.token),
  );
  check(
    `providers: state=${state} equals the independent SQL (${qs.expected.total} provider(s), first ${Math.min(50, qs.expected.total)} compared)`,
    qs.res.status === 200 &&
      same(qs.res.body.data.items, qs.expected.rows.map(shapeTruth)) &&
      qs.res.body.meta.total === qs.expected.total &&
      qs.res.body.data.state === state,
    { status: qs.res.status, api: qs.res.body?.data?.items?.length, sql: qs.expected.rows.length },
  );
}
const verifiedA = await http(
  'GET',
  '/admin/console/providers?state=verified&limit=100&offset=0',
  admin.token,
);
// pa's documents are now approved with a review time (verified list can be long; find by paging truth instead)
const [paRow] =
  await sql`SELECT count(*) FILTER (WHERE status = 'approved')::int da, max(reviewed_at) lr FROM provider_verification WHERE provider_id = ${pA.providerId}::uuid`;
check(
  'DB: pa has 2 approved documents with a review time (what the queue reports for verified)',
  paRow.da === 2 && !!paRow.lr,
  paRow,
);
check('providers: verified list answers 200', verifiedA.status === 200);
// notes and reasons never appear
const allStates = await Promise.all(
  PSTATES.map((s) => http('GET', `/admin/console/providers?state=${s}&limit=100`, admin.token)),
);
check(
  'providers: review notes and reasons written by admins never appear in any queue',
  allStates.every(
    (r) => !r.text.includes(`${RUN}-`) || !/secret-note|reject-reason|suspend-reason/.test(r.text),
  ) && allStates.every((r) => !/secret-note|reject-reason|suspend-reason/.test(r.text)),
);
// bad params
for (const [name, path] of [
  ['unknown state', '/admin/console/providers?state=banana'],
  ['limit 0', '/admin/console/providers?limit=0'],
  ['limit 101', '/admin/console/providers?limit=101'],
  ['limit not a number', '/admin/console/providers?limit=ten'],
  ['negative offset', '/admin/console/providers?offset=-1'],
  ['unknown parameter', '/admin/console/providers?sort=name'],
] as const) {
  const r = await http('GET', path, admin.token);
  check(
    `providers: ${name} -> 400 VALIDATION_ERROR`,
    r.status === 400 && r.body?.error?.code === 'VALIDATION_ERROR',
    r.body,
  );
}

// ── 3. Summary ───────────────────────────────────────────────────────────────
await clearRateLimit('admin-console', admin.credentialId);
section('3. summary (/admin/console/summary): every card against independent SQL');
const s1 = await quiet(summaryTruth, () => http('GET', '/admin/console/summary', admin.token));
check(
  'summary: 200 success envelope',
  s1.res.status === 200 && s1.res.body?.success === true,
  s1.res.body,
);
check('summary: database was quiet around the read (the comparison below is exact)', s1.stable);
check(
  'summary: every card equals the independent SQL after suppression',
  same(pickSummary(s1.res.body.data), expectedSummary(s1.expected)),
  { api: pickSummary(s1.res.body.data), sql: expectedSummary(s1.expected) },
);
const d = s1.res.body.data;
check(
  'summary: breakdowns carry exactly their keys (stages, provider states, channels, admin action types)',
  same(Object.keys(d.profiles_by_stage), STAGES) &&
    same(Object.keys(d.providers_by_state), PSTATES) &&
    same(Object.keys(d.notification_failures_last_7d), CHANNELS) &&
    same(Object.keys(d.sensitive_events_last_7d.admin_actions_by_type), ACTIONS),
  Object.keys(d),
);
check(
  'summary: no total is published beside a breakdown (no "total" key anywhere)',
  !/"total"/i.test(s1.res.text),
  Object.keys(d),
);
check(
  'summary: suppression rule is stated (threshold 5, mask <5)',
  d.suppression?.threshold === 5 && d.suppression?.mask === '<5',
);
check(
  'summary: no id or name of any profile/account (no UUID anywhere)',
  (s1.res.text.match(UUID_RE) ?? []).length === 0,
  s1.res.text.match(UUID_RE),
);
check(
  'summary: generated_at is a current timestamp',
  Math.abs(Date.now() - Date.parse(d.generated_at)) < 60_000,
);

section('3b. small cells and zero');
// Coverage of the rule on the live cells: which cells are zero, small (1..4) or large right now.
const flat = (t: Truth) =>
  [
    ...Object.entries(t.stages).map(([k, v]) => [
      `profiles_by_stage.${k}`,
      v,
      d.profiles_by_stage[k],
    ]),
    ...Object.entries(t.provs).map(([k, v]) => [
      `providers_by_state.${k}`,
      v,
      d.providers_by_state[k],
    ]),
    ...Object.entries(t.notifs).map(([k, v]) => [
      `notification_failures_last_7d.${k}`,
      v,
      d.notification_failures_last_7d[k],
    ]),
    ...Object.entries(t.acts).map(([k, v]) => [
      `admin_actions_by_type.${k}`,
      v,
      d.sensitive_events_last_7d.admin_actions_by_type[k],
    ]),
    ['accounts', t.accounts, d.accounts],
    ['open_red_flags', t.flags, d.open_red_flags],
    ['pending_reassessments', t.reass, d.pending_reassessments],
    ['pending_care_team_proposals', t.props, d.pending_care_team_proposals],
    ['access_denied', t.denied, d.sensitive_events_last_7d.access_denied],
  ] as Array<[string, number, number | string]>;
const cells = flat(s1.expected);
const smallCells = cells.filter(([, v]) => v > 0 && v < 5);
const zeroCells = cells.filter(([, v]) => v === 0);
const largeCells = cells.filter(([, v]) => v >= 5);
if (smallCells.length > 0) {
  check(
    `small cells on live data are masked: ${smallCells.map(([k, v]) => `${k}=${v}`).join(', ')} -> '<5'`,
    smallCells.every(([, , shown]) => shown === '<5'),
    smallCells,
  );
} else
  skip(
    'a live small cell (1 to 4)',
    'none exists in this database right now; the deterministic probes below create them',
  );
check(
  `zero cells stay the integer 0 (${zeroCells.length} cells)`,
  zeroCells.every(([, , shown]) => shown === 0),
  zeroCells,
);
check(
  `large cells (>= 5) are the exact integer (${largeCells.length} cells)`,
  largeCells.every(([, v, shown]) => shown === v),
  largeCells.slice(0, 3),
);

// Zero stays 0: a state nobody is in.
const zeroStates = PSTATES.filter(
  (s) => base0.provs[s] === 0 && s !== 'pending' && s !== 'rejected' && s !== 'suspended',
);
if (zeroStates.length > 0) {
  check(
    `zero stays 0: providers_by_state.${zeroStates[0]} (no provider in that state)`,
    d.providers_by_state[zeroStates[0] as string] === 0,
    d.providers_by_state,
  );
} else skip('zero stays 0 (providers)', 'every provider state has rows in this database');
// The fixture made pb rejected and pc suspended. If the database held none before, each cell is exactly 1.
for (const [state, who] of [
  ['rejected', 'pb'],
  ['suspended', 'pc'],
] as const) {
  const before = base0.provs[state];
  const now = s1.expected.provs[state];
  if (before === 0) {
    check(
      `small cell: providers_by_state.${state} = ${now} real row(s) -> '<5'`,
      now >= 1 && now <= 4 && d.providers_by_state[state] === '<5',
      { now, shown: d.providers_by_state[state] },
    );
  } else if (before >= 5) {
    check(
      `providers_by_state.${state} is large (${now}) -> shown as the integer`,
      d.providers_by_state[state] === now,
    );
  } else {
    check(
      `providers_by_state.${state} (${now}) shown per the rule`,
      d.providers_by_state[state] === mask(now),
    );
  }
  void who;
}
// Cross the threshold with real routes: push rejected to >= 5 and read the integer.
let rejectedNow = s1.expected.provs.rejected;
const extra: Array<{ account: unknown; providerId: string }> = [];
let guard = 0;
while (rejectedNow < 5 && guard++ < 6) {
  const px = await pendingProvider(`px${guard}`, 0);
  extra.push(px);
  const r = await http('PATCH', `/admin/providers/${px.providerId}/status`, sup, {
    status: 'rejected',
    reason: 'threshold probe',
  });
  check(
    `threshold probe ${guard}: provider rejected through the real route (200)`,
    r.status === 200,
    r.body,
  );
  rejectedNow++;
  const sx = await quiet(summaryTruth, () => http('GET', '/admin/console/summary', admin.token));
  const shown = sx.res.body.data.providers_by_state.rejected;
  check(
    `rejected = ${sx.expected.provs.rejected} real rows -> shown as ${JSON.stringify(mask(sx.expected.provs.rejected))}`,
    shown === mask(sx.expected.provs.rejected),
    { sql: sx.expected.provs.rejected, shown },
  );
}
// pending shows the same rule as the queue grows/shrinks
const sPend = await quiet(summaryTruth, () => http('GET', '/admin/console/summary', admin.token));
check(
  'providers_by_state.pending follows the rule too',
  sPend.res.body.data.providers_by_state.pending === mask(sPend.expected.provs.pending),
  { sql: sPend.expected.provs.pending, shown: sPend.res.body.data.providers_by_state.pending },
);

await clearRateLimit('admin-console', admin.credentialId);
section('3c. deltas through real routes');
const pBefore = await quiet(summaryTruth, () => http('GET', '/admin/console/summary', admin.token));
const acctBefore = pBefore.expected.accounts;
const owner2 = await register('owner2', 'acon');
const P = (await createProfile(owner2.token, 'Zelda')).id;
const prop = await http('POST', `/profiles/${P}/care-team`, admin.token, {
  providerId: prov.providerId,
  role: 'lead',
});
check(
  'a lead seat is proposed through the real route (201, waiting for the account holder)',
  prop.status === 201,
  prop.body,
);
const pAfter = await quiet(summaryTruth, () => http('GET', '/admin/console/summary', admin.token));
check(
  'pending_care_team_proposals went up by exactly 1 (API and SQL)',
  pAfter.expected.props === pBefore.expected.props + 1 &&
    pAfter.res.body.data.pending_care_team_proposals === mask(pAfter.expected.props) &&
    pAfter.res.body.data.pending_care_team_proposals !==
      pBefore.res.body.data.pending_care_team_proposals,
  {
    before: pBefore.res.body.data.pending_care_team_proposals,
    after: pAfter.res.body.data.pending_care_team_proposals,
  },
);
check(
  'accounts went up by the account registered meanwhile (API and SQL)',
  pAfter.expected.accounts === acctBefore + 1 &&
    pAfter.res.body.data.accounts === mask(pAfter.expected.accounts),
  { acctBefore, after: pAfter.expected.accounts },
);
// the account holder confirms the seat -> it is no longer pending
const consent = await http(
  'POST',
  `/profiles/${P}/care-team/${prop.body?.data?.id}/consent`,
  owner2.token,
);
check(
  'the account holder confirms the seat (seat active)',
  consent.body?.data?.status === 'active',
  consent.body,
);
const pConfirmed = await quiet(summaryTruth, () =>
  http('GET', '/admin/console/summary', admin.token),
);
check(
  'after the confirmation pending_care_team_proposals went back down by exactly 1 (API and SQL)',
  pConfirmed.expected.props === pAfter.expected.props - 1 &&
    pConfirmed.res.body.data.pending_care_team_proposals === mask(pConfirmed.expected.props),
  { before: pAfter.expected.props, after: pConfirmed.expected.props },
);
check(
  'summary never shows the profile first name used in the fixture',
  !pConfirmed.res.text.includes('Zelda'),
);
const sBad = await http('GET', '/admin/console/summary?x=1', admin.token);
check(
  'summary: unknown parameter -> 400 VALIDATION_ERROR',
  sBad.status === 400 && sBad.body?.error?.code === 'VALIDATION_ERROR',
  sBad.body,
);

// ── 4. Audit trail ───────────────────────────────────────────────────────────
await clearRateLimit('admin-console', admin.credentialId);
section('4. audit (/admin/console/audit): rows, merge order, filters');
const FROM = today;
const TO = today;
const startTs = `${FROM}T00:00:00Z`;
const endTs = `${day(1)}T00:00:00Z`;
async function auditTruth(type: string | null, limit: number, offset: number) {
  const aa = !type || type === 'admin_action';
  const dd = !type || type === 'access_denied';
  const rr = !type || type === 'admin_read';
  const take = limit + offset;
  const a = aa
    ? await sql`SELECT id::text, created_at AS at, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS atx, admin_id::text AS actor_id, NULL AS actor_role, action_type::text AS action, target_type, target_id::text AS target_id FROM admin_actions WHERE created_at >= ${startTs}::timestamptz AND created_at < ${endTs}::timestamptz ORDER BY created_at DESC, id DESC LIMIT ${take}`
    : [];
  const den = dd
    ? await sql`SELECT id::text, occurred_at AS at, to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS atx, actor_id, actor_role, action, resource_type AS target_type, NULL AS target_id, status_code FROM phi_access_log WHERE success = false AND occurred_at >= ${startTs}::timestamptz AND occurred_at < ${endTs}::timestamptz ORDER BY occurred_at DESC, id DESC LIMIT ${take}`
    : [];
  const rd = rr
    ? await sql`SELECT id::text, occurred_at AS at, to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS atx, actor_id, actor_role, action, resource_type AS target_type, NULL AS target_id, status_code FROM phi_access_log WHERE success = true AND action LIKE 'admin.%' AND occurred_at >= ${startTs}::timestamptz AND occurred_at < ${endTs}::timestamptz ORDER BY occurred_at DESC, id DESC LIMIT ${take}`
    : [];
  const tag = (rows: Json[], t: string, outcome: string) =>
    rows.map((r) => ({
      atx: r.atx as string,
      id: r.id as string,
      type: t,
      at: new Date(r.at).toISOString(),
      actor_id: r.actor_id as string,
      actor_role: (r.actor_role as string | null) ?? null,
      action: r.action as string,
      target_type: (r.target_type as string | null) ?? null,
      target_id: (r.target_id as string | null) ?? null,
      outcome,
      status_code: t === 'admin_action' ? null : (r.status_code as number),
    }));
  const merged = [
    ...tag(a, 'admin_action', 'success'),
    ...tag(den, 'access_denied', 'denied'),
    ...tag(rd, 'admin_read', 'success'),
  ]
    // newest first; the same instant is ordered by id descending (uuid text order = byte order)
    .sort((x, y) =>
      x.atx < y.atx ? 1 : x.atx > y.atx ? -1 : x.id < y.id ? 1 : x.id > y.id ? -1 : 0,
    )
    .map(({ atx: _atx, ...row }) => row);
  const [ca] = aa
    ? await sql`SELECT count(*)::int n FROM admin_actions WHERE created_at >= ${startTs}::timestamptz AND created_at < ${endTs}::timestamptz`
    : [{ n: 0 }];
  const [cd] = dd
    ? await sql`SELECT count(*)::int n FROM phi_access_log WHERE success = false AND occurred_at >= ${startTs}::timestamptz AND occurred_at < ${endTs}::timestamptz`
    : [{ n: 0 }];
  const [cr] = rr
    ? await sql`SELECT count(*)::int n FROM phi_access_log WHERE success = true AND action LIKE 'admin.%' AND occurred_at >= ${startTs}::timestamptz AND occurred_at < ${endTs}::timestamptz`
    : [{ n: 0 }];
  return { items: merged.slice(offset, offset + limit), total: ca.n + cd.n + cr.n };
}
const auditUrl = (extra: string) => `/admin/console/audit?from=${FROM}&to=${TO}${extra}`;

for (const type of ['admin_action', 'access_denied', 'admin_read', null] as const) {
  const url = auditUrl(`${type ? `&type=${type}` : ''}&limit=25`);
  const a = await quiet(
    () => auditTruth(type, 25, 0),
    () => http('GET', url, admin.token),
  );
  check(
    `audit type=${type ?? '(all)'}: 25 newest rows equal the independent merge of the source tables (every field, order)`,
    a.res.status === 200 && same(a.res.body.data.items, a.expected.items),
    { api: a.res.body?.data?.items?.slice(0, 2), sql: a.expected.items.slice(0, 2) },
  );
  check(
    `audit type=${type ?? '(all)'}: meta.total = COUNT(*) of the source rows (${a.expected.total})`,
    a.res.body.meta?.total === a.expected.total && a.res.body.meta?.limit === 25,
    { status: a.res.status, meta: a.res.body.meta },
  );
  check(
    `audit type=${type ?? '(all)'}: every row has the filtered type`,
    !type || (a.res.body.data.items as Json[]).every((i) => i.type === type),
  );
}

// admin_actions produced by the real routes in this run are present with the right actor/target/action.
const ar = await http('GET', auditUrl('&type=admin_action&limit=200'), admin.token);
const mineTargets = new Set([
  pA.providerId,
  pB.providerId,
  pC.providerId,
  ...extra.map((e) => e.providerId),
]);
const rowsMine = (ar.body.data.items as Json[]).filter((i) => mineTargets.has(i.target_id));
const dbMine =
  await sql`SELECT admin_id::text, action_type::text, target_type, target_id::text FROM admin_actions WHERE target_id = ANY(${[...mineTargets]}::uuid[])`;
check(
  `audit: the ${dbMine.length} admin actions of this run (verify, status change, suspend) are listed with actor, action and target`,
  rowsMine.length === dbMine.length &&
    dbMine.length >= 3 &&
    rowsMine.every((i) =>
      dbMine.some(
        (x) =>
          x.admin_id === i.actor_id &&
          x.action_type === i.action &&
          x.target_type === i.target_type &&
          x.target_id === i.target_id,
      ),
    ),
  { listed: rowsMine.length, db: dbMine.length },
);
check(
  'audit: an admin action carries no outcome other than success and no status code',
  rowsMine.every((i) => i.outcome === 'success' && i.status_code === null && i.actor_role === null),
);
const sawVerify = rowsMine.find((i) => i.target_id === pA.providerId);
check(
  'audit: pa verification is action verify_provider on target_type provider',
  sawVerify?.action === 'verify_provider' && sawVerify?.target_type === 'provider',
  sawVerify,
);

// Console reads are in the trail as admin_read rows, by this admin.
const reads =
  await sql`SELECT action, count(*)::int n FROM phi_access_log WHERE actor_id = ${admin.credentialId} AND success = true AND action LIKE 'admin.console.%' GROUP BY 1`;
const listedReads = await http('GET', auditUrl('&type=admin_read&limit=200'), admin.token);
const listedByMe = (listedReads.body.data.items as Json[]).filter(
  (i) => i.actor_id === admin.credentialId && i.action.startsWith('admin.console.'),
);
check(
  'audit: this admin console reads appear as admin_read rows (counted against the access log)',
  listedByMe.length >= reads.reduce((s, r) => s + r.n, 0) - 1 &&
    listedByMe.every(
      (i) =>
        i.outcome === 'success' &&
        i.status_code === 200 &&
        i.target_type === 'admin_console' &&
        ['admin', 'super_admin'].includes(i.actor_role),
    ),
  { listed: listedByMe.length, db: reads },
);

// Denied attempts in the trail.
const denied = await http('GET', auditUrl('&type=access_denied&limit=200'), admin.token);
const ownerDenied = (denied.body.data.items as Json[]).filter(
  (i) => i.actor_id === owner.credentialId && i.action === 'admin.console.denied',
);
check(
  'audit: the plain user refused 3 times above is listed as access_denied, 403, outcome denied',
  ownerDenied.length === 3 &&
    ownerDenied.every(
      (i) =>
        i.status_code === 403 &&
        i.outcome === 'denied' &&
        i.actor_role === 'user' &&
        i.target_type === 'admin_console',
    ),
  ownerDenied,
);

// Paging.
const full = await quiet(
  () => auditTruth(null, 6, 0),
  () => http('GET', auditUrl('&limit=6'), admin.token),
);
check('audit paging: first page of 6', same(full.res.body.data.items, full.expected.items));
const off = await quiet(
  () => auditTruth(null, 4, 3),
  () => http('GET', auditUrl('&limit=4&offset=3'), admin.token),
);
check(
  'audit paging: limit 4 offset 3 equals rows 4 to 7 of the merge',
  same(off.res.body.data.items, off.expected.items) && off.res.body.meta.offset === 3,
  off.res.body.meta,
);

// Fields: only these. Nothing else leaks.
const keysOk = (full.res.body.data.items as Json[]).every((i) =>
  same(Object.keys(i).sort(), [
    'action',
    'actor_id',
    'actor_role',
    'at',
    'id',
    'outcome',
    'status_code',
    'target_id',
    'target_type',
    'type',
  ]),
);
check(
  'audit: a row has exactly 10 fields (no path, payload, details, profile id, ip or user agent)',
  keysOk,
  Object.keys(full.res.body.data.items[0] ?? {}),
);
const everything = (
  await Promise.all(
    ['admin_action', 'access_denied', 'admin_read'].map((t) =>
      http('GET', auditUrl(`&type=${t}&limit=200`), admin.token),
    ),
  )
)
  .map((r) => r.text)
  .join('\n');
check(
  'audit: notes and reasons typed by admins during the run never appear',
  !/secret-note|reject-reason|suspend-reason|threshold probe/.test(everything),
);
check(
  'audit: no patient or profile data (profile first name, /profiles/ paths, user agents)',
  !everything.includes('Zelda') &&
    !/\/profiles\//.test(everything) &&
    !/user_agent|profile_id|"path"|"ip"|details/.test(everything),
);

// Range semantics.
const future = await http('GET', `/admin/console/audit?from=${day(10)}&to=${day(12)}`, admin.token);
check(
  'audit: a range with no rows -> 200, empty items, total 0',
  future.status === 200 && future.body.data.items.length === 0 && future.body.meta.total === 0,
  future.body,
);
const dflt = await http('GET', '/admin/console/audit?limit=1', admin.token);
check(
  'audit: no from/to -> the last 90 days ending today (UTC)',
  dflt.status === 200 && dflt.body.data.range.to === today && dflt.body.data.range.days === 90,
  dflt.body.data?.range,
);
for (const [name, path, code] of [
  ['from after to', `/admin/console/audit?from=${day(2)}&to=${day(1)}`, 'INVALID_RANGE'],
  [
    'range wider than 366 days',
    `/admin/console/audit?from=${day(-400)}&to=${today}`,
    'INVALID_RANGE',
  ],
  [
    'a datetime instead of a date',
    `/admin/console/audit?from=${today}T10:00:00Z`,
    'VALIDATION_ERROR',
  ],
  ['not a calendar date', '/admin/console/audit?from=2026-02-30', 'VALIDATION_ERROR'],
  ['unknown type', '/admin/console/audit?type=everything', 'VALIDATION_ERROR'],
  ['limit 0', '/admin/console/audit?limit=0', 'VALIDATION_ERROR'],
  ['limit 201', '/admin/console/audit?limit=201', 'VALIDATION_ERROR'],
  ['negative offset', '/admin/console/audit?offset=-5', 'VALIDATION_ERROR'],
  ['unknown parameter', '/admin/console/audit?actor=x', 'VALIDATION_ERROR'],
] as const) {
  const r = await http('GET', path, admin.token);
  check(`audit: ${name} -> 400 ${code}`, r.status === 400 && r.body?.error?.code === code, r.body);
}

// ── 5. Every read is audited ─────────────────────────────────────────────────
await clearRateLimit('admin-console', admin.credentialId);
section('5. every console read writes an access-log row (counts, no data)');
const marker = new Date();
await sleep(50);
const r1 = await http('GET', '/admin/console/summary', admin.token, undefined, UP, {
  'X-Correlation-ID': `acon-${RUN}-s`,
});
const r2 = await http(
  'GET',
  '/admin/console/providers?state=pending&limit=3&offset=1',
  admin.token,
  undefined,
  UP,
  { 'X-Correlation-ID': `acon-${RUN}-p` },
);
const r3 = await http('GET', auditUrl('&type=admin_action&limit=2'), admin.token, undefined, UP, {
  'X-Correlation-ID': `acon-${RUN}-a`,
});
const rows = await waitFor(
  () =>
    sql`SELECT * FROM phi_access_log WHERE actor_id = ${admin.credentialId} AND occurred_at >= ${marker.toISOString()}::timestamptz AND success = true AND action LIKE 'admin.console.%' ORDER BY occurred_at`,
  (x) => x.length >= 3,
);
const byAction = Object.fromEntries(rows.map((x) => [x.action, x]));
const sRow = byAction['admin.console.summary.read'];
const pRow = byAction['admin.console.providers.read'];
const aRow = byAction['admin.console.audit.read'];
check(
  'summary read: row with actor, role, GET, 200, resource admin_console, purpose platform_administration, correlation id',
  !!sRow &&
    sRow.actor_role === 'admin' &&
    sRow.method === 'GET' &&
    sRow.status_code === 200 &&
    sRow.resource_type === 'admin_console' &&
    sRow.purpose === 'platform_administration' &&
    sRow.correlation_id === `acon-${RUN}-s` &&
    sRow.profile_id === null &&
    sRow.path === '/admin/console/summary',
  sRow,
);
check(
  'summary read: detail says aggregates only and holds no number',
  sameObj(sRow?.detail, { report: 'summary', aggregates_only: true }),
  sRow?.detail,
);
check(
  'providers read: detail holds the filter and the counts the response reported',
  sameObj(pRow?.detail, {
    report: 'providers',
    state: 'pending',
    limit: 3,
    offset: 1,
    rows_total: r2.body.meta.total,
    rows_returned: r2.body.data.items.length,
  }),
  { row: pRow?.detail, meta: r2.body.meta },
);
check(
  'audit read: detail holds the type, the range and the counts the response reported',
  sameObj(aRow?.detail, {
    report: 'audit',
    type: 'admin_action',
    from: FROM,
    to: TO,
    limit: 2,
    offset: 0,
    rows_total: r3.body.meta.total,
    rows_returned: r3.body.data.items.length,
  }),
  { row: aRow?.detail, meta: r3.body.meta },
);
check(
  'the three reads answered 200',
  [r1, r2, r3].every((r) => r.status === 200),
);
const sRowSuper = await http('GET', '/admin/console/summary', sup);
const [supAudit] = await waitFor(
  () =>
    sql`SELECT actor_role FROM phi_access_log WHERE action = 'admin.console.summary.read' AND actor_id <> ${admin.credentialId} ORDER BY occurred_at DESC LIMIT 1`,
  (x) => x.length > 0,
);
check(
  'a super_admin read is recorded with role super_admin',
  sRowSuper.status === 200 && supAudit?.actor_role === 'super_admin',
  supAudit,
);
const failedRead = await http('GET', '/admin/console/summary?x=1', admin.token);
const badRows = await waitFor(
  () =>
    sql`SELECT * FROM phi_access_log WHERE actor_id = ${admin.credentialId} AND action = 'admin.console.denied' AND status_code = 400`,
  (x) => x.length >= 1,
);
check(
  'a refused read (400) is recorded as a denial with its status code',
  failedRead.status === 400 && badRows.length >= 1 && badRows.every((x) => x.success === false),
  badRows.map((x) => x.status_code),
);

const anon = await http('GET', '/admin/console/summary', null);
const anonRows = await waitFor(
  () =>
    sql`SELECT * FROM phi_access_log WHERE actor_id = 'anonymous' AND action = 'admin.console.denied' AND status_code = 401 AND occurred_at >= ${marker.toISOString()}::timestamptz`,
  (x) => x.length >= 1,
);
check(
  'an unauthenticated attempt is recorded as actor anonymous, 401, success false',
  anon.status === 401 && anonRows.length >= 1 && anonRows.every((x) => x.success === false),
  anonRows.length,
);

// ── 6. Rate limit ────────────────────────────────────────────────────────────
section('6. rate limit: 60 a minute per account');
await clearRateLimit('admin-console', admin2.credentialId);
let okN = 0;
let got429: Json | null = null;
for (let i = 0; i < 70; i++) {
  const r = await http('GET', '/admin/console/providers?limit=1', admin2.token);
  if (r.status === 200) okN++;
  else {
    got429 = r;
    break;
  }
}
check(
  'request 61 in a minute -> 429 after exactly 60 answers',
  okN === 60 && got429?.status === 429,
  { okN, status: got429?.status, body: got429?.body },
);
const other = await http('GET', '/admin/console/summary', admin.token);
check('another account is not throttled by it (the limit is per account)', other.status === 200);
const crossRoute = await http('GET', '/admin/console/audit?limit=1', admin2.token);
check(
  'the limit is shared by the three console routes of one account',
  crossRoute.status === 429,
  crossRoute.status,
);
await clearRateLimit('admin-console', admin2.credentialId);

// ── 7. Suspending a user ends the account for real (G181, V-W14-2) ──────────────
section('7. PATCH /admin/users/:id/status disables the sign-in credential (G181)');
{
  const victim = await register('victim', 'acon');
  const session = await loginFull(victim.email, PASSWORD); // a second, live session with a refresh token
  const rowOf = async () =>
    (
      await sql`SELECT id::text AS id, status::text AS status FROM users WHERE auth_id = ${victim.credentialId}::uuid`
    )[0] as Json;
  const row = await rowOf();
  const setStatus = (status: string, reason?: string, base = UP) =>
    http('PATCH', `/admin/users/${row.id}/status`, admin.token, { status, reason }, base);
  const actions = async () =>
    Number(
      (await sql`SELECT count(*)::int AS n FROM admin_actions WHERE target_id = ${row.id}::uuid`)[0]
        ?.n,
    );

  check(
    'before: the old token works and login works',
    (await http('GET', '/profiles', victim.token)).status === 200 &&
      (await authHttp('POST', '/auth/login', null, { email: victim.email, password: PASSWORD }))
        .status === 200,
  );

  let r = await setStatus('suspended', 'g181 e2e');
  check('suspend -> 200', r.status === 200 && r.body?.data?.status === 'suspended', r);
  check('the users row says suspended', (await rowOf()).status === 'suspended');
  r = await http('GET', '/profiles', victim.token);
  check('the access token held before the suspension is refused (401)', r.status === 401, r.status);
  r = await http('GET', '/profiles', session.accessToken);
  check('so is the token of the second session (401)', r.status === 401, r.status);
  r = await authHttp('POST', '/auth/refresh', null, { refreshToken: session.refreshToken });
  check('the refresh token is refused', r.status === 401 || r.status === 403, r.status);
  r = await authHttp('POST', '/auth/login', null, { email: victim.email, password: PASSWORD });
  check('login is refused while suspended', r.status === 401 || r.status === 403, r);

  r = await setStatus('deactivated', 'g181 e2e');
  check('deactivate -> 200', r.status === 200 && r.body?.data?.status === 'deactivated', r);
  r = await authHttp('POST', '/auth/login', null, { email: victim.email, password: PASSWORD });
  check('login is refused while deactivated', r.status === 401 || r.status === 403, r);

  r = await setStatus('active', 'g181 e2e');
  check('reactivate -> 200', r.status === 200 && r.body?.data?.status === 'active', r);
  // Disabling invalidates every token issued up to the end of the current second
  // (includeCurrentSecond), so a token minted in that same second would be refused too. A person
  // cannot reactivate and sign in within a second; the test waits it out.
  await Bun.sleep(2100);
  r = await authHttp('POST', '/auth/login', null, { email: victim.email, password: PASSWORD });
  check('login works again after reactivation', r.status === 200, r);
  const fresh = r.body?.data?.accessToken as string;
  check('and the new token works', (await http('GET', '/profiles', fresh)).status === 200);
  check(
    'the old pre-suspension token stays dead (tokens are not resurrected)',
    (await http('GET', '/profiles', victim.token)).status === 401,
  );

  // `inactive` is a profile state: it must not touch the credential.
  r = await setStatus('inactive');
  check('inactive -> 200', r.status === 200, r);
  r = await authHttp('POST', '/auth/login', null, { email: victim.email, password: PASSWORD });
  check('inactive does not disable login', r.status === 200, r.status);
  r = await setStatus('active');
  check('back to active -> 200', r.status === 200, r);

  // Fail closed: a user-provider whose auth service is unreachable must not report a suspension.
  const REPO = resolve(import.meta.dir, '../../..');
  const deadPort = 3398;
  const ownPort = 3397;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  const own = Bun.spawn(['bun', 'src/index.ts'], {
    cwd: resolve(REPO, 'apps/user-provider-service'),
    env: {
      ...env,
      USER_PROVIDER_SERVICE_PORT: String(ownPort),
      AUTH_SERVICE_URL: `http://127.0.0.1:${deadPort}`,
    },
    stdout: 'ignore',
    stderr: 'ignore',
  });
  try {
    let up = false;
    for (let i = 0; i < 40 && !up; i++) {
      await Bun.sleep(500);
      up = Boolean((await fetch(`http://localhost:${ownPort}/health`).catch(() => null))?.ok);
    }
    check('own user-provider with an unreachable auth service is healthy', up);
    const before = await actions();
    r = await setStatus('suspended', 'g181 fail closed', `http://localhost:${ownPort}`);
    check(
      'auth unreachable: suspend is refused with 503, not reported as done',
      r.status === 503,
      r,
    );
    check('and the users row is unchanged', (await rowOf()).status === 'active');
    check('and no admin action was recorded for the failed change', (await actions()) === before);
    r = await authHttp('POST', '/auth/login', null, { email: victim.email, password: PASSWORD });
    check('and the account still signs in (nothing half-applied)', r.status === 200, r.status);
  } finally {
    own.kill();
  }
}

await finish();
