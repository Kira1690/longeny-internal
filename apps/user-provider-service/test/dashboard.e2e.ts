/**
 * User dashboard (V-W13-1): the account holder's home screen in one call per profile, and the
 * account-level list for the profile switcher. Framework workflow step 12 "Delivery and monitoring"
 * and step 2 "Intake and health data"; diagram sections "8 Delivery & monitoring" and "2 Intake &
 * health data"; plan rows 17-19 (week-10-dashboards-reporting 10.1). Under the testing improvement
 * principle (prep/testing/README.md): zero mock, zero stub, zero seeding.
 *
 * Every actor, profile and row is created through the real routes: accounts register and log in
 * through auth-service; providers are verified by an admin and get the provider role from the seeded
 * super admin; profiles come from POST /profiles; the team is proposed by the lead and confirmed by
 * the account holder; the intake is the real POST /intake; reports go through the real declare / PUT /
 * complete flow and are read by the real reader (REPORT_OCR_PROVIDER=fake); readings are extracted
 * and CONFIRMED by the lead through the real routes; classifications are the real
 * /rro/domain-classification route; the stage moves through the lead's real confirm; plans, drafts,
 * check-ins, notes and red flags use their real routes; bookings are made through booking-service.
 * No token is signed here and no state row is inserted. Direct SQL is READ-ONLY verification.
 *
 * What it cannot drive end to end: the `overdue` task bucket. A task becomes overdue only when it was
 * active for the whole previous period and that period closed short, and a task's `active_from`
 * cannot be moved through the API; the rule is proved as a pure function in dashboard.test.ts.
 *
 * The "ai-content down" and "booking-service down" cases run against two more user-provider instances
 * this suite starts itself (DASH_DEAD_AI_PORT 3246, DASH_DEAD_BK_PORT 3247); both are stopped at the end.
 *
 * Run:
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3241 TEST_BASE_URL=http://localhost:3242 BOOKING_URL=http://localhost:3243 \
 *     AI_CONTENT_URL=http://localhost:3244 bun run apps/user-provider-service/test/dashboard.e2e.ts
 * (auth with LOGIN_RATE_LIMIT_MAX=1000, ai-content with REPORT_OCR_PROVIDER=fake REPORT_READER_POLL_MS=300,
 * peers via AUTH_SERVICE_URL / USER_PROVIDER_SERVICE_URL / AI_CONTENT_SERVICE_URL / BOOKING_SERVICE_URL.)
 */
import { withUrgentLine } from '../../../testing/real-api.js';
import {
  http,
  AI,
  AUTH,
  BOOKING,
  type Json,
  UP,
  addTeamMember,
  check,
  clearRateLimit,
  createProfile,
  db,
  deactivateProfile,
  expectRevoked,
  finish,
  loginSuperAdmin,
  makeAdmin,
  makeProvider,
  register,
  requireServices,
  section,
  selfProfileId,
  core as sql,
  withPermissions,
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
  ['booking', BOOKING],
  ['ai-content', AI],
]);
const aiDb = db('AI_CONTENT_DATABASE_URL');
const bookingDb = db('BOOKING_DATABASE_URL');
const AFTER_DAYS = Number(process.env.CHECKIN_REMINDER_AFTER_DAYS ?? 2);
const asProfile = (pid: string) => ({ 'X-Active-Profile-Id': pid });
const sleep = (ms: number) => Bun.sleep(ms);
let r: Awaited<ReturnType<typeof http>>;

const today = (offset = 0) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const iso = (d: unknown) => (d ? new Date(d as string | Date).toISOString() : null);
const dstr = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : (d as string));

// ── two more user-provider instances: ai-content dead, booking-service dead ─────────────────────
async function spawnUp(port: number, env: Record<string, string>) {
  const proc = Bun.spawn(['bun', 'run', 'src/index.ts'], {
    cwd: `${import.meta.dir}/..`,
    env: { ...process.env, USER_PROVIDER_SERVICE_PORT: String(port), ...env },
    stdout: 'ignore',
    stderr: 'ignore',
  });
  for (let i = 0; i < 40; i++) {
    try {
      if ((await fetch(`http://localhost:${port}/health`)).ok) break;
    } catch {}
    await sleep(500);
  }
  return proc;
}
// Bun lets two listeners share a port, so a leftover process on a fixed port would answer some of the
// requests with ITS configuration (and the sections would read "unavailable" for the wrong reason).
// The preferred port is used only when nothing listens on it; otherwise the OS hands out a free one.
async function freePort(preferred: number): Promise<number> {
  try {
    await fetch(`http://localhost:${preferred}/health`, { signal: AbortSignal.timeout(1500) });
  } catch {
    return preferred; // refused: nothing is listening
  }
  const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}
const DEAD_AI_PORT = await freePort(Number(process.env.DASH_DEAD_AI_PORT ?? 3246));
const DEAD_BK_PORT = await freePort(Number(process.env.DASH_DEAD_BK_PORT ?? 3247));
const DEAD_AI = `http://localhost:${DEAD_AI_PORT}`;
const DEAD_BK = `http://localhost:${DEAD_BK_PORT}`;
// Started just before section 9, NOT at the top: every user-provider instance consumes the same

const dead: { ai?: ReturnType<typeof Bun.spawn>; bk?: ReturnType<typeof Bun.spawn> } = {};
const stopDead = async () => {
  dead.ai?.kill();
  dead.bk?.kill();
};

// ── fixture, through real routes ─────────────────────────────────────────────────────────────
section('setup through real routes');
const sup = await loginSuperAdmin();
const ownerA = await register('ownerA', 'dash');
const ownerB = await register('ownerB', 'dash');
const ownerRL = await register('ownerRL', 'dash');
const admin = await makeAdmin('admin', 'dash');
const p1 = await makeProvider('p1', 'dash', { superToken: sup }); // lead of KID1
const p2 = await makeProvider('p2', 'dash', { superToken: sup }); // doctor on KID1
const pX = await makeProvider('px', 'dash', { superToken: sup }); // a plain provider token, never re-pointed
const p4 = await makeProvider('p4', 'dash', { superToken: sup }); // no seat anywhere
const pPend = await makeProvider('pend', 'dash', { superToken: sup }); // proposed, never consented
const pGone = await makeProvider('gone', 'dash', { superToken: sup }); // removed
const limited = await register('limited', 'dash');
const limitedToken = await withPermissions(sup, limited, ['profiles:read'], 'dash');

// V-W14-1: a child is asked for verified consent at creation and is blocked until answered;
// this suite is about the dashboard, so the guardian attests (real endpoint) right away.
const mk = async (token: string, label: string, relation = 'child') => {
  const id = (
    await createProfile(token, {
      relation,
      firstName: `${label}${Date.now()
        .toString(36)
        .replace(/[^a-z]/g, 'x')}`,
      lastName: 'Dashboarder',
    })
  ).id as string;
  return id;
};
const SELF = await selfProfileId(ownerA.token);
const KID1 = await mk(ownerA.token, 'Rich'); // everything
const KID2 = await mk(ownerA.token, 'Blank'); // a new profile, nothing recorded
const KID3 = await mk(ownerA.token, 'Gone'); // deactivated later
const BSELF = await selfProfileId(ownerB.token);
const BKID = await mk(ownerB.token, 'Other');
const RLSELF = await selfProfileId(ownerRL.token);

const seat: Record<string, string> = {};
seat.lead = await addTeamMember(KID1, p1, 'lead', admin.token, ownerA.token);
seat.p2 = await addTeamMember(KID1, p2, 'doctor', p1.token, ownerA.token);
seat.gone = await addTeamMember(KID1, pGone, 'coach', p1.token, ownerA.token);
r = await http('DELETE', `/profiles/${KID1}/care-team/${seat.gone}`, ownerA.token);
check('fixture: the owner removes pGone from KID1', r.status === 200, r.body);
r = await http('POST', `/profiles/${KID1}/care-team`, p1.token, {
  providerId: pPend.providerId,
  role: 'coach',
});
check(
  'fixture: pPend is proposed on KID1 and never consents (pending seat)',
  r.status === 201,
  r.body,
);

const everyone = [
  ownerA,
  ownerB,
  ownerRL,
  admin,
  p1,
  p2,
  p4,
  pPend.account,
  pGone.account,
  limited,
];
const fresh = () => Promise.all(everyone.map((a) => clearRateLimit('dashboard', a.credentialId)));

const DASH = (pid: string) => `/profiles/${pid}/dashboard`;
const ACC = '/dashboard';
const getD = (pid: string, token: string | null, base = UP, headers: Record<string, string> = {}) =>
  http('GET', DASH(pid), token, undefined, base, headers);
const getAcc = (token: string | null, base = UP) => http('GET', ACC, token, undefined, base);
const SECTIONS = [
  'stage',
  'care_team',
  'health_map',
  'care_plan',
  'tasks',
  'check_ins',
  'reports',
  'readings',
  'bookings',
  'notifications',
  'consent',
];
const classify = async (pid: string) => {
  const res = await http(
    'POST',
    `/profiles/${pid}/rro/domain-classification`,
    ownerA.token,
    undefined,
    AI,
  );
  check('real domain classification (200/201)', res.status === 200 || res.status === 201, res.body);
  return res.body.data as Json;
};

// ── independent rebuilds from the tables ─────────────────────────────────────────────────────
const BUCKET = { overdue: 0, due_today: 1, upcoming: 2, done: 3 } as Json;
async function expectedTasks(pid: string) {
  const tasks =
    await sql`SELECT * FROM care_plan_task WHERE profile_id=${pid}::uuid AND status='active' ORDER BY item_key`;
  const cis =
    await sql`SELECT check_in_date::text AS d, entries FROM care_plan_check_in WHERE profile_id=${pid}::uuid`;
  const t0 = today();
  const out = tasks.map((t) => {
    const span = t.frequency === 'daily' ? 1 : t.frequency === 'weekly' ? 7 : 28;
    const from = addDays(t0, -(span - 1));
    let done = 0;
    for (const c of cis)
      if ((c.d as string) >= from && (c.d as string) <= t0)
        for (const e of c.entries as Json[]) if (e.item_key === t.item_key) done += e.done_count;
    const expected = t.target_count as number; // daily: x1 day, weekly: x1 week, others: the target
    done = Math.min(done, expected);
    // A task created today cannot have been active for a whole previous period: never overdue here.
    const bucket = done < expected ? (t.frequency === 'daily' ? 'due_today' : 'upcoming') : 'done';
    return {
      item_key: t.item_key,
      label: t.label,
      frequency: t.frequency,
      target_count: t.target_count,
      done,
      expected,
      bucket,
    };
  });
  out.sort((a, b) => BUCKET[a.bucket] - BUCKET[b.bucket] || a.item_key.localeCompare(b.item_key));
  const counts = { overdue: 0, due_today: 0, upcoming: 0, done: 0, total: out.length } as Json;
  for (const t of out) counts[t.bucket]++;
  return { list: out, counts, rows: tasks, cis };
}
function expectedStreak(dates: string[]) {
  const set = new Set(dates);
  let d = today();
  if (!set.has(d)) d = addDays(d, -1);
  let n = 0;
  while (set.has(d)) {
    n++;
    d = addDays(d, -1);
  }
  return n;
}
async function expectedCheckIns(pid: string) {
  const { rows, cis } = await expectedTasks(pid);
  const all =
    await sql`SELECT * FROM care_plan_check_in WHERE profile_id=${pid}::uuid ORDER BY check_in_date DESC`;
  const last = all[0] ?? null;
  const lastDate = last ? dstr(last.check_in_date) : null;
  const since = rows.length
    ? new Date(Math.min(...rows.map((t) => new Date(t.active_from).getTime())))
    : null;
  const sinceDay = since ? since.toISOString().slice(0, 10) : null;
  const base = lastDate ?? sinceDay;
  const from = addDays(today(), -27);
  let expTotal = 0;
  let doneTotal = 0;
  for (const t of rows) {
    const exp =
      t.frequency === 'daily'
        ? t.target_count * 28
        : t.frequency === 'weekly'
          ? t.target_count * 4
          : t.target_count;
    let done = 0;
    for (const c of cis)
      if ((c.d as string) >= from && (c.d as string) <= today())
        for (const e of c.entries as Json[]) if (e.item_key === t.item_key) done += e.done_count;
    expTotal += exp;
    doneTotal += Math.min(done, exp);
  }
  return {
    last: last
      ? {
          id: last.id,
          check_in_date: lastDate,
          wellbeing_score: last.wellbeing_score,
          source: last.source,
        }
      : null,
    streak_days: expectedStreak(all.map((c) => dstr(c.check_in_date))),
    next_due_date: base ? addDays(base, AFTER_DAYS) : null,
    overdue:
      !!since &&
      Date.parse(today()) - Date.parse(lastDate ?? (sinceDay as string)) >= AFTER_DAYS * 86_400_000,
    adherence_28d: {
      from,
      to: today(),
      overall_pct: expTotal > 0 ? Math.round((doneTotal / expTotal) * 10_000) / 100 : null,
      expected_total: expTotal,
      done_total: doneTotal,
      check_in_count: cis.filter((c) => (c.d as string) >= from && (c.d as string) <= today())
        .length,
    },
  };
}
const reviewPendingOf = (s: Json | undefined) =>
  !!s &&
  (s.review_required || (s.suggested_state !== null && s.suggested_state !== s.current_state));
const STAGE: Json = {
  intake: 'Getting started',
  reverse: 'Reverse',
  restore: 'Restore',
  optimise: 'Optimise',
};
async function snapshot(pid: string) {
  const one = async (q: Promise<Json[]>) => JSON.stringify(await q);
  return {
    state: await one(sql`SELECT * FROM rro_state WHERE profile_id=${pid}::uuid`),
    domain: await one(
      sql`SELECT * FROM rro_domain_state WHERE profile_id=${pid}::uuid ORDER BY domain`,
    ),
    tasks: await one(sql`SELECT * FROM care_plan_task WHERE profile_id=${pid}::uuid ORDER BY id`),
    plans: await one(sql`SELECT * FROM care_plans WHERE profile_id=${pid}::uuid ORDER BY id`),
    checkIns: await one(
      sql`SELECT * FROM care_plan_check_in WHERE profile_id=${pid}::uuid ORDER BY id`,
    ),
    members: await one(
      sql`SELECT * FROM care_team_member WHERE profile_id=${pid}::uuid ORDER BY id`,
    ),
    flags: await one(
      sql`SELECT * FROM profile_red_flags WHERE profile_id=${pid}::uuid ORDER BY id`,
    ),
    notes: await one(sql`SELECT * FROM clinician_note WHERE profile_id=${pid}::uuid ORDER BY id`),
    notif: await one(sql`SELECT * FROM notification_log WHERE profile_id=${pid}::uuid ORDER BY id`),
    consent: await one(
      sql`SELECT * FROM caregiver_consent WHERE profile_id=${pid}::uuid ORDER BY id`,
    ),
    docs: await one(
      aiDb`SELECT id, processing_status FROM documents WHERE profile_id=${pid}::uuid ORDER BY id`,
    ),
    readings: await one(
      aiDb`SELECT id, status FROM biomarker_readings WHERE profile_id=${pid}::uuid ORDER BY id`,
    ),
    bookings: await one(
      bookingDb`SELECT id, status FROM bookings WHERE profile_id=${pid}::uuid ORDER BY id`,
    ),
    phi: (await sql`SELECT count(*)::int AS n FROM phi_access_log WHERE profile_id=${pid}::uuid`)[0]
      ?.n,
  };
}
const changed = (a: Json, b: Json) => Object.keys(a).filter((k) => a[k] !== b[k]);
const keyDeep = (v: unknown, names: string[]): string[] => {
  const found: string[] = [];
  const walk = (x: unknown) => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === 'object')
      for (const [k, val] of Object.entries(x)) {
        if (names.includes(k)) found.push(k);
        walk(val);
      }
  };
  walk(v);
  return found;
};

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('1. a new profile: every section is empty, not an error');
await fresh();
r = await getD(KID2, ownerA.token);
check(
  'the owner reads the dashboard of a brand-new profile (200)',
  r.status === 200 && r.body.success === true,
  r.body,
);
const e = r.body.data as Json;
check(
  'view owner, every section present, every status ok, no unavailable reasons',
  e.view === 'owner' &&
    SECTIONS.every((s) => s in e && e.sections_status[s] === 'ok') &&
    Object.keys(e.unavailable_reasons).length === 0 &&
    Object.keys(e.sections_status).length === SECTIONS.length,
  { status: e.sections_status, reasons: e.unavailable_reasons },
);
const [kid2Row] = await sql`SELECT * FROM profiles WHERE id=${KID2}::uuid`;
check(
  'profile header equals the profiles row',
  e.profile.id === KID2 &&
    e.profile.first_name === kid2Row.first_name &&
    e.profile.last_name === kid2Row.last_name &&
    e.profile.display_name === `${kid2Row.first_name} ${kid2Row.last_name}` &&
    e.profile.relation === kid2Row.relation &&
    e.profile.is_self === false,
  e.profile,
);
const [kid2State] = await sql`SELECT * FROM rro_state WHERE profile_id=${KID2}::uuid`;
check(
  'stage: intake in plain words, review not pending (DB: rro_state intake, no flag, no suggestion)',
  e.stage.key === kid2State.current_state &&
    e.stage.key === 'intake' &&
    e.stage.label === STAGE.intake &&
    typeof e.stage.description === 'string' &&
    e.stage.review_pending === reviewPendingOf(kid2State) &&
    e.stage.review_pending === false,
  e.stage,
);
check(
  'care team empty (lead null, no members), no plan, no tasks, no check-ins',
  e.care_team.lead === null &&
    e.care_team.members.length === 0 &&
    e.care_plan.status === 'none' &&
    e.care_plan.items_count === 0 &&
    e.care_plan.next_items.length === 0 &&
    Bun.deepEquals(e.tasks, {
      counts: { overdue: 0, due_today: 0, upcoming: 0, done: 0, total: 0 },
      next: [],
    }) &&
    e.check_ins.last === null &&
    e.check_ins.streak_days === 0 &&
    e.check_ins.next_due_date === null &&
    e.check_ins.overdue === false &&
    e.check_ins.adherence_28d.overall_pct === null,
  e,
);
check(
  'no reports, no highlights, no bookings, no notifications; consent list is the DB’s',
  e.reports.total === 0 &&
    e.reports.items.length === 0 &&
    e.readings.highlights.length === 0 &&
    e.bookings.total === 0 &&
    e.bookings.items.length === 0 &&
    e.notifications.unread_count === null &&
    e.notifications.unread_tracked === false,
  e,
);
const kid2Notif = (
  await sql`SELECT count(*)::int AS n FROM notification_log WHERE profile_id=${KID2}::uuid AND COALESCE(metadata->>'audience','') <> 'care_team'`
)[0]?.n;
const kid2Consents = await sql`SELECT * FROM caregiver_consent WHERE profile_id=${KID2}::uuid`;
check(
  'notification counts and consent equal the tables',
  e.notifications.total_count === kid2Notif &&
    e.consent.verified === false &&
    e.consent.consents.length === kid2Consents.length,
  { api: e.notifications, db: kid2Notif },
);
check(
  'health map block: eight domains, all insufficient_data / no_data, nothing confirmed, baseline null',
  e.health_map.domains.length === 8 &&
    e.health_map.domains.every(
      (d: Json) =>
        d.baseline === null &&
        d.current.confirmed === false &&
        d.current.status === null &&
        d.current.state === 'no_data',
    ),
  e.health_map.domains[0],
);
const selfDash = await getD(SELF, ownerA.token);
check(
  'the account holder’s own profile works the same way (is_self true, relation self)',
  selfDash.status === 200 &&
    selfDash.body.data.profile.is_self === true &&
    selfDash.body.data.profile.id === SELF &&
    selfDash.body.data.profile.relation === 'self',
  selfDash.body.data?.profile,
);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('2. the rich profile: classification awaits the clinician, then the lead confirms (G106)');
r = await http(
  'POST',
  '/intake',
  ownerA.token,
  {
    conditions: ['type 2 diabetes'],
    symptoms: ['overweight', 'afternoon fatigue'],
    functional: { gripStrengthKg: 28, method: 'clinician_measured' },
  },
  AI,
  asProfile(KID1),
);
check('intake submitted by the owner (201)', r.status === 201, r.body);
const c1 = await classify(KID1);
await fresh();
r = await getD(KID1, ownerA.token);
let d1 = r.body.data as Json;
const awaitingDomains = d1.health_map.domains.filter(
  (d: Json) => d.current.state === 'awaiting_clinician_review',
);
check(
  'owner: classified domains are awaiting the clinician: no status, no score, nothing confirmed yet',
  r.status === 200 &&
    awaitingDomains.length >= 1 &&
    awaitingDomains.every(
      (d: Json) =>
        d.current.status === null && d.current.score === null && d.current.confirmed === false,
    ) &&
    d1.health_map.domains.every((d: Json) => d.baseline === null && d.trend_vs_baseline === null),
  awaitingDomains.map((d: Json) => d.current),
);
check(
  'owner: no AI result leaks anywhere: no classification id, no classification-only keys',
  !JSON.stringify(d1).includes(c1.id) &&
    keyDeep(d1, ['confirmed_state', 'lines', 'draft_items']).length === 0,
  keyDeep(d1, ['confirmed_state', 'lines', 'draft_items']),
);
check(
  'stage is still intake and no review is pending while only the AI has spoken (unless a suggestion waits: matches the DB rule)',
  d1.stage.key === 'intake' &&
    d1.stage.review_pending ===
      reviewPendingOf((await sql`SELECT * FROM rro_state WHERE profile_id=${KID1}::uuid`)[0]),
  d1.stage,
);
r = await http('GET', `/profiles/${KID1}/health-map`, p1.token);
const lead1 = r.body.data as Json;
check(
  'the care team (health map, care_team view) still sees the AI result: status and classification id',
  lead1.view === 'care_team' &&
    lead1.domains.some(
      (d: Json) =>
        d.current.classification_id === c1.id && d.current.status !== 'insufficient_data',
    ),
);

r = await http('POST', `/profiles/${KID1}/rro-state/confirm`, p1.token, {
  state: 'reverse',
  classificationId: c1.id,
  reason: 'Type 2 diabetes confirmed; starting the Reverse programme.',
});
check('the lead confirms Reverse with the classification (200)', r.status === 200, r.body);
r = await getD(KID1, ownerA.token);
d1 = r.body.data as Json;
const confirmedRows = await sql`SELECT * FROM rro_domain_state WHERE profile_id=${KID1}::uuid`;
check(
  'G106: after the lead’s confirm the confirmed status and score appear for the owner (equal to rro_domain_state)',
  confirmedRows.length >= 1 &&
    confirmedRows.every((row) => {
      const dom = d1.health_map.domains.find((x: Json) => x.domain === row.domain);
      return (
        dom.current.state === 'confirmed' &&
        dom.current.status === row.status &&
        dom.current.score === row.score &&
        dom.current.confirmed === true &&
        dom.current.awaiting_confirmation === false &&
        (dom.baseline?.status ?? null) === (row.baseline_status ?? null)
      );
    }),
  d1.health_map.domains.map((d: Json) => [d.domain, d.current]),
);
const [kid1State] = await sql`SELECT * FROM rro_state WHERE profile_id=${KID1}::uuid`;
check(
  'stage is Reverse (DB rro_state) with the plain label, goal and entered_at from the row',
  d1.stage.key === 'reverse' &&
    kid1State.current_state === 'reverse' &&
    d1.stage.label === STAGE.reverse &&
    d1.stage.goal === kid1State.goal &&
    iso(d1.stage.entered_at) === iso(kid1State.entered_at) &&
    d1.stage.review_pending === reviewPendingOf(kid1State),
  d1.stage,
);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section(
  '3. plan, tasks, check-ins, reports, readings, booking, flag: every section from real data',
);
const PLAN = {
  title: 'Metabolic reset, phase 1',
  summary: 'Food, movement and sleep.',
  items: [
    {
      item_key: 'metabolic_walk_after_meals',
      label: 'Walk after a main meal',
      category: 'movement',
      frequency: 'daily',
      target_count: 1,
    },
    {
      item_key: 'sleep_recovery_wind_down',
      label: 'Evening wind-down',
      category: 'sleep',
      frequency: 'daily',
      target_count: 1,
    },
    {
      item_key: 'nutrition_lifestyle_greens',
      label: 'Leafy greens',
      category: 'nutrition',
      frequency: 'weekly',
      target_count: 5,
    },
    {
      item_key: 'gut_review_call',
      label: 'Gut review call',
      category: 'review',
      frequency: 'custom',
      target_count: 1,
    },
  ],
};
r = await http('POST', `/profiles/${KID1}/care-plans`, p1.token, withUrgentLine(PLAN));
check('plan drafted by the lead (201)', r.status === 201, r.body);
const planId = r.body.data.id as string;
r = await http('POST', `/profiles/${KID1}/care-plans/${planId}/approve`, p1.token);
check('plan approved (200) and tasks are created from it', r.status === 200, r.body);
r = await http('POST', `/profiles/${KID1}/care-plan/draft`, p1.token, undefined, AI);
check(
  'the lead has a newer AI draft in progress (201): a working copy the owner must never see',
  r.status === 201,
  r.body,
);
const [draftV] = await sql`
  SELECT v.* FROM care_plan_versions v JOIN care_plans p ON p.id=v.care_plan_id
  WHERE p.profile_id=${KID1}::uuid ORDER BY v.version DESC LIMIT 1`;
const approvedLabels = new Set(PLAN.items.map((i) => i.label));
const draftOnlyLabels = (draftV.items as Json[])
  .map((i) => i.label as string)
  .filter((l) => !approvedLabels.has(l));
check(
  'DB: the newest plan version is a draft with lines of its own',
  draftV.status === 'draft' && draftOnlyLabels.length >= 1,
  {
    status: draftV.status,
    draftOnlyLabels,
  },
);

const mkCheckIn = (token: string, date: string | null, entries: Json[], extra: Json = {}) =>
  http('POST', `/profiles/${KID1}/check-ins`, token, {
    ...(date ? { check_in_date: date } : {}),
    entries,
    ...extra,
  });
r = await mkCheckIn(ownerA.token, today(-2), [
  { item_key: 'metabolic_walk_after_meals', done_count: 1 },
  { item_key: 'nutrition_lifestyle_greens', done_count: 1 },
]);
check('check-in two days ago (201)', r.status === 201, r.body);
r = await mkCheckIn(
  p1.token,
  today(-1),
  [{ item_key: 'metabolic_walk_after_meals', done_count: 1 }],
  { wellbeing_score: 3 },
);
check('check-in yesterday, by the clinician (201)', r.status === 201, r.body);
r = await mkCheckIn(
  ownerA.token,
  null,
  [
    { item_key: 'metabolic_walk_after_meals', done_count: 1 },
    { item_key: 'nutrition_lifestyle_greens', done_count: 1 },
    { item_key: 'gut_review_call', done_count: 1 },
  ],
  { wellbeing_score: 4, note: 'Felt good today.' },
);
check('check-in today (201)', r.status === 201, r.body);

// reports: four through the real flow, oldest sample date first
const LAB = (sample: string, hba1c: string, fbs: string) => [
  'City Diagnostics Laboratory',
  `Patient: Test Child    Sample date: ${sample}`,
  'Test Name                          Result   Unit     Reference Range',
  `HbA1c (Glycosylated Haemoglobin)   ${hba1c}      %        4.0 - 5.6`,
  `Fasting Blood Sugar                ${fbs}      mg/dL    70 - 100`,
];
const reportIds: string[] = [];
for (const [i, sample] of ['01/06/2026', '01/07/2026', '01/08/2026', '01/09/2026'].entries()) {
  const bytes = await pdf(LAB(sample, i === 3 ? '6.2' : '5.4', i === 3 ? '104' : '88'));
  const dec = await declareReport(AI, ownerA.token, KID1, bytes, 'application/pdf', {
    title: `Panel ${i + 1}`,
    fileName: 'panel.pdf',
    documentType: 'lab_report',
    reportedAt: `2026-0${6 + i}-01`,
  });
  const put = await putBytes(dec, bytes);
  await http('POST', `/reports/${dec.id}/complete`, ownerA.token, undefined, AI);
  const rep = await waitReport(AI, ownerA.token, dec.id);
  check(
    `report "Panel ${i + 1}" uploaded (PUT 200) and read`,
    put === 200 && rep?.processing_status === 'read',
    { put, rep },
  );
  reportIds.push(dec.id);
}
const latestReport = reportIds[3] as string;
r = await http('POST', `/reports/${latestReport}/extract`, ownerA.token, undefined, AI);
check(
  'readings extracted from the newest report (202, proposed)',
  r.status === 202 && r.body?.data?.readingsProposed >= 2,
  r.body,
);

await fresh();
r = await getD(KID1, ownerA.token);
d1 = r.body.data as Json;
check(
  'proposed readings are NOT highlights: nothing a clinician has not confirmed reaches the home screen',
  r.status === 200 && d1.sections_status.readings === 'ok' && d1.readings.highlights.length === 0,
  d1.readings,
);
r = await http('GET', `/reports/${latestReport}/readings`, ownerA.token, undefined, AI);
const proposed: Json[] = r.body.data;
const flaggedMarkers = proposed.filter(
  (x) => x.marker_code === 'hba1c' || x.marker_code === 'fasting_blood_sugar',
);
check(
  'the report holds HbA1c and fasting glucose readings, all proposed (the fake reader yields one set per page)',
  flaggedMarkers.length >= 2 &&
    new Set(flaggedMarkers.map((x) => x.marker_code)).size === 2 &&
    flaggedMarkers.every((x) => x.status === 'proposed'),
  proposed.map((x) => [x.marker_code, x.status]),
);
// Every reading of those two markers is confirmed: ai-content's "latest per marker" picks one of
// several identical-timestamp rows without preferring a confirmed one (G115), so confirming all
// keeps this suite about the dashboard.
for (const rd of flaggedMarkers) {
  r = await http('POST', `/readings/${rd.id}/confirm`, p1.token, undefined, AI);
  check(
    `the lead confirms ${rd.marker_code} page ${rd.page_number} (200)`,
    r.status === 200 && r.body?.data?.status === 'confirmed',
    r.body,
  );
}

// booking, through booking-service
const slotStart = new Date(Date.now() + 86_400_000);
r = await http(
  'POST',
  '/bookings',
  ownerA.token,
  {
    providerId: p1.credentialId,
    sessionType: 'consultation',
    startTime: slotStart.toISOString(),
    endTime: new Date(slotStart.getTime() + 3_600_000).toISOString(),
    timezone: 'Asia/Kolkata',
  },
  BOOKING,
  asProfile(KID1),
);
check('the family books the lead for KID1 (201)', r.status === 201, r.body);
const bookingId = r.body.data?.id as string;
r = await http(
  'POST',
  '/bookings',
  ownerA.token,
  {
    providerId: p1.credentialId,
    sessionType: 'consultation',
    startTime: new Date(Date.now() + 2 * 86_400_000).toISOString(),
    endTime: new Date(Date.now() + 2 * 86_400_000 + 3_600_000).toISOString(),
    timezone: 'Asia/Kolkata',
  },
  BOOKING,
  asProfile(KID2),
);
check(
  'and another booking for KID2 (201): it must never appear on KID1’s dashboard',
  r.status === 201,
  r.body,
);

// red flag + a clinician note: care-team-only material
r = await http('POST', `/profiles/${KID1}/red-flags`, p2.token, {
  flag: 'severe_hypertension',
  note: 'BP 190/120 at the clinic.',
});
check('p2 raises a red flag (201)', r.status === 201, r.body);
const flagId = r.body.data.id as string;
const NOTE = 'Lead note: dashboard secret fasting plan.';
r = await http('POST', `/profiles/${KID1}/clinician-notes`, p1.token, { body: NOTE });
check('the lead writes a clinician note (201)', r.status === 201, r.body);

await fresh();
const before = await snapshot(KID1);
const CID = `dash-${Date.now()}`;
r = await getD(KID1, ownerA.token, UP, { 'X-Correlation-ID': CID });
const after = await snapshot(KID1);
check(
  'the rich dashboard answers 200, view owner',
  r.status === 200 && r.body.data.view === 'owner',
  r.body,
);
const dash = r.body.data as Json;
check(
  'every section is ok on the rich profile',
  SECTIONS.every((s) => dash.sections_status[s] === 'ok') &&
    Object.keys(dash.unavailable_reasons).length === 0,
  { status: dash.sections_status, reasons: dash.unavailable_reasons },
);
check(
  'a GET changes nothing but the PHI log (only phi differs: the middleware row and the sections row)',
  Bun.deepEquals(changed(before, after), ['phi']) && after.phi - before.phi === 2,
  { changed: changed(before, after), delta: after.phi - before.phi },
);

// stage
check(
  'stage: review pending is true (an open red flag), as a boolean only; no reason, no flag text',
  dash.stage.key === 'reverse' &&
    dash.stage.review_pending === true &&
    typeof dash.stage.review_pending === 'boolean' &&
    reviewPendingOf((await sql`SELECT * FROM rro_state WHERE profile_id=${KID1}::uuid`)[0]) ===
      true,
  dash.stage,
);
// care team: names and roles only
const teamRows = await sql`
  SELECT m.role, m.is_lead, coalesce(p.display_name, p.business_name, u.first_name || ' ' || u.last_name) AS name
  FROM care_team_member m JOIN users u ON u.id=m.provider_user_id LEFT JOIN providers p ON p.user_id=m.provider_user_id
  WHERE m.profile_id=${KID1}::uuid AND m.status='active' ORDER BY m.is_lead DESC, m.created_at`;
check(
  'care team: exactly the active members (lead first), names and roles equal the tables; pending and removed seats are absent',
  teamRows.length === 2 &&
    dash.care_team.members.length === 2 &&
    dash.care_team.members.every(
      (m: Json, i: number) =>
        m.name === teamRows[i]?.name &&
        m.role === teamRows[i]?.role &&
        m.is_lead === teamRows[i]?.is_lead,
    ) &&
    dash.care_team.lead?.name === teamRows[0]?.name &&
    dash.care_team.lead?.role === 'lead' &&
    Object.keys(dash.care_team.members[0]).sort().join() === 'is_lead,name,role',
  { api: dash.care_team, db: teamRows },
);
// care plan
const [approvedV] =
  await sql`SELECT * FROM care_plan_versions WHERE care_plan_id=${planId}::uuid AND status='approved'`;
check(
  'care plan: the approved version (title, version, approved_at, item count) equals care_plan_versions; the draft is not it',
  dash.care_plan.status === 'approved' &&
    dash.care_plan.plan_id === planId &&
    dash.care_plan.version === approvedV.version &&
    dash.care_plan.title === approvedV.title &&
    iso(dash.care_plan.approved_at) === iso(approvedV.approved_at) &&
    dash.care_plan.items_count === (approvedV.items as Json[]).length &&
    dash.care_plan.items_count === 5 && // four plan items + the urgent-care line
    !dash.care_plan.next_items.some(
      (i: Json) => i.item_key === 'general_urgent_care_clinician_line',
    ),
  dash.care_plan,
);
// tasks
const et = await expectedTasks(KID1);
check(
  'tasks: counts equal the rebuild from care_plan_task + check-ins (1 due today, 1 upcoming, 2 done, 0 overdue)',
  Bun.deepEquals(dash.tasks.counts, et.counts) &&
    et.counts.due_today === 1 &&
    et.counts.upcoming === 1 &&
    et.counts.done === 2 &&
    et.counts.overdue === 0,
  { api: dash.tasks.counts, exp: et.counts },
);
check(
  'tasks: next (max 5) are the open ones in order, field by field (done / expected included)',
  Bun.deepEquals(dash.tasks.next, et.list.filter((t) => t.bucket !== 'done').slice(0, 5)) &&
    dash.tasks.next.length === 2,
  { api: dash.tasks.next, exp: et.list },
);
check(
  'care plan next_items: the open tasks (max 3) with key, label, frequency, target',
  Bun.deepEquals(
    dash.care_plan.next_items,
    et.list
      .filter((t) => t.bucket !== 'done')
      .slice(0, 3)
      .map((t) => ({
        item_key: t.item_key,
        label: t.label,
        frequency: t.frequency,
        target_count: t.target_count,
      })),
  ),
  dash.care_plan.next_items,
);
// check-ins
const eci = await expectedCheckIns(KID1);
check(
  'check-ins: last, streak (3), next due, overdue and 28-day adherence equal the rebuild from care_plan_check_in',
  Bun.deepEquals(dash.check_ins, eci) && eci.streak_days === 3 && eci.last?.wellbeing_score === 4,
  { api: dash.check_ins, exp: eci },
);
// reports
const dbReports = await aiDb`
  SELECT id, title, document_type, processing_status, coalesce(reported_at, created_at) AS d FROM documents
  WHERE profile_id=${KID1}::uuid AND owner_type='user' AND status <> 'deleted' ORDER BY coalesce(reported_at, created_at) DESC, created_at DESC`;
check(
  'reports: the three newest (of 4) with id, name, type, date, status, equal to the documents table; total 4',
  dash.reports.total === 4 &&
    dbReports.length === 4 &&
    dash.reports.items.length === 3 &&
    dash.reports.items.every(
      (x: Json, i: number) =>
        x.id === dbReports[i]?.id &&
        x.name === dbReports[i]?.title &&
        x.type === dbReports[i]?.document_type &&
        x.status === dbReports[i]?.processing_status &&
        iso(x.date) === iso(dbReports[i]?.d),
    ) &&
    dash.reports.items[0].id === latestReport,
  { api: dash.reports, db: dbReports.map((x) => x.id) },
);
// readings highlights
r = await http('GET', `/profiles/${KID1}/benchmarks`, ownerA.token, undefined, AI);
const bench: Json = r.body.data;
const marks: Json[] = bench.panels.flatMap((p: Json) => p.markers);
const wanted = marks.filter(
  (m) => m.provisional === false && m.benchmark?.tier && m.benchmark.tier !== 'optimal',
);
const hiDb =
  await aiDb`SELECT id, status, marker_code, value FROM biomarker_readings WHERE id = ANY(${dash.readings.highlights.map((h: Json) => h.reading_id)}::uuid[])`;
check(
  'readings: the confirmed, flagged readings only (HbA1c and glucose confirmed by the lead), tier and value equal ai-content’s own benchmarks answer',
  wanted.length >= 1 &&
    dash.readings.highlights.length === Math.min(5, wanted.length) &&
    dash.readings.highlights.every((h: Json) => {
      const m = wanted.find((x) => x.id === h.reading_id);
      return (
        m &&
        h.tier === m.benchmark.tier &&
        h.value === m.value &&
        h.marker_code === m.marker_code &&
        h.report_id === latestReport
      );
    }),
  {
    api: dash.readings.highlights,
    marks: marks.map((m) => [m.marker_code, m.provisional, m.status, m.benchmark?.tier]),
  },
);
check(
  'DB: every highlight is a confirmed reading row with the same marker and value',
  hiDb.length === dash.readings.highlights.length &&
    hiDb.every((row) => {
      const h = dash.readings.highlights.find((x: Json) => x.reading_id === row.id);
      return (
        row.status === 'confirmed' &&
        row.marker_code === h.marker_code &&
        Number(row.value) === h.value
      );
    }),
  hiDb,
);
// bookings
const dbBook =
  await bookingDb`SELECT * FROM bookings WHERE profile_id=${KID1}::uuid AND status IN ('pending','confirmed') AND start_time >= now() ORDER BY start_time`;
check(
  'bookings: exactly KID1’s upcoming booking (not KID2’s), fields equal the bookings table; total 1',
  dash.bookings.total === 1 &&
    dbBook.length === 1 &&
    dash.bookings.items.length === 1 &&
    dash.bookings.items[0].id === bookingId &&
    dash.bookings.items[0].id === dbBook[0]?.id &&
    dash.bookings.items[0].status === dbBook[0]?.status &&
    iso(dash.bookings.items[0].start_time) === iso(dbBook[0]?.start_time) &&
    dash.bookings.items[0].provider_id === dbBook[0]?.provider_id,
  { api: dash.bookings, db: dbBook.length },
);
check(
  'bookings: no meeting link, no price, no notes in the one-line item',
  !('meeting_link' in dash.bookings.items[0]) &&
    !('price' in dash.bookings.items[0]) &&
    !('notes' in dash.bookings.items[0]),
);
// notifications
const [nRow] =
  await sql`SELECT count(*)::int AS total, count(*) FILTER (WHERE created_at >= now() - interval '7 days')::int AS recent FROM notification_log WHERE profile_id=${KID1}::uuid AND COALESCE(metadata->>'audience','') <> 'care_team'`;
const [nHidden] =
  await sql`SELECT count(*)::int AS n FROM notification_log WHERE profile_id=${KID1}::uuid AND COALESCE(metadata->>'audience','') = 'care_team'`;
check(
  'notifications: counts equal the family-visible rows (audience care_team rows are not counted); unread is honestly null (nothing tracks reads)',
  dash.notifications.total_count === nRow?.total &&
    dash.notifications.recent_count === nRow?.recent &&
    dash.notifications.unread_count === null &&
    dash.notifications.unread_tracked === false,
  { api: dash.notifications, db: nRow, hiddenRows: nHidden?.n },
);
check(
  'DB: the red flag put at least one care-team-audience notification row on the profile, and the owner count excludes it',
  (nHidden?.n ?? 0) >= 1,
  nHidden,
);
// consent
const consentRows =
  await sql`SELECT * FROM caregiver_consent WHERE profile_id=${KID1}::uuid ORDER BY updated_at DESC`;
check(
  'consent: every caregiver_consent row of the profile (type, status, granted_at), verified false (self-attested)',
  dash.consent.verified === false &&
    dash.consent.consents.length === consentRows.length &&
    consentRows.length >= 1 &&
    dash.consent.consents.every(
      (c: Json, i: number) =>
        c.consent_type === consentRows[i]?.consent_type &&
        c.status === consentRows[i]?.status &&
        iso(c.granted_at) === iso(consentRows[i]?.granted_at),
    ),
  dash.consent,
);
// health map = the owner view of the health-map route
r = await http('GET', `/profiles/${KID1}/health-map`, ownerA.token);
const hm = r.body.data as Json;
check(
  'health map block equals GET /profiles/{id}/health-map for the owner (overall, domains, sections_status), view owner',
  hm.view === 'owner' &&
    Bun.deepEquals(dash.health_map.overall, hm.overall) &&
    Bun.deepEquals(dash.health_map.domains, hm.domains) &&
    Bun.deepEquals(dash.health_map.sections_status, hm.sections_status) &&
    dash.health_map.domains.length === 8,
  { dash: dash.health_map.overall, hm: hm.overall },
);
// profile header
const [kid1Row] = await sql`SELECT * FROM profiles WHERE id=${KID1}::uuid`;
check(
  'profile header equals the profiles row; no date of birth, no phone, no email',
  dash.profile.id === KID1 &&
    dash.profile.display_name === `${kid1Row.first_name} ${kid1Row.last_name}` &&
    dash.profile.relation === kid1Row.relation &&
    !keyDeep(dash, ['date_of_birth_encrypted', 'phone_encrypted', 'phone_hash', 'email']).length,
  dash.profile,
);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('4. the owner never sees the care team’s material');
const text = JSON.stringify(dash);
check(
  'key absence: no flag keys or lists, no review_required, no reassessment, no outcome review, no draft items, no evidence lines',
  keyDeep(dash, [
    'open_flags',
    'flag_key',
    'review_required',
    'reassessment_pending',
    'reassessments',
    'outcome_reviews',
    'outcome_review',
    'draft_items',
    'lines',
    'notes',
    'clinician_notes',
    'set_by',
    'suggested_state',
    'next_review_counted_from',
  ]).length === 0,
  keyDeep(dash, [
    'open_flags',
    'flag_key',
    'review_required',
    'reassessment_pending',
    'reassessments',
    'outcome_reviews',
    'outcome_review',
    'draft_items',
    'lines',
    'notes',
    'clinician_notes',
    'set_by',
    'suggested_state',
    'next_review_counted_from',
  ]),
);
check(
  'text absence: not the flag key, the flag note, the flag id, the clinician note, the draft-only plan lines, the lead’s user id',
  !text.includes('severe_hypertension') &&
    !text.includes('BP 190/120') &&
    !text.includes(flagId) &&
    !text.includes(NOTE) &&
    draftOnlyLabels.every((l) => !text.includes(l)) &&
    !text.includes(p1.userId),
);
check(
  'overall.open_flag_count is the NUMBER of open flags (1), as the health map owner view gives it',
  dash.health_map.overall.open_flag_count === 1 && !('open_flags' in dash.health_map.overall),
);
check(
  'sections_status has exactly the owner sections (no reassessment / outcome review section exists)',
  Object.keys(dash.sections_status).sort().join() === [...SECTIONS].sort().join(),
);

// the flag is cleared: review pending falls back to false
r = await http('POST', `/profiles/${KID1}/red-flags/${flagId}/clear`, p1.token, {
  note: 'Repeat BP 128/80.',
});
check('the lead clears the flag (200)', r.status === 200, r.body);
r = await getD(KID1, ownerA.token);
const [afterClear] = await sql`SELECT * FROM rro_state WHERE profile_id=${KID1}::uuid`;
check(
  'review pending follows the state row after the clear (DB rule), and the flag count is 0',
  r.body.data.stage.review_pending === reviewPendingOf(afterClear) &&
    r.body.data.health_map.overall.open_flag_count === 0,
  { api: r.body.data.stage, db: afterClear.review_required },
);

r = await http('GET', `/profiles/${KID1}/case`, p1.token);
check(
  'the same lead reads the case detail (200): the clinician view lives elsewhere',
  r.status === 200,
  r.status,
);

// Tokens that DO hold dashboard:read for the providers, so the refusals below come from the service's
// own judgement of the relationship (a provider role alone has no dashboard:read and would stop at
// the permission gate). Each token comes from a real re-login; the original provider tokens die at the
// role change, so this comes after the last clinical call.
const pTok: Record<string, string> = {};
for (const [k, who] of [
  ['p1', p1],
  ['p2', p2],
  ['p4', p4],
  ['pPend', pPend],
  ['pGone', pGone],
] as const)
  pTok[k] = await withPermissions(sup, who.account, ['dashboard:read'], 'dash');

r = await getD(KID1, pTok.p1 as string);
check(
  'the active lead (holding dashboard:read): 403 FORBIDDEN, the care team has the case detail and the health map',
  r.status === 403 && r.body.error.code === 'FORBIDDEN',
  r.body,
);
r = await getD(KID1, pTok.p2 as string);
check('an active doctor (holding dashboard:read): 403', r.status === 403, r.body);
r = await getD(KID1, admin.token);
check('an admin without a seat: 403', r.status === 403, r.body);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('5. the account dashboard: the profile switcher');
await fresh();
async function expectedLine(pid: string, row: Json) {
  const et2 = await expectedTasks(pid);
  const [st] = await sql`SELECT * FROM rro_state WHERE profile_id=${pid}::uuid`;
  const ci = await expectedCheckIns(pid);
  const open = et2.list.filter((t) => t.bucket !== 'done')[0];
  return {
    profile_id: pid,
    display_name: `${row.first_name} ${row.last_name}`.trim(),
    relation: row.relation,
    is_self: row.is_self,
    stage: { key: st.current_state, label: STAGE[st.current_state] },
    review_pending: reviewPendingOf(st),
    next_task: open ? { item_key: open.item_key, label: open.label, bucket: open.bucket } : null,
    task_counts: {
      overdue: et2.counts.overdue,
      due_today: et2.counts.due_today,
      upcoming: et2.counts.upcoming,
    },
    last_check_in_date: ci.last?.check_in_date ?? null,
    check_in_overdue: ci.overdue,
  };
}
async function accountExpected(authCredential: string) {
  const rows = await sql`
    SELECT p.* FROM profiles p JOIN users u ON u.id=p.account_user_id
    WHERE u.auth_id=${authCredential}::uuid AND p.status='active' ORDER BY p.is_self DESC, p.created_at, p.id`;
  return Promise.all(rows.map((row) => expectedLine(row.id, row)));
}
const cid2 = `dashacc-${Date.now()}`;
r = await http('GET', ACC, ownerA.token, undefined, UP, { 'X-Correlation-ID': cid2 });
check(
  'ownerA reads the account dashboard (200)',
  r.status === 200 && r.body.success === true,
  r.body,
);
const acc = r.body.data as Json;
const expA = await accountExpected(ownerA.credentialId);
check(
  'it lists exactly the account’s active profiles (self first), each one-line status equal to the rebuild: stage, review pending, next task, task counts, last check-in, overdue',
  acc.profiles.length === expA.length &&
    [SELF, KID1, KID2, KID3].every((id) => acc.profiles.some((p: Json) => p.profile_id === id)) &&
    acc.profiles
      .map((p: Json) => p.profile_id)
      .sort()
      .join() ===
      expA
        .map((p) => p.profile_id)
        .sort()
        .join() &&
    acc.profiles[0].is_self === true &&
    Bun.deepEquals(acc.profiles, expA),
  { api: acc.profiles, exp: expA },
);
const k1 = acc.profiles.find((p: Json) => p.profile_id === KID1);
check(
  'KID1’s line: Reverse, a pending review is false after the clear, next task is the due-today one, 1 due / 1 upcoming, last check-in today',
  k1.stage.key === 'reverse' &&
    k1.next_task.bucket === 'due_today' &&
    k1.task_counts.due_today === 1 &&
    k1.task_counts.upcoming === 1 &&
    k1.last_check_in_date === today(),
  k1,
);
const k2 = acc.profiles.find((p: Json) => p.profile_id === KID2);
check(
  'KID2’s line is empty, not an error: intake, nothing due, no check-in',
  k2.next_task === null &&
    k2.last_check_in_date === null &&
    k2.task_counts.due_today === 0 &&
    k2.check_in_overdue === false,
  k2,
);
check(
  'sections_status is ok everywhere and there are no unavailable reasons',
  Object.values(acc.sections_status).every((s) => s === 'ok') &&
    Object.keys(acc.unavailable_reasons).length === 0,
  acc.sections_status,
);
check(
  'no PHI beyond the line: no flag, no note, no report, no reading in the switcher',
  !JSON.stringify(acc).includes('severe_hypertension') &&
    keyDeep(acc, ['readings', 'reports', 'notes', 'open_flags']).length === 0,
);
// consistency with the per-profile dashboards ("switching profile ids")
let consistent = true;
for (const line of acc.profiles) {
  const one = await getD(line.profile_id, ownerA.token);
  const o = one.body.data;
  if (
    one.status !== 200 ||
    o.profile.id !== line.profile_id ||
    o.stage.key !== line.stage.key ||
    o.stage.review_pending !== line.review_pending ||
    (o.check_ins.last?.check_in_date ?? null) !== line.last_check_in_date ||
    o.check_ins.overdue !== line.check_in_overdue ||
    o.tasks.counts.due_today !== line.task_counts.due_today ||
    o.tasks.counts.upcoming !== line.task_counts.upcoming ||
    o.tasks.counts.overdue !== line.task_counts.overdue ||
    (o.tasks.next[0]?.item_key ?? null) !== (line.next_task?.item_key ?? null)
  )
    consistent = false;
}
check(
  'switching profile: each per-profile dashboard agrees with its line in the list (stage, review, tasks, check-in)',
  consistent,
);
// isolation
r = await getAcc(ownerB.token);
const expB = await accountExpected(ownerB.credentialId);
check(
  'another account sees only its own two profiles, none of ownerA’s, equal to the rebuild',
  r.status === 200 &&
    r.body.data.profiles.length === 2 &&
    r.body.data.profiles
      .map((p: Json) => p.profile_id)
      .sort()
      .join() === [BSELF, BKID].sort().join() &&
    !r.text.includes(KID1) &&
    Bun.deepEquals(r.body.data.profiles, expB),
  r.body,
);
r = await getAcc(pX.token);
check('a plain provider token has no dashboard:read: 403', r.status === 403, r.body);
// audit
const accRows =
  await sql`SELECT * FROM phi_access_log WHERE correlation_id=${cid2} AND action='dashboard.account.read'`;
check(
  'PHI audit: one account.read row per profile listed (one per listed profile), each naming the sections and the count; actor is ownerA',
  accRows.length === expA.length &&
    accRows
      .map((x) => x.profile_id)
      .sort()
      .join() ===
      expA
        .map((p) => p.profile_id)
        .sort()
        .join() &&
    accRows.every(
      (x) =>
        x.actor_id === ownerA.credentialId &&
        x.success === true &&
        x.resource_type === 'dashboard' &&
        x.detail.profiles_listed === expA.length &&
        x.detail.sections_status.profiles === 'ok',
    ),
  accRows.length,
);
// N+1: ten more profiles on one account, same answer shape, and the list is still one call
const ownerBig = await register('ownerBig', 'dash');
const bigIds: string[] = [];
for (let i = 0; i < 10; i++) bigIds.push(await mk(ownerBig.token, `Big${i}`));
const t0 = Date.now();
r = await getAcc(ownerBig.token);
const ms = Date.now() - t0;
const expBig = await accountExpected(ownerBig.credentialId);
check(
  'eleven profiles on one account: all listed in ONE call, equal to the rebuild (a fixed query set: profiles, stages, tasks, recent check-ins, last check-ins)',
  r.status === 200 &&
    r.body.data.profiles.length === 11 &&
    Bun.deepEquals(r.body.data.profiles, expBig),
  { n: r.body.data?.profiles?.length, ms },
);
check(
  'and it is fast: under 1.5 s on a laptop for eleven profiles (informational budget, not the p95 target)',
  ms < 1500,
  ms,
);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('6. negatives: 401 / 403 / 404 / 400 / revoked');
await fresh();
for (const [name, path] of [
  ['profile', DASH(KID1)],
  ['account', ACC],
] as const) {
  r = await http('GET', path, null);
  check(`no token: 401 (${name})`, r.status === 401, r.body);
  r = await http('GET', path, 'not.a.token');
  check(`a garbage token: 401 (${name})`, r.status === 401, r.body);
  r = await http('GET', path, limitedToken);
  check(
    `a token without dashboard:read: 403 (${name})`,
    r.status === 403 && r.body.error.code === 'FORBIDDEN',
    r.body,
  );
}
r = await http('GET', `${DASH(KID1)}/`, null);
check('the trailing-slash path without a token is 401, not a leak', r.status === 401, r.status);
r = await getD(KID1, ownerB.token);
check(
  'cross-tenant: ownerB on ownerA’s profile: 404, never 403',
  r.status === 404 && !r.text.includes(kid1Row.first_name),
  r.body,
);
r = await getD(BKID, ownerA.token);
check('cross-tenant the other way: ownerA on ownerB’s profile: 404', r.status === 404, r.body);
r = await getD(crypto.randomUUID(), ownerA.token);
check('an unknown profile id: 404 (indistinguishable)', r.status === 404, r.body);
r = await getD(KID1, pTok.p4 as string);
check('a provider with no seat (holding dashboard:read): 404', r.status === 404, r.body);
r = await getD(KID1, pTok.pPend as string);
check('a pending-consent seat: 404, no standing yet', r.status === 404, r.body);
r = await getD(KID1, pTok.pGone as string);
check('a removed member: 404', r.status === 404, r.body);
r = await getAcc(pTok.p4 as string);
check(
  'a provider holding dashboard:read lists only their own account (never KID1)',
  r.status === 200 && !r.text.includes(KID1),
  r.body,
);
r = await getD('not-a-uuid', ownerA.token);
check('a profile id that is not a UUID: 400', r.status === 400, r.body);
r = await getD(`${KID1}x`, ownerA.token);
check('a profile id with trailing junk: 400', r.status === 400, r.body);
r = await http('GET', `${DASH(KID1)}?view=care_team`, ownerA.token);
check(
  'an unknown query parameter is refused (400), so `view=care_team` cannot ask for another view',
  r.status === 400 && r.body.error.code === 'VALIDATION_ERROR',
  r.body,
);
r = await http('GET', `${ACC}?profile=${KID1}`, ownerA.token);
check('an unknown query parameter on the account route: 400', r.status === 400, r.body);
r = await http('POST', DASH(KID1), ownerA.token, {});
check(
  'no write verbs: POST is not a route (404/405)',
  r.status === 404 || r.status === 405,
  r.status,
);
// inactive profile
r = await deactivateProfile(ownerA.token, KID3);
check('the owner deactivates KID3 (200)', r.status === 200, r.body);
r = await getD(KID3, ownerA.token);
check('an inactive profile: 404 for its owner', r.status === 404, r.body);
r = await getAcc(ownerA.token);
check(
  'and it drops out of the account list (one fewer)',
  r.status === 200 &&
    r.body.data.profiles.length === expA.length - 1 &&
    !r.body.data.profiles.some((p: Json) => p.profile_id === KID3),
  r.body.data?.profiles?.map((p: Json) => p.profile_id),
);
// revoked token via real logout
await expectRevoked(ownerA, 'GET', DASH(KID1));
await expectRevoked(ownerA, 'GET', ACC);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('7. rate limit: 60 a minute per account, shared by both routes');
let got429 = 0;
for (let i = 1; i <= 70; i++) {
  const rr = await getAcc(ownerRL.token);
  if (rr.status === 429) {
    got429 = i;
    break;
  }
}
check(
  'the account route is rate limited (429 within 70 calls, after 60)',
  got429 > 0 && got429 <= 62,
  got429,
);
r = await getD(RLSELF, ownerRL.token);
check(
  'the same window covers the per-profile route (429, RATE_LIMITED)',
  r.status === 429 && r.body.error.code === 'RATE_LIMITED',
  r.body,
);
r = await getAcc(ownerA.token);
check('the limiter is per account: another account is unaffected', r.status === 200, r.status);
await clearRateLimit('dashboard', ownerRL.credentialId);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('8. PHI audit');
const rows =
  await sql`SELECT * FROM phi_access_log WHERE profile_id=${KID1}::uuid AND resource_type='dashboard' ORDER BY occurred_at`;
const mid = rows.filter((x) => x.action === 'dashboard.access');
const sec = rows.filter((x) => x.action === 'dashboard.read.sections');
check(
  'every request has a middleware row (purpose care_delivery, GET, path under the profile); the 200s and the refusals are both there',
  mid.length >= 10 &&
    mid.every(
      (x) =>
        x.purpose === 'care_delivery' &&
        x.method === 'GET' &&
        x.path.startsWith(`/profiles/${KID1}/dashboard`),
    ) &&
    mid.some((x) => x.status_code === 200 && x.success) &&
    mid.some((x) => x.status_code === 403 && !x.success) &&
    mid.some((x) => x.status_code === 404 && !x.success),
  mid.map((x) => x.status_code),
);
const mine = sec.find((x) => x.correlation_id === CID);
check(
  'the successful read has a sections row: actor ownerA, view owner, sections_returned lists the eleven sections, sections_status equals the response',
  !!mine &&
    mine.actor_id === ownerA.credentialId &&
    mine.detail.view === 'owner' &&
    mine.detail.sections_returned.length === SECTIONS.length &&
    SECTIONS.every((s) => mine.detail.sections_returned.includes(s)) &&
    Bun.deepEquals(mine.detail.sections_status, dash.sections_status),
  mine?.detail,
);
check(
  'refusals leave no sections row (the 403/404 callers have none): sections rows exist only for 200s',
  sec.every((x) => x.status_code === 200 && x.success),
);
const aiLog = await aiDb`SELECT 1 FROM phi_access_log WHERE path LIKE '%/dashboard%'`.catch(
  () => [],
);
check('ai-content logged no dashboard access (the route is user-provider’s)', aiLog.length === 0);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('9. ai-content down: what user-provider holds is kept, the rest says why');
dead.ai = await spawnUp(DEAD_AI_PORT, { AI_CONTENT_SERVICE_URL: 'http://localhost:1' });
dead.bk = await spawnUp(DEAD_BK_PORT, { BOOKING_SERVICE_URL: 'http://localhost:1' });
await fresh();
r = await getD(KID1, ownerA.token, DEAD_AI);
const dd = r.body.data as Json;
check(
  'the degraded instance answers 200, view owner',
  r.status === 200 && dd.view === 'owner',
  r.body,
);
check(
  'reports and readings are unavailable with a reason code each, and null; health_map is unavailable with its reason',
  dd.sections_status.reports === 'unavailable' &&
    dd.sections_status.readings === 'unavailable' &&
    dd.sections_status.health_map === 'unavailable' &&
    typeof dd.unavailable_reasons.reports === 'string' &&
    typeof dd.unavailable_reasons.readings === 'string' &&
    typeof dd.unavailable_reasons.health_map === 'string' &&
    dd.reports === null &&
    dd.readings === null,
  { status: dd.sections_status, reasons: dd.unavailable_reasons },
);
check(
  'every section user-provider and booking-service hold is still ok: stage, care team, care plan, tasks, check-ins, bookings, notifications, consent',
  [
    'stage',
    'care_team',
    'care_plan',
    'tasks',
    'check_ins',
    'bookings',
    'notifications',
    'consent',
  ].every((s) => dd.sections_status[s] === 'ok'),
  { status: dd.sections_status, reasons: dd.unavailable_reasons },
);
check(
  'and they equal the live answer (stage, team, plan, tasks, check-ins, bookings, consent)',
  Bun.deepEquals(dd.stage, dash.stage) ===
    (reviewPendingOf(afterClear) === dash.stage.review_pending) &&
    Bun.deepEquals(dd.care_team, dash.care_team) &&
    Bun.deepEquals(dd.care_plan, dash.care_plan) &&
    Bun.deepEquals(dd.tasks, dash.tasks) &&
    Bun.deepEquals(dd.bookings, dash.bookings) &&
    Bun.deepEquals(dd.consent, dash.consent),
);
check(
  'the health map block keeps what is local (baseline, confirmed status for the owner) and marks the classification, basis and history unavailable inside it',
  dd.health_map.sections_status.classification === 'unavailable' &&
    dd.health_map.sections_status.domain_state === 'ok' &&
    dd.health_map.domains.every(
      (d: Json) => d.baseline === null || d.baseline.status !== undefined,
    ) &&
    dd.health_map.domains.some(
      (d: Json) => d.current.state === 'confirmed' && d.current.status !== null,
    ),
  dd.health_map.sections_status,
);
r = await getD(KID2, ownerA.token, DEAD_AI);
check(
  'an empty profile degrades the same way (200, not an error)',
  r.status === 200 && r.body.data.sections_status.stage === 'ok',
  r.body,
);
r = await getAcc(ownerA.token, DEAD_AI);
check(
  'the account list needs no ai-content: 200, all sections ok',
  r.status === 200 && Object.values(r.body.data.sections_status).every((s) => s === 'ok'),
  r.body,
);
check(
  'refusals are unchanged on the degraded instance: another account 404, a lead 403',
  (await getD(KID1, ownerB.token, DEAD_AI)).status === 404 &&
    (await getD(KID1, pTok.p1 as string, DEAD_AI)).status === 403,
);

section('9b. booking-service down');
r = await getD(KID1, ownerA.token, DEAD_BK);
const db2 = r.body.data as Json;
check(
  'only bookings is unavailable (with a reason); reports and readings still come from ai-content (200)',
  r.status === 200 &&
    db2.sections_status.bookings === 'unavailable' &&
    typeof db2.unavailable_reasons.bookings === 'string' &&
    db2.bookings === null &&
    db2.sections_status.reports === 'ok' &&
    db2.sections_status.readings === 'ok' &&
    Bun.deepEquals(db2.reports, dash.reports) &&
    Bun.deepEquals(db2.readings, dash.readings),
  { status: db2.sections_status, reasons: db2.unavailable_reasons },
);

// ═════════════════════════════════════════════════════════════════════════════════════════════
await fresh();
await finish(stopDead);
