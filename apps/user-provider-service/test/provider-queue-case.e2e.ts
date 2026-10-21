/**
 * Provider patient queue (V-W12-1) and case detail (V-W12-2): week-08-workspace sections 8.1 and 8.2,
 * framework section 12 step 5 ("Clinical review & RRO pathway"), diagram "6 Care team assignment" and
 * "8 Delivery & monitoring". Under the testing improvement principle (prep/testing/README.md): zero
 * mock, zero stub, zero seeding.
 *
 * Every actor, profile and row is created through the real routes: accounts register and log in
 * through auth-service; providers register, are verified by an admin and get the provider role from the
 * seeded super admin; profiles come from POST /profiles; the team is proposed by the lead and confirmed
 * by the account holder (or removed by the owner); the intake is the real POST /intake; reports go
 * through the real declare/PUT/complete flow and are read by the real reader (REPORT_OCR_PROVIDER=fake,
 * the report sections are generated through the real route); classifications are the real
 * /rro/domain-classification route; the stage moves through the lead's real confirm (or the real HMAC
 * transition service route, signed like ai-content); plans, drafts, check-ins, notes, red flags and
 * outcome reviews use their real routes. The acute flag is the real internal HMAC suggestion route,
 * signed the way ai-content signs it. No token is signed here and no state row is inserted: the SQL is
 * READ-ONLY verification and the cleanup of nothing (rows stay, as in every suite).
 *
 * The "ai-content down" cases run against a second user-provider this suite starts itself on
 * CASE_DEAD_UP_PORT (default 3175) whose AI_CONTENT_SERVICE_URL points at a closed port; it is stopped
 * (by its own handle) at the end.
 *
 * Run (ports of the V-W12-1/2 run; peers via env):
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3171 TEST_BASE_URL=http://localhost:3172 BOOKING_URL=http://localhost:3173 \
 *     AI_CONTENT_URL=http://localhost:3174 AUTH_SERVICE_URL=... USER_PROVIDER_SERVICE_URL=... \
 *     bun run apps/user-provider-service/test/provider-queue-case.e2e.ts
 * (auth-service started with LOGIN_RATE_LIMIT_MAX=1000, ai-content with REPORT_OCR_PROVIDER=fake and
 * REPORT_READER_POLL_MS=300.)
 */
import { withUrgentLine } from '../../../testing/real-api.js';
import {
  http,
  AI,
  AUTH,
  type Json,
  PASSWORD,
  UP,
  addTeamMember,
  assignRoles,
  check,
  clearRateLimit,
  createProfile,
  db,
  deactivateProfile,
  expectRevoked,
  finish,
  hmac,
  loginSuperAdmin,
  makeAdmin,
  makeProvider,
  register,
  requireServices,
  rowDiff,
  section,
  core as sql,
  waitFor,
  withPermissions,
} from '../../../testing/real-api.js';
import {
  declareReport,
  pdf,
  putBytes,
  setStage,
  waitReport,
} from '../../ai-content-service/test/support/real-reports.js';

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
  ['ai-content', AI],
]);
const aiDb = db('AI_CONTENT_DATABASE_URL');
const uuid = () => crypto.randomUUID();
const CHECKIN_AFTER_DAYS = Number(process.env.CHECKIN_REMINDER_AFTER_DAYS ?? 2);
const today = (offset = 0) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);
const dstr = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : (d as string));
const asProfile = (pid: string) => ({ 'X-Active-Profile-Id': pid });
let r: Awaited<ReturnType<typeof http>>;

// ── a second user-provider whose ai-content is unreachable (started and stopped by this suite) ──
const DEAD_PORT = Number(process.env.CASE_DEAD_UP_PORT ?? 3175);
const DEAD = `http://localhost:${DEAD_PORT}`;
const deadProc = Bun.spawn(['bun', 'run', 'src/index.ts'], {
  cwd: `${import.meta.dir}/..`,
  env: {
    ...process.env,
    USER_PROVIDER_SERVICE_PORT: String(DEAD_PORT),
    AI_CONTENT_SERVICE_URL: 'http://localhost:1',
  },
  stdout: 'ignore',
  stderr: 'ignore',
});
for (let i = 0; i < 40; i++) {
  try {
    if ((await fetch(`${DEAD}/health`)).ok) break;
  } catch {}
  await Bun.sleep(500);
}
const stopDead = async () => {
  deadProc.kill();
};

// ── fixture ───────────────────────────────────────────────────────────────────────────────────
section('setup through real routes');
const sup = await loginSuperAdmin();
const ownerA = await register('ownerA', 'pqc');
const ownerB = await register('ownerB', 'pqc'); // a second account: owns PB only
const admin = await makeAdmin('admin', 'pqc');
const p1 = await makeProvider('p1', 'pqc', { superToken: sup }); // lead of nearly everything
const p2 = await makeProvider('p2', 'pqc', { superToken: sup }); // doctor on the rich profile
const p3 = await makeProvider('p3', 'pqc', { superToken: sup }); // second provider: overlap and disjoint
const p4 = await makeProvider('p4', 'pqc', { superToken: sup }); // no seat anywhere
const pPend = await makeProvider('pend', 'pqc', { superToken: sup }); // pending-consent seat on RICH
const pGone = await makeProvider('gone', 'pqc', { superToken: sup }); // removed from RICH
const limited = await register('limited', 'pqc');
const limitedToken = await withPermissions(sup, limited, ['profiles:read'], 'pqc');
const userOnly = await register('useronly', 'pqc'); // plain account holder with no relation to anything

const BIRTH = '1980-05-05';
const ageToday = (() => {
  const n = new Date();
  let a = n.getUTCFullYear() - 1980;
  if (n.getUTCMonth() < 4 || (n.getUTCMonth() === 4 && n.getUTCDate() < 5)) a--;
  return a;
})();
const mk = async (token: string, label: string, extra: Json = {}) =>
  (
    await createProfile(token, {
      relation: 'father',
      firstName: `${label}${Date.now()
        .toString(36)
        .replace(/[^a-z]/g, 'x')}`,
      lastName: 'Casefile',
      ...extra,
    })
  ).id;

const RICH = await mk(ownerA.token, 'Rich', { gender: 'male', dateOfBirth: BIRTH });
const EMPTY = await mk(ownerA.token, 'Empty');
const QACUTE = await mk(ownerA.token, 'Acute');
const QREV = await mk(ownerA.token, 'Review');
const QPLAN = await mk(ownerA.token, 'Plandraft');
const QOVER = await mk(ownerA.token, 'Overdue');
const QFRESH = await mk(ownerA.token, 'Fresh');
const QREST = await mk(ownerA.token, 'Restore');
const QPEND = await mk(ownerA.token, 'Pending'); // p3 leads; p1 is only proposed
const QGONE = await mk(ownerA.token, 'Removed'); // p1 confirmed, then removed
const QDEAD = await mk(ownerA.token, 'Inactive'); // p1 leads, then the profile is deactivated
const QMEM = await mk(ownerA.token, 'Member'); // p3 leads, p1 is a doctor (overlap)
const P3ONLY = await mk(ownerA.token, 'Threeonly'); // p3 only (disjoint)
const PB = await mk(ownerB.token, 'Otherowner'); // ownerB's patient, p1 doctor there
const mine = [RICH, EMPTY, QACUTE, QREV, QPLAN, QOVER, QFRESH, QREST, QMEM, PB];

const seat: Record<string, string> = {};
for (const pid of [RICH, EMPTY, QACUTE, QREV, QPLAN, QOVER, QFRESH, QREST, QGONE, QDEAD])
  seat[pid] = await addTeamMember(pid, p1, 'lead', admin.token, ownerA.token);
seat[`${RICH}:p2`] = await addTeamMember(RICH, p2, 'doctor', p1.token, ownerA.token);
const mPend = await http('POST', `/profiles/${RICH}/care-team`, p1.token, {
  providerId: pPend.providerId,
  role: 'coach',
});
check(
  'fixture: a pending-consent seat is proposed on RICH (201, never confirmed)',
  mPend.status === 201,
  mPend.body,
);
seat[`${RICH}:gone`] = await addTeamMember(RICH, pGone, 'coach', p1.token, ownerA.token);
r = await http('DELETE', `/profiles/${RICH}/care-team/${seat[`${RICH}:gone`]}`, ownerA.token);
check(
  'fixture: the owner removes pGone from RICH',
  r.status === 200 && r.body.data.status === 'removed',
  r.body,
);

seat[QPEND] = await addTeamMember(QPEND, p3, 'lead', admin.token, ownerA.token);
const mPendP1 = await http('POST', `/profiles/${QPEND}/care-team`, p3.token, {
  providerId: p1.providerId,
  role: 'doctor',
});
check(
  'fixture: p1 is only proposed on QPEND (pending consent)',
  mPendP1.status === 201,
  mPendP1.body,
);
r = await http('DELETE', `/profiles/${QGONE}/care-team/${seat[QGONE]}`, ownerA.token);
check('fixture: the owner removes p1 from QGONE', r.status === 200, r.body);
seat[QMEM] = await addTeamMember(QMEM, p3, 'lead', admin.token, ownerA.token);
seat[`${QMEM}:p1`] = await addTeamMember(QMEM, p1, 'doctor', p3.token, ownerA.token);
seat[P3ONLY] = await addTeamMember(P3ONLY, p3, 'lead', admin.token, ownerA.token);
seat[PB] = await addTeamMember(PB, p3, 'lead', admin.token, ownerB.token);
seat[`${PB}:p1`] = await addTeamMember(PB, p1, 'doctor', p3.token, ownerB.token);
r = await deactivateProfile(ownerA.token, QDEAD);
check('fixture: the owner deactivates QDEAD', r.status === 200, r.body);

// ── helpers for the rich profile ─────────────────────────────────────────────────────────────
const PLAN = {
  title: 'Metabolic reset, phase 1',
  summary: 'Food, movement and sleep.',
  items: [
    {
      item_key: 'morning_walk',
      label: 'Morning walk',
      category: 'movement',
      frequency: 'daily',
      target_count: 1,
    },
    {
      item_key: 'greens_serving',
      label: 'Leafy greens',
      category: 'nutrition',
      frequency: 'weekly',
      target_count: 5,
    },
  ],
};
async function approvedPlan(pid: string) {
  const c = await http('POST', `/profiles/${pid}/care-plans`, p1.token, withUrgentLine(PLAN));
  check(`plan drafted for ${pid.slice(0, 4)} (201)`, c.status === 201, c.body);
  const a = await http('POST', `/profiles/${pid}/care-plans/${c.body.data.id}/approve`, p1.token);
  check(`plan approved for ${pid.slice(0, 4)} (200)`, a.status === 200, a.body);
  return c.body.data.id as string;
}
const checkIn = (pid: string, token: string, date?: string, extra: Json = {}) =>
  http('POST', `/profiles/${pid}/check-ins`, token, {
    ...(date ? { check_in_date: date } : {}),
    entries: [{ item_key: 'morning_walk', done_count: 1 }],
    ...extra,
  });
const LAB = [
  'City Diagnostics Laboratory',
  'Patient: Test Father    Sample date: 01/09/2026',
  'Test Name                          Result   Unit     Reference Range',
  'HbA1c (Glycosylated Haemoglobin)   6.2      %        4.0 - 5.6',
  'Fasting Blood Sugar                104      mg/dL    70 - 100',
];
async function uploadRead(pid: string, title: string) {
  const bytes = await pdf(LAB);
  const d = await declareReport(AI, ownerA.token, pid, bytes, 'application/pdf', {
    title,
    fileName: 'panel.pdf',
    documentType: 'lab_report',
    reportedAt: '2026-09-01',
  });
  const put = await putBytes(d, bytes);
  await http('POST', `/reports/${d.id}/complete`, ownerA.token, undefined, AI);
  const rep = await waitReport(AI, ownerA.token, d.id);
  check(
    `report "${title}" uploaded (PUT 200) and read`,
    put === 200 && rep?.processing_status === 'read',
    { put, rep },
  );
  return d.id as string;
}

section(
  'rich profile: intake, reports, sections, classification, confirm, plan, draft, tracking, flags, review',
);
const intakeBody = {
  conditions: ['type 2 diabetes'],
  symptoms: ['afternoon fatigue'],
  functional: { gripStrengthKg: 28, method: 'clinician_measured' },
};
r = await http('POST', '/intake', ownerA.token, intakeBody, AI, asProfile(RICH));
check('intake submitted by the owner (201)', r.status === 201, r.body);
const reportA = await uploadRead(RICH, 'Panel A');
const reportB = await uploadRead(RICH, 'Panel B');
for (const rid of [reportA, reportB]) {
  r = await http('POST', `/reports/${rid}/extract`, ownerA.token, undefined, AI);
  check(
    'readings extracted from the report (202, proposed)',
    r.status === 202 && r.body?.data?.readingsProposed >= 2,
    r.body,
  );
  r = await http('POST', `/reports/${rid}/sections/generate`, ownerA.token, undefined, AI);
  check('sections generated by the owner (201/200)', r.status === 201 || r.status === 200, r.body);
}
r = await http('POST', `/profiles/${RICH}/rro/domain-classification`, ownerA.token, undefined, AI);
check('real domain classification (200/201)', r.status === 200 || r.status === 201, r.body);
const classification = r.body.data as Json;
r = await http('POST', `/profiles/${RICH}/rro-state/confirm`, p1.token, {
  state: 'reverse',
  classificationId: classification.id,
  reason: 'Type 2 diabetes confirmed; starting the Reverse programme.',
});
check('lead confirms Reverse with the classification (200)', r.status === 200, r.body);
const richPlanId = await approvedPlan(RICH);
r = await http('POST', `/profiles/${RICH}/care-plan/draft`, p1.token, undefined, AI);
check('AI draft v2 written by the lead (201, rules provider)', r.status === 201, r.body);
r = await http('POST', `/profiles/${RICH}/clinician-notes`, p1.token, {
  body: 'Lead note: fasting glucose trending down.',
});
check('lead note (201)', r.status === 201, r.body);
r = await http('POST', `/profiles/${RICH}/clinician-notes`, p2.token, {
  body: 'Doctor note: review in two weeks.',
});
check('doctor note (201)', r.status === 201, r.body);
for (const [offset, who] of [
  [-3, ownerA.token],
  [-2, ownerA.token],
  [-1, p1.token],
] as const) {
  r = await checkIn(RICH, who, today(offset), { wellbeing_score: 4, note: `day ${offset}` });
  check(`check-in dated ${offset}d (201)`, r.status === 201, r.body);
}
r = await http('POST', `/profiles/${RICH}/red-flags`, p2.token, {
  flag: 'severe_hypertension',
  note: 'BP 190/120 at the clinic.',
});
check('p2 raises a red flag (201)', r.status === 201, r.body);
const flagToClear = r.body.data.id as string;
r = await http('POST', `/profiles/${RICH}/red-flags`, p2.token, {
  flag: 'unexplained_weight_loss',
  note: 'Lost 6 kg in a month.',
});
check('p2 raises a second red flag (201)', r.status === 201, r.body);
r = await http('POST', `/profiles/${RICH}/red-flags/${flagToClear}/clear`, p1.token, {
  note: 'Repeat BP 128/80.',
});
check('lead clears the first flag (200)', r.status === 200, r.body);
const pendingRe = await http('GET', `/profiles/${RICH}/reassessments?status=pending`, p1.token);
check(
  'reassessments are pending (queued by the report and check-in triggers)',
  pendingRe.status === 200 && pendingRe.body.data.length >= 1,
  pendingRe.body,
);
r = await http('POST', `/profiles/${RICH}/outcome-review`, p1.token, {
  decision: 'continue',
  note: 'Continue the plan; recheck HbA1c.',
  reassessment_id: pendingRe.body.data[0].id,
});
check('lead records an outcome review closing one reassessment (201)', r.status === 201, r.body);

section('queue profiles');
r = await hmac(
  'POST',
  '/internal/rro-state/suggestion',
  {
    profileId: QACUTE,
    suggestedState: 'reverse',
    suggestedBy: 'rules',
    classificationId: uuid(),
    rationale: 'Domain scored 4.',
    redFlags: [],
    acuteDomains: ['metabolic'],
  },
  { service: 'ai-content-service' },
);
check(
  'QACUTE: acute flag raised through the signed suggestion route (200)',
  r.status === 200,
  r.body,
);
r = await http('POST', `/profiles/${QREV}/red-flags`, p1.token, {
  flag: 'gi_bleeding',
  note: 'Black stools.',
});
check('QREV: lead raises a non-acute flag (201)', r.status === 201, r.body);
r = await http('POST', `/profiles/${QPLAN}/care-plans`, p1.token, withUrgentLine(PLAN));
check('QPLAN: a plan is drafted and left unapproved (201)', r.status === 201, r.body);
await approvedPlan(QOVER);
await approvedPlan(QFRESH);
r = await checkIn(QOVER, ownerA.token, today(-6));
check('QOVER: a check-in 6 days ago (201)', r.status === 201, r.body);
r = await checkIn(QFRESH, ownerA.token);
check('QFRESH: a check-in today (201)', r.status === 201, r.body);
r = await http('POST', `/profiles/${QFRESH}/clinician-notes`, p1.token, { body: 'Fresh note.' });
check('QFRESH: a note (201)', r.status === 201, r.body);
await setStage(QREST, 'intake', 'restore');

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('V-W12-1  queue: exactly the caller’s active seats');
const Q = '/care-team/my-patients';
r = await http('GET', Q, p1.token);
check('p1 GET my-patients (200)', r.status === 200, r.body);
const q1: Json[] = r.body.data;
const ids1 = q1.map((x) => x.profile_id).sort();
check(
  'the legacy envelope holds: data is an array; meta carries total, limit, offset',
  Array.isArray(r.body.data) &&
    r.body.meta.total === q1.length &&
    r.body.meta.limit === 100 &&
    r.body.meta.offset === 0,
  r.body.meta,
);
check(
  'exactly p1’s ten active seats on active profiles',
  JSON.stringify(ids1) === JSON.stringify([...mine].sort()),
  { got: ids1, want: [...mine].sort() },
);
for (const [name, pid] of [
  ['QPEND (pending seat)', QPEND],
  ['QGONE (removed)', QGONE],
  ['QDEAD (inactive profile)', QDEAD],
  ['P3ONLY (another provider’s)', P3ONLY],
] as const)
  check(`${name} is not in p1’s queue`, !ids1.includes(pid));

const legacyKeys = [
  'membership_id',
  'profile_id',
  'role',
  'is_lead',
  'added_at',
  'profile',
  'rro_state',
];
check(
  'every row still carries the pre-existing keys',
  q1.every((x) => legacyKeys.every((k) => k in x)),
  Object.keys(q1[0]),
);

// the DB, read independently of the service's own query
async function dbRow(pid: string, providerUserId: string) {
  const [m] =
    await sql`SELECT * FROM care_team_member WHERE profile_id=${pid}::uuid AND provider_user_id=${providerUserId}::uuid AND status='active'`;
  const [p] = await sql`SELECT * FROM profiles WHERE id=${pid}::uuid`;
  const [s] = await sql`SELECT * FROM rro_state WHERE profile_id=${pid}::uuid`;
  const open =
    await sql`SELECT flag_key FROM profile_red_flags WHERE profile_id=${pid}::uuid AND status='open'`;
  const acuteDom =
    await sql`SELECT 1 FROM rro_domain_state WHERE profile_id=${pid}::uuid AND status='acute'`;
  const [re] =
    await sql`SELECT count(*)::int AS n FROM reassessment_trigger WHERE profile_id=${pid}::uuid AND status='pending'`;
  const [ci] =
    await sql`SELECT max(check_in_date)::text AS d, max(created_at) AS at FROM care_plan_check_in WHERE profile_id=${pid}::uuid`;
  const [tk] =
    await sql`SELECT min(active_from) AS since FROM care_plan_task WHERE profile_id=${pid}::uuid AND status='active'`;
  const [nt] =
    await sql`SELECT max(created_at) AS at FROM clinician_note WHERE profile_id=${pid}::uuid`;
  const [plan] =
    await sql`SELECT * FROM care_plans WHERE profile_id=${pid}::uuid AND status<>'archived' ORDER BY (status='active') DESC, created_at DESC LIMIT 1`;
  let latest: Json = null;
  if (plan)
    [latest] =
      await sql`SELECT * FROM care_plan_versions WHERE care_plan_id=${plan.id}::uuid ORDER BY version DESC LIMIT 1`;
  const [cls] =
    await aiDb`SELECT max(created_at) AS at FROM rro_classifications WHERE profile_id=${pid}::uuid AND domain_scores IS NOT NULL AND refused_reason IS NULL`;
  const activity = Math.max(
    ...[m.created_at, s?.updated_at, ci?.at, nt?.at]
      .filter(Boolean)
      .map((d) => new Date(d).getTime()),
  );
  const sinceDay = tk?.since ? new Date(tk.since).toISOString().slice(0, 10) : null;
  const ref = ci?.d ?? sinceDay;
  const overdue =
    sinceDay !== null &&
    Math.floor((Date.parse(today()) - Date.parse(ref as string)) / 86_400_000) >=
      CHECKIN_AFTER_DAYS;
  const pendingItems =
    latest?.status === 'draft'
      ? (latest.items as Json[]).filter((i) => i.clinician_to_complete === true).length
      : 0;
  return {
    m,
    p,
    s,
    open,
    acute: open.some((f) => f.flag_key === 'acute') || acuteDom.length > 0,
    re,
    ci,
    activity,
    overdue,
    plan,
    latest,
    pendingItems,
    cls,
  };
}
for (const row of q1) {
  const d = await dbRow(row.profile_id, p1.userId);
  const tag = `${row.profile.first_name.slice(0, 8)}`;
  check(
    `${tag}: membership id, role, lead, added_at from care_team_member`,
    row.membership_id === d.m.id &&
      row.role === d.m.role &&
      row.is_lead === d.m.is_lead &&
      iso(row.added_at) === iso(d.m.created_at),
    row,
  );
  check(
    `${tag}: profile block equals the profiles row (name as the owner shared it, no DOB/phone/email)`,
    rowDiff(row.profile, {
      id: d.p.id,
      first_name: d.p.first_name,
      last_name: d.p.last_name,
      relation: d.p.relation,
      is_self: d.p.is_self,
      gender: d.p.gender,
    }).length === 0 &&
      !('email' in row.profile) &&
      !('date_of_birth_encrypted' in row.profile),
    row.profile,
  );
  check(
    `${tag}: stage / rro_state / review_required equal rro_state`,
    row.stage === d.s.current_state &&
      row.rro_state.current_state === d.s.current_state &&
      row.rro_state.goal === d.s.goal &&
      iso(row.rro_state.entered_at) === iso(d.s.entered_at) &&
      row.review_required === d.s.review_required,
    { row: row.rro_state, db: d.s },
  );
  check(
    `${tag}: open red flag count and acute indicator`,
    row.red_flags.open_count === d.open.length && row.red_flags.acute === d.acute,
    { api: row.red_flags, db: d.open },
  );
  check(`${tag}: pending reassessments`, row.reassessments.pending_count === d.re.n, {
    api: row.reassessments,
    db: d.re,
  });
  check(
    `${tag}: last check-in date and overdue flag`,
    row.check_in.last_check_in_date === (d.ci.d ?? null) && row.check_in.overdue === d.overdue,
    { api: row.check_in, db: d.ci, overdue: d.overdue },
  );
  const planStatus = !d.plan ? 'none' : d.plan.status === 'active' ? 'approved' : 'draft';
  check(
    `${tag}: plan status, version, draft and pending clinician items`,
    row.plan.status === planStatus &&
      row.plan.current_version === (d.plan?.current_version ?? null) &&
      row.plan.has_draft === (d.latest?.status === 'draft') &&
      row.plan.pending_clinician_items === d.pendingItems,
    { api: row.plan, db: d.plan, pendingItems: d.pendingItems },
  );
  check(
    `${tag}: last classification date from ai-content’s rro_classifications`,
    iso(row.last_classification_at) === iso(d.cls.at),
    { api: row.last_classification_at, db: d.cls.at },
  );
  check(
    `${tag}: last activity is the latest of seat, RRO update, check-in, note`,
    Date.parse(row.last_activity_at) === d.activity,
    { api: row.last_activity_at, db: new Date(d.activity) },
  );
}
const rowOf = (pid: string) => q1.find((x) => x.profile_id === pid) as Json;
check(
  'RICH: stage reverse, review_required, 1 open flag, approved plan with a draft carrying 2 clinician items, classified',
  rowOf(RICH).stage === 'reverse' &&
    rowOf(RICH).review_required === true &&
    rowOf(RICH).red_flags.open_count === 1 &&
    rowOf(RICH).plan.status === 'approved' &&
    rowOf(RICH).plan.has_draft === true &&
    rowOf(RICH).plan.pending_clinician_items === 2 &&
    rowOf(RICH).last_classification_at !== null,
  rowOf(RICH),
);
check(
  'QACUTE: acute true (an open acute flag), 1 open flag',
  rowOf(QACUTE).red_flags.acute === true && rowOf(QACUTE).red_flags.open_count === 1,
  rowOf(QACUTE).red_flags,
);
check(
  'QREV: a non-acute flag: open, not acute, review required',
  rowOf(QREV).red_flags.open_count === 1 &&
    rowOf(QREV).red_flags.acute === false &&
    rowOf(QREV).review_required === true,
  rowOf(QREV),
);
check(
  'QPLAN: a plan nobody approved is draft, with no clinician placeholders',
  rowOf(QPLAN).plan.status === 'draft' &&
    rowOf(QPLAN).plan.has_draft === true &&
    rowOf(QPLAN).plan.pending_clinician_items === 0,
  rowOf(QPLAN).plan,
);
check(
  'QOVER overdue, QFRESH not',
  rowOf(QOVER).check_in.overdue === true &&
    rowOf(QFRESH).check_in.overdue === false &&
    rowOf(QFRESH).check_in.last_check_in_date === today(),
  { o: rowOf(QOVER).check_in, f: rowOf(QFRESH).check_in },
);
check(
  'EMPTY: no plan, no flag, never classified, never checked in',
  rowOf(EMPTY).plan.status === 'none' &&
    rowOf(EMPTY).red_flags.open_count === 0 &&
    rowOf(EMPTY).last_classification_at === null &&
    rowOf(EMPTY).check_in.last_check_in_date === null &&
    rowOf(EMPTY).check_in.overdue === false,
  rowOf(EMPTY),
);
check(
  'overlap: p1 is a doctor (not lead) on QMEM and PB; lead elsewhere',
  rowOf(QMEM).role === 'doctor' &&
    rowOf(QMEM).is_lead === false &&
    rowOf(PB).role === 'doctor' &&
    rowOf(RICH).is_lead === true,
);

section('V-W12-1  queue: order, filters, pagination');
const expectedOrder = [...q1]
  .sort(
    (a, b) =>
      Number(b.red_flags.acute) - Number(a.red_flags.acute) ||
      Number(b.review_required) - Number(a.review_required) ||
      Date.parse(a.last_activity_at) - Date.parse(b.last_activity_at) ||
      (a.profile_id < b.profile_id ? -1 : 1),
  )
  .map((x) => x.profile_id);
check(
  'order: acute first, then review_required, then the longest-waiting, then id',
  JSON.stringify(q1.map((x) => x.profile_id)) === JSON.stringify(expectedOrder),
  q1.map((x) => [
    x.profile.first_name.slice(0, 6),
    x.red_flags.acute,
    x.review_required,
    x.last_activity_at,
  ]),
);
check('QACUTE is the very first row', q1[0].profile_id === QACUTE, q1[0].profile.first_name);
const pids = async (qs: string, token = p1.token) => {
  const x = await http('GET', `${Q}${qs}`, token);
  return {
    status: x.status,
    ids: (x.body?.data ?? []).map((y: Json) => y.profile_id) as string[],
    meta: x.body?.meta,
    body: x.body,
  };
};
const same = (a: string[], b: string[]) =>
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
let f = await pids('?stage=restore');
check('stage=restore -> QREST only (total 1)', same(f.ids, [QREST]) && f.meta.total === 1, f.ids);
f = await pids('?stage=reverse');
check(
  'stage=reverse -> exactly the profiles whose rro_state is reverse',
  same(
    f.ids,
    q1.filter((x) => x.stage === 'reverse').map((x) => x.profile_id),
  ) && f.ids.includes(RICH),
  f.ids.length,
);
f = await pids('?stage=intake');
check(
  'stage=intake -> the profiles still at intake',
  same(
    f.ids,
    q1.filter((x) => x.stage === 'intake').map((x) => x.profile_id),
  ),
  f.ids.length,
);
f = await pids('?stage=optimise');
check('stage=optimise -> none, total 0', f.ids.length === 0 && f.meta.total === 0);
f = await pids('?flag=open');
check(
  'flag=open -> every profile with an open flag',
  same(
    f.ids,
    q1.filter((x) => x.red_flags.open_count > 0).map((x) => x.profile_id),
  ) && f.ids.length >= 3,
  f.ids.length,
);
f = await pids('?flag=acute');
check('flag=acute -> QACUTE only', same(f.ids, [QACUTE]), f.ids);
f = await pids('?flag=none');
check(
  'flag=none -> every profile with no open flag',
  same(
    f.ids,
    q1.filter((x) => x.red_flags.open_count === 0).map((x) => x.profile_id),
  ) && !f.ids.includes(RICH),
  f.ids.length,
);
f = await pids('?review_required=true');
check(
  'review_required=true -> exactly the rows with review_required',
  same(
    f.ids,
    q1.filter((x) => x.review_required).map((x) => x.profile_id),
  ) &&
    f.ids.includes(QACUTE) &&
    f.ids.includes(QREV) &&
    f.ids.includes(RICH),
);
f = await pids('?review_required=false');
check(
  'review_required=false -> the others',
  same(
    f.ids,
    q1.filter((x) => !x.review_required).map((x) => x.profile_id),
  ) && f.ids.includes(EMPTY),
);
f = await pids('?lead_only=true');
check(
  'lead_only=true -> without QMEM and PB (p1 is a doctor there)',
  same(
    f.ids,
    mine.filter((x) => x !== QMEM && x !== PB),
  ),
  f.ids.length,
);
f = await pids('?lead_only=true&review_required=true&flag=open');
check(
  'filters combine (lead_only + review_required + flag=open)',
  same(
    f.ids,
    q1
      .filter((x) => x.is_lead && x.review_required && x.red_flags.open_count > 0)
      .map((x) => x.profile_id),
  ),
  f.ids,
);
f = await pids('?q=rich');
check('q=rich -> RICH (case-insensitive substring on the first name)', same(f.ids, [RICH]), f.ids);
f = await pids('?q=CASEFILE');
check(
  'q on the last name matches every profile (all share it)',
  f.meta.total === q1.length,
  f.meta,
);
f = await pids('?q=%25');
check(
  'q=% is a literal, matches nothing (no LIKE wildcard)',
  f.ids.length === 0 && f.status === 200,
  f,
);
f = await pids('?q=overdue&stage=reverse');
check('q + stage combine (Overdue is at intake -> none)', f.ids.length === 0, f.ids);
// pagination
const pages: string[] = [];
let total = -1;
for (let off = 0; off < q1.length; off += 3) {
  const pg = await pids(`?limit=3&offset=${off}`);
  pages.push(...pg.ids);
  total = pg.meta.total;
  check(
    `page offset ${off}: total ${total} on every page, limit 3`,
    pg.meta.total === q1.length &&
      pg.meta.limit === 3 &&
      pg.meta.offset === off &&
      pg.ids.length <= 3,
    pg.meta,
  );
}
check(
  'pages tile the whole queue in queue order, no duplicate, no gap',
  JSON.stringify(pages) === JSON.stringify(q1.map((x) => x.profile_id)),
  pages.length,
);
f = await pids(`?limit=5&offset=${q1.length}`);
check(
  'offset past the end -> empty page, total unchanged',
  f.ids.length === 0 && f.meta.total === q1.length,
  f.meta,
);
for (const [qs, why] of [
  ['?limit=0', 'limit 0'],
  ['?limit=201', 'limit 201'],
  ['?offset=-1', 'offset -1'],
  ['?stage=bogus', 'stage'],
  ['?flag=bogus', 'flag'],
  ['?review_required=maybe', 'review_required'],
  ['?q=', 'empty q'],
  ['?surprise=1', 'unknown parameter'],
] as const) {
  f = await pids(qs);
  check(
    `${why} -> 400 VALIDATION_ERROR`,
    f.status === 400 && f.body?.error?.code === 'VALIDATION_ERROR',
    f.body,
  );
}

section('V-W12-1  queue: providers see only their own; no PHI for non-members');
r = await http('GET', Q, p3.token);
const q3: Json[] = r.body.data;
check(
  'p3 (overlapping + disjoint): QPEND, QMEM, P3ONLY, PB',
  r.status === 200 &&
    same(
      q3.map((x) => x.profile_id),
      [QPEND, QMEM, P3ONLY, PB],
    ),
  q3.map((x) => x.profile.first_name),
);
check(
  'p3 holds no profile that only p1 has (a second provider cannot see the first’s)',
  !q3.some((x) => [RICH, EMPTY, QACUTE, QREV, QPLAN, QOVER, QFRESH, QREST].includes(x.profile_id)),
);
check(
  'the overlapping profile shows each provider their own seat',
  rowOf(QMEM).role === 'doctor' &&
    q3.find((x) => x.profile_id === QMEM)?.role === 'lead' &&
    q3.find((x) => x.profile_id === QMEM)?.is_lead === true,
);
r = await http('GET', Q, p4.token);
check(
  'p4 (no seat anywhere) -> 200, [] and total 0',
  r.status === 200 && r.body.data.length === 0 && r.body.meta.total === 0,
  r.body,
);
for (const [who, token] of [
  ['pPend (the only seat is pending)', pPend.token],
  ['pGone (removed)', pGone.token],
] as const) {
  r = await http('GET', Q, token);
  check(`${who} -> []`, r.status === 200 && r.body.data.length === 0, r.body);
}
check(
  'no row of one provider’s queue leaks another’s patients’ text',
  !JSON.stringify(q3).includes(RICH),
);
r = await http('GET', Q, ownerA.token);
check('the account holder (not a provider) -> 403', r.status === 403, r.body);
r = await http('GET', Q, userOnly.token);
check('a plain user -> 403', r.status === 403, r.body);
r = await http('GET', Q, admin.token);
check(
  'admin -> 403 (decision: the queue is the caller’s own seats; an admin has none)',
  r.status === 403,
  r.body,
);
r = await http('GET', Q, limitedToken);
check('a token without care_team:read -> 403', r.status === 403, r.body);
r = await http('GET', Q, null);
check('no token -> 401', r.status === 401, r.body);
r = await http('GET', Q, 'not.a.jwt');
check('garbage token -> 401', r.status === 401, r.body);

section('V-W12-1  queue: a seat change moves the queue');
const before = (await pids('')).ids.length;
r = await http('DELETE', `/profiles/${EMPTY}/care-team/${seat[EMPTY]}`, ownerA.token);
check('the owner removes p1 from EMPTY (the lead; sole member)', r.status === 200, r.body);
f = await pids('');
check(
  'EMPTY leaves the queue at once',
  f.ids.length === before - 1 && !f.ids.includes(EMPTY),
  f.ids.length,
);
seat[EMPTY] = await addTeamMember(EMPTY, p1, 'lead', admin.token, ownerA.token);
f = await pids('');
check('and returns when p1 is added and confirmed again', f.ids.includes(EMPTY), f.ids.length);

section('V-W12-1  queue: PHI audit rows, 429, revoked token');
await Bun.sleep(700);
const qAudit =
  await sql`SELECT * FROM phi_access_log WHERE actor_id=${p1.credentialId} AND action='care_team.my_patients' ORDER BY occurred_at`;
check(
  'every list read has a phi_access_log row (purpose care_delivery, GET, path /care-team/my-patients)',
  qAudit.length >= 20 &&
    qAudit.every((a) => a.purpose === 'care_delivery' && a.method === 'GET' && a.path === Q),
  qAudit.length,
);
check(
  'the 200s and the 400s are all there (success flag matches the status)',
  qAudit.some((a) => a.status_code === 200 && a.success) &&
    qAudit.some((a) => a.status_code === 400 && !a.success) &&
    qAudit.every((a) => a.success === a.status_code < 400),
);
const refusedQ =
  await sql`SELECT status_code FROM phi_access_log WHERE actor_id=${ownerA.credentialId} AND action='care_team.my_patients'`;
check(
  'the account holder’s refusal is logged (403)',
  refusedQ.some((a) => a.status_code === 403),
  refusedQ,
);
const anon =
  await sql`SELECT 1 FROM phi_access_log WHERE actor_id='anonymous' AND action='care_team.my_patients' AND status_code=401 AND occurred_at > now() - interval '10 minutes'`;
check('the unauthenticated attempt is logged (401)', anon.length >= 1);
await expectRevoked(p4.account, 'GET', Q);
let at = 0;
for (let i = 1; i <= 130 && !at; i++) if ((await http('GET', Q, p4.token)).status === 429) at = i;
check('the queue is rate limited (429 within 130 calls)', at > 0, { at });
await clearRateLimit('care-team-mine', p4.credentialId);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('V-W12-2  case detail: who may read it');
const CASE = (pid: string, qs = '') => `/profiles/${pid}/case${qs}`;
r = await http('GET', CASE(RICH), p1.token);
check('the lead reads the case (200)', r.status === 200 && r.body.success === true, r.body);
const c = r.body.data as Json;
const ST = c.sections_status;
const SECTIONS = [
  'consent',
  'rro',
  'intake',
  'readings',
  'reports',
  'plan',
  'tasks',
  'notes',
  'check_ins',
  'adherence',
  'domain_map',
  'transition_review',
  'red_flags',
  'reassessments',
  'outcome_reviews',
  'care_team',
];
check(
  'sections_status names all 16 sections, every one ok',
  SECTIONS.every((s) => ST[s] === 'ok') && Object.keys(ST).length === SECTIONS.length,
  ST,
);
check(
  'every ok section has content; unavailable_reasons is empty',
  SECTIONS.every((s) => c[s] !== null && c[s] !== undefined) &&
    Object.keys(c.unavailable_reasons).length === 0,
  c.unavailable_reasons,
);
r = await http('GET', CASE(RICH), p2.token);
check(
  'a non-lead member reads it too (200), told they are not the lead',
  r.status === 200 && r.body.data.caller.is_lead === false && r.body.data.caller.role === 'doctor',
  r.body.data?.caller,
);
for (const [name, token, want] of [
  ['the account holder', ownerA.token, 403],
  ['an admin without a seat', admin.token, 403],
  ['a plain user (no case:read)', userOnly.token, 403],
  ['a token without case:read', limitedToken, 403],
  ['a provider with no seat (cross-tenant)', p4.token, 404],
  ['a pending-consent seat', pPend.token, 404],
  ['a removed seat', pGone.token, 404],
  ['a provider seated on another profile only (P3ONLY)', p3.token, 404],
  ['no token', null, 401],
] as const) {
  r = await http('GET', CASE(RICH), token);
  check(`${name} -> ${want}`, r.status === want, r.body);
}
check(
  'a refusal carries no patient data',
  !JSON.stringify((await http('GET', CASE(RICH), p4.token)).body).includes('Rich'),
);
r = await http('GET', CASE(QDEAD), p1.token);
check(
  'an inactive (deactivated) profile -> 404 even for its former lead',
  r.status === 404,
  r.body,
);
r = await http('GET', CASE(QPEND), p1.token);
check('a profile where p1 is only pending -> 404', r.status === 404, r.body);
r = await http('GET', CASE(QGONE), p1.token);
check('a profile p1 was removed from -> 404', r.status === 404, r.body);
r = await http('GET', CASE(uuid()), p1.token);
check('an unknown profile id -> 404', r.status === 404, r.body);
r = await http('GET', CASE('not-a-uuid'), p1.token);
check('a malformed profile id -> 400', r.status === 400, r.body);
for (const qs of [
  '?notes_limit=0',
  '?notes_limit=51',
  '?check_ins_limit=91',
  '?outcome_reviews_limit=21',
  '?reports_limit=11',
  '?surprise=1',
  '?notes_limit=abc',
]) {
  r = await http('GET', CASE(RICH, qs), p1.token);
  check(
    `${qs} -> 400 VALIDATION_ERROR`,
    r.status === 400 && r.body?.error?.code === 'VALIDATION_ERROR',
    r.body,
  );
}
r = await http('GET', CASE(PB), p1.token);
check(
  'p1 reads ownerB’s patient where p1 holds an active seat (200): access follows the seat, not the account',
  r.status === 200,
  r.body,
);
await expectRevoked(p1.account, 'GET', CASE(RICH));

section('V-W12-2  case detail: every section against its source');
// profile
const [prof] = await sql`SELECT * FROM profiles WHERE id=${RICH}::uuid`;
check(
  'profile: name, relation, gender, status from profiles; age from the encrypted date of birth',
  c.profile.id === RICH &&
    c.profile.first_name === prof.first_name &&
    c.profile.last_name === prof.last_name &&
    c.profile.relation === prof.relation &&
    c.profile.gender === 'male' &&
    c.profile.age_years === ageToday &&
    c.profile.status === 'active',
  c.profile,
);
check(
  'profile: no email, phone, DOB or notes in the clinician view',
  ![
    'email',
    'phone_encrypted',
    'date_of_birth_encrypted',
    'phone_hash',
    'notes',
    'avatar_url',
  ].some((k) => k in c.profile),
  Object.keys(c.profile),
);
const mySeat = (
  await sql`SELECT * FROM care_team_member WHERE profile_id=${RICH}::uuid AND provider_user_id=${p1.userId}::uuid AND status='active'`
)[0];
check(
  'caller: the seat id, role and lead flag',
  c.caller.membership_id === mySeat.id && c.caller.role === 'lead' && c.caller.is_lead === true,
  c.caller,
);
// consent
const consents =
  await sql`SELECT * FROM caregiver_consent WHERE profile_id=${RICH}::uuid ORDER BY updated_at DESC`;
const seatConsent = consents.find((x) => x.id === mySeat.consent_id);
check(
  'consent: the seat’s consent row (type, status, granted_at) and the profile’s consents, marked not verified',
  c.consent.verified === false &&
    c.consent.care_team_consent?.consent_type === seatConsent.consent_type &&
    c.consent.care_team_consent.status === 'granted' &&
    iso(c.consent.care_team_consent.granted_at) === iso(seatConsent.granted_at) &&
    c.consent.consents.length === consents.length,
  { api: c.consent, db: consents.length },
);
// rro
const [st] = await sql`SELECT * FROM rro_state WHERE profile_id=${RICH}::uuid`;
const trs =
  await sql`SELECT * FROM rro_transition WHERE profile_id=${RICH}::uuid ORDER BY created_at DESC, id DESC`;
check(
  'rro: stage, goal, review state and suggestion from rro_state',
  c.rro.current_state === st.current_state &&
    c.rro.current_state === 'reverse' &&
    c.rro.review_required === st.review_required &&
    c.rro.review_required === true &&
    c.rro.review_reason === st.review_reason &&
    c.rro.suggested_state === st.suggested_state &&
    iso(c.rro.entered_at) === iso(st.entered_at),
  { api: c.rro, db: st },
);
check(
  'rro: history is the rro_transition rows, newest first',
  c.rro.history.length === Math.min(10, trs.length) &&
    c.rro.history.every(
      (h: Json, i: number) =>
        h.id === trs[i].id &&
        h.to_state === trs[i].to_state &&
        h.source === trs[i].source &&
        h.override_of_review === trs[i].override_of_review &&
        h.reason === trs[i].reason,
    ),
  { api: c.rro.history.map((h: Json) => h.to_state), db: trs.map((t) => t.to_state) },
);
// intake
r = await http('GET', `/intake/${RICH}`, ownerA.token, undefined, AI);
const ownerIntake = r.body.data as Json;
check(
  'intake: the same stored intake the owner reads (latest version, every field)',
  JSON.stringify(c.intake) === JSON.stringify(ownerIntake) &&
    c.intake.conditions[0] === 'type 2 diabetes' &&
    c.intake.functional.gripStrengthKg === 28,
  { api: c.intake, owner: ownerIntake },
);
const [intakeRow] =
  await aiDb`SELECT version, symptoms, conditions FROM intake_submissions WHERE profile_id=${RICH}::uuid ORDER BY version DESC LIMIT 1`;
check(
  'intake: equals the intake_submissions row (ai-content database)',
  c.intake.version === intakeRow.version &&
    JSON.stringify(c.intake.conditions) === JSON.stringify(intakeRow.conditions),
);
// readings
r = await http(
  'GET',
  `/profiles/${RICH}/benchmarks?sex=male&age=${ageToday}`,
  p1.token,
  undefined,
  AI,
);
const bench = r.body.data as Json;
const readingMarkers = (c.readings.panels as Json[]).flatMap((p) => p.markers);
check(
  'readings: panels and unmapped equal the provider’s own benchmarks call (sex and age passed from the profile)',
  JSON.stringify(c.readings.panels) === JSON.stringify(bench.panels) &&
    JSON.stringify(c.readings.unmapped) === JSON.stringify(bench.unmapped) &&
    c.readings.profile_id === RICH &&
    c.readings.subject.sex === 'male' &&
    c.readings.subject.age === ageToday,
  { api: c.readings.subject, bench: bench.subject },
);
const dbReadings =
  await aiDb`SELECT DISTINCT marker_code FROM biomarker_readings WHERE profile_id=${RICH}::uuid AND status <> 'rejected' AND marker_code IS NOT NULL`;
check(
  'readings: one tier per stored marker, every one provisional (proposed, nobody confirmed)',
  readingMarkers.length === dbReadings.length &&
    readingMarkers.length >= 2 &&
    readingMarkers.every((m) => m.provisional === true && typeof m.benchmark?.tier === 'string') &&
    c.readings.summary.markers === readingMarkers.length &&
    c.readings.summary.proposed === readingMarkers.length,
  { markers: readingMarkers.length, db: dbReadings.length, summary: c.readings.summary },
);
const hba1c = readingMarkers.find((m) => m.marker_code === 'hba1c');
check(
  'readings: HbA1c 6.2 is "high" against its optimal band',
  Number(hba1c?.value) === 6.2 && hba1c.benchmark.tier === 'high',
  hba1c,
);
// reports + sections
r = await http('GET', `/profiles/${RICH}/reports?limit=3`, p1.token, undefined, AI);
const reportsApi = r.body.data as Json[];
check(
  'reports: the newest reports (limit 3) with the total',
  c.reports.items.length === Math.min(3, r.body.meta.total) &&
    c.reports.total === r.body.meta.total &&
    c.reports.total === 2,
  { total: c.reports.total },
);
for (const rep of c.reports.items as Json[]) {
  const apiRep = reportsApi.find((x) => x.id === rep.id) as Json;
  const secRes = await http('GET', `/reports/${rep.id}/sections`, ownerA.token, undefined, AI);
  const dbSecs =
    await aiDb`SELECT id FROM report_sections WHERE document_id=${rep.id}::uuid ORDER BY sort_order`;
  check(
    `report ${rep.title}: the report fields equal the timeline, sections equal the owner’s sections route and the report_sections rows`,
    rep.processing_status === 'read' &&
      rowDiff(rep, apiRep, { ignore: ['sections', 'sections_status'] }).length === 0 &&
      rep.sections_status === 'ok' &&
      JSON.stringify(rep.sections) === JSON.stringify(secRes.body.data) &&
      rep.sections.length === dbSecs.length &&
      rep.sections.length >= 3 &&
      rep.sections.every((s: Json, i: number) => s.id === dbSecs[i].id),
    { n: rep.sections.length, db: dbSecs.length },
  );
}
check(
  'reports: the HbA1c flag section says it is unconfirmed (proposed reading flagged)',
  (c.reports.items as Json[]).some((rep) =>
    rep.sections.some(
      (s: Json) =>
        s.section_type === 'flag' && s.marker_code === 'hba1c' && /not been confirmed/.test(s.body),
    ),
  ),
);
r = await http('GET', CASE(RICH, '?reports_limit=1'), p1.token);
check(
  'reports_limit=1 -> one report, total still 2',
  r.body.data.reports.items.length === 1 && r.body.data.reports.total === 2,
  r.body.data.reports.total,
);
// plan
const [dbPlan] =
  await sql`SELECT * FROM care_plans WHERE profile_id=${RICH}::uuid AND status<>'archived'`;
const dbVers =
  await sql`SELECT * FROM care_plan_versions WHERE care_plan_id=${dbPlan.id}::uuid ORDER BY version`;
check(
  'plan: status approved, current version, plan id from care_plans',
  c.plan.status === 'approved' &&
    c.plan.plan_id === dbPlan.id &&
    c.plan.plan_id === richPlanId &&
    c.plan.current_version === dbPlan.current_version,
  c.plan,
);
check(
  'plan: in effect = the approved version 1 with its items',
  c.plan.in_effect.version === 1 &&
    c.plan.in_effect.status === 'approved' &&
    c.plan.in_effect.title === dbVers[0].title &&
    JSON.stringify(c.plan.in_effect.items) === JSON.stringify(dbVers[0].items) &&
    c.plan.in_effect.items_count === 3 && // two plan items + the urgent-care line
    c.plan.in_effect.approved_by === dbVers[0].approved_by &&
    c.plan.in_effect.pending_clinician_items === 0,
  c.plan.in_effect,
);
check(
  'plan: the draft = version 2 with a clinician placeholder and its generation provenance (care team only)',
  c.plan.draft.version === 2 &&
    c.plan.draft.status === 'draft' &&
    c.plan.draft.pending_clinician_items === 2 && // prescription + urgent-care placeholders
    c.plan.draft.items.some((i: Json) => i.clinician_to_complete === true) &&
    JSON.stringify(c.plan.draft.items) === JSON.stringify(dbVers[1].items) &&
    c.plan.draft.generation?.provider === 'rules' &&
    c.plan.draft.approved_at === null,
  c.plan.draft,
);
// tasks
const dbTasks =
  await sql`SELECT * FROM care_plan_task WHERE profile_id=${RICH}::uuid AND status='active' ORDER BY item_key`;
check(
  'tasks: the active care_plan_task rows, field for field',
  c.tasks.length === dbTasks.length &&
    c.tasks.length === 2 && // the urgent-care line is in the plan but is not a task
    !c.tasks.some((t: Json) => t.item_key === 'general_urgent_care_clinician_line') &&
    c.tasks.every((t: Json, i: number) => rowDiff(t, dbTasks[i]).length === 0),
  { api: c.tasks.length, db: dbTasks.length },
);
// notes
const dbNotes =
  await sql`SELECT * FROM clinician_note WHERE profile_id=${RICH}::uuid ORDER BY created_at DESC, id DESC`;
check(
  'notes: total and the newest notes (author, role, body) from clinician_note',
  c.notes.total === dbNotes.length &&
    c.notes.total === 2 &&
    c.notes.items.every((n: Json, i: number) => rowDiff(n, dbNotes[i]).length === 0),
  { api: c.notes, db: dbNotes.length },
);
r = await http('GET', CASE(RICH, '?notes_limit=1'), p1.token);
check(
  'notes_limit=1 -> the newest note only, total 2',
  r.body.data.notes.items.length === 1 &&
    r.body.data.notes.items[0].id === dbNotes[0].id &&
    r.body.data.notes.total === 2,
  r.body.data.notes,
);
// check-ins + adherence
const dbCis =
  await sql`SELECT * FROM care_plan_check_in WHERE profile_id=${RICH}::uuid ORDER BY check_in_date DESC`;
check(
  'check_ins: total, last date and the rows (source, wellbeing, entries)',
  c.check_ins.total === dbCis.length &&
    c.check_ins.total === 3 &&
    c.check_ins.last_check_in_date === dstr(dbCis[0].check_in_date) &&
    c.check_ins.overdue === false &&
    c.check_ins.items.every(
      (x: Json, i: number) =>
        x.id === dbCis[i].id &&
        x.check_in_date === dstr(dbCis[i].check_in_date) &&
        x.source === dbCis[i].source &&
        x.wellbeing_score === dbCis[i].wellbeing_score &&
        JSON.stringify(x.entries) === JSON.stringify(dbCis[i].entries),
    ),
  c.check_ins,
);
check(
  'check_ins: sources are derived (patient/caregiver for the owner, clinician for p1)',
  new Set(c.check_ins.items.map((x: Json) => x.source)).size === 2 &&
    c.check_ins.items[0].source === 'clinician',
  c.check_ins.items.map((x: Json) => x.source),
);
r = await http('GET', CASE(RICH, '?check_ins_limit=2'), p1.token);
check(
  'check_ins_limit=2 -> two newest, total 3',
  r.body.data.check_ins.items.length === 2 && r.body.data.check_ins.total === 3,
);
r = await http('GET', `/profiles/${RICH}/adherence?from=${today(-27)}&to=${today()}`, p1.token);
check(
  'adherence: the 28-day window equals the adherence route',
  JSON.stringify(c.adherence) ===
    JSON.stringify((({ profile_id, ...rest }) => rest)(r.body.data)) &&
    c.adherence.check_in_count === 3 &&
    c.adherence.overall_pct !== null,
  { api: c.adherence, route: r.body.data },
);
// domain map
const [clsRow] = await aiDb`SELECT * FROM rro_classifications WHERE id=${classification.id}::uuid`;
const domRows =
  await sql`SELECT * FROM rro_domain_state WHERE profile_id=${RICH}::uuid ORDER BY domain`;
check(
  'domain_map: the classification block (id, created, config version, suggested state) from rro_classifications',
  c.domain_map.classification.available === true &&
    c.domain_map.classification.id === clsRow.id &&
    iso(c.domain_map.classification.created_at) === iso(clsRow.created_at) &&
    c.domain_map.classification.config_version === clsRow.config_version &&
    c.domain_map.classification.suggested_state === clsRow.suggested_state,
  c.domain_map.classification,
);
let domOk = c.domain_map.domains.length > 0;
for (const d of c.domain_map.domains as Json[]) {
  const row = domRows.find((x) => x.domain === d.domain);
  const cls = clsRow.domain_scores.domains[d.domain];
  domOk =
    domOk &&
    (!d.confirmed ||
      (row &&
        d.confirmed.score === row.score &&
        d.confirmed.status === row.status &&
        d.baseline_status === row.baseline_status)) &&
    (!d.latest_classification ||
      (d.latest_classification.score === cls.score &&
        d.latest_classification.status === cls.status &&
        JSON.stringify(d.latest_classification.basis) === JSON.stringify(cls.basis)));
}
check(
  'domain_map: per domain the confirmed state and baseline (rro_domain_state) and the score, status and basis of the classification',
  domOk &&
    c.domain_map.domains.some(
      (d: Json) =>
        d.domain === 'metabolic' &&
        d.confirmed?.score === 3 &&
        d.baseline_status === 'reverse' &&
        d.latest_classification.score === 3,
    ),
  c.domain_map.domains.map((d: Json) => [
    d.domain,
    d.confirmed?.score,
    d.latest_classification?.score,
  ]),
);
check(
  'domain_map: trend against baseline is derived (metabolic unchanged)',
  c.domain_map.domains.find((d: Json) => d.domain === 'metabolic').trend_vs_baseline ===
    'unchanged',
);
// transition review
r = await http('GET', `/profiles/${RICH}/rro-state/transition-review`, p1.token);
// the lead's route also carries reassessment_pending (the case has its own reassessments section)
const strip = (v: Json) =>
  JSON.parse(JSON.stringify((({ evaluated_at, reassessment_pending, ...rest }) => rest)(v)));
check(
  'transition_review: the same review the lead’s route shows (evaluated_at aside), outcome included',
  JSON.stringify(strip(c.transition_review)) === JSON.stringify(strip(r.body.data)) &&
    typeof c.transition_review.outcome === 'string',
  { api: c.transition_review.outcome, route: r.body.data.outcome },
);
// red flags
const dbOpen =
  await sql`SELECT * FROM profile_red_flags WHERE profile_id=${RICH}::uuid AND status='open' ORDER BY raised_at, id`;
const [{ n: dbCleared }] =
  await sql`SELECT count(*)::int AS n FROM profile_red_flags WHERE profile_id=${RICH}::uuid AND status='cleared'`;
check(
  'red_flags: the open flags and the cleared count, field for field',
  c.red_flags.open_count === dbOpen.length &&
    dbOpen.length === 1 &&
    c.red_flags.cleared_count === dbCleared &&
    dbCleared === 1 &&
    c.red_flags.open[0].flag_key === 'unexplained_weight_loss' &&
    c.red_flags.open.every((x: Json, i: number) => rowDiff(x, dbOpen[i]).length === 0),
  c.red_flags,
);
// reassessments
const dbPending =
  await sql`SELECT * FROM reassessment_trigger WHERE profile_id=${RICH}::uuid AND status='pending' ORDER BY created_at, id`;
check(
  'reassessments: the pending triggers (one closed by the outcome review is not listed)',
  c.reassessments.pending_count === dbPending.length &&
    c.reassessments.pending.every((x: Json, i: number) => rowDiff(x, dbPending[i]).length === 0) &&
    !c.reassessments.pending.some((x: Json) => x.id === pendingRe.body.data[0].id),
  c.reassessments,
);
// outcome reviews
const dbReviews =
  await sql`SELECT * FROM care_outcome_review WHERE profile_id=${RICH}::uuid ORDER BY created_at DESC, id DESC`;
check(
  'outcome_reviews: total and the newest decisions with their frozen review point',
  c.outcome_reviews.total === dbReviews.length &&
    dbReviews.length === 1 &&
    c.outcome_reviews.items[0].id === dbReviews[0].id &&
    c.outcome_reviews.items[0].decision === 'continue' &&
    JSON.stringify(c.outcome_reviews.items[0].review_point) ===
      JSON.stringify(dbReviews[0].review_point) &&
    c.outcome_reviews.items[0].resolved_reassessment_id === pendingRe.body.data[0].id,
  c.outcome_reviews,
);
// care team
r = await http('GET', `/profiles/${RICH}/care-team`, p1.token);
check(
  'care_team: the roster equals the team route (lead sees the pending seat too)',
  JSON.stringify(c.care_team) === JSON.stringify(r.body.data) &&
    c.care_team.some((m: Json) => m.status === 'pending_consent') &&
    !c.care_team.some((m: Json) => m.id === seat[`${RICH}:gone`]),
  c.care_team.map((m: Json) => [m.role, m.status]),
);
r = await http('GET', CASE(RICH), p2.token);
check(
  'care_team for a non-lead member: the pending seat is not shown',
  !r.body.data.care_team.some((m: Json) => m.status === 'pending_consent'),
  r.body.data.care_team.map((m: Json) => m.status),
);

section('V-W12-2  case detail: an empty profile — every section empty, none erroring');
r = await http('GET', CASE(EMPTY), p1.token);
const e = r.body.data as Json;
check(
  'EMPTY -> 200, every section ok',
  r.status === 200 && SECTIONS.every((s) => e.sections_status[s] === 'ok'),
  e.sections_status,
);
check(
  'EMPTY: intake null, no readings, no reports',
  e.intake === null &&
    e.readings.panels.length === 0 &&
    e.readings.unmapped.length === 0 &&
    e.readings.summary.markers === 0 &&
    e.reports.items.length === 0 &&
    e.reports.total === 0,
  { i: e.intake, r: e.readings, rp: e.reports },
);
check(
  'EMPTY: no plan, tasks, notes, check-ins; adherence has nothing expected',
  e.plan.status === 'none' &&
    e.plan.in_effect === null &&
    e.plan.draft === null &&
    e.tasks.length === 0 &&
    e.notes.total === 0 &&
    e.notes.items.length === 0 &&
    e.check_ins.total === 0 &&
    e.check_ins.last_check_in_date === null &&
    e.adherence.overall_pct === null,
  e.plan,
);
check(
  'EMPTY: no domains, no classification, no flags, reassessments or reviews',
  e.domain_map.domains.length === 0 &&
    e.domain_map.classification.available === false &&
    e.red_flags.open_count === 0 &&
    e.reassessments.pending_count === 0 &&
    e.outcome_reviews.total === 0,
  e.domain_map,
);
check(
  'EMPTY: the stage is intake, the roster is the lead',
  e.rro.current_state === 'intake' &&
    e.rro.review_required === false &&
    e.care_team.length === 1 &&
    e.care_team[0].is_lead === true &&
    e.profile.age_years === null,
  e.rro,
);
check(
  'EMPTY: the transition review still answers (not applicable at intake)',
  e.transition_review.outcome === 'not_applicable',
  e.transition_review,
);

section('V-W12-2  case detail: drafts never reach the owner');
r = await http('GET', `/profiles/${RICH}/care-plans`, ownerA.token);
const ownerVersions = (r.body.data as Json[]).flatMap((p) => p.versions);
check(
  'the owner’s care-plans route shows only the approved version, never the draft',
  r.status === 200 &&
    ownerVersions.every((v: Json) => v.status === 'approved') &&
    !ownerVersions.some((v: Json) => v.id === c.plan.draft.id) &&
    !ownerVersions.some((v: Json) => v.version === 2),
  ownerVersions.map((v: Json) => [v.version, v.status]),
);
r = await http('GET', `/profiles/${RICH}/care-plans/${richPlanId}/versions/2`, ownerA.token);
check('the owner cannot fetch the draft version directly (404)', r.status === 404, r.body);
r = await http('GET', `/profiles/${RICH}/clinician-notes`, ownerA.token);
check('the owner cannot read the clinician notes (403)', r.status === 403, r.body);
r = await http('GET', `/profiles/${RICH}/red-flags`, ownerA.token);
check('the owner cannot read the red flags (403)', r.status === 403, r.body);
check(
  'the case body held the draft and the notes: they exist, so the 403s above are the route’s doing',
  c.plan.draft !== null && c.notes.total === 2,
);

section('V-W12-2  case detail: PHI audit rows');
await Bun.sleep(700);
const caseRows =
  await sql`SELECT * FROM phi_access_log WHERE profile_id=${RICH}::uuid AND action='case.access' ORDER BY occurred_at`;
check(
  'the middleware row exists for every request, refusals included (200, 401, 403, 404 all present)',
  [200, 401, 403, 404].every((s) => caseRows.some((x) => x.status_code === s)) &&
    caseRows.every(
      (x) =>
        x.success === x.status_code < 400 &&
        x.purpose === 'care_delivery' &&
        x.method === 'GET' &&
        x.path === `/profiles/${RICH}/case`,
    ),
  caseRows.map((x) => x.status_code),
);
const secRows =
  await sql`SELECT * FROM phi_access_log WHERE profile_id=${RICH}::uuid AND action='case.read.sections' AND actor_id=${p1.credentialId} ORDER BY occurred_at`;
check(
  'each successful read added a row naming the sections returned (all 16, with their status)',
  secRows.length >= 4 &&
    secRows.every(
      (x) =>
        x.status_code === 200 &&
        x.success &&
        x.resource_type === 'case' &&
        x.resource_id === RICH &&
        JSON.stringify([...x.detail.sections_returned].sort()) ===
          JSON.stringify([...SECTIONS].sort()) &&
        SECTIONS.every((s) => x.detail.sections_status[s] === 'ok'),
    ),
  secRows.map((x) => x.detail),
);
check(
  'the detail row names sections, never patient data',
  !JSON.stringify(secRows[0].detail).includes('Rich') &&
    !JSON.stringify(secRows[0].detail).includes('type 2'),
  secRows[0].detail,
);
const noRowForRefused =
  await sql`SELECT 1 FROM phi_access_log WHERE profile_id=${RICH}::uuid AND action='case.read.sections' AND actor_id IN (${ownerA.credentialId}, ${p4.credentialId}, ${admin.credentialId})`;
check(
  'a refused read leaves no sections row (only the middleware row)',
  noRowForRefused.length === 0,
);
const providerAi =
  await sql`SELECT 1 FROM phi_access_log WHERE profile_id=${RICH}::uuid AND actor_id=${p1.credentialId} AND action='case.access'`;
check(
  'the case reads of p1 are all in the log (>= the 4 successful ones)',
  providerAi.length >= 4,
  providerAi.length,
);
const aiRows =
  await aiDb`SELECT 1 FROM phi_access_log WHERE profile_id=${RICH}::uuid AND actor_id=${p1.credentialId}`;
check(
  'ai-content applied its own PHI audit to the clinician’s forwarded reads (benchmarks, reports, sections)',
  aiRows.length >= 3,
  aiRows.length,
);

section('V-W12-2  case detail: ai-content unreachable degrades only what needs it');
r = await http('GET', CASE(RICH), p1.token, undefined, DEAD);
check('the case on the instance whose ai-content is down -> still 200', r.status === 200, r.body);
const dd = r.body.data as Json;
const needAi = ['intake', 'readings', 'reports', 'domain_map', 'transition_review'];
check(
  'sections_status: intake, readings, reports, domain_map, transition_review unavailable',
  needAi.every((s) => dd.sections_status[s] === 'unavailable'),
  dd.sections_status,
);
check(
  'every other section stays ok',
  SECTIONS.filter((s) => !needAi.includes(s)).every((s) => dd.sections_status[s] === 'ok'),
  dd.sections_status,
);
check(
  'unavailable sections are null with a reason code each (no stack, no URL)',
  ['intake', 'readings', 'reports', 'transition_review'].every(
    (s) =>
      dd[s] === null &&
      typeof dd.unavailable_reasons[s] === 'string' &&
      /^[A-Z0-9_]+$/.test(dd.unavailable_reasons[s]),
  ) && needAi.every((s) => dd.unavailable_reasons[s]),
  dd.unavailable_reasons,
);
check(
  'domain_map keeps its local half: the confirmed domains and baseline, the classification marked unavailable',
  dd.domain_map.domains.length > 0 &&
    dd.domain_map.domains.every((d: Json) => d.latest_classification === null) &&
    dd.domain_map.classification.available === false &&
    dd.domain_map.domains.some((d: Json) => d.confirmed?.score === 3),
  dd.domain_map,
);
const same2 = (k: string) => JSON.stringify(dd[k]) === JSON.stringify(c[k]);
check(
  'the local sections are identical to the healthy answer (plan, tasks, notes, check-ins, adherence, flags, reassessments, reviews, team, rro, consent, profile)',
  [
    'plan',
    'tasks',
    'notes',
    'check_ins',
    'adherence',
    'red_flags',
    'reassessments',
    'outcome_reviews',
    'care_team',
    'rro',
    'consent',
    'profile',
  ].every(same2),
  [
    'plan',
    'tasks',
    'notes',
    'check_ins',
    'adherence',
    'red_flags',
    'reassessments',
    'outcome_reviews',
    'care_team',
    'rro',
    'consent',
    'profile',
  ].filter((k) => !same2(k)),
);
await Bun.sleep(700);
const degradedRow =
  await sql`SELECT detail FROM phi_access_log WHERE profile_id=${RICH}::uuid AND action='case.read.sections' AND detail->'sections_status'->>'intake'='unavailable' ORDER BY occurred_at DESC LIMIT 1`;
check(
  'the audit row lists only the sections actually returned (11 of 16)',
  degradedRow.length === 1 &&
    degradedRow[0].detail.sections_returned.length === 11 &&
    !degradedRow[0].detail.sections_returned.includes('intake'),
  degradedRow[0]?.detail,
);
r = await http('GET', Q, p1.token, undefined, DEAD);
check(
  'the queue on that instance: 200, classification dates unavailable (null), everything else intact',
  r.status === 200 &&
    r.body.meta.classification_dates === 'unavailable' &&
    r.body.data.length === q1.length + 0 &&
    r.body.data.every((x: Json) => x.last_classification_at === null) &&
    r.body.data.find((x: Json) => x.profile_id === RICH).red_flags.open_count === 1,
  r.body.meta,
);
r = await http('GET', Q, p1.token);
check(
  'and the healthy instance reports classification_dates ok',
  r.body.meta.classification_dates === 'ok' &&
    r.body.data.find((x: Json) => x.profile_id === RICH).last_classification_at !== null,
);
r = await http('GET', CASE(RICH), ownerA.token, undefined, DEAD);
check(
  'the owner is still 403 on the degraded instance, and a stranger 404',
  r.status === 403 && (await http('GET', CASE(RICH), p4.token, undefined, DEAD)).status === 404,
);

section('V-W12-2  case detail: 429');
let hit = 0;
for (let i = 1; i <= 70 && !hit; i++)
  if ((await http('GET', CASE('not-a-uuid'), p4.token)).status === 429) hit = i;
check('the case route is rate limited (429 within 70 calls, malformed ids counted too)', hit > 0, {
  hit,
});
await clearRateLimit('case-detail', p4.credentialId);

section('Side effects: the reads wrote only audit rows');
const [{ n: flagsAfter }] =
  await sql`SELECT count(*)::int AS n FROM profile_red_flags WHERE profile_id=${RICH}::uuid`;
const [{ n: trAfter }] =
  await sql`SELECT count(*)::int AS n FROM rro_transition WHERE profile_id=${RICH}::uuid`;
const [{ n: notesAfter }] =
  await sql`SELECT count(*)::int AS n FROM clinician_note WHERE profile_id=${RICH}::uuid`;
check(
  'no flag, transition or note was created by any read',
  flagsAfter === 2 && trAfter === trs.length && notesAfter === 2,
  { flagsAfter, trAfter, notesAfter },
);

await stopDead();
await finish(stopDead);
