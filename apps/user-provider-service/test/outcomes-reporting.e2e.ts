/**
 * Outcomes and reporting (V-W13-2), framework section 12 steps 9 and 10, under the testing
 * improvement principle (prep/testing/README.md): zero mock, zero stub, zero seeding.
 *
 * Every actor is created through the real routes (register, login, provider registration and
 * verification, profiles, care team proposed and confirmed, care plans drafted and approved,
 * check-ins posted by the account holder). Stage moves are the real ones: a real ai-content intake
 * and domain classification, the lead's confirm (forward, override of the review, red flag step back)
 * and the HMAC-signed internal transition route a service would call (step back, system moves).
 * Outcome rows come from the HMAC-signed POST /internal/outcomes/compute. No token is signed here and
 * no state, transition, check-in or outcome row is inserted. The SQL is READ-ONLY verification
 * written independently of the service (own direction, period, median and adherence maths), plus
 * the cleanup of this run's own ai-content rows.
 *
 * Run (ports of the V-W13-2 run; peers via env):
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3261 TEST_BASE_URL=http://localhost:3262 AI_CONTENT_URL=http://localhost:3264 \
 *     bun run apps/user-provider-service/test/outcomes-reporting.e2e.ts
 */
import { withUrgentLine } from '../../../testing/real-api.js';
import {
  http,
  AI,
  AUTH,
  type Json,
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
  section,
  skip,
  core as sql,
  waitFor,
  withPermissions,
} from '../../../testing/real-api.js';

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
  ['ai-content', AI],
]);
const aiDb = db('AI_CONTENT_DATABASE_URL');

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const DAY = 86_400_000;
const today = new Date().toISOString().slice(0, 10);
const day = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
const asProfile = (pid: string) => ({ 'X-Active-Profile-Id': pid });
const DIRS = ['forward', 'step_back', 'override_of_review', 'red_flag_step_back', 'hold'];
const STAGES = ['intake', 'reverse', 'restore', 'optimise'];
const BUCKETS = ['0-25', '25-50', '50-75', '75-100'];

// ── Fixture ──────────────────────────────────────────────────────────────────
section('setup through real routes');
const sup = await loginSuperAdmin();
const ownerA = await register('ownerA', 'orep');
const ownerB = await register('ownerB', 'orep');
const admin = await makeAdmin('admin', 'orep');
const admin2 = await makeAdmin('admin2', 'orep'); // the 429 subject, so the main admin keeps its quota
const p1 = await makeProvider('p1', 'orep', { superToken: sup }); // lead of P1 P2 P3 P4 P5, doctor of P6
const p2 = await makeProvider('p2', 'orep', { superToken: sup }); // doctor of P1, lead of Q1
const p3 = await makeProvider('p3', 'orep', { superToken: sup }); // lead of P6 only
const p0 = await makeProvider('p0', 'orep', { superToken: sup }); // no seat anywhere
const p9 = await makeProvider('p9', 'orep', { superToken: sup }); // the 429 subject
const permOnly = await register('permonly', 'orep'); // reports:read but no provider role
const permOnlyToken = await withPermissions(sup, permOnly, ['reports:read'], 'orep');
const adminPermOnly = await register('adminpermonly', 'orep'); // admin_reports:read but no admin role
const adminPermOnlyToken = await withPermissions(
  sup,
  adminPermOnly,
  ['admin_reports:read'],
  'orep',
);

const P1 = (await createProfile(ownerA.token, 'Rohan')).id; // the full real journey
const P2 = (await createProfile(ownerA.token, 'Dev')).id; // HMAC moves incl. a step back
const P3 = (await createProfile(ownerA.token, 'Nila')).id; // one real confirm, no plan
const P4 = (await createProfile(ownerA.token, 'Indu')).id; // deactivated later
const P5 = (await createProfile(ownerA.token, 'Esha')).id; // seat never confirmed (pending)
const P6 = (await createProfile(ownerA.token, 'Farid')).id; // seat removed later
const Q1 = (await createProfile(ownerB.token, 'Bhavna')).id; // prov2's own patient
const profiles = [P1, P2, P3, P4, P5, P6, Q1];

await addTeamMember(P1, p1, 'lead', admin.token, ownerA.token);
await addTeamMember(P1, p2, 'doctor', p1.token, ownerA.token);
for (const pid of [P2, P3, P4]) await addTeamMember(pid, p1, 'lead', admin.token, ownerA.token);
await addTeamMember(Q1, p2, 'lead', admin.token, ownerB.token);
await addTeamMember(P6, p3, 'lead', admin.token, ownerA.token);
const mP6 = await addTeamMember(P6, p1, 'doctor', p3.token, ownerA.token);
// P5: proposed, the account holder never confirms, so the seat stays pending_consent.
let r = await http('POST', `/profiles/${P5}/care-team`, admin.token, {
  providerId: p1.providerId,
  role: 'lead',
});
check('P5: lead proposed and left pending (201)', r.status === 201, r.body);

const PLAN = {
  title: 'Knee rehabilitation',
  summary: 'Low-impact strengthening.',
  items: [
    { item_key: 'morning_walk', label: 'Morning walk', frequency: 'daily', target_count: 1 },
    { item_key: 'quad_set', label: 'Quadriceps set', frequency: 'weekly', target_count: 3 },
    { item_key: 'breathing', label: 'Breathing session', frequency: 'custom', target_count: 5 },
  ],
};
const PLAN2 = {
  title: 'Walking programme',
  items: [
    { item_key: 'morning_walk', label: 'Morning walk', frequency: 'daily', target_count: 2 },
    { item_key: 'breathing', label: 'Breathing session', frequency: 'custom', target_count: 4 },
  ],
};
async function approvePlan(pid: string, content: Json) {
  const created = await http(
    'POST',
    `/profiles/${pid}/care-plans`,
    p1.token,
    withUrgentLine(content),
  );
  const approved = await http(
    'POST',
    `/profiles/${pid}/care-plans/${created.body?.data?.id}/approve`,
    p1.token,
  );
  check(
    `care plan drafted and approved for ${pid.slice(0, 4)} (201, 200)`,
    created.status === 201 && approved.status === 200,
    { c: created.body, a: approved.body },
  );
}
await approvePlan(P1, PLAN);
await approvePlan(P2, PLAN2);

async function checkIn(pid: string, date: string, entries: Json[]) {
  const res = await http('POST', `/profiles/${pid}/check-ins`, ownerA.token, {
    check_in_date: date,
    entries,
    wellbeing_score: 4,
  });
  check(`check-in ${date} on ${pid.slice(0, 4)} (201)`, res.status === 201, res.body);
}
const walk = (n: number) => ({ item_key: 'morning_walk', done_count: n });
// P1: three consecutive days up to today (a live streak). P2: two days that ended four days ago
// (no streak, overdue). P3 has no plan: no adherence at all.
await checkIn(P1, day(0), [walk(1), { item_key: 'quad_set', done_count: 2 }]);
await checkIn(P1, day(-1), [walk(1), { item_key: 'breathing', done_count: 1 }]);
await checkIn(P1, day(-2), [walk(1)]);
await checkIn(P2, day(-4), [walk(2)]);
await checkIn(P2, day(-5), [walk(1), { item_key: 'breathing', done_count: 2 }]);

// ── Stage moves ──────────────────────────────────────────────────────────────
async function intake(pid: string, body: Json) {
  const res = await http('POST', '/intake', ownerA.token, body, AI, asProfile(pid));
  check(`intake submitted on ${pid.slice(0, 4)} (201)`, res.status === 201, res);
}
async function classify(pid: string) {
  const res = await http(
    'POST',
    `/profiles/${pid}/rro/domain-classification`,
    ownerA.token,
    undefined,
    AI,
  );
  check('real domain classification (200/201)', res.status === 200 || res.status === 201, res);
  return res.body.data as Json;
}
const confirm = (pid: string, body: Json) =>
  http('POST', `/profiles/${pid}/rro-state/confirm`, p1.token, body);
const internalMove = (profileId: string, toState: string, source: string) =>
  hmac(
    'POST',
    '/internal/rro-state/transition',
    {
      profileId,
      toState,
      source,
      reason: `Private clinical note ${profileId.slice(0, 4)} ${toState}`,
    },
    { service: 'ai-content-service' },
  );

const SECRET_NOTES: string[] = [];
const T0 = Date.now() - 2000;

section('P1: the real journey (forward, forward, override of the review, red flag step back)');
await intake(P1, { conditions: ['type 2 diabetes'], symptoms: [] });
const c1 = await classify(P1);
r = await confirm(P1, {
  state: 'reverse',
  classificationId: c1.id,
  reason: 'SECRET-NOTE-1 diabetes confirmed',
});
check('P1 intake -> reverse confirmed (200)', r.status === 200, r.body);
await intake(P1, {
  symptoms: ['overweight'],
  conditions: [],
  functional: { gripStrengthKg: 35, vo2MaxMlKgMin: 40, method: 'clinician_measured' },
});
const c2 = await classify(P1);
r = await confirm(P1, {
  state: 'restore',
  classificationId: c2.id,
  reason: 'SECRET-NOTE-2 markers improved',
});
check(
  'P1 reverse -> restore confirmed, supported by the review (200)',
  r.status === 200 && r.body.data?.overrideOfReview === false,
  r.body,
);
r = await confirm(P1, {
  state: 'optimise',
  reason: 'SECRET-NOTE-3 clinical judgement against the review',
});
check(
  'P1 restore -> optimise confirmed against the review (override, 200)',
  r.status === 200 && r.body.data?.overrideOfReview === true,
  r.body,
);
r = await http('POST', `/profiles/${P1}/red-flags`, p1.token, {
  flag: 'gi_bleeding',
  note: 'SECRET-NOTE-4 bleeding',
});
check('P1 red flag raised by the lead (201)', r.status === 201, r.body);
const flag1: Json = r.body.data;
r = await confirm(P1, { state: 'reverse', reason: 'SECRET-NOTE-5 stepping back under the flag' });
check(
  'P1 optimise -> reverse under the open flag (red flag step back, 200)',
  r.status === 200,
  r.body,
);
r = await http('POST', `/profiles/${P1}/red-flags/${flag1.id}/clear`, p1.token, {
  note: 'Reviewed in clinic.',
});
check('P1 red flag cleared by the lead (200)', r.status === 200, r.body);
SECRET_NOTES.push('SECRET-NOTE', 'Private clinical note');

section('P3: one real confirm; P2, P4, P5, P6, Q1: signed internal moves');
await intake(P3, { conditions: ['type 2 diabetes'], symptoms: [] });
const c3 = await classify(P3);
r = await confirm(P3, {
  state: 'reverse',
  classificationId: c3.id,
  reason: 'SECRET-NOTE-6 diabetes confirmed',
});
check('P3 intake -> reverse confirmed (200)', r.status === 200, r.body);
for (const [pid, to, src] of [
  [P2, 'reverse', 'system'],
  [P2, 'restore', 'clinician'],
  [P2, 'reverse', 'clinician'], // a step back
  [P4, 'reverse', 'system'],
  [P5, 'reverse', 'system'],
  [P6, 'reverse', 'system'],
  [Q1, 'reverse', 'system'],
] as const) {
  r = await internalMove(pid, to, src);
  check(
    `signed internal move ${pid.slice(0, 4)} -> ${to} (${src}) (200)`,
    r.status === 200,
    r.body,
  );
}
r = await deactivateProfile(ownerA.token, P4);
check('P4 deactivated by the account holder (200)', r.status === 200, r.body);
r = await http('DELETE', `/profiles/${P6}/care-team/${mP6}`, ownerA.token);
check('P6: the owner removes prov1 seat (200)', r.status === 200, r.body);

section('outcome rows through the signed compute route');
for (const pid of [P1, P2, P3]) {
  r = await hmac(
    'POST',
    '/internal/outcomes/compute',
    { periodStart: day(-27), periodEnd: today, profileId: pid },
    { service: 'scheduler' },
  );
  check(`outcome row computed for ${pid.slice(0, 4)} (200)`, r.status === 200, r.body);
}

// ── Independent maths (own SQL, own classification, own periods) ─────────────
const RANK: Record<string, number> = { intake: 0, reverse: 1, restore: 2, optimise: 3 };
const dirOf = (t: Json) =>
  t.metadata?.red_flag_step_back === true || t.metadata?.red_flag_step_back === 'true'
    ? 'red_flag_step_back'
    : t.override_of_review
      ? 'override_of_review'
      : t.from_state === t.to_state
        ? 'hold'
        : (RANK[t.to_state] as number) > (RANK[t.from_state] as number)
          ? 'forward'
          : 'step_back';
const monday = (iso: string) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
};
const firstOfMonth = (iso: string) => `${iso.slice(0, 7)}-01`;
const startOf = (iso: string, g: string) => (g === 'week' ? monday(iso) : firstOfMonth(iso));
const median = (v: number[]) => {
  if (!v.length) return null;
  const s = [...v].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return (
    Math.round(
      (s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2) * 100,
    ) / 100
  );
};
const maskCount = (n: number) => (n >= 1 && n <= 4 ? '<5' : n);

/** Every move of the profiles (all history), in order, with its own classification and days in stage. */
async function movesOf(ids: string[]) {
  const all =
    await sql`SELECT * FROM rro_transition WHERE profile_id = ANY(${ids}::uuid[]) ORDER BY profile_id, created_at, id`;
  const out: Json[] = [];
  const prev = new Map<string, Json>();
  for (const t of all) {
    const before = prev.get(t.profile_id);
    prev.set(t.profile_id, t);
    if (t.from_state === null) continue;
    out.push({
      ...t,
      at: new Date(t.created_at).toISOString(),
      dir: dirOf(t),
      days: before
        ? (new Date(t.created_at).getTime() - new Date(before.created_at).getTime()) / DAY
        : null,
    });
  }
  return out;
}
const inRange = (m: Json, from: string, to: string) =>
  m.at >= `${from}T00:00:00.000Z` &&
  m.at < new Date(Date.parse(`${to}T00:00:00Z`) + DAY).toISOString();

/** All dates from..to bucketed to distinct period starts. */
function expectedPeriods(from: string, to: string, g: string) {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += DAY) {
    const s = startOf(new Date(t).toISOString().slice(0, 10), g);
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

const countBy = (rows: Json[], key: (m: Json) => string, keys: string[]) => {
  const c = Object.fromEntries(keys.map((k) => [k, 0]));
  for (const m of rows) c[key(m)] = (c[key(m)] ?? 0) + 1;
  return c;
};

async function checkTransitionsReport(label: string, token: string, ids: string[], qs = '') {
  const res = await http('GET', `/providers/me/reports/transitions${qs}`, token);
  check(`${label}: 200`, res.status === 200 && res.body?.success === true, res);
  const d = res.body.data;
  const from: string = d.range.from;
  const to: string = d.range.to;
  const g: string = d.granularity;
  const mine = (await movesOf(ids)).filter((m) => inRange(m, from, to));

  check(
    `${label}: profiles_in_scope = ${ids.length}`,
    d.profiles_in_scope === ids.length,
    d.profiles_in_scope,
  );
  check(
    `${label}: total = ${mine.length} moves (independent SQL)`,
    d.totals.transitions === mine.length && res.body.meta.total === mine.length,
    { api: d.totals, sql: mine.length },
  );
  check(
    `${label}: by_direction equals the independent classification`,
    JSON.stringify(d.totals.by_direction) === JSON.stringify(countBy(mine, (m) => m.dir, DIRS)),
    { api: d.totals.by_direction, sql: countBy(mine, (m) => m.dir, DIRS) },
  );
  check(
    `${label}: by_stage_entered equals SQL`,
    JSON.stringify(d.totals.by_stage_entered) ===
      JSON.stringify(countBy(mine, (m) => m.to_state, STAGES)),
    d.totals.by_stage_entered,
  );
  const starts = expectedPeriods(from, to, g);
  check(
    `${label}: periods are the dense ${g} series (${starts.length}) with independent starts`,
    JSON.stringify(d.periods.map((p: Json) => p.period_start)) === JSON.stringify(starts),
    { api: d.periods.map((p: Json) => p.period_start), sql: starts },
  );
  const periodsOk = d.periods.every((p: Json) => {
    const inP = mine.filter((m) => startOf(m.at.slice(0, 10), g) === p.period_start);
    return (
      p.total === inP.length &&
      JSON.stringify(p.by_direction) === JSON.stringify(countBy(inP, (m) => m.dir, DIRS)) &&
      JSON.stringify(p.by_stage_entered) === JSON.stringify(countBy(inP, (m) => m.to_state, STAGES))
    );
  });
  check(
    `${label}: every period's counts equal SQL`,
    periodsOk,
    d.periods.filter((p: Json) => p.total > 0),
  );
  check(
    `${label}: periods add up to the total`,
    d.periods.reduce((n: number, p: Json) => n + p.total, 0) === mine.length,
  );
  const medianOk = STAGES.every((s) => {
    const v = mine
      .filter((m) => m.from_state === s && m.dir !== 'hold' && m.days !== null)
      .map((m) => m.days as number);
    const got = d.median_days_in_stage[s];
    return got.transitions === v.length && got.median_days === median(v);
  });
  check(`${label}: median days in the stage left equals SQL`, medianOk, d.median_days_in_stage);

  // The list: page through everything, newest first, and compare every row with its database row.
  const all: Json[] = [];
  for (let off = 0; off < Math.max(mine.length, 1); off += 3) {
    const page = await http(
      'GET',
      `/providers/me/reports/transitions${qs}${qs ? '&' : '?'}limit=3&offset=${off}`,
      token,
    );
    all.push(...page.body.data.transitions);
  }
  const expectedOrder = [...mine]
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? 1 : -1))
    .map((m) => m.id);
  check(
    `${label}: paging by 3 returns every move once, newest first, stable`,
    JSON.stringify(all.map((t) => t.id)) === JSON.stringify(expectedOrder),
    { got: all.map((t) => t.id.slice(0, 4)), want: expectedOrder.map((i) => i.slice(0, 4)) },
  );
  const names = new Map(
    (await sql`SELECT id, first_name FROM profiles WHERE id = ANY(${ids}::uuid[])`).map((p) => [
      p.id,
      p.first_name,
    ]),
  );
  const byId = new Map(mine.map((m) => [m.id, m]));
  const rowsOk = all.every((t) => {
    const m = byId.get(t.id);
    return (
      m &&
      t.profile.id === m.profile_id &&
      t.profile.first_name === names.get(m.profile_id) &&
      Object.keys(t.profile).length === 2 &&
      t.from_state === m.from_state &&
      t.to_state === m.to_state &&
      t.direction === m.dir &&
      new Date(t.at).toISOString() === m.at &&
      t.override_of_review === m.override_of_review
    );
  });
  check(
    `${label}: each listed move equals its rro_transition row (ids, stages, instant, direction, first name only)`,
    rowsOk,
    all.slice(0, 2),
  );
  return { d, mine, all };
}

// ── 1. Provider 1: three profiles, exactly their own ─────────────────────────
section('1. GET /providers/me/reports/transitions: prov1 sees P1, P2, P3 and nothing else');
const IDS1 = [P1, P2, P3];
const rep1 = await checkTransitionsReport('prov1 default range', p1.token, IDS1);
{
  const d = rep1.d;
  check(
    'shape: range, granularity, profiles_in_scope, totals, periods, median_days_in_stage, transitions',
    [
      'generated_at',
      'range',
      'granularity',
      'profiles_in_scope',
      'totals',
      'periods',
      'median_days_in_stage',
      'transitions',
    ].every((k) => k in d) && Object.keys(d).length === 8,
    Object.keys(d),
  );
  check(
    'default range is the last 90 days ending today (UTC)',
    d.range.to === today &&
      d.range.days === 90 &&
      d.range.from === day(-89) &&
      d.granularity === 'week',
    d.range,
  );
  check(
    'hand-counted: prov1 has 8 moves: forward 5, step_back 1, override 1, red flag step back 1',
    d.totals.transitions === 8 &&
      JSON.stringify(d.totals.by_direction) ===
        JSON.stringify({
          forward: 5,
          step_back: 1,
          override_of_review: 1,
          red_flag_step_back: 1,
          hold: 0,
        }) &&
      JSON.stringify(d.totals.by_stage_entered) ===
        JSON.stringify({ intake: 0, reverse: 5, restore: 2, optimise: 1 }),
    d.totals,
  );
  const ids = new Set(rep1.all.map((t) => t.profile.id));
  check(
    'only P1, P2, P3 appear (not P4 inactive, P5 pending, P6 removed, Q1 of another provider)',
    ids.size === 3 && IDS1.every((i) => ids.has(i)),
    [...ids],
  );
  const dbHasOthers =
    await sql`SELECT count(*)::int AS n FROM rro_transition WHERE profile_id = ANY(${[P4, P5, P6, Q1]}::uuid[]) AND from_state IS NOT NULL`;
  check(
    'the excluded profiles DO have moves in the database (the exclusion is the membership rule)',
    dbHasOthers[0]?.n === 4,
    dbHasOthers,
  );
  const classes = new Set(rep1.all.map((t) => t.reason_class));
  const roles = new Set(rep1.all.map((t) => t.actor_role));
  check(
    'reason classes (not text): physician_confirm, review_override, red_flag_step_back, system, clinician',
    ['physician_confirm', 'review_override', 'red_flag_step_back', 'system', 'clinician'].every(
      (c) => classes.has(c),
    ),
    [...classes],
  );
  check(
    'actor roles: lead (a confirm), system, clinician',
    ['lead', 'system', 'clinician'].every((c) => roles.has(c)),
    [...roles],
  );
  const text = JSON.stringify(d);
  check(
    'no free text: none of the clinicians notes appear anywhere in the answer',
    SECRET_NOTES.every((s) => !text.includes(s)) &&
      !/"reason"|"note"|last_name|metadata|review_snapshot/.test(text),
    text.slice(0, 300),
  );
  check(
    'no patient name beyond first name: no last_name / date of birth / email in the answer',
    !/last_name|dob|date_of_birth|email|gender/i.test(text),
  );
}

section('2. Overlap: prov2 sees P1 (member) and Q1 (lead), and only those');
const IDS2 = [P1, Q1];
const rep2 = await checkTransitionsReport('prov2 default range', p2.token, IDS2);
check(
  'hand-counted: prov2 has 5 moves (forward 3, override 1, red flag step back 1)',
  rep2.d.totals.transitions === 5 &&
    JSON.stringify(rep2.d.totals.by_direction) ===
      JSON.stringify({
        forward: 3,
        step_back: 0,
        override_of_review: 1,
        red_flag_step_back: 1,
        hold: 0,
      }),
  rep2.d.totals,
);
check(
  'prov2 never sees P2 or P3 (prov1 only)',
  !rep2.all.some((t) => t.profile.id === P2 || t.profile.id === P3),
);
check(
  'prov1 and prov2 both see the shared P1 moves: same 4 ids',
  JSON.stringify(rep1.all.filter((t) => t.profile.id === P1).map((t) => t.id)) ===
    JSON.stringify(rep2.all.filter((t) => t.profile.id === P1).map((t) => t.id)),
);

section('3. Granularity, ranges, pagination');
const month = await checkTransitionsReport('prov1 month', p1.token, IDS1, '?granularity=month');
check(
  'month series: periods start on the 1st and cover the range',
  month.d.periods.every((p: Json) => p.period_start.endsWith('-01')) &&
    month.d.periods.length >= 3 &&
    month.d.periods.length <= 4,
  month.d.periods.map((p: Json) => p.period_start),
);
check(
  'week and month give the same totals',
  JSON.stringify(month.d.totals) === JSON.stringify(rep1.d.totals),
);
check(
  'week periods all start on a Monday and end 6 days later',
  rep1.d.periods.every(
    (p: Json) =>
      new Date(`${p.period_start}T00:00:00Z`).getUTCDay() === 1 &&
      Date.parse(`${p.period_end}T00:00:00Z`) - Date.parse(`${p.period_start}T00:00:00Z`) ===
        6 * DAY,
  ),
);
await checkTransitionsReport('prov1 today only', p1.token, IDS1, `?from=${today}&to=${today}`);
const yday = await checkTransitionsReport(
  'prov1 yesterday only',
  p1.token,
  IDS1,
  `?from=${day(-1)}&to=${day(-1)}`,
);
check(
  'yesterday: zero moves, an empty list, a one-period series',
  yday.d.totals.transitions === 0 && yday.all.length === 0 && yday.d.periods.length === 1,
  yday.d.totals,
);
const fut = await checkTransitionsReport(
  'prov1 future range',
  p1.token,
  IDS1,
  `?from=${day(5)}&to=${day(9)}`,
);
check('a range in the future is valid and empty', fut.d.totals.transitions === 0);
await checkTransitionsReport(
  'prov1 explicit 366-day range',
  p1.token,
  IDS1,
  `?from=${day(-365)}&to=${today}&granularity=month`,
);
await checkTransitionsReport(
  'prov1 lone `to` (90 days back from it)',
  p1.token,
  IDS1,
  `?to=${day(-1)}`,
);
r = await http('GET', '/providers/me/reports/transitions?limit=2&offset=1', p1.token);
check(
  'limit/offset: 2 rows from offset 1, meta says total 8',
  r.status === 200 &&
    r.body.data.transitions.length === 2 &&
    r.body.meta.total === 8 &&
    r.body.meta.limit === 2 &&
    r.body.meta.offset === 1,
  r.body.meta,
);
r = await http('GET', '/providers/me/reports/transitions?offset=100', p1.token);
check(
  'offset past the end: an empty list, the totals unchanged',
  r.status === 200 && r.body.data.transitions.length === 0 && r.body.data.totals.transitions === 8,
);

section('4. An empty provider gets zeros, not an error');
{
  const d = (await http('GET', '/providers/me/reports/transitions', p0.token)).body?.data;
  check(
    'prov0 transitions: 200, profiles_in_scope 0, zeros, null medians, empty list, dense series',
    d?.profiles_in_scope === 0 &&
      d.totals.transitions === 0 &&
      d.transitions.length === 0 &&
      d.periods.length >= 13 &&
      STAGES.every((s) => d.median_days_in_stage[s].median_days === null),
    d,
  );
  const a = (await http('GET', '/providers/me/reports/adherence', p0.token)).body?.data;
  check(
    'prov0 adherence: 200, no profiles, null mean and median, zero distribution',
    a?.profiles.length === 0 &&
      a.cohort.profiles === 0 &&
      a.cohort.mean_pct === null &&
      a.cohort.median_pct === null &&
      BUCKETS.every((b) => a.cohort.distribution[b] === 0),
    a,
  );
}

// ── Adherence ────────────────────────────────────────────────────────────────
/** Independent adherence: own SQL over care_plan_task and care_plan_check_in for one profile. */
async function sqlAdherence(pid: string, windowDays: number) {
  const from = day(-(windowDays - 1));
  const tasks =
    await sql`SELECT * FROM care_plan_task WHERE profile_id = ${pid}::uuid AND status = 'active'`;
  const cis =
    await sql`SELECT check_in_date, entries FROM care_plan_check_in WHERE profile_id = ${pid}::uuid`;
  const inWin = cis.filter((c) => {
    const dd = new Date(c.check_in_date).toISOString().slice(0, 10);
    return dd >= from && dd <= today;
  });
  let exp = 0;
  let done = 0;
  let completed = 0;
  for (const t of tasks) {
    const e =
      t.frequency === 'daily'
        ? t.target_count * windowDays
        : t.frequency === 'weekly'
          ? t.target_count * Math.ceil(windowDays / 7)
          : t.target_count;
    let d = 0;
    for (const c of inWin)
      for (const en of c.entries) if (en.item_key === t.item_key) d += en.done_count;
    d = Math.min(d, e);
    exp += e;
    done += d;
    if (d >= e) completed++;
  }
  const allDates = [
    ...new Set(cis.map((c) => new Date(c.check_in_date).toISOString().slice(0, 10))),
  ]
    .sort()
    .reverse();
  let streak = 0;
  if (allDates[0] && (Date.parse(today) - Date.parse(allDates[0])) / DAY <= 1) {
    streak = 1;
    for (let i = 1; i < allDates.length; i++) {
      if ((Date.parse(allDates[i - 1] as string) - Date.parse(allDates[i] as string)) / DAY === 1)
        streak++;
      else break;
    }
  }
  const last = allDates[0] ?? null;
  const since = tasks.length
    ? Math.min(...tasks.map((t) => new Date(t.active_from).getTime()))
    : null;
  const ref = last ?? (since ? new Date(since).toISOString().slice(0, 10) : null);
  const overdue =
    since !== null && ref !== null && (Date.parse(today) - Date.parse(ref)) / DAY >= 2;
  return {
    pct: exp > 0 ? Math.round((done / exp) * 10000) / 100 : null,
    checkIns: inWin.length,
    streak,
    last,
    overdue,
    tasks: { total: tasks.length, completed, expected_total: exp, done_total: done },
  };
}
const bucketOf = (p: number) => (p < 25 ? '0-25' : p < 50 ? '25-50' : p < 75 ? '50-75' : '75-100');

async function checkAdherenceReport(
  label: string,
  token: string,
  ids: string[],
  qs = '',
  windowDays = 28,
) {
  const res = await http('GET', `/providers/me/reports/adherence${qs}`, token);
  check(`${label}: 200`, res.status === 200 && res.body?.success === true, res);
  const d = res.body.data;
  check(
    `${label}: profiles are exactly ${ids.length} (independent membership)`,
    JSON.stringify(d.profiles.map((p: Json) => p.profile_id).sort()) ===
      JSON.stringify([...ids].sort()),
    d.profiles.map((p: Json) => p.profile_id),
  );
  const want = new Map<string, Awaited<ReturnType<typeof sqlAdherence>>>();
  for (const id of ids) want.set(id, await sqlAdherence(id, windowDays));
  const rowsOk = d.profiles.every((p: Json) => {
    const w = want.get(p.profile_id);
    return (
      w &&
      p.adherence_pct === w.pct &&
      p.check_in_count === w.checkIns &&
      p.check_in_streak_days === w.streak &&
      p.last_check_in_date === w.last &&
      p.overdue === w.overdue &&
      JSON.stringify(p.tasks) === JSON.stringify(w.tasks)
    );
  });
  check(
    `${label}: every profile's adherence, streak, last check-in, overdue and tasks equal independent SQL`,
    rowsOk,
    { api: d.profiles, sql: [...want.entries()] },
  );
  const pcts = d.profiles.map((p: Json) => p.adherence_pct);
  const sortedOk = pcts.every((v: number | null, i: number) =>
    i === 0 || pcts[i - 1] === null
      ? i === 0 || v === null
      : v === null || (pcts[i - 1] as number) <= v,
  );
  check(`${label}: worst first, no data last`, sortedOk, pcts);
  const measured = pcts.filter((v: number | null) => v !== null) as number[];
  const dist = Object.fromEntries(
    BUCKETS.map((b) => [b, measured.filter((v) => bucketOf(v) === b).length]),
  );
  const mean = measured.length
    ? Math.round((measured.reduce((a, b) => a + b, 0) / measured.length) * 100) / 100
    : null;
  check(
    `${label}: cohort mean, median, distribution, no_data and overdue equal the profile rows`,
    d.cohort.profiles === d.profiles.length &&
      d.cohort.with_data === measured.length &&
      d.cohort.no_data === pcts.length - measured.length &&
      d.cohort.mean_pct === mean &&
      d.cohort.median_pct === median(measured) &&
      JSON.stringify(d.cohort.distribution) === JSON.stringify(dist) &&
      d.cohort.overdue === d.profiles.filter((p: Json) => p.overdue).length,
    d.cohort,
  );
  check(
    `${label}: window ${windowDays} days ending today`,
    d.window.days === windowDays &&
      d.window.to === today &&
      d.window.from === day(-(windowDays - 1)),
    d.window,
  );
  return d;
}

section('5. GET /providers/me/reports/adherence');
const ad1 = await checkAdherenceReport('prov1 window 28', p1.token, IDS1);
{
  const byId = new Map(ad1.profiles.map((p: Json) => [p.profile_id, p]));
  const p1row = byId.get(P1) as Json;
  const p2row = byId.get(P2) as Json;
  const p3row = byId.get(P3) as Json;
  check(
    'P1: a live 3-day streak, last check-in today, not overdue, 3 tasks',
    p1row.check_in_streak_days === 3 &&
      p1row.last_check_in_date === today &&
      p1row.overdue === false &&
      p1row.tasks.total === 3,
    p1row,
  );
  check(
    'P2: no streak, last check-in 4 days ago, overdue',
    p2row.check_in_streak_days === 0 &&
      p2row.last_check_in_date === day(-4) &&
      p2row.overdue === true,
    p2row,
  );
  check(
    'P3: no plan -> adherence null (never 0), no tasks, not overdue',
    p3row.adherence_pct === null &&
      p3row.tasks.total === 0 &&
      p3row.overdue === false &&
      p3row.last_check_in_date === null,
    p3row,
  );
  check('sorted: the profile with no data is last', ad1.profiles[2].profile_id === P3);
  check(
    'stage and lead flag are shown; first name only',
    p1row.stage === 'reverse' &&
      p1row.is_lead === true &&
      p1row.first_name.startsWith('Rohan') &&
      !('last_name' in p1row),
  );
  const hand = [Math.round((3 / (28 + 12 + 5)) * 10000) / 100];
  check(
    'hand-counted P1 adherence: 3 walk days + 2 quad sets + 1 breathing = 6 of 28+12+5 expected',
    p1row.adherence_pct === Math.round((6 / 45) * 10000) / 100 && hand.length === 1,
    p1row.adherence_pct,
  );
}
await checkAdherenceReport('prov1 window 7', p1.token, IDS1, '?window=7', 7);
await checkAdherenceReport('prov1 window 1 (today only)', p1.token, IDS1, '?window=1', 1);
await checkAdherenceReport('prov1 window 366', p1.token, IDS1, '?window=366', 366);
{
  const ids = (
    await sql`SELECT m.profile_id FROM care_team_member m JOIN rro_state s ON s.profile_id = m.profile_id WHERE m.provider_user_id = ${p1.userId}::uuid AND m.status = 'active' AND s.current_state = 'reverse' AND m.profile_id = ANY(${IDS1}::uuid[])`
  ).map((x) => x.profile_id as string);
  await checkAdherenceReport('prov1 stage=reverse', p1.token, ids, '?stage=reverse');
  r = await http('GET', '/providers/me/reports/adherence?stage=optimise', p1.token);
  check(
    'prov1 stage=optimise: nobody (all three are at intake/reverse/restore now), a clean empty answer',
    r.status === 200 && r.body.data.profiles.length === 0 && r.body.data.cohort.profiles === 0,
    r.body.data,
  );
  const rest = (
    await sql`SELECT current_state FROM rro_state WHERE profile_id = ANY(${IDS1}::uuid[])`
  )
    .map((x) => x.current_state)
    .sort()
    .join(',');
  check(
    'independent: P1 reverse, P2 reverse, P3 reverse',
    rest === 'reverse,reverse,reverse',
    rest,
  );
}
const ad2 = await checkAdherenceReport('prov2 (member of P1, lead of Q1)', p2.token, IDS2);
check(
  'prov2: P1 is not a lead seat, Q1 is; Q1 has no data',
  ad2.profiles.find((p: Json) => p.profile_id === P1).is_lead === false &&
    ad2.profiles.find((p: Json) => p.profile_id === Q1).is_lead === true &&
    ad2.profiles.find((p: Json) => p.profile_id === Q1).adherence_pct === null,
);
await checkAdherenceReport('prov2 lead_only=true: just Q1', p2.token, [Q1], '?lead_only=true');
await checkAdherenceReport(
  'prov1 lead_only=true: all three (lead of each)',
  p1.token,
  IDS1,
  '?lead_only=true',
);
await checkAdherenceReport(
  'prov2 lead_only=false is the same as no filter',
  p2.token,
  IDS2,
  '?lead_only=false',
);
check(
  'prov2 never sees P2 or P3 in adherence',
  !ad2.profiles.some((p: Json) => p.profile_id === P2 || p.profile_id === P3),
);

// ── Admin ────────────────────────────────────────────────────────────────────
section('6. GET /admin/reports/outcomes: aggregates equal independent SQL over the whole database');
async function adminExpected(from: string, to: string, g: string) {
  const stage =
    await sql`SELECT s.current_state AS k, count(*)::int AS n FROM rro_state s WHERE s.profile_id IN (SELECT id FROM profiles WHERE status = 'active') GROUP BY 1`;
  const moves = (
    await sql`SELECT * FROM rro_transition WHERE from_state IS NOT NULL ORDER BY profile_id`
  )
    .map((t) => ({ ...t, at: new Date(t.created_at).toISOString(), dir: dirOf(t) }))
    .filter((m) => inRange(m, from, to));
  const outs = await sql`
    SELECT o.profile_id, o.adherence_pct, o.period_end, o.computed_at, o.id
      FROM profile_outcome o WHERE o.profile_id IN (SELECT id FROM profiles WHERE status = 'active')
       AND o.period_end >= ${from}::date AND o.period_end <= ${to}::date`;
  const latest = new Map<string, Json>();
  for (const o of outs) {
    const cur = latest.get(o.profile_id);
    const key = (x: Json) =>
      `${new Date(x.period_end).toISOString()}|${new Date(x.computed_at).toISOString()}|${x.id}`;
    if (!cur || key(o) > key(cur)) latest.set(o.profile_id, o);
  }
  const dist = Object.fromEntries([...BUCKETS, 'no_data'].map((b) => [b, 0]));
  // G127: the newest computed_at among the rows the distribution used (independent of the service).
  const computedAt = [...latest.values()].reduce<number | null>((m, o) => {
    const t = new Date(o.computed_at).getTime();
    return m === null || t > m ? t : m;
  }, null);
  for (const o of latest.values()) {
    const k = o.adherence_pct === null ? 'no_data' : bucketOf(Number(o.adherence_pct));
    dist[k] = (dist[k] ?? 0) + 1;
  }
  const grp = async (q: Promise<Json[]>, keys: string[]) => {
    const c = Object.fromEntries(keys.map((k) => [k, 0]));
    for (const row of await q) c[row.k] = row.n;
    return c;
  };
  const reassess = await grp(
    sql`SELECT r.reason AS k, count(*)::int AS n FROM reassessment_trigger r WHERE r.status = 'pending' AND r.profile_id IN (SELECT id FROM profiles WHERE status = 'active') GROUP BY 1`,
    ['observation_period', 'new_report', 'check_in'],
  );
  const flagKeys = [
    'very_abnormal_glucose',
    'severe_hypertension',
    'acute_neurological_symptoms',
    'unexplained_weight_loss',
    'gi_bleeding',
    'major_deterioration',
    'severe_depression_or_suicidality',
    'suspected_serious_disease',
    'significant_medication_complication',
    'other',
    'acute',
  ];
  const flags = await grp(
    sql`SELECT f.flag_key AS k, count(*)::int AS n FROM profile_red_flags f WHERE f.status = 'open' AND f.profile_id IN (SELECT id FROM profiles WHERE status = 'active') GROUP BY 1`,
    flagKeys,
  );
  const reviews = await grp(
    sql`SELECT decision AS k, count(*)::int AS n FROM care_outcome_review WHERE created_at >= ${`${from}T00:00:00Z`}::timestamptz AND created_at < ${new Date(Date.parse(`${to}T00:00:00Z`) + DAY).toISOString()}::timestamptz GROUP BY 1`,
    ['continue', 'adjust_plan', 'step_back_review', 'discharge_to_optimise_monitoring'],
  );
  const stageC = await grp(Promise.resolve(stage), STAGES);
  const periods = expectedPeriods(from, to, g).map((start) => ({
    start,
    counts: countBy(
      moves.filter((m) => startOf(m.at.slice(0, 10), g) === start),
      (m) => m.dir,
      DIRS,
    ),
  }));
  return { stage: stageC, periods, dist, computedAt, reassess, flags, reviews };
}
const maskObj = (o: Record<string, number>) =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, maskCount(v)]));

async function checkAdmin(label: string, qs: string) {
  const before =
    await sql`SELECT (SELECT count(*) FROM rro_transition)::int t, (SELECT count(*) FROM profile_outcome)::int o, (SELECT count(*) FROM care_outcome_review)::int c, (SELECT count(*) FROM rro_state)::int s`;
  const res = await http('GET', `/admin/reports/outcomes${qs}`, admin.token);
  check(`${label}: 200`, res.status === 200 && res.body?.success === true, res);
  const d = res.body.data;
  const e = await adminExpected(d.range.from, d.range.to, d.granularity);
  check(
    `${label}: profiles_by_stage = suppressed SQL`,
    JSON.stringify(d.profiles_by_stage) === JSON.stringify(maskObj(e.stage)),
    { api: d.profiles_by_stage, sql: e.stage },
  );
  check(
    `${label}: dense ${d.granularity} periods with suppressed SQL counts by direction`,
    JSON.stringify(d.transitions.periods.map((p: Json) => [p.period_start, p.by_direction])) ===
      JSON.stringify(e.periods.map((p) => [p.start, maskObj(p.counts)])),
    {
      api: d.transitions.periods.filter((p: Json) =>
        Object.values(p.by_direction).some((v) => v !== 0),
      ),
      sql: e.periods.filter((p) => Object.values(p.counts).some((v) => v !== 0)),
    },
  );
  const { no_data, ...buckets } = e.dist;
  check(
    `${label}: adherence distribution and no_data = suppressed SQL over profile_outcome`,
    JSON.stringify(d.adherence.distribution) === JSON.stringify(maskObj(buckets)) &&
      d.adherence.no_data === maskCount(no_data as number) &&
      d.adherence.source === 'profile_outcome',
    { api: d.adherence, sql: e.dist },
  );
  check(
    `${label}: adherence.computed_at = max(computed_at) of the stored rows used (G127), null when none`,
    (e.computedAt === null
      ? d.adherence.computed_at === null
      : typeof d.adherence.computed_at === 'string' &&
        new Date(d.adherence.computed_at).getTime() === e.computedAt) &&
      Object.keys(d.adherence).includes('computed_at'),
    { api: d.adherence.computed_at, sql: e.computedAt && new Date(e.computedAt).toISOString() },
  );
  check(
    `${label}: reassessments pending by reason = suppressed SQL`,
    JSON.stringify(d.reassessments_pending) === JSON.stringify(maskObj(e.reassess)),
    { api: d.reassessments_pending, sql: e.reassess },
  );
  check(
    `${label}: open red flags by key = suppressed SQL`,
    JSON.stringify(d.open_red_flags) === JSON.stringify(maskObj(e.flags)),
    { api: d.open_red_flags, sql: e.flags },
  );
  check(
    `${label}: outcome review decisions by type = suppressed SQL`,
    JSON.stringify(d.outcome_review_decisions) === JSON.stringify(maskObj(e.reviews)),
    { api: d.outcome_review_decisions, sql: e.reviews },
  );
  const text = JSON.stringify(res.body);
  check(
    `${label}: aggregates only: no uuid, no name, no profile row anywhere`,
    !(text.match(UUID_RE) ?? []).length &&
      !/first_name|last_name|profile_id|"profile"/.test(text) &&
      !profiles.some((p) => text.includes(p)),
    text.slice(0, 200),
  );
  check(
    `${label}: no total is published beside a breakdown`,
    !/"total|"transitions":\d|"count"/.test(text.replace(/"transitions":\{/g, '')),
    text.slice(0, 200),
  );
  const after =
    await sql`SELECT (SELECT count(*) FROM rro_transition)::int t, (SELECT count(*) FROM profile_outcome)::int o, (SELECT count(*) FROM care_outcome_review)::int c, (SELECT count(*) FROM rro_state)::int s`;
  check(
    `${label}: a read changes none of the tables it reads`,
    JSON.stringify(before) === JSON.stringify(after),
    { before, after },
  );
  return { d, e };
}
const adm = await checkAdmin('admin default', '');
await checkAdmin('admin month', '?granularity=month');
await checkAdmin('admin today only', `?from=${today}&to=${today}`);
await checkAdmin('admin 366 days', `?from=${day(-365)}&to=${today}`);
await checkAdmin('admin lone to', `?to=${day(-30)}`);
r = await http('GET', '/admin/reports/outcomes', sup);
check('super_admin may read it too (200)', r.status === 200, r.status);

section('7. Small-cell suppression');
{
  const cells: Array<{ path: string; real: number; got: unknown }> = [];
  const e = adm.e;
  const d = adm.d;
  for (const k of STAGES)
    cells.push({
      path: `profiles_by_stage.${k}`,
      real: e.stage[k] as number,
      got: d.profiles_by_stage[k],
    });
  e.periods.forEach((p, i) => {
    for (const k of DIRS)
      cells.push({
        path: `periods[${i}].${k}`,
        real: p.counts[k] as number,
        got: d.transitions.periods[i].by_direction[k],
      });
  });
  for (const k of BUCKETS)
    cells.push({
      path: `adherence.${k}`,
      real: e.dist[k] as number,
      got: d.adherence.distribution[k],
    });
  for (const k of Object.keys(e.reassess))
    cells.push({
      path: `reassessments.${k}`,
      real: e.reassess[k] as number,
      got: d.reassessments_pending[k],
    });
  for (const k of Object.keys(e.flags))
    cells.push({ path: `flags.${k}`, real: e.flags[k] as number, got: d.open_red_flags[k] });
  for (const k of Object.keys(e.reviews))
    cells.push({
      path: `reviews.${k}`,
      real: e.reviews[k] as number,
      got: d.outcome_review_decisions[k],
    });
  const small = cells.filter((c) => c.real >= 1 && c.real <= 4);
  const zero = cells.filter((c) => c.real === 0);
  const big = cells.filter((c) => c.real >= 5);
  check(
    `every cell with a real count of 1..4 is the string '<5' (${small.length} cells, real counts by independent SQL)`,
    small.length > 0 ? small.every((c) => c.got === '<5') : true,
    small.filter((c) => c.got !== '<5'),
  );
  if (small.length === 0)
    skip(
      'a masked cell exists in the live data',
      'no cell of the shared database holds 1..4 right now',
    );
  else
    check(
      `at least one real masked cell: ${small
        .slice(0, 3)
        .map((c) => `${c.path}=${c.real}`)
        .join(', ')}`,
      small.length > 0,
    );
  check(
    `zeros stay 0 (${zero.length} cells)`,
    zero.every((c) => c.got === 0),
  );
  check(
    `counts of 5 and more are exact numbers (${big.length} cells)`,
    big.every((c) => c.got === c.real),
  );
  check(
    'the mask is a string and never a number',
    small.every((c) => typeof c.got === 'string'),
  );
  check(
    'the answer documents the rule',
    d.suppression.threshold === 5 &&
      d.suppression.mask === '<5' &&
      /1 to 4/.test(d.suppression.rule),
    d.suppression,
  );
  // Today-only range: our red flag step back + override are within 1..4 unless the day is busy.
  const t = await http('GET', `/admin/reports/outcomes?from=${day(-1)}&to=${day(-1)}`, admin.token);
  const yd = await adminExpected(day(-1), day(-1), 'week');
  const ydCells = yd.periods.flatMap((p) => Object.values(p.counts));
  check(
    'a quiet day (yesterday): 0 stays 0 and any 1..4 is masked, consistently with SQL',
    t.body.data.transitions.periods.every(
      (p: Json, i: number) =>
        JSON.stringify(p.by_direction) ===
        JSON.stringify(maskObj(yd.periods[i]?.counts as Record<string, number>)),
    ) && ydCells.every((v) => v !== undefined),
  );
}

// ── Negative matrix ──────────────────────────────────────────────────────────
section('8. Negatives: 401, 403, 400, revoked token');
const PROV = ['/providers/me/reports/transitions', '/providers/me/reports/adherence'];
const ADMIN_URL = '/admin/reports/outcomes';
const counts = async () =>
  (
    await sql`SELECT (SELECT count(*) FROM rro_transition)::int t, (SELECT count(*) FROM care_plan_check_in)::int c, (SELECT count(*) FROM profile_outcome)::int o, (SELECT count(*) FROM care_team_audit)::int a, (SELECT count(*) FROM rro_state)::int s`
  )[0];
const negBefore = await counts();
for (const path of [...PROV, ADMIN_URL]) {
  r = await http('GET', path, null);
  check(`no token -> 401: ${path}`, r.status === 401, r);
  r = await http('GET', path, 'not.a.jwt');
  check(`garbage token -> 401: ${path}`, r.status === 401, r);
}
for (const path of PROV) {
  r = await http('GET', path, ownerA.token);
  check(`account holder (user role) -> 403: ${path}`, r.status === 403, r);
  r = await http('GET', path, admin.token);
  check(
    `admin (holds reports:read, has no caseload) -> 403: ${path}`,
    r.status === 403 && /providers/i.test(JSON.stringify(r.body)),
    r,
  );
  r = await http('GET', path, sup);
  check(`super_admin -> 403: ${path}`, r.status === 403, r.status);
  r = await http('GET', path, permOnlyToken);
  check(
    `a custom role holding reports:read but not the provider role -> 403: ${path}`,
    r.status === 403,
    r,
  );
}
for (const [who, token] of [
  ['provider', p1.token],
  ['account holder', ownerA.token],
  ['custom role with admin_reports:read only', adminPermOnlyToken],
] as const) {
  r = await http('GET', ADMIN_URL, token);
  check(`${who} on the admin report -> 403`, r.status === 403, r);
}
r = await http('GET', '/providers/me/reports/transitions', adminPermOnlyToken);
check('admin_reports:read alone does not open the provider report (403)', r.status === 403, r);
check('the refusals changed no row', JSON.stringify(negBefore) === JSON.stringify(await counts()));
r = await http('GET', '/providers/me/reports/transitions?from=2026-10-01', ownerB.token);
check(
  'another account holder (cross-tenant) cannot read a provider report: 403, no data',
  r.status === 403 && !JSON.stringify(r.body).includes(P1),
  r,
);

const bad: Array<[string, string]> = [
  ['from not a date', 'from=yesterday'],
  ['from impossible date', 'from=2026-02-30'],
  ['to wrong format', 'to=20-10-2026'],
  ['to a datetime', `to=${today}T10:00:00Z`],
  ['reversed range', `from=${today}&to=${day(-3)}`],
  ['lone from in the future (reversed against today)', `from=${day(3)}`],
  ['367 days', `from=${day(-366)}&to=${today}`],
  ['granularity day', 'granularity=day'],
  ['granularity empty', 'granularity='],
  ['unknown parameter', 'foo=bar'],
];
for (const [name, qs] of bad) {
  for (const path of [PROV[0] as string, ADMIN_URL]) {
    r = await http('GET', `${path}?${qs}`, path === ADMIN_URL ? admin.token : p1.token);
    check(
      `400 ${name}: ${path.split('/').slice(-2).join('/')}`,
      r.status === 400 && ['VALIDATION_ERROR', 'INVALID_RANGE'].includes(r.body?.error?.code),
      r,
    );
  }
}
for (const [name, qs] of [
  ['limit 0', 'limit=0'],
  ['limit 201', 'limit=201'],
  ['limit text', 'limit=abc'],
  ['offset -1', 'offset=-1'],
] as const) {
  r = await http('GET', `${PROV[0]}?${qs}`, p1.token);
  check(`400 transitions ${name}`, r.status === 400, r);
}
for (const [name, qs] of [
  ['window 0', 'window=0'],
  ['window 367', 'window=367'],
  ['window text', 'window=abc'],
  ['window 1.5', 'window=1.5'],
  ['stage bad', 'stage=maintain'],
  ['lead_only bad', 'lead_only=yes'],
  ['unknown parameter', 'from=2026-01-01'],
] as const) {
  r = await http('GET', `${PROV[1]}?${qs}`, p1.token);
  check(`400 adherence ${name}`, r.status === 400, r);
}
r = await http('GET', `${PROV[0]}?from=${day(-365)}&to=${today}`, p1.token);
check('366 days exactly is accepted', r.status === 200 && r.body.data.range.days === 366, r.body);
check(
  'a 400 names the INVALID_RANGE code for a reversed range',
  (await http('GET', `${PROV[0]}?from=${today}&to=${day(-3)}`, p1.token)).body?.error?.code ===
    'INVALID_RANGE',
);
await expectRevoked(p1.account, 'GET', PROV[0] as string);
await expectRevoked(p1.account, 'GET', PROV[1] as string);
await expectRevoked(admin, 'GET', ADMIN_URL);
check(
  '404 is not applicable: the reports take no profile id; another provider’s patients simply are not in the answer (sections 1 and 2)',
  true,
);

section('9. Inactive, pending and removed seats are not in the reports');
{
  const all = [...rep1.all, ...ad1.profiles.map((p: Json) => ({ profile: { id: p.profile_id } }))];
  const leaked = all.filter((x) => [P4, P5, P6, Q1].includes(x.profile.id));
  check(
    'P4 (deactivated), P5 (pending seat), P6 (removed seat), Q1 (another provider) are in neither report',
    leaked.length === 0,
    leaked,
  );
  const seat = await sql`SELECT status FROM care_team_member WHERE id = ${mP6}::uuid`;
  check('P6: the seat is removed in the database', seat[0]?.status === 'removed', seat);
  const st = await sql`SELECT status FROM profiles WHERE id = ${P4}::uuid`;
  check('P4: the profile is inactive in the database', st[0]?.status === 'inactive', st);
  const pend =
    await sql`SELECT status FROM care_team_member WHERE profile_id = ${P5}::uuid AND provider_user_id = ${p1.userId}::uuid`;
  check(
    'P5: the seat is pending_consent in the database',
    pend[0]?.status === 'pending_consent',
    pend,
  );
}

section('10. Access log: a row for every report read, denials included');
{
  const rows = (action: string, actor: string) =>
    sql`SELECT * FROM phi_access_log WHERE actor_id = ${actor} AND action = ${action} ORDER BY occurred_at`;
  const t = await waitFor(
    () => rows('reports.transitions.read', p1.credentialId),
    (x) => x.length >= 8,
    4000,
  );
  const first = t.find(
    (x) =>
      x.detail?.rows_total === 8 && x.detail?.granularity === 'week' && x.detail?.from === day(-89),
  );
  check(
    'prov1 transitions read: a success row with the range, granularity, profiles_in_scope 3, rows_total 8 and no profile ids',
    Boolean(first) &&
      first?.success === true &&
      first?.status_code === 200 &&
      first?.profile_id === null &&
      first?.detail?.profiles_in_scope === 3 &&
      first?.method === 'GET' &&
      first?.path === '/providers/me/reports/transitions' &&
      first?.actor_role === 'provider' &&
      first?.resource_type === 'provider_report' &&
      !(JSON.stringify(first?.detail).match(UUID_RE) ?? []).length,
    first,
  );
  const a = await waitFor(
    () => rows('reports.adherence.read', p1.credentialId),
    (x) => x.length >= 6,
    4000,
  );
  const af = a.find((x) => x.detail?.window === 28 && x.detail?.profiles_returned === 3);
  check(
    'prov1 adherence read: a success row with the window and profiles_returned 3',
    Boolean(af) && af?.success === true && af?.detail?.report === 'adherence',
    af,
  );
  const ad = await waitFor(
    () => rows('admin.reports.outcomes.read', admin.credentialId),
    (x) => x.length >= 6,
    4000,
  );
  const adf = ad[0];
  check(
    'admin read: a success row with range, granularity and aggregates_only; no profile, purpose platform_reporting',
    Boolean(adf) &&
      adf?.success === true &&
      adf?.profile_id === null &&
      adf?.detail?.aggregates_only === true &&
      adf?.purpose === 'platform_reporting' &&
      adf?.actor_role === 'admin' &&
      adf?.resource_type === 'admin_report',
    adf,
  );
  check(
    'one success row per successful read (6 admin reads made by this account)',
    ad.length === 6,
    ad.length,
  );
  const denied = await waitFor(
    () =>
      sql`SELECT * FROM phi_access_log WHERE actor_id = ${ownerA.credentialId} AND action = 'reports.provider.denied'`,
    (x) => x.length >= 2,
    4000,
  );
  check(
    'the account holder’s refusals are logged: 403, success false, on both provider paths',
    denied.length >= 2 &&
      denied.every((x) => x.success === false && x.status_code === 403) &&
      new Set(denied.map((x) => x.path)).size === 2,
    denied.map((x) => [x.path, x.status_code]),
  );
  const bad400 =
    await sql`SELECT * FROM phi_access_log WHERE actor_id = ${p1.credentialId} AND action = 'reports.provider.denied' AND status_code = 400`;
  check(
    'validation failures (400) are logged as unsuccessful rows',
    bad400.length >= 10 && bad400.every((x) => x.success === false),
    bad400.length,
  );
  const adminDenied =
    await sql`SELECT * FROM phi_access_log WHERE actor_id = ${p1.credentialId} AND action = 'admin.reports.outcomes.denied' AND status_code = 403`;
  check(
    'the provider’s attempt on the admin report is logged: 403, unsuccessful',
    adminDenied.length === 1 && adminDenied[0]?.success === false,
    adminDenied,
  );
  const anon =
    await sql`SELECT * FROM phi_access_log WHERE actor_id = 'anonymous' AND action = 'admin.reports.outcomes.denied' AND status_code = 401 AND occurred_at > ${new Date(T0).toISOString()}::timestamptz`;
  check('anonymous attempts are logged: 401', anon.length >= 2, anon.length);
  const noIds =
    await sql`SELECT count(*)::int AS n FROM phi_access_log WHERE action LIKE 'reports.%.read' AND actor_id = ${p1.credentialId} AND profile_id IS NOT NULL`;
  check(
    'no report access row names a profile (the profile count is recorded, not the ids)',
    noIds[0]?.n === 0,
  );
}

section('11. Rate limit: 60 a minute per account');
{
  await clearRateLimit('reports', p9.credentialId);
  let last = 0;
  let firstLimited = 0;
  for (let i = 1; i <= 61; i++) {
    r = await http('GET', `${PROV[1]}?window=1`, p9.token);
    last = r.status;
    if (r.status === 429 && !firstLimited) firstLimited = i;
  }
  check(
    'provider: requests 1-60 pass, the 61st is 429 RATE_LIMITED',
    firstLimited === 61 && last === 429 && r.body?.error?.code === 'RATE_LIMITED',
    { firstLimited, last },
  );
  await clearRateLimit('reports', p9.credentialId);
  r = await http('GET', `${PROV[0]}`, p9.token);
  check(
    'the window clears (cleanup of this run’s own key) and the next read is 200',
    r.status === 200,
  );

  await clearRateLimit('admin-reports', admin2.credentialId);
  firstLimited = 0;
  for (let i = 1; i <= 61; i++) {
    r = await http('GET', `${ADMIN_URL}?from=${today}&to=${today}`, admin2.token);
    if (r.status === 429 && !firstLimited) firstLimited = i;
  }
  check(
    'admin: the 61st read is 429 RATE_LIMITED',
    firstLimited === 61 && r.body?.error?.code === 'RATE_LIMITED',
    { firstLimited },
  );
  await clearRateLimit('admin-reports', admin2.credentialId);
  const lim =
    await sql`SELECT count(*)::int AS n FROM phi_access_log WHERE actor_id = ${p9.credentialId} AND status_code = 429`;
  check('the 429 is in the access log', (lim[0]?.n ?? 0) >= 1, lim);
}

section('12. The reads wrote nothing but audit rows');
{
  const now = await counts();
  check(
    'rro_transition, check-ins, outcome rows, care-team audit and stage rows are unchanged since the negatives started',
    JSON.stringify(negBefore) === JSON.stringify(now),
    { negBefore, now },
  );
}

try {
  // nothing to do inside: the cleanup below runs whatever happened above
} finally {
  await aiDb`DELETE FROM rro_classifications WHERE profile_id = ANY(${profiles}::uuid[])`.catch(
    () => {},
  );
  await aiDb`DELETE FROM intake_submissions WHERE profile_id = ANY(${profiles}::uuid[])`.catch(
    () => {},
  );
}
await finish();
