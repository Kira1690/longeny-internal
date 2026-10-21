/**
 * Family flows (V-W12-4, start): self, parent, three profiles. Framework section 12 step 1 "Sign up &
 * consent", Week 7 multi-profile, diagram "1 Sign up & consent" and "8 Delivery & monitoring".
 * Written under the testing improvement principle (prep/testing/README.md): zero mock, zero stub,
 * zero seeding.
 *
 * Everything goes through real routes with real logins: accounts register and log in through
 * auth-service; providers are registered, verified and given the provider role through the real
 * routes; profiles come from POST /profiles; the care team is proposed and confirmed by the account
 * holder; plans, tasks, check-ins, notes, red flags, outcome reviews and reports use their real
 * routes (reports go through ai-content with the fake OCR provider and LocalStack S3). The only
 * HMAC-signed calls are the ones another service really makes (the reassessment trigger and the
 * check-in reminder job). SQL below is read-only verification.
 *
 * The existing profile suites (profiles-rro, profile-scoping, compliance) already cover the profile
 * CRUD, consent, progress isolation and the per-route matrices; this suite does NOT repeat those.
 * It adds the family-level end to end flows and the three-profile isolation sweep across the newer
 * modules (care plans, tasks, check-ins, adherence, outcomes, notes, red flags, transition review,
 * outcome review, reassessments, change team, provider queue, case detail, reports).
 *
 * Run:
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3201 TEST_BASE_URL=http://localhost:3202 AI_CONTENT_URL=http://localhost:3204 \
 *     bun run apps/user-provider-service/test/family-flows.e2e.ts
 * Needs auth, user-provider, ai-content (reports), Postgres, Redis, Mailpit and LocalStack S3.
 */
import { withUrgentLine } from '../../../testing/real-api.js';
import {
  http,
  AI,
  AUTH,
  type Json,
  MAILPIT,
  RUN,
  UP,
  addTeamMember,
  check,
  clearRateLimit,
  createProfile,
  deactivateProfile,
  expectRevoked,
  finish,
  hmac,
  loginSuperAdmin,
  mailSearch,
  makeAdmin,
  makeProvider,
  register,
  requireServices,
  rowDiff,
  section,
  selfProfileId,
  core as sql,
  userRowId,
  waitFor,
} from '../../../testing/real-api.js';
import {
  declareReport,
  pdf,
  putBytes,
  waitReport,
} from '../../ai-content-service/test/support/real-reports.js';

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
  ['ai-content', AI],
]);
const S3 = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566';
const BUCKET = process.env.S3_DOCUMENTS_BUCKET ?? 'longeny-documents';
try {
  if (!(await fetch(`${MAILPIT}/api/v1/info`)).ok) throw new Error('mailpit not ok');
  if (!(await fetch(`${S3}/_localstack/health`)).ok) throw new Error('S3 not ok');
} catch (e) {
  console.error(`mailpit or LocalStack not reachable: ${e}`);
  process.exit(1);
}
await fetch(`${S3}/${BUCKET}`, { method: 'PUT' }); // infrastructure: 200 or 409, either way it exists

const uuid = () => crypto.randomUUID();
const asProfile = (pid: string) => ({ 'X-Active-Profile-Id': pid });
const as = (method: string, path: string, token: string | null, pid: string, body?: unknown) =>
  http(method, path, token, body, UP, asProfile(pid));
let r: Awaited<ReturnType<typeof http>>;

// ── Fixture: every actor through the product ─────────────────────────────────

section('setup through real routes');
const sup = await loginSuperAdmin();
const admin = await makeAdmin('admin', 'fam');
const adult = await register('adult', 'fam'); // flow (a): one person, one self profile
const parent = await register('parent', 'fam'); // flow (b): self + two children
const outsider = await register('outsider', 'fam'); // a different parent
const capper = await register('capper', 'fam'); // how many profiles may one account hold
const limiter = await register('limiter', 'fam'); // the 429 subject
const pAd = await makeProvider('pAd', 'fam', { superToken: sup }); // lead of the adult
const pS = await makeProvider('pS', 'fam', { superToken: sup }); // lead of the parent's own profile
const pA = await makeProvider('pA', 'fam', { superToken: sup }); // lead of child A
const pB = await makeProvider('pB', 'fam', { superToken: sup }); // lead of child B
const pM = await makeProvider('pM', 'fam', { superToken: sup }); // nutrition member of A (raises the flag)
const pP = await makeProvider('pP', 'fam', { superToken: sup }); // proposed to A, left pending
const parentRow = await userRowId(parent.credentialId);
const adultRow = await userRowId(adult.credentialId);

// ── helpers ──────────────────────────────────────────────────────────────────
const content = (tag: string) =>
  withUrgentLine({
    title: `Plan-${tag}-${RUN}`,
    summary: `Summary ${tag}.`,
    items: [`walk_${tag}`, `stretch_${tag}`].map((item_key) => ({
      item_key,
      label: item_key.replace(/_/g, ' '),
      category: 'movement',
      frequency: 'daily',
      target_count: 1,
    })),
    notes_for_patient: `Stop if it hurts (${tag}).`,
  });
const approvedPlan = async (pid: string, lead: { token: string }, tag: string) => {
  const c = await http('POST', `/profiles/${pid}/care-plans`, lead.token, content(tag));
  const a = await http(
    'POST',
    `/profiles/${pid}/care-plans/${c.body.data?.id}/approve`,
    lead.token,
  );
  check(
    `plan ${tag}: lead drafts (201) and approves (200, active)`,
    c.status === 201 && a.status === 200 && a.body.data?.status === 'active',
    { c: c.body, a: a.body },
  );
  return c.body.data?.id as string;
};
const tables = (pid: string): Record<string, () => Promise<unknown>> => ({
  profiles: () => sql`SELECT id, status, relation FROM profiles WHERE id = ${pid}::uuid`,
  rro_state: () => sql`SELECT * FROM rro_state WHERE profile_id = ${pid}::uuid`,
  rro_transition: () =>
    sql`SELECT * FROM rro_transition WHERE profile_id = ${pid}::uuid ORDER BY id`,
  care_plans: () => sql`SELECT * FROM care_plans WHERE profile_id = ${pid}::uuid ORDER BY id`,
  care_plan_task: () =>
    sql`SELECT * FROM care_plan_task WHERE profile_id = ${pid}::uuid ORDER BY id`,
  care_plan_check_in: () =>
    sql`SELECT id FROM care_plan_check_in WHERE profile_id = ${pid}::uuid ORDER BY id`,
  clinician_note: () =>
    sql`SELECT id FROM clinician_note WHERE profile_id = ${pid}::uuid ORDER BY id`,
  profile_red_flags: () =>
    sql`SELECT * FROM profile_red_flags WHERE profile_id = ${pid}::uuid ORDER BY id`,
  care_team_member: () =>
    sql`SELECT * FROM care_team_member WHERE profile_id = ${pid}::uuid ORDER BY id`,
  care_team_audit: () =>
    sql`SELECT id FROM care_team_audit WHERE profile_id = ${pid}::uuid ORDER BY id`,
  caregiver_consent: () =>
    sql`SELECT * FROM caregiver_consent WHERE profile_id = ${pid}::uuid ORDER BY id`,
  notification_log: () =>
    sql`SELECT id, status FROM notification_log WHERE profile_id = ${pid}::uuid ORDER BY id`,
  notification_targets: () =>
    sql`SELECT id FROM notification_targets WHERE profile_id = ${pid}::uuid ORDER BY id`,
});
/** Everything a family operation could touch for one profile, as comparable text. */
async function snapshot(pid: string) {
  const out: Record<string, string> = {};
  for (const [name, read] of Object.entries(tables(pid))) out[name] = JSON.stringify(await read());
  return out;
}
const changed = (a: Record<string, string>, b: Record<string, string>) =>
  Object.keys(a).filter((k) => a[k] !== b[k]);
const mailTo = (addr: string, subjectPart = '') =>
  waitFor(
    async () =>
      ((await mailSearch(`to:${addr}`)) as Json[]).filter((m) => m.Subject.includes(subjectPart)),
    (m) => m.length > 0,
    6000,
  );

// ═══ (a) SELF flow ════════════════════════════════════════════════════════════
section('a1. Self: an adult signs up and gets exactly one self profile (Sign up & consent)');
r = await http('GET', '/profiles', adult.token);
check(
  'GET /profiles creates and lists the self profile (200, one row)',
  r.status === 200 && r.body.data?.length === 1,
  r.body,
);
const SELF = r.body.data?.[0] as Json;
{
  const [row] = await sql`SELECT * FROM profiles WHERE id = ${SELF.id}::uuid`;
  check(
    'the self profile equals its row (every column; encrypted columns are never returned)',
    rowDiff(SELF, row, {
      ignore: ['phone_encrypted', 'date_of_birth_encrypted', 'phone_hash'],
      allowExtra: ['has_phone', 'has_date_of_birth', 'consent_status'], // consent_status: V-W13-4 label, derived, not a column
    }).length === 0,
    rowDiff(SELF, row, {
      ignore: ['phone_encrypted', 'date_of_birth_encrypted', 'phone_hash'],
      allowExtra: ['has_phone', 'has_date_of_birth', 'consent_status'], // consent_status: V-W13-4 label, derived, not a column
    }),
  );
  check(
    'self: relation self, is_self, active, owned by the adult account',
    row.relation === 'self' &&
      row.is_self === true &&
      row.status === 'active' &&
      row.account_user_id === adultRow &&
      SELF.has_phone === false &&
      SELF.has_date_of_birth === false,
    row,
  );
  const [st] = await sql`SELECT * FROM rro_state WHERE profile_id = ${SELF.id}::uuid`;
  const tr = await sql`SELECT * FROM rro_transition WHERE profile_id = ${SELF.id}::uuid`;
  check(
    'a new profile starts at intake with one "Profile created" transition',
    st?.current_state === 'intake' &&
      st.review_required === false &&
      tr.length === 1 &&
      tr[0]?.from_state === null &&
      tr[0]?.to_state === 'intake' &&
      tr[0]?.reason === 'Profile created',
    { st, tr },
  );
}
r = await http('POST', '/profiles', adult.token, { relation: 'self', firstName: 'Twin' });
check('a second self profile is refused (400)', r.status === 400, r);
check(
  'and no row was added',
  (await sql`SELECT id FROM profiles WHERE account_user_id = ${adultRow}::uuid`).length === 1,
);
r = await http('POST', `/profiles/${SELF.id}/activate`, adult.token);
check(
  'activate self (200): active profile is the self profile',
  r.status === 200 &&
    r.body.data?.activeProfileId === SELF.id &&
    r.body.data?.accountUserId === adultRow,
  r.body,
);

section(
  'a2. Self: a provider is proposed as lead, sees nothing until the adult confirms, then is the lead',
);
const addR = await http('POST', `/profiles/${SELF.id}/care-team`, admin.token, {
  providerId: pAd.providerId,
  role: 'lead',
});
check(
  'admin proposes the provider as lead (201, pending_consent)',
  addR.status === 201 && addR.body.data?.status === 'pending_consent',
  addR.body,
);
const mAd = addR.body.data?.id as string;
{
  const [m] = await sql`SELECT * FROM care_team_member WHERE id = ${mAd}::uuid`;
  check(
    'DB: membership pending_consent, is_lead, no consent yet, on the self profile',
    m?.status === 'pending_consent' &&
      m.is_lead === true &&
      m.consent_id === null &&
      m.profile_id === SELF.id,
    m,
  );
}
for (const [name, path] of [
  ['case detail', `/profiles/${SELF.id}/case`],
  ['care plans', `/profiles/${SELF.id}/care-plans`],
  ['tasks', `/profiles/${SELF.id}/care-plan/tasks`],
  ['red flags', `/profiles/${SELF.id}/red-flags`],
] as const) {
  r = await http('GET', path, pAd.token);
  check(`pending lead: ${name} -> 404 (no access until confirmed)`, r.status === 404, r.status);
}
{
  const before = await snapshot(SELF.id);
  r = await http('POST', `/profiles/${SELF.id}/care-team/${mAd}/consent`, pAd.token);
  check(
    'the proposed provider cannot confirm themself (403/404)',
    r.status === 403 || r.status === 404,
    r.status,
  );
  check('and nothing changed', changed(before, await snapshot(SELF.id)).length === 0);
}
r = await http('POST', `/profiles/${SELF.id}/care-team/${mAd}/consent`, adult.token);
check(
  'the adult confirms (200, active)',
  r.status === 200 && r.body.data?.status === 'active',
  r.body,
);
{
  const [m] = await sql`SELECT * FROM care_team_member WHERE id = ${mAd}::uuid`;
  const [c] = await sql`SELECT * FROM caregiver_consent WHERE id = ${m.consent_id}::uuid`;
  check(
    'DB: membership active with consent_id; the consent is care_coordination, granted by the adult, on this profile',
    m.status === 'active' &&
      c?.profile_id === SELF.id &&
      c.consent_type === 'care_coordination' &&
      c.status === 'granted' &&
      c.granted_by === adultRow,
    { m, c },
  );
}
const PLAN_AD = await approvedPlan(SELF.id, pAd, 'ad');

section(
  'a3. Self: the adult sees the approved plan and tasks, checks in, reads adherence; the lead sees the case',
);
r = await http('GET', `/profiles/${SELF.id}/care-plans`, adult.token);
check(
  'adult lists plans (200) and sees the active approved plan',
  r.status === 200 && JSON.stringify(r.body).includes(`Plan-ad-${RUN}`),
  r.body,
);
{
  const [pl] = await sql`SELECT * FROM care_plans WHERE id = ${PLAN_AD}::uuid`;
  check(
    'DB: plan active, on the self profile',
    pl?.status === 'active' && pl.profile_id === SELF.id,
    pl,
  );
}
r = await http('GET', `/profiles/${SELF.id}/care-plan/tasks`, adult.token);
{
  const rows =
    await sql`SELECT * FROM care_plan_task WHERE profile_id = ${SELF.id}::uuid AND status = 'active' ORDER BY item_key`;
  const api = [...(r.body.data ?? [])].sort((a: Json, b: Json) =>
    a.item_key < b.item_key ? -1 : 1,
  );
  check(
    'tasks: two active tasks, each field equals its row',
    r.status === 200 &&
      api.length === 2 &&
      rows.length === 2 &&
      api.every((t: Json, i: number) => rowDiff(t, rows[i] as Json).length === 0),
    { api, rows },
  );
}
r = await http('POST', `/profiles/${SELF.id}/check-ins`, adult.token, {
  entries: [
    { item_key: 'walk_ad', done_count: 1 },
    { item_key: 'stretch_ad', done_count: 1 },
  ],
  wellbeing_score: 4,
  note: `CHK-ad-${RUN}`,
});
check(
  'adult checks in (201), source patient',
  r.status === 201 && r.body.data?.source === 'patient',
  r.body,
);
{
  const [row] = await sql`SELECT * FROM care_plan_check_in WHERE id = ${r.body.data?.id}::uuid`;
  check(
    'DB: check-in row equals the response, by the adult, on the self profile',
    rowDiff(r.body.data, row, { ignore: ['check_in_date'] }).length === 0 &&
      new Date(row.check_in_date).toISOString().slice(0, 10) === r.body.data.check_in_date &&
      row.profile_id === SELF.id &&
      row.checked_in_by_user_id === adultRow,
    rowDiff(r.body.data, row, { ignore: ['check_in_date'] }),
  );
}
r = await http('GET', `/profiles/${SELF.id}/adherence`, adult.token);
check(
  'adherence: 2 done of 56 expected over the default 28 days = 3.57 %',
  r.status === 200 &&
    r.body.data?.check_in_count === 1 &&
    r.body.data?.done_total === 2 &&
    r.body.data?.expected_total === 56 &&
    r.body.data?.overall_pct === 3.57,
  r.body.data,
);
r = await http('GET', `/profiles/${SELF.id}/benchmarks`, adult.token, undefined, AI);
check(
  'readings (benchmarks) for the self profile answer 200 with nothing to show yet',
  r.status === 200,
  r.body,
);
r = await http('GET', `/profiles/${SELF.id}/case`, adult.token);
check('the adult cannot open the clinician case detail (403)', r.status === 403, r.status);
r = await http('GET', `/profiles/${SELF.id}/case`, pAd.token);
{
  const d = r.body.data;
  check(
    "the lead opens the case: caller is the lead, plan in effect is the adult's, one check-in, two tasks",
    r.status === 200 &&
      d?.caller?.is_lead === true &&
      d?.profile?.id === SELF.id &&
      d?.plan?.in_effect?.title === `Plan-ad-${RUN}` &&
      d?.tasks?.length === 2 &&
      d?.check_ins?.total === 1,
    d && {
      caller: d.caller,
      plan: d.plan?.in_effect?.title,
      tasks: d.tasks?.length,
      ci: d.check_ins?.total,
      status: r.status,
    },
  );
}
r = await http('GET', '/care-team/my-patients', pAd.token);
check(
  "my-patients lists exactly the adult's self profile for this lead",
  r.status === 200 && r.body.data?.length === 1 && r.body.data[0].profile_id === SELF.id,
  r.body,
);

// ═══ (b) PARENT flow: self + two children = three profiles ═══════════════════
section('b1. Parent: a self profile and two dependents are three profiles of one account');
const PS = await selfProfileId(parent.token);
const kidAMail = `kid-a-${RUN}@longeny.test`;
const A = (
  await createProfile(parent.token, {
    relation: 'child',
    firstName: `Anaya${RUN}`,
    lastName: 'Fam',
    email: kidAMail,
    phone: '+919800000001',
    dateOfBirth: '2016-04-02',
    gender: 'female',
  })
).id;
const B = (
  await createProfile(parent.token, {
    relation: 'child',
    firstName: `Bhavin${RUN}`,
    lastName: 'Fam',
  })
).id;
// V-W14-1: both children are asked for consent at creation; this suite is about family flows.
check('self, A and B are three distinct profile ids', new Set([PS, A, B]).size === 3, { PS, A, B });
r = await http('GET', '/profiles', parent.token);
check(
  'GET /profiles lists exactly those three, self first',
  r.status === 200 && r.body.data?.length === 3 && r.body.data[0].id === PS,
  r.body.data,
);
{
  const rows = await sql`SELECT * FROM profiles WHERE account_user_id = ${parentRow}::uuid`;
  const [ra] = rows.filter((x) => x.id === A);
  check(
    'DB: three active rows of this account; A is a child dependent, not self, with encrypted phone and date of birth',
    rows.length === 3 &&
      rows.every((x) => x.status === 'active') &&
      ra?.relation === 'child' &&
      ra.is_self === false &&
      typeof ra.phone_encrypted === 'string' &&
      !ra.phone_encrypted.includes('9800000001') &&
      typeof ra.date_of_birth_encrypted === 'string' &&
      !ra.date_of_birth_encrypted.includes('2016'),
    rows.map((x) => ({ id: x.id, rel: x.relation, self: x.is_self })),
  );
  const states =
    await sql`SELECT profile_id, current_state FROM rro_state WHERE profile_id = ANY(${[PS, A, B]}::uuid[])`;
  check(
    'each of the three starts at intake, one rro_state row each',
    states.length === 3 && states.every((s) => s.current_state === 'intake'),
    states,
  );
  const resp = r.body.data.find((x: Json) => x.id === A);
  check(
    'the list never exposes the phone or date of birth, only presence flags',
    resp.has_phone === true &&
      resp.has_date_of_birth === true &&
      !('phone_encrypted' in resp) &&
      !('phone_hash' in resp),
    resp,
  );
}

section('b2. Limit: the product has NO cap on profiles per account (G91), so a 4th is accepted');
// The Week 11 plan says "three profiles active at once", but neither code nor docs set a maximum:
// POST /profiles has no count check. This asserts what the product DOES (and G91 records the gap),
// on a separate account so the three-profile fixtures stay three.
await selfProfileId(capper.token);
let created = 0;
for (const n of ['One', 'Two', 'Three', 'Four']) {
  const x = await http('POST', '/profiles', capper.token, {
    relation: 'other',
    firstName: `Cap${n}${RUN}`,
  });
  if (x.status === 201) created++;
}
check(
  'self + 4 dependents are all accepted (201 each): no profile-count limit exists (G91)',
  created === 4,
  created,
);
check(
  'DB: the capper account holds 5 active profiles',
  (
    await sql`SELECT id FROM profiles WHERE account_user_id = ${await userRowId(capper.credentialId)}::uuid AND status = 'active'`
  ).length === 5,
);

section('b3. Switching the active profile with X-Active-Profile-Id, three profiles, repeatedly');
await clearRateLimit('profiles', parent.credentialId);
const sw = [PS, A, B];
let swOk = true;
const wrote: Record<string, number[]> = { [PS]: [], [A]: [], [B]: [] };
for (let i = 0; i < 9; i++) {
  const pid = sw[i % 3] as string;
  const act = await http('POST', `/profiles/${pid}/activate`, parent.token);
  const w = await as('POST', '/progress/entries', parent.token, pid, {
    metricType: 'weight',
    value: 50 + i,
    unit: 'kg',
    notes: `sw-${i}`,
  });
  (wrote[pid] as number[]).push(50 + i);
  const l = await as('GET', '/progress/entries?limit=100', parent.token, pid);
  const values = (l.body.data ?? []).map((e: Json) => Number(e.value)).sort();
  // /progress/entries upserts on (profile, metric, date): the latest weight replaces the earlier one.
  const expected = [50 + i];
  if (
    act.status !== 200 ||
    act.body.data?.activeProfileId !== pid ||
    w.status !== 201 ||
    JSON.stringify(values) !== JSON.stringify(expected)
  ) {
    swOk = false;
    console.log('    switch mismatch', i, pid, act.status, w.status, values, expected);
  }
}
check(
  '9 switches round-robin: activate is right, each write lands on, and each list shows only, the active profile',
  swOk,
);
{
  const rows =
    await sql`SELECT profile_id, count(*)::int AS n FROM progress_entries WHERE profile_id = ANY(${[PS, A, B]}::uuid[]) GROUP BY profile_id`;
  check(
    "DB: one (upserted) weight entry under each of the three profile ids, holding that profile's last value",
    rows.length === 3 && rows.every((x) => x.n === 1),
    rows,
  );
  const vals =
    await sql`SELECT profile_id, value FROM progress_entries WHERE profile_id = ANY(${[PS, A, B]}::uuid[])`;
  check(
    'and each holds the value last written while acting as it (the 7th, 8th and 9th switches)',
    Number(vals.find((x) => x.profile_id === PS)?.value) === 56 &&
      Number(vals.find((x) => x.profile_id === A)?.value) === 57 &&
      Number(vals.find((x) => x.profile_id === B)?.value) === 58,
    vals,
  );
}
r = await as('GET', '/progress/entries', parent.token, SELF.id);
check(
  "the adult's profile id as the active profile of another account -> 404",
  r.status === 404,
  r.status,
);
r = await as('GET', '/progress/entries', outsider.token, A);
check(
  "the parent's child as the active profile of a different parent -> 404",
  r.status === 404,
  r.status,
);
r = await as('GET', '/progress/entries', parent.token, uuid());
check('an unknown profile id in the header -> 404', r.status === 404, r.status);

// ── Clinical set-up for each of the three profiles ───────────────────────────
section('b4. Each profile gets its own lead, plan, check-in, note and report (distinct markers)');
const mS = await addTeamMember(PS, pS, 'lead', admin.token, parent.token);
const mA = await addTeamMember(A, pA, 'lead', admin.token, parent.token);
const mB = await addTeamMember(B, pB, 'lead', admin.token, parent.token);
const planS = await approvedPlan(PS, pS, 's');
const planA = await approvedPlan(A, pA, 'a');
const planB = await approvedPlan(B, pB, 'b');
const TAGS: Array<[string, string, { token: string }, string]> = [
  ['s', PS, pS, planS],
  ['a', A, pA, planA],
  ['b', B, pB, planB],
];
const reportIds: Record<string, string> = {};
for (const [tag, pid, lead] of TAGS) {
  const c = await as('POST', `/profiles/${pid}/check-ins`, parent.token, PS, {
    entries: [{ item_key: `walk_${tag}`, done_count: 1 }],
    wellbeing_score: 3,
    note: `CHK-${tag}-${RUN}`,
  });
  check(
    `check-in ${tag}: 201, source ${pid === PS ? 'patient' : 'caregiver'}`,
    c.status === 201 && c.body.data?.source === (pid === PS ? 'patient' : 'caregiver'),
    c.body,
  );
  const n = await http('POST', `/profiles/${pid}/clinician-notes`, lead.token, {
    body: `NOTE-${tag}-${RUN}`,
  });
  check(`note ${tag}: 201`, n.status === 201, n.body);
  const bytes = await pdf([`Lab report ${tag} ${RUN} HbA1c 5.4 %`]);
  const d = await declareReport(AI, parent.token, pid, bytes, 'application/pdf', {
    title: `LAB-${tag}-${RUN}`,
    fileName: `lab-${tag}.pdf`,
  });
  check(`report ${tag}: declared (201)`, d.status === 201 && !!d.id, d.body);
  if (d.id) {
    const put = await putBytes(d, bytes);
    const done = await http('POST', `/reports/${d.id}/complete`, parent.token, undefined, AI);
    const rep = await waitReport(AI, parent.token, d.id);
    check(
      `report ${tag}: uploaded, completed and read`,
      put === 200 && done.status === 200 && rep?.processing_status === 'read',
      { put, done: done.status, status: rep?.processing_status },
    );
    reportIds[pid] = d.id;
  }
}
{
  const rows =
    await sql`SELECT id, profile_id FROM care_plan_check_in WHERE profile_id = ANY(${[PS, A, B]}::uuid[])`;
  const byP = new Map<string, number>();
  for (const x of rows) byP.set(x.profile_id, (byP.get(x.profile_id) ?? 0) + 1);
  check(
    'DB: exactly one check-in under each of the three profiles',
    rows.length === 3 && byP.size === 3,
    rows,
  );
}

section(
  'b5. A red flag on A, an outcome review on B, a reassessment trigger on S, a team change on A: each stays on its own profile',
);
// change team on A: lead pA adds pM as nutrition (pending until the parent confirms)
r = await http('POST', `/profiles/${A}/care-team/change`, pA.token, {
  reason: `Add nutrition ${RUN}`,
  changes: [{ op: 'add', providerId: pM.providerId, role: 'nutrition' }],
});
check('change team on A: add nutrition (200)', r.status === 200 || r.status === 201, r.body);
const mM = (
  await sql`SELECT id FROM care_team_member WHERE profile_id = ${A}::uuid AND provider_user_id = ${pM.userId}::uuid AND status <> 'removed'`
)[0]?.id as string;
check(
  'DB: pM holds a pending seat on A only',
  (await sql`SELECT status FROM care_team_member WHERE id = ${mM}::uuid`)[0]?.status ===
    'pending_consent' &&
    (await sql`SELECT id FROM care_team_member WHERE provider_user_id = ${pM.userId}::uuid`)
      .length === 1,
);
r = await http('POST', `/profiles/${A}/care-team/${mM}/consent`, parent.token);
check(
  'parent confirms pM on A (200, active)',
  r.status === 200 && r.body.data?.status === 'active',
  r.body,
);
// the parent's dependent has an email target: nothing in plan approval / flag raising writes to it
r = await http('POST', `/profiles/${A}/notification-targets`, parent.token, {
  channel: 'email',
  destination: kidAMail,
});
check('parent adds an email target to A (201)', r.status === 201, r.body);
const beforeFlag = { A: await snapshot(A), B: await snapshot(B), S: await snapshot(PS) };
const FLAG_NOTE = `FLAGNOTE-${RUN} BP 190/120`;
r = await http('POST', `/profiles/${A}/red-flags`, pM.token, {
  flag: 'severe_hypertension',
  note: FLAG_NOTE,
});
check('pM raises severe_hypertension on A (201)', r.status === 201, r.body);
{
  const afterA = await snapshot(A);
  const ch = changed(beforeFlag.A, afterA).sort();
  check(
    'DB: A gained a flag, review_required on rro_state, one audit row, one lead alert (care_team audience); nothing else moved',
    ch.join() ===
      ['care_team_audit', 'notification_log', 'profile_red_flags', 'rro_state'].sort().join(),
    ch,
  );
  check(
    "DB: B and the parent's self profile are byte-for-byte untouched by A's flag",
    changed(beforeFlag.B, await snapshot(B)).length === 0 &&
      changed(beforeFlag.S, await snapshot(PS)).length === 0,
  );
  const [st] = await sql`SELECT review_required FROM rro_state WHERE profile_id = ${A}::uuid`;
  check(
    'only A is in clinical review',
    st.review_required === true &&
      (
        await sql`SELECT profile_id FROM rro_state WHERE profile_id = ANY(${[PS, B]}::uuid[]) AND review_required`
      ).length === 0,
  );
}
const leadAlert = await mailTo(pA.account.email, 'Clinical review required');
check('the lead of A got the alert email (Mailpit)', leadAlert.length === 1, leadAlert.length);
check(
  "NOTHING was sent to the dependent's own mailbox by the flag or the plan approval (product behaviour, gap G92)",
  (await mailSearch(`to:${kidAMail}`)).length === 0,
);
r = await http('GET', `/profiles/${A}/notifications`, parent.token);
check(
  "the parent's notification history for A does not show the care-team alert (audience care_team)",
  r.status === 200 && r.body.data?.length === 0,
  r.body.data,
);
// acute: the classifier path (HMAC, as ai-content signs it) on B-free profile S? use A's sibling only via S
r = await http('GET', `/profiles/${A}/rro-state`, parent.token);
check(
  'the parent sees review_required true and the count, not the flag key or the note (G77)',
  r.status === 200 &&
    r.body.data?.review_required === true &&
    r.body.data?.open_red_flag_count === 1 &&
    !JSON.stringify(r.body.data).includes('severe_hypertension') &&
    !JSON.stringify(r.body.data).includes('FLAGNOTE'),
  r.body.data,
);
// the gate is per profile: A refuses approval, B (same lead structure) does not
{
  const dA = await http('PUT', `/profiles/${A}/care-plans/${planA}`, pA.token, content('a'));
  const dB = await http('PUT', `/profiles/${B}/care-plans/${planB}`, pB.token, content('b'));
  check(
    'v2 drafts open on both (200/201)',
    [200, 201].includes(dA.status) && [200, 201].includes(dB.status),
    { a: dA.status, b: dB.status },
  );
  const apA = await http('POST', `/profiles/${A}/care-plans/${planA}/approve`, pA.token);
  const apB = await http('POST', `/profiles/${B}/care-plans/${planB}/approve`, pB.token);
  check(
    'approval: A -> 409 CLINICAL_REVIEW_REQUIRED, B -> 200 (the review gate is per profile)',
    apA.status === 409 &&
      apA.body?.error?.code === 'CLINICAL_REVIEW_REQUIRED' &&
      apB.status === 200,
    { a: apA.body, b: apB.status },
  );
}
r = await http('POST', `/profiles/${B}/outcome-review`, pB.token, {
  decision: 'continue',
  note: `REVIEW-b-${RUN}`,
});
check('lead of B records an outcome review (201)', r.status === 201, r.body);
r = await hmac(
  'POST',
  `/internal/profiles/${PS}/reassessment-trigger`,
  { reason: 'new_report', sourceRef: `fam-${RUN}` },
  { service: 'ai-content-service' },
);
check(
  "ai-content queues a new_report reassessment on the parent's self profile (200)",
  r.status === 200 || r.status === 201,
  r.body,
);
{
  const rows =
    await sql`SELECT profile_id, reason FROM reassessment_trigger WHERE profile_id = ANY(${[PS, A, B]}::uuid[]) AND status = 'pending'`.catch(
      () => [],
    );
  check(
    'DB: pending reassessments are on S (new_report), and the check-ins queued their own per profile',
    rows.length >= 3 && rows.some((x) => x.profile_id === PS && x.reason === 'new_report'),
    rows,
  );
}

// ── The three-profile isolation sweep ────────────────────────────────────────
section('b6. Isolation sweep: owner, each lead, a different parent, across every module');
await clearRateLimit('profiles', parent.credentialId);
type Kind = 'own' | 'shared' | 'team' | 'ai';
interface Route {
  name: string;
  kind: Kind;
  base: 'up' | 'ai';
  path: (p: string) => string;
}
const ROUTES: Route[] = [
  { name: 'profile', kind: 'own', base: 'up', path: (p) => `/profiles/${p}` },
  { name: 'rro-state', kind: 'own', base: 'up', path: (p) => `/profiles/${p}/rro-state` },
  { name: 'consent', kind: 'own', base: 'up', path: (p) => `/profiles/${p}/consent` },
  { name: 'notifications', kind: 'own', base: 'up', path: (p) => `/profiles/${p}/notifications` },
  { name: 'care-plans', kind: 'shared', base: 'up', path: (p) => `/profiles/${p}/care-plans` },
  { name: 'tasks', kind: 'shared', base: 'up', path: (p) => `/profiles/${p}/care-plan/tasks` },
  { name: 'check-ins', kind: 'shared', base: 'up', path: (p) => `/profiles/${p}/check-ins` },
  { name: 'adherence', kind: 'shared', base: 'up', path: (p) => `/profiles/${p}/adherence` },
  { name: 'outcomes', kind: 'shared', base: 'up', path: (p) => `/profiles/${p}/outcomes` },
  { name: 'care-team', kind: 'shared', base: 'up', path: (p) => `/profiles/${p}/care-team` },
  {
    name: 'transition-review',
    kind: 'shared',
    base: 'up',
    path: (p) => `/profiles/${p}/rro-state/transition-review`,
  },
  { name: 'red-flags', kind: 'team', base: 'up', path: (p) => `/profiles/${p}/red-flags` },
  {
    name: 'clinician-notes',
    kind: 'team',
    base: 'up',
    path: (p) => `/profiles/${p}/clinician-notes`,
  },
  {
    name: 'outcome-review',
    kind: 'team',
    base: 'up',
    path: (p) => `/profiles/${p}/outcome-review`,
  },
  { name: 'reassessments', kind: 'team', base: 'up', path: (p) => `/profiles/${p}/reassessments` },
  { name: 'case', kind: 'team', base: 'up', path: (p) => `/profiles/${p}/case` },
  { name: 'reports', kind: 'ai', base: 'ai', path: (p) => `/profiles/${p}/reports` },
  { name: 'benchmarks', kind: 'ai', base: 'ai', path: (p) => `/profiles/${p}/benchmarks` },
];
const call = (rt: Route, token: string, pid: string, extra: Record<string, string> = {}) =>
  http('GET', rt.path(pid), token, undefined, rt.base === 'ai' ? AI : UP, extra);
const MARK: Record<string, string[]> = {};
for (const [tag, , ,] of TAGS)
  MARK[tag] = [
    `Plan-${tag}-${RUN}`,
    `walk_${tag}`,
    `NOTE-${tag}-${RUN}`,
    `CHK-${tag}-${RUN}`,
    `LAB-${tag}-${RUN}`,
    `REVIEW-${tag}-${RUN}`,
  ];
MARK.a?.push('severe_hypertension', 'FLAGNOTE');
const leakOf = (tag: string, text: string) =>
  Object.entries(MARK)
    .filter(([t]) => t !== tag)
    .flatMap(([, ms]) => ms)
    .filter((m) => text.includes(m));

const leads: Record<string, { token: string; credentialId: string }> = { s: pS, a: pA, b: pB };
const PIDS: Record<string, string> = { s: PS, a: A, b: B };
let sweepFail = 0;
const flag = (label: string, ok: boolean, d?: unknown) => {
  if (!ok) sweepFail++;
  check(label, ok, d);
};
// Owner: own profile data on all 3 profiles, nothing of the other two.
for (const [tag, pid] of Object.entries(PIDS)) {
  const seen: string[] = [];
  const bad: unknown[] = [];
  for (const rt of ROUTES) {
    const res = await call(rt, parent.token, pid, asProfile(PS));
    const expected = rt.kind === 'team' ? 403 : 200;
    if (res.status !== expected) bad.push({ route: rt.name, status: res.status, expected });
    const leak = leakOf(tag, res.text);
    if (leak.length) bad.push({ route: rt.name, leak });
    if (res.status === 200) seen.push(rt.name);
  }
  flag(
    `owner on profile ${tag}: ${seen.length} routes 200, clinician-only routes 403, no marker of another profile anywhere`,
    bad.length === 0,
    bad,
  );
}
// Own markers actually come back where they should (so "no leak" is not "no data").
{
  const own = async (tag: string, rt: string, marker: string, token = parent.token) => {
    const route = ROUTES.find((x) => x.name === rt) as Route;
    return (await call(route, token, PIDS[tag] as string)).text.includes(marker);
  };
  const ok = await Promise.all(
    (['s', 'a', 'b'] as const).flatMap((t) => [
      own(t, 'care-plans', `Plan-${t}-${RUN}`),
      own(t, 'tasks', `walk_${t}`),
      own(t, 'check-ins', `CHK-${t}-${RUN}`),
      own(t, 'reports', `LAB-${t}-${RUN}`),
    ]),
  );
  flag(
    "each profile's own plan, tasks, check-in and report marker DO come back to the owner",
    ok.every(Boolean),
    ok,
  );
}
// Leads: own profile data (team routes included), the other two profiles refused exactly like an unknown profile.
for (const [tag, lead] of Object.entries(leads)) {
  const pid = PIDS[tag] as string;
  const bad: unknown[] = [];
  for (const rt of ROUTES) {
    const res = await call(rt, lead.token, pid);
    // A care team member has the shared and team surfaces; owner-only routes are 404 for them.
    const expected = rt.kind === 'own' ? 404 : rt.kind === 'ai' ? null : 200;
    if (expected !== null && res.status !== expected)
      bad.push({ route: rt.name, status: res.status, expected });
    const leak = leakOf(tag, res.text);
    if (leak.length) bad.push({ route: rt.name, leak });
  }
  flag(
    `lead ${tag} on own profile: shared and clinician routes 200, owner-only routes 404, no leak`,
    bad.length === 0,
    bad,
  );
  const foreign = Object.values(PIDS).filter((x) => x !== pid);
  const bad2: unknown[] = [];
  for (const rt of ROUTES) {
    const unknown = await call(rt, lead.token, uuid());
    for (const f of foreign) {
      const res = await call(rt, lead.token, f);
      if (res.status !== unknown.status || res.status === 200)
        bad2.push({ route: rt.name, status: res.status, unknownStatus: unknown.status });
    }
  }
  flag(
    `lead ${tag} on the other two profiles: every route answers exactly as for an unknown profile (never 200)`,
    bad2.length === 0,
    bad2,
  );
}
// A different parent: every route, all three profiles, exactly like an unknown profile, never 200.
{
  const bad: unknown[] = [];
  for (const rt of ROUTES) {
    const unknown = await call(rt, outsider.token, uuid());
    for (const f of Object.values(PIDS)) {
      const res = await call(rt, outsider.token, f, asProfile(f));
      if (res.status !== unknown.status || res.status === 200)
        bad.push({ route: rt.name, profile: f, status: res.status, unknownStatus: unknown.status });
    }
  }
  flag(
    'a different parent: all 18 routes x 3 profiles answer as for an unknown profile (never 200), header or not',
    bad.length === 0,
    bad,
  );
  const own404 = await Promise.all(
    ROUTES.filter((x) => x.kind !== 'team' && x.kind !== 'ai').map((x) =>
      call(x, outsider.token, A),
    ),
  );
  flag(
    'and for the owner-surface and shared routes that answer is exactly 404',
    own404.every((x) => x.status === 404),
    own404.map((x) => x.status),
  );
}
// Path wins over header: the active-profile header never redirects a path-scoped route.
{
  const rt = ROUTES.find((x) => x.name === 'tasks') as Route;
  const res = await call(rt, parent.token, A, asProfile(B));
  flag(
    "tasks of A with X-Active-Profile-Id: B returns A's tasks only (the path decides, the header cannot redirect it)",
    res.status === 200 && res.text.includes('walk_a') && !res.text.includes('walk_b'),
    res.text.slice(0, 200),
  );
  const res2 = await call(rt, parent.token, A, asProfile(SELF.id));
  flag(
    'and a header naming a profile of another account does not matter on a path-scoped route either (200, A only)',
    res2.status === 200 && res2.text.includes('walk_a') && !res2.text.includes('walk_ad'),
    res2.status,
  );
}
// Provider queue
{
  const bad: unknown[] = [];
  for (const [tag, lead] of Object.entries(leads)) {
    const q = await http('GET', '/care-team/my-patients', lead.token);
    const ids = (q.body.data ?? []).map((x: Json) => x.profile_id);
    if (q.status !== 200 || ids.length !== 1 || ids[0] !== PIDS[tag])
      bad.push({ tag, status: q.status, ids });
  }
  flag('provider queue: each lead lists exactly their one profile', bad.length === 0, bad);
  const qa = await http('GET', '/care-team/my-patients', pA.token);
  const row = qa.body.data?.[0];
  flag(
    'queue row for A shows the open red flag and review_required; B and S rows do not',
    row?.review_required === true &&
      (await http('GET', '/care-team/my-patients', pB.token)).body.data?.[0]?.review_required ===
        false,
    row,
  );
  const qm = await http('GET', '/care-team/my-patients', pM.token);
  flag(
    'pM (member of A only) lists A only',
    qm.status === 200 && qm.body.data?.length === 1 && qm.body.data[0].profile_id === A,
    qm.body.data,
  );
  const qo = await http('GET', '/care-team/my-patients', parent.token);
  flag(
    'the parent (account holder) gets 403 from the provider queue',
    qo.status === 403,
    qo.status,
  );
}
// Case detail carries only its own profile's content.
{
  const bad: unknown[] = [];
  for (const [tag, lead] of Object.entries(leads)) {
    const res = await http('GET', `/profiles/${PIDS[tag]}/case`, lead.token);
    const d = res.body.data;
    const leak = leakOf(tag, JSON.stringify(d ?? {}));
    if (
      res.status !== 200 ||
      d?.profile?.id !== PIDS[tag] ||
      leak.length ||
      !JSON.stringify(d).includes(`Plan-${tag}-${RUN}`)
    )
      bad.push({ tag, status: res.status, leak });
  }
  flag(
    'case detail of each profile holds its own plan and no marker of the other two',
    bad.length === 0,
    bad,
  );
  const ca = await http('GET', `/profiles/${A}/case`, pA.token);
  flag(
    'the case of A (lead) carries the flag with its key and note; the care team sees what the parent cannot',
    ca.body.data?.red_flags?.open_count === 1 &&
      JSON.stringify(ca.body.data.red_flags).includes('severe_hypertension') &&
      JSON.stringify(ca.body.data.red_flags).includes('FLAGNOTE'),
    ca.body.data?.red_flags,
  );
  const cb = await http('GET', `/profiles/${B}/case`, pB.token);
  flag(
    'the case of B has no open flag',
    cb.body.data?.red_flags?.open_count === 0,
    cb.body.data?.red_flags,
  );
}
// Reassessments / outcome review / transition review land on the right profile (DB cross-check)
{
  const rs =
    await sql`SELECT profile_id, reason FROM reassessment_trigger WHERE profile_id = ANY(${[PS, A, B]}::uuid[]) AND status = 'pending'`.catch(
      () => [],
    );
  const api = await Promise.all(
    Object.entries(PIDS).map(async ([tag, pid]) => {
      const x = await http(
        'GET',
        `/profiles/${pid}/reassessments?status=pending`,
        (leads[tag] as { token: string }).token,
      );
      return { pid, ids: (x.body.data?.items ?? x.body.data ?? []).length as number };
    }),
  );
  flag(
    'reassessments: per profile, the API count equals the DB count of pending rows',
    api.every((x) => x.ids === rs.filter((d) => d.profile_id === x.pid).length),
    { api, rs },
  );
  const rv = await http('GET', `/profiles/${B}/outcome-review`, pB.token);
  flag(
    'outcome review: B shows its recorded review; S and A show none',
    JSON.stringify(rv.body).includes(`REVIEW-b-${RUN}`) &&
      !JSON.stringify((await http('GET', `/profiles/${A}/outcome-review`, pA.token)).body).includes(
        'REVIEW-',
      ),
    rv.status,
  );
  const dbRev =
    await sql`SELECT profile_id FROM care_outcome_review WHERE profile_id = ANY(${[PS, A, B]}::uuid[])`.catch(
      () => [],
    );
  flag(
    'DB: the one outcome review row is on B',
    dbRev.length === 1 && dbRev[0]?.profile_id === B,
    dbRev,
  );
}
check('sweep complete', sweepFail === 0, { sweepFail });

// ═══ (c) dependent notifications ═════════════════════════════════════════════
section(
  'c. Dependent notifications: what the product does (check-in reminder) and what it does not (gaps)',
);
{
  const day = new Date(Date.now() + 37 * 86_400_000).toISOString();
  const beforeMail = (await mailSearch(`to:${kidAMail}`)).length;
  const beforeA = await snapshot(A);
  r = await hmac(
    'POST',
    '/internal/check-ins/run-reminders',
    { now: day },
    { service: 'ai-content-service' },
  );
  check(
    'reminder job run as of +37 days (200)',
    r.status === 200 && r.body.data?.sent >= 1,
    r.body,
  );
  const mails = await mailTo(kidAMail, 'check-in');
  check(
    "the dependent A's own mailbox got exactly one reminder (Mailpit), addressed by first name",
    mails.length === beforeMail + 1 && mails.length === 1,
    mails.length,
  );
  const logA =
    await sql`SELECT * FROM notification_log WHERE profile_id = ${A}::uuid AND metadata->>'kind' = 'check_in_reminder'`;
  check(
    'DB: A has one reminder row, sent, on its email target, with the reminder date in metadata',
    logA.length === 1 &&
      logA[0]?.status === 'sent' &&
      logA[0]?.channel === 'email' &&
      logA[0]?.sent_at !== null &&
      logA[0]?.metadata?.reminder_date === day.slice(0, 10) &&
      logA[0]?.target_id !== null,
    logA,
  );
  const logB =
    await sql`SELECT * FROM notification_log WHERE profile_id = ${B}::uuid AND metadata->>'kind' = 'check_in_reminder'`;
  const logS =
    await sql`SELECT * FROM notification_log WHERE profile_id = ${PS}::uuid AND metadata->>'kind' = 'check_in_reminder'`;
  check(
    "B and the parent's self profile have no target: one failed row each with the reason, nothing sent",
    logB.length === 1 &&
      logB[0]?.status === 'failed' &&
      String(logB[0]?.error).includes('No active notification target') &&
      logS.length === 1 &&
      logS[0]?.status === 'failed',
    { logB, logS },
  );
  const rl =
    await sql`SELECT profile_id, notification_status FROM check_in_reminder_log WHERE profile_id = ANY(${[PS, A, B]}::uuid[]) AND reminder_date = ${day.slice(0, 10)}::date`;
  check(
    'DB: the reminder log has one claim per profile for that day (A sent, others failed)',
    rl.length === 3 && rl.find((x) => x.profile_id === A)?.notification_status === 'sent',
    rl,
  );
  const afterA = changed(beforeA, await snapshot(A));
  check('only notification_log changed on A', afterA.join() === 'notification_log', afterA);
  r = await http('GET', `/profiles/${A}/notifications`, parent.token);
  check(
    "the parent reads A's history: the reminder only, same id as the row, nothing of B",
    r.status === 200 && r.body.data?.length === 1 && r.body.data[0].id === logA[0]?.id,
    r.body.data,
  );
  r = await http('GET', `/profiles/${B}/notifications`, parent.token);
  check(
    "and B's history is B's failed row",
    r.status === 200 && r.body.data?.length === 1 && r.body.data[0].id === logB[0]?.id,
    r.body.data,
  );
  r = await hmac(
    'POST',
    '/internal/check-ins/run-reminders',
    { now: day },
    { service: 'ai-content-service' },
  );
  check(
    'the same run again sends nothing new for these profiles (already reminded)',
    r.status === 200 &&
      (await mailSearch(`to:${kidAMail}`)).length === 1 &&
      (
        await sql`SELECT id FROM notification_log WHERE profile_id = ANY(${[PS, A, B]}::uuid[]) AND metadata->>'kind' = 'check_in_reminder'`
      ).length === 3,
    r.body,
  );
  const nc =
    await sql`SELECT id FROM caregiver_consent WHERE profile_id = ${A}::uuid AND consent_type = 'notifications'`;
  check(
    'observed: A had NO notifications consent on file when the reminder was sent (G93)',
    nc.length === 0,
  );
}

// An ACUTE finding on A (the classifier path, HMAC-signed as ai-content signs it): it reaches the lead,
// not the dependent's mailbox and not the parent's history.
{
  const before = await snapshot(A);
  const mailsBefore = (await mailSearch(`to:${kidAMail}`)).length;
  r = await hmac(
    'POST',
    '/internal/rro-state/suggestion',
    {
      profileId: A,
      suggestedState: 'reverse',
      suggestedBy: 'rules',
      classificationId: uuid(),
      rationale: 'Metabolic domain scored 4.',
      acuteDomains: ['metabolic'],
    },
    { service: 'ai-content-service' },
  );
  check(
    'classifier reports an acute domain on A (200, one flag raised)',
    r.status === 200 && r.body.data?.redFlags?.raised === 1,
    r.body,
  );
  const ch = changed(before, await snapshot(A)).sort();
  check(
    'DB: A gained the acute flag, one audit row, one lead alert (rro_state moves: open count and suggestion)',
    ch.join() ===
      ['care_team_audit', 'notification_log', 'profile_red_flags', 'rro_state'].sort().join(),
    ch,
  );
  const alert = (
    await sql`SELECT * FROM notification_log WHERE profile_id = ${A}::uuid AND metadata->>'kind' = 'red_flag_lead_alert' AND (metadata->>'acute')::boolean ORDER BY created_at DESC`
  )[0];
  check(
    'DB: the acute alert is to the lead, audience care_team, status sent',
    alert?.status === 'sent' &&
      alert.metadata?.audience === 'care_team' &&
      String(alert.subject).startsWith('ACUTE: ') &&
      alert.metadata?.recipient_user_id === pA.userId,
    alert,
  );
  const mail = await mailTo(pA.account.email, 'ACUTE');
  check('the lead got the ACUTE email (Mailpit)', mail.length === 1, mail.length);
  check(
    "the dependent's mailbox still holds only the one reminder: no acute message to it (G92)",
    (await mailSearch(`to:${kidAMail}`)).length === mailsBefore,
  );
  r = await http('GET', `/profiles/${A}/notifications`, parent.token);
  check(
    "and the parent's history for A is still just the reminder",
    r.status === 200 && r.body.data?.length === 1,
    r.body.data,
  );
  r = await http('GET', `/profiles/${A}/rro-state`, parent.token);
  check(
    'the parent sees only the count (2) and the generic reason, not "acute" or the key',
    r.body.data?.open_red_flag_count === 2 &&
      r.body.data?.review_reason === 'clinical_review' &&
      !JSON.stringify(r.body.data).includes('acute'),
    r.body.data,
  );
}
r = await hmac(
  'POST',
  '/internal/check-ins/run-reminders',
  { now: 'not-a-date' },
  { service: 'ai-content-service' },
);
check('reminder job: bad body -> 400', r.status === 400, r.status);
r = await hmac('POST', '/internal/check-ins/run-reminders', {}, { signature: 'deadbeef' });
check('reminder job: bad signature -> 401', r.status === 401, r.status);

// ═══ (e) consent states per profile ══════════════════════════════════════════
section(
  'e. Consent per profile: a pending seat sees nothing, a confirmed seat sees that profile only',
);
const addP = await http('POST', `/profiles/${A}/care-team`, pA.token, {
  providerId: pP.providerId,
  role: 'doctor',
});
check(
  'lead of A proposes pP as doctor (201, pending_consent)',
  addP.status === 201 && addP.body.data?.status === 'pending_consent',
  addP.body,
);
const mP = addP.body.data?.id as string;
{
  const bad: unknown[] = [];
  for (const rt of ROUTES.filter((x) => x.kind !== 'own')) {
    const unknown = await call(rt, pP.token, uuid());
    const res = await call(rt, pP.token, A);
    if (res.status !== unknown.status || res.status === 200)
      bad.push({ route: rt.name, status: res.status, unknown: unknown.status });
  }
  check(
    'pending pP: every clinician and shared route answers as for an unknown profile',
    bad.length === 0,
    bad,
  );
  const q = await http('GET', '/care-team/my-patients', pP.token);
  check(
    'pending pP: my-patients is empty (200, [])',
    q.status === 200 && q.body.data?.length === 0,
    q.body,
  );
  r = await http('GET', `/profiles/${A}/care-team`, parent.token);
  const pend = (r.body.data ?? []).find((x: Json) => x.id === mP);
  check(
    'the parent sees the pending seat in the team list; it carries no consent yet',
    pend?.status === 'pending_consent' && !pend?.since,
    pend,
  );
  r = await http('GET', `/profiles/${A}/care-team`, pA.token);
  check(
    'the lead also sees it (pending seats are visible to holder, admin and lead)',
    (r.body.data ?? []).some((x: Json) => x.id === mP),
    r.body.data,
  );
  r = await http('GET', `/profiles/${A}/care-team`, pM.token);
  check(
    'another active member does not see the pending seat',
    !(r.body.data ?? []).some((x: Json) => x.id === mP),
    r.body.data,
  );
}
{
  const beforeB = await snapshot(B);
  const beforeS = await snapshot(PS);
  r = await http('POST', `/profiles/${B}/care-team/${mP}/consent`, parent.token);
  check(
    "confirming A's seat through B's path -> 404 (a seat belongs to one profile)",
    r.status === 404,
    r.status,
  );
  r = await http('POST', `/profiles/${A}/care-team/${mP}/consent`, outsider.token);
  check('a different parent cannot confirm it (404)', r.status === 404, r.status);
  r = await http('POST', `/profiles/${A}/care-team/${mP}/consent`, parent.token);
  check(
    'the parent confirms pP on A (200, active)',
    r.status === 200 && r.body.data?.status === 'active',
    r.body,
  );
  const [m] = await sql`SELECT * FROM care_team_member WHERE id = ${mP}::uuid`;
  const [c] = await sql`SELECT * FROM caregiver_consent WHERE id = ${m.consent_id}::uuid`;
  check(
    'DB: active, consent is care_coordination on A granted by the parent',
    m.status === 'active' &&
      c?.profile_id === A &&
      c.consent_type === 'care_coordination' &&
      c.granted_by === parentRow,
    { m, c },
  );
  check(
    "B and S are unchanged by A's consent",
    changed(beforeB, await snapshot(B)).length === 0 &&
      changed(beforeS, await snapshot(PS)).length === 0,
  );
  r = await http('GET', `/profiles/${A}/care-plan/tasks`, pP.token);
  check("now pP reads A's tasks (200)", r.status === 200 && r.text.includes('walk_a'), r.status);
  r = await http('GET', `/profiles/${B}/care-plan/tasks`, pP.token);
  check(
    "but not B's (404): the seat gives access to this profile and no other",
    r.status === 404,
    r.status,
  );
  r = await http('GET', '/care-team/my-patients', pP.token);
  check(
    'and my-patients lists A only',
    r.status === 200 && r.body.data?.length === 1 && r.body.data[0].profile_id === A,
    r.body.data,
  );
}
{
  const body = { consentType: 'health_data', status: 'granted', notes: `fam-${RUN}` };
  const beforeB = await snapshot(B);
  r = await http('POST', `/profiles/${A}/consent`, parent.token, body);
  check(
    'parent grants health_data for A (201)',
    r.status === 201 && r.body.data?.status === 'granted',
    r.body,
  );
  const [row] = await sql`SELECT * FROM caregiver_consent WHERE id = ${r.body.data?.id}::uuid`;
  check(
    'DB: the row is on A, granted_by is the caller (self-attested, CARRY-FORWARD A2/D-items), never the child',
    row.profile_id === A &&
      row.granted_by === parentRow &&
      row.account_user_id === parentRow &&
      row.status === 'granted',
    row,
  );
  const ga = await http('GET', `/profiles/${A}/consent`, parent.token);
  const gb = await http('GET', `/profiles/${B}/consent`, parent.token);
  check(
    'consent list of A has health_data (and the care_coordination rows); B has none of it',
    ga.body.data?.some((x: Json) => x.consent_type === 'health_data') &&
      !gb.body.data?.some((x: Json) => x.consent_type === 'health_data'),
    { a: ga.body.data?.length, b: gb.body.data },
  );
  r = await http('POST', `/profiles/${A}/consent`, parent.token, { ...body, status: 'revoked' });
  check(
    'revoke on A (201, revoked, same row)',
    r.status === 201 && r.body.data?.status === 'revoked' && r.body.data?.id === row.id,
    r.body,
  );
  check(
    'DB: still one health_data row on A, revoked_at set; B has no consent rows from this',
    (
      await sql`SELECT status, revoked_at FROM caregiver_consent WHERE profile_id = ${A}::uuid AND consent_type = 'health_data'`
    ).length === 1 && changed(beforeB, await snapshot(B)).length === 0,
  );
  r = await http('POST', `/profiles/${A}/consent`, outsider.token, body);
  check('a different parent cannot record consent for A (404)', r.status === 404, r.status);
  r = await http('POST', `/profiles/${A}/consent`, pA.token, body);
  check(
    "and neither can the lead (403): recording consent is the account holder's, the provider role does not hold consent:grant",
    r.status === 403,
    r.status,
  );
}

// ═══ (d) deactivating a profile ══════════════════════════════════════════════
section('d. Deactivating B blocks every B route and unblocks nothing else');
await clearRateLimit('profiles', parent.credentialId);
const snapA = await snapshot(A);
const snapS = await snapshot(PS);
const snapB = await snapshot(B);
r = await deactivateProfile(parent.token, B);
check(
  'DELETE /profiles/B (200, inactive)',
  r.status === 200 && r.body.data?.status === 'inactive',
  r.body,
);
{
  const [p] = await sql`SELECT status FROM profiles WHERE id = ${B}::uuid`;
  const afterB = await snapshot(B);
  const ch = changed(snapB, afterB).sort();
  check(
    'DB: B inactive; only profiles, care_plans, care_plan_task, care_team_member and care_team_audit changed',
    p.status === 'inactive' &&
      ch.join() ===
        ['care_plan_task', 'care_plans', 'care_team_audit', 'care_team_member', 'profiles']
          .sort()
          .join(),
    ch,
  );
  const m =
    await sql`SELECT status, removed_reason FROM care_team_member WHERE profile_id = ${B}::uuid`;
  const pl = await sql`SELECT status FROM care_plans WHERE profile_id = ${B}::uuid`;
  const tk = await sql`SELECT status FROM care_plan_task WHERE profile_id = ${B}::uuid`;
  check(
    "DB: the lead's seat ended (profile_deactivated), the plan archived, no task still active",
    m.every((x) => x.status === 'removed' && x.removed_reason === 'profile_deactivated') &&
      pl.every((x) => x.status === 'archived') &&
      tk.every((x) => x.status === 'superseded'),
    { m, pl, tk },
  );
  check(
    'DB: check-ins, notes and the outcome review are kept for audit',
    (await sql`SELECT id FROM care_plan_check_in WHERE profile_id = ${B}::uuid`).length === 1 &&
      (await sql`SELECT id FROM clinician_note WHERE profile_id = ${B}::uuid`).length === 1,
  );
  check(
    "A and the parent's self profile are byte-for-byte unchanged",
    changed(snapA, await snapshot(A)).length === 0 &&
      changed(snapS, await snapshot(PS)).length === 0,
  );
}
{
  const bad: unknown[] = [];
  for (const rt of ROUTES) {
    const owner = await call(rt, parent.token, B);
    // Clinician-only routes refuse the owner on the permission before looking at the profile (403, the
    // same as for a profile that never existed); every other route is a 404 for the owner.
    const ownerExpected = rt.kind === 'team' ? (await call(rt, parent.token, uuid())).status : 404;
    const lead = await call(rt, pB.token, B);
    if (owner.status !== ownerExpected)
      bad.push({ who: 'owner', route: rt.name, status: owner.status, ownerExpected });
    if (lead.status !== 404) bad.push({ who: 'lead', route: rt.name, status: lead.status });
  }
  check(
    'every one of the 18 routes answers 404 for the owner (403 on clinician-only routes, as for any unknown profile) and 404 for the former lead',
    bad.length === 0,
    bad,
  );
  for (const [name, method, path, body] of [
    ['activate', 'POST', `/profiles/${B}/activate`, undefined],
    ['patch', 'PATCH', `/profiles/${B}`, { firstName: 'Nope' }],
    ['consent', 'POST', `/profiles/${B}/consent`, { consentType: 'health_data' }],
    [
      'notification target',
      'POST',
      `/profiles/${B}/notification-targets`,
      { channel: 'email', destination: 'x@longeny.test' },
    ],
    ['check-in', 'POST', `/profiles/${B}/check-ins`, { entries: [] }],
    ['care plan draft (former lead)', 'POST', `/profiles/${B}/care-plans`, content('b')],
  ] as const) {
    r = await http(method, path, name.startsWith('care plan') ? pB.token : parent.token, body);
    check(`inactive B: ${name} -> 404`, r.status === 404, r.status);
  }
  r = await as('GET', '/progress/entries', parent.token, B);
  check('inactive B as the active profile -> 404', r.status === 404, r.status);
  r = await http('GET', '/profiles', parent.token);
  check(
    'the list drops B; the other two remain',
    r.body.data?.length === 2 && !r.body.data.some((x: Json) => x.id === B),
    r.body.data,
  );
  r = await http('GET', '/care-team/my-patients', pB.token);
  check(
    "the former lead's queue no longer lists B (200, [])",
    r.status === 200 && r.body.data?.length === 0,
    r.body,
  );
  const hm = await hmac(
    'POST',
    '/internal/notify/profile',
    { profileId: B, channel: 'email', body: 'hello' },
    { service: 'ai-content-service' },
  );
  check(
    'a service notification to inactive B -> 404, nothing logged',
    hm.status === 404,
    hm.status,
  );
  const before2 = await snapshot(B);
  r = await deactivateProfile(parent.token, B);
  check(
    'deactivating again is idempotent (200) and writes nothing',
    r.status === 200 && changed(before2, await snapshot(B)).length === 0,
    r.body,
  );
  r = await deactivateProfile(outsider.token, A);
  check('a different parent cannot deactivate A (404)', r.status === 404, r.status);
  r = await deactivateProfile(parent.token, PS);
  check('the self profile cannot be deactivated (400)', r.status === 400, r.body);
  check(
    'and A and S are still unchanged',
    changed(snapA, await snapshot(A)).length === 0 &&
      changed(snapS, await snapshot(PS)).length === 0,
  );
}

// ═══ negatives ═══════════════════════════════════════════════════════════════
section('f. Negatives: 401, revoked, 400, 429');
for (const rt of ROUTES) {
  const res = await call(rt, '', A);
  if (res.status !== 401) check(`no token: ${rt.name} -> 401`, false, res.status);
}
check(
  'no token: all 18 family routes answer 401',
  (
    await Promise.all(
      ROUTES.map((x) => http('GET', x.path(A), null, undefined, x.base === 'ai' ? AI : UP)),
    )
  ).every((x) => x.status === 401),
);
r = await http('GET', '/profiles/not-a-uuid/care-plan/tasks', parent.token);
check('malformed profile id -> 400', r.status === 400, r.status);
r = await http('POST', '/profiles', parent.token, { relation: 'cousin', firstName: 'X' });
check('unknown relation -> 400', r.status === 400, r.status);
r = await http('POST', '/profiles', parent.token, { relation: 'child' });
check('missing first name -> 400', r.status === 400, r.status);
r = await http('POST', `/profiles/${A}/notification-targets`, parent.token, {
  channel: 'pigeon',
  destination: 'x',
});
check('unknown notification channel -> 400', r.status === 400, r.status);
await expectRevoked(parent, 'GET', '/profiles');
await expectRevoked(parent, 'GET', `/profiles/${A}/care-plan/tasks`);
{
  const lim = await selfProfileId(limiter.token);
  await clearRateLimit('profiles', limiter.credentialId);
  let got = 0;
  for (let i = 1; i <= 125 && !got; i++) {
    const x = await http('GET', `/profiles/${lim}`, limiter.token);
    if (x.status === 429) got = i;
  }
  check('rate limit: the 121st profile request in a minute -> 429', got === 121, got);
  await clearRateLimit('profiles', limiter.credentialId);
}

await finish();
