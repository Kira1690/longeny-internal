/**
 * RRO Health Map (V-W13-5): framework section 14 (baseline / current / 90 days / goal per domain, with
 * why / working on / next), section 3 (baseline from the first physician-confirmed status), section 6
 * (the four inputs behind the evidence). Diagram "8 Delivery & monitoring" and "9 Review, adjust &
 * optimise". Under the testing improvement principle (prep/testing/README.md): zero mock, zero stub,
 * zero seeding.
 *
 * Every actor, profile and row is created through the real routes: accounts register and log in through
 * auth-service; providers are verified by an admin and get the provider role from the seeded super
 * admin; profiles come from POST /profiles; the team is proposed by the lead and confirmed by the
 * account holder; the intake is the real POST /intake; classifications are the real
 * /rro/domain-classification route; the baseline comes from the lead's real confirm; plans, drafts,
 * check-ins and red flags use their real routes. No token is signed here and no state row is inserted.
 * Direct SQL is READ-ONLY verification, three constraint/trigger probes on the append-only goal table
 * (each commented), and the cleanup of this run's own ai-content rows.
 *
 * What it does NOT drive: the 90 Days cell with history. A classification cannot be made 90 days old
 * through the API and a public route has no clock, so the picker's whole rule is proved as a pure
 * function in health-map.test.ts; here only the `not_enough_history` path is proved end to end (and
 * verified against the stored classifications).
 *
 * The "ai-content down" cases run against a second user-provider this suite starts itself on
 * HM_DEAD_UP_PORT (default 3215) whose AI_CONTENT_SERVICE_URL points at a closed port; it is stopped
 * (by its own handle) at the end.
 *
 * Run:
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3211 TEST_BASE_URL=http://localhost:3212 BOOKING_URL=http://localhost:3213 \
 *     AI_CONTENT_URL=http://localhost:3214 bun run apps/user-provider-service/test/health-map.e2e.ts
 * (auth with LOGIN_RATE_LIMIT_MAX=1000, ai-content with REPORT_OCR_PROVIDER=fake REPORT_READER_POLL_MS=300,
 * peers via AUTH_SERVICE_URL / USER_PROVIDER_SERVICE_URL / AI_CONTENT_SERVICE_URL / BOOKING_SERVICE_URL.)
 */
import { withUrgentLine } from '../../../testing/real-api.js';
import {
  http,
  AI,
  AUTH,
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
  hmac,
  loginSuperAdmin,
  makeAdmin,
  makeProvider,
  malformedJson,
  register,
  requireServices,
  section,
  core as sql,
  withPermissions,
} from '../../../testing/real-api.js';

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
  ['ai-content', AI],
]);
const aiDb = db('AI_CONTENT_DATABASE_URL');
const AFTER_DAYS = Number(process.env.CHECKIN_REMINDER_AFTER_DAYS ?? 2);
const asProfile = (pid: string) => ({ 'X-Active-Profile-Id': pid });
const iso = (d: unknown) => (d ? new Date(d as string | Date).toISOString() : null);
const sleep = (ms: number) => Bun.sleep(ms);
let r: Awaited<ReturnType<typeof http>>;

const DOMAINS = [
  'metabolic',
  'cardiovascular',
  'liver',
  'gut',
  'muscle_function',
  'brain_mental',
  'sleep_recovery',
  'nutrition_lifestyle',
];

// ── a second user-provider whose ai-content is unreachable (started and stopped by this suite) ──
const DEAD_PORT = Number(process.env.HM_DEAD_UP_PORT ?? 3215);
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
  await sleep(500);
}
const stopDead = async () => {
  deadProc.kill();
};

// ── fixture, through real routes ─────────────────────────────────────────────────────────────
section('setup through real routes');
const sup = await loginSuperAdmin();
const ownerA = await register('ownerA', 'hmap');
const ownerB = await register('ownerB', 'hmap');
const admin = await makeAdmin('admin', 'hmap');
const p1 = await makeProvider('p1', 'hmap', { superToken: sup }); // lead
const p2 = await makeProvider('p2', 'hmap', { superToken: sup }); // doctor
const p3 = await makeProvider('p3', 'hmap', { superToken: sup }); // lead of ownerB's profile
const p4 = await makeProvider('p4', 'hmap', { superToken: sup }); // no seat anywhere
const pPend = await makeProvider('pend', 'hmap', { superToken: sup }); // proposed, never consented
const pGone = await makeProvider('gone', 'hmap', { superToken: sup }); // removed
const limited = await register('limited', 'hmap');
const limitedToken = await withPermissions(sup, limited, ['profiles:read'], 'hmap');

const mk = async (token: string, label: string) =>
  (
    await createProfile(token, {
      relation: 'father',
      firstName: `${label}${Date.now()
        .toString(36)
        .replace(/[^a-z]/g, 'x')}`,
      lastName: 'Healthmapper',
    })
  ).id as string;
const HM = await mk(ownerA.token, 'Mapa'); // the rich profile
const EMPTY = await mk(ownerA.token, 'Blank'); // nothing ever recorded
const NOCLS = await mk(ownerA.token, 'Nocls'); // confirmed by the lead with no classification
const INACT = await mk(ownerA.token, 'Gone'); // deactivated later
const RL = await mk(ownerA.token, 'Limit');
const PB = await mk(ownerB.token, 'Other'); // ownerB's; p3 leads

const seat: Record<string, string> = {};
for (const pid of [HM, EMPTY, NOCLS, INACT])
  seat[pid] = await addTeamMember(pid, p1, 'lead', admin.token, ownerA.token);
seat[`${HM}:p2`] = await addTeamMember(HM, p2, 'doctor', p1.token, ownerA.token);
seat[`${HM}:gone`] = await addTeamMember(HM, pGone, 'coach', p1.token, ownerA.token);
r = await http('DELETE', `/profiles/${HM}/care-team/${seat[`${HM}:gone`]}`, ownerA.token);
check('fixture: the owner removes pGone from HM', r.status === 200, r.body);
r = await http('POST', `/profiles/${HM}/care-team`, p1.token, {
  providerId: pPend.providerId,
  role: 'coach',
});
check(
  'fixture: pPend is proposed on HM and never consents (pending seat)',
  r.status === 201,
  r.body,
);
seat[PB] = await addTeamMember(PB, p3, 'lead', admin.token, ownerB.token);

const everyone = [ownerA, ownerB, admin, p1, p2, p3, p4, pPend.account, pGone.account, limited];
const fresh = () => Promise.all(everyone.map((a) => clearRateLimit('health-map', a.credentialId)));

// ── database readers (read-only) ─────────────────────────────────────────────────────────────
const HMAP = (pid: string) => `/profiles/${pid}/health-map`;
const GOALP = (pid: string, d: string) => `${HMAP(pid)}/goals/${d}`;
const getMap = (pid: string, token: string, base = UP) =>
  http('GET', HMAP(pid), token, undefined, base);
const todayStr = () => new Date().toISOString().slice(0, 10);
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

async function latestCls(pid: string) {
  const [row] =
    await aiDb`SELECT * FROM rro_classifications WHERE profile_id=${pid}::uuid AND domain_scores IS NOT NULL AND refused_reason IS NULL ORDER BY created_at DESC, id DESC LIMIT 1`;
  return row as Json | undefined;
}
async function obsDays(pid: string): Promise<number> {
  // ai-content's own internal route (HMAC), the single source of the observation period
  const res = await hmac(
    'GET',
    `/internal/profiles/${pid}/classifications?limit=1`,
    undefined,
    { service: 'user-provider-service' },
    AI,
  );
  return res.body.data.config.observation_period_days as number;
}
const RANK: Record<string, number> = { optimise: 0, restore: 1, reverse: 2, acute: 3 };
const trendOf = (b: string | null, c: string | null) => {
  if (!b || !c || RANK[b] === undefined || RANK[c] === undefined) return null;
  return RANK[c] < RANK[b] ? 'improved' : RANK[c] > RANK[b] ? 'worse' : 'unchanged';
};

/** Everything the health map says, rebuilt from the tables and ai-content's stored classification. */
async function expectedMap(pid: string, view: 'owner' | 'care_team', aiUp = true): Promise<Json> {
  const team = view === 'care_team';
  const states = await sql`SELECT * FROM rro_domain_state WHERE profile_id=${pid}::uuid`;
  const goals = await sql`SELECT * FROM profile_domain_goal_current WHERE profile_id=${pid}::uuid`;
  const tasks =
    await sql`SELECT * FROM care_plan_task WHERE profile_id=${pid}::uuid AND status='active' ORDER BY item_key`;
  const cis =
    await sql`SELECT check_in_date::text AS d, entries FROM care_plan_check_in WHERE profile_id=${pid}::uuid`;
  const flags =
    await sql`SELECT * FROM profile_red_flags WHERE profile_id=${pid}::uuid AND status='open' ORDER BY raised_at, id`;
  const [stage] = await sql`SELECT * FROM rro_state WHERE profile_id=${pid}::uuid`;
  const [{ n: reass }] =
    await sql`SELECT count(*)::int AS n FROM reassessment_trigger WHERE profile_id=${pid}::uuid AND status='pending'`;
  const [{ s: lastStage }] =
    await sql`SELECT max(created_at) AS s FROM rro_transition WHERE profile_id=${pid}::uuid AND source='clinician'`;
  const [{ s: lastReview }] =
    await sql`SELECT max(created_at) AS s FROM care_outcome_review WHERE profile_id=${pid}::uuid`;
  const [{ s: firstBase }] =
    await sql`SELECT min(coalesce(baseline_at, created_at)) AS s FROM rro_domain_state WHERE profile_id=${pid}::uuid AND baseline_status IS NOT NULL`;
  const [{ since }] =
    await sql`SELECT min(active_from) AS since FROM care_plan_task WHERE profile_id=${pid}::uuid AND status='active'`;
  let draft: Json[] = [];
  const [plan] =
    await sql`SELECT * FROM care_plans WHERE profile_id=${pid}::uuid AND status<>'archived' ORDER BY (status='active') DESC, created_at DESC LIMIT 1`;
  if (plan) {
    const [v] =
      await sql`SELECT * FROM care_plan_versions WHERE care_plan_id=${plan.id}::uuid ORDER BY version DESC LIMIT 1`;
    if (v?.status === 'draft')
      draft = (v.items as Json[]).map((i) => ({
        item_key: i.item_key,
        label: i.label,
        clinician_to_complete: i.clinician_to_complete === true,
      }));
  }
  const cls = aiUp ? await latestCls(pid) : undefined;
  const clsDomains: Json = cls?.domain_scores?.domains ?? {};
  const days = aiUp ? await obsDays(pid) : null;
  const today = todayStr();
  const lastCi =
    cis
      .map((c) => c.d as string)
      .sort()
      .pop() ?? null;
  const tasksSinceDay = since ? iso(since)?.slice(0, 10) : null;

  const pending = (domain: string) =>
    tasks
      .filter((t) => (t.item_key as string).startsWith(`${domain}_`))
      .flatMap((t) => {
        const span = t.frequency === 'daily' ? 1 : t.frequency === 'weekly' ? 7 : 28;
        const from = addDays(today, -(span - 1));
        let done = 0;
        for (const c of cis)
          if ((c.d as string) >= from && (c.d as string) <= today)
            for (const e of c.entries as Json[])
              if (e.item_key === t.item_key) done += e.done_count;
        const expected = t.target_count as number;
        done = Math.min(done, expected);
        return done < expected
          ? [
              {
                item_key: t.item_key,
                label: t.label,
                frequency: t.frequency,
                target_count: t.target_count,
                done,
                expected,
              },
            ]
          : [];
      });

  const domains = DOMAINS.map((d) => {
    const st = states.find((s) => s.domain === d);
    const g = goals.find((x) => x.domain === d);
    const ce = clsDomains[d];
    const status = !aiUp ? null : (ce?.status ?? 'insufficient_data');
    const awaitingAi = status !== null && status !== 'insufficient_data' && st?.status !== status;
    const baseline = st?.baseline_status
      ? {
          status: st.baseline_status,
          score: st.baseline_score,
          at: iso(st.baseline_at),
          classification_id: st.baseline_classification_id,
        }
      : null;
    return {
      domain: d,
      baseline,
      current: team
        ? {
            available: aiUp,
            status,
            score: aiUp ? (ce?.score ?? null) : null,
            at: aiUp && ce ? iso(cls.created_at) : null,
            classification_id: aiUp && ce ? cls.id : null,
            confirmed: !!st,
            confirmed_state: st
              ? { status: st.status, score: st.score, at: iso(st.set_at), set_by: st.set_by }
              : null,
            awaiting_confirmation: awaitingAi,
          }
        : {
            // G106: the owner sees only the physician-confirmed status
            available: !(!st && !aiUp),
            state: awaitingAi
              ? 'awaiting_clinician_review'
              : st
                ? 'confirmed'
                : aiUp
                  ? 'no_data'
                  : 'unavailable',
            status: st ? st.status : null,
            score: st ? st.score : null,
            at: st ? iso(st.set_at) : null,
            confirmed: !!st,
            awaiting_confirmation: awaitingAi,
          },
      trend_vs_baseline: trendOf(st?.baseline_status ?? null, team ? status : (st?.status ?? null)),
      goal: g
        ? team
          ? {
              target: g.target_status,
              set_by: g.set_by_user_id,
              set_at: iso(g.set_at),
              note: g.note,
            }
          : { target: g.target_status, set_at: iso(g.set_at) }
        : null,
      lines: team ? (aiUp ? (ce?.basis ?? []) : []) : undefined,
      working_on: {
        tasks: tasks
          .filter((t) => (t.item_key as string).startsWith(`${d}_`))
          .map((t) => ({
            item_key: t.item_key,
            label: t.label,
            frequency: t.frequency,
            target_count: t.target_count,
          })),
        ...(team
          ? { draft_items: draft.filter((i) => (i.item_key as string).startsWith(`${d}_`)) }
          : {}),
      },
      pending: pending(d),
    };
  });

  const overdue =
    !!tasksSinceDay &&
    Date.parse(today) - Date.parse(lastCi ?? tasksSinceDay) >= AFTER_DAYS * 86_400_000;
  const dueBase = lastCi ?? tasksSinceDay;
  const marks = [lastStage, lastReview].filter(Boolean).map((x) => new Date(x).getTime());
  const start = marks.length
    ? Math.max(...marks)
    : firstBase
      ? new Date(firstBase).getTime()
      : null;
  const counted = marks.length
    ? lastStage && (!lastReview || new Date(lastStage) >= new Date(lastReview))
      ? 'stage_change'
      : 'outcome_review'
    : firstBase
      ? 'baseline'
      : null;
  const overall: Json = {
    stage: stage?.current_state ?? null,
    open_flag_count: flags.length,
    next_check_in: {
      last_check_in_date: lastCi,
      overdue,
      due_date: dueBase ? addDays(dueBase, AFTER_DAYS) : null,
    },
    next_review_due:
      days !== null && start !== null ? new Date(start + days * 86_400_000).toISOString() : null,
    unassigned_task_count: tasks.filter(
      (t) => !DOMAINS.some((d) => (t.item_key as string).startsWith(`${d}_`)),
    ).length,
  };
  if (team) {
    overall.review_required = stage?.review_required ?? false;
    overall.open_flags = flags.map((f) => ({
      id: f.id,
      flag_key: f.flag_key,
      source: f.source,
      raised_at: iso(f.raised_at),
    }));
    overall.reassessment_pending = reass;
    overall.next_review_counted_from = days !== null ? counted : null;
  }
  return { overall, domains };
}

/** Compare the API answer with the rebuilt one, field by field; returns the mismatches. */
function compareMap(api: Json, exp: Json, view: 'owner' | 'care_team'): string[] {
  const out: string[] = [];
  const same = (a: unknown, b: unknown) =>
    Bun.deepEquals(JSON.parse(JSON.stringify(a ?? null)), JSON.parse(JSON.stringify(b ?? null)));
  if (api.view !== view) out.push(`view=${api.view}`);
  const ov = { ...api.overall };
  const eo = { ...exp.overall };
  if (!same(ov, eo)) {
    for (const k of new Set([...Object.keys(ov), ...Object.keys(eo)]))
      if (!same(ov[k], eo[k]))
        out.push(`overall.${k}: api=${JSON.stringify(ov[k])} exp=${JSON.stringify(eo[k])}`);
  }
  if (
    api.domains.length !== 8 ||
    !same(
      api.domains.map((d: Json) => d.domain),
      DOMAINS,
    )
  )
    out.push('domains are not the eight keys in order');
  for (const e of exp.domains) {
    const a = api.domains.find((d: Json) => d.domain === e.domain);
    if (!a) {
      out.push(`${e.domain}: missing`);
      continue;
    }
    const t = (k: string, av: unknown, ev: unknown) => {
      if (!same(av, ev))
        out.push(`${e.domain}.${k}: api=${JSON.stringify(av)} exp=${JSON.stringify(ev)}`);
    };
    t('baseline', a.baseline, e.baseline);
    const { reason, ...cur } = a.current;
    t('current', cur, e.current);
    if (e.current.available) t('current.reason', reason, null);
    t('trend_vs_baseline', a.trend_vs_baseline, e.trend_vs_baseline);
    t('goal', a.goal, e.goal);
    t('working_on', a.working_on, e.working_on);
    t('next.pending_tasks', a.next.pending_tasks, e.pending);
    if (view === 'care_team') t('why.lines', a.why.lines, e.lines);
    if (typeof a.why.summary !== 'string' && e.current.available)
      out.push(`${e.domain}.why.summary missing`);
  }
  return out;
}

async function snapshot(pid: string) {
  const one = async (q: Promise<Json[]>) => (await q).length;
  return {
    state: JSON.stringify(
      await sql`SELECT * FROM rro_domain_state WHERE profile_id=${pid}::uuid ORDER BY domain`,
    ),
    rro: JSON.stringify(await sql`SELECT * FROM rro_state WHERE profile_id=${pid}::uuid`),
    transitions: await one(sql`SELECT 1 FROM rro_transition WHERE profile_id=${pid}::uuid`),
    domainTransitions: await one(
      sql`SELECT 1 FROM rro_domain_transition WHERE profile_id=${pid}::uuid`,
    ),
    tasks: JSON.stringify(
      await sql`SELECT * FROM care_plan_task WHERE profile_id=${pid}::uuid ORDER BY id`,
    ),
    plans: JSON.stringify(
      await sql`SELECT * FROM care_plans WHERE profile_id=${pid}::uuid ORDER BY id`,
    ),
    versions: JSON.stringify(
      await sql`SELECT v.* FROM care_plan_versions v JOIN care_plans p ON p.id=v.care_plan_id WHERE p.profile_id=${pid}::uuid ORDER BY v.id`,
    ),
    flags: JSON.stringify(
      await sql`SELECT * FROM profile_red_flags WHERE profile_id=${pid}::uuid ORDER BY id`,
    ),
    reass: JSON.stringify(
      await sql`SELECT * FROM reassessment_trigger WHERE profile_id=${pid}::uuid ORDER BY id`,
    ),
    notes: await one(sql`SELECT 1 FROM clinician_note WHERE profile_id=${pid}::uuid`),
    checkIns: await one(sql`SELECT 1 FROM care_plan_check_in WHERE profile_id=${pid}::uuid`),
    members: JSON.stringify(
      await sql`SELECT * FROM care_team_member WHERE profile_id=${pid}::uuid ORDER BY id`,
    ),
    consent: await one(sql`SELECT 1 FROM caregiver_consent WHERE profile_id=${pid}::uuid`),
    // the three the goal PUT is ALLOWED to change
    goals: await one(sql`SELECT 1 FROM profile_domain_goal WHERE profile_id=${pid}::uuid`),
    teamAudit: await one(sql`SELECT 1 FROM care_team_audit WHERE profile_id=${pid}::uuid`),
    phi: await one(sql`SELECT 1 FROM phi_access_log WHERE profile_id=${pid}::uuid`),
  };
}
const changed = (a: Json, b: Json) => Object.keys(a).filter((k) => a[k] !== b[k]);

// ── real intake, classification, confirm, plan ───────────────────────────────────────────────
async function intake(pid: string, body: Json) {
  const res = await http('POST', '/intake', ownerA.token, body, AI, asProfile(pid));
  check(`intake submitted (${Object.keys(body).join('+')})`, res.status === 201, res.body);
}
async function classify(pid: string) {
  const res = await http(
    'POST',
    `/profiles/${pid}/rro/domain-classification`,
    ownerA.token,
    undefined,
    AI,
  );
  check('real domain classification (200/201)', res.status === 200 || res.status === 201, res.body);
  return res.body.data as Json;
}
const confirm = (pid: string, token: string, body: Json) =>
  http('POST', `/profiles/${pid}/rro-state/confirm`, token, body);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('1. an empty profile: eight domains, no evidence anywhere');
await fresh();
r = await getMap(EMPTY, p1.token);
check(
  'the lead reads the health map of an empty profile (200)',
  r.status === 200 && r.body.success === true,
  r.body,
);
const em = r.body.data as Json;
check(
  'view is care_team, profile_id echoed, generated_at is a recent ISO instant',
  em.view === 'care_team' &&
    em.profile_id === EMPTY &&
    Math.abs(Date.now() - Date.parse(em.generated_at)) < 60_000,
  em,
);
check(
  'exactly the eight domain keys of the code, in order',
  JSON.stringify(em.domains.map((d: Json) => d.domain)) === JSON.stringify(DOMAINS),
);
check(
  'every domain is insufficient_data with null score, no baseline, no goal, no confirmed state',
  em.domains.every(
    (d: Json) =>
      d.current.available === true &&
      d.current.status === 'insufficient_data' &&
      d.current.score === null &&
      d.current.at === null &&
      d.current.classification_id === null &&
      d.current.confirmed === false &&
      d.current.confirmed_state === null &&
      d.current.awaiting_confirmation === false &&
      d.baseline === null &&
      d.goal === null &&
      d.trend_vs_baseline === null,
  ),
  em.domains[0],
);
check(
  'every 90-day cell is null with reason not_enough_history',
  em.domains.every(
    (d: Json) =>
      d.ninety_day.status === null &&
      d.ninety_day.score === null &&
      d.ninety_day.at === null &&
      d.ninety_day.classification_id === null &&
      d.ninety_day.reason === 'not_enough_history',
  ),
);
check(
  'why/working_on/next are empty and well-formed',
  em.domains.every(
    (d: Json) =>
      Array.isArray(d.why.lines) &&
      d.why.lines.length === 0 &&
      d.working_on.tasks.length === 0 &&
      d.working_on.draft_items.length === 0 &&
      d.next.pending_tasks.length === 0 &&
      /not enough information/.test(d.why.summary),
  ),
);
check(
  'overall: stage from rro_state, no flags, no check-in due, no review date, nothing pending',
  em.overall.open_flag_count === 0 &&
    em.overall.review_required === false &&
    em.overall.reassessment_pending === 0 &&
    em.overall.next_check_in.last_check_in_date === null &&
    em.overall.next_check_in.due_date === null &&
    em.overall.next_check_in.overdue === false &&
    em.overall.next_review_due === null &&
    em.overall.unassigned_task_count === 0,
  em.overall,
);
check(
  'sections_status: all ok, no reasons',
  Object.values(em.sections_status).every((v) => v === 'ok') &&
    Object.keys(em.sections_status).length === 9 &&
    Object.keys(em.unavailable_reasons).length === 0,
  em.sections_status,
);
const [{ n: emptyStates }] =
  await sql`SELECT count(*)::int AS n FROM rro_domain_state WHERE profile_id=${EMPTY}::uuid`;
const [{ n: emptyCls }] =
  await aiDb`SELECT count(*)::int AS n FROM rro_classifications WHERE profile_id=${EMPTY}::uuid`;
check(
  'DB: no domain state and no classification exist for it',
  emptyStates === 0 && emptyCls === 0,
  { emptyStates, emptyCls },
);
check(
  'every field equals the rebuilt value from the tables (care team)',
  compareMap(em, await expectedMap(EMPTY, 'care_team'), 'care_team').length === 0,
  compareMap(em, await expectedMap(EMPTY, 'care_team'), 'care_team'),
);
r = await getMap(EMPTY, ownerA.token);
check(
  'the owner reads it too (200), view owner',
  r.status === 200 && r.body.data.view === 'owner',
  r.body,
);
check(
  'owner: same empty answer, equal to the rebuilt value',
  compareMap(r.body.data, await expectedMap(EMPTY, 'owner'), 'owner').length === 0,
  compareMap(r.body.data, await expectedMap(EMPTY, 'owner'), 'owner'),
);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('2. baseline: set on the FIRST physician-confirmed status, not by a classification');
await fresh();
await intake(HM, {
  conditions: ['type 2 diabetes'],
  symptoms: ['afternoon fatigue'],
  functional: { gripStrengthKg: 28, method: 'clinician_measured' },
});
const c1 = await classify(HM);
const c1Row = await latestCls(HM);
check('DB: the classification stored by ai-content is the one returned', c1Row?.id === c1.id, {
  db: c1Row?.id,
  api: c1.id,
});
r = await getMap(HM, p1.token);
let m1 = r.body.data as Json;
check('after classifying, before any confirm: 200', r.status === 200, r.body);
check(
  'the suggestion alone sets NO baseline (every domain baseline is null) and nothing is confirmed',
  m1.domains.every((d: Json) => d.baseline === null && d.current.confirmed === false),
  m1.domains.map((d: Json) => [d.domain, d.baseline]),
);
const scored1 = m1.domains.filter((d: Json) => d.current.status !== 'insufficient_data');
check(
  'current comes from the latest classification, every scored domain awaits the physician',
  scored1.length >= 1 &&
    scored1.every(
      (d: Json) =>
        d.current.awaiting_confirmation === true && d.current.classification_id === c1.id,
    ),
  scored1.map((d: Json) => [d.domain, d.current.status, d.current.score]),
);
check(
  'every field equals the rebuilt value (classification not yet confirmed)',
  compareMap(m1, await expectedMap(HM, 'care_team'), 'care_team').length === 0,
  compareMap(m1, await expectedMap(HM, 'care_team'), 'care_team'),
);
const metabolic1 = m1.domains.find((d: Json) => d.domain === 'metabolic');
check(
  'the diabetes intake scores metabolic at reverse level (3)',
  metabolic1.current.status === 'reverse' && metabolic1.current.score === 3,
  metabolic1.current,
);

const tBefore = Date.now();
r = await confirm(HM, p1.token, {
  state: 'reverse',
  classificationId: c1.id,
  reason: 'Type 2 diabetes confirmed; starting the Reverse programme.',
});
check('the lead confirms Reverse citing the classification (200)', r.status === 200, r.body);
const tAfter = Date.now();
const rows1 =
  await sql`SELECT * FROM rro_domain_state WHERE profile_id=${HM}::uuid ORDER BY domain`;
const baseline1: Record<string, Json> = {};
for (const row of rows1) baseline1[row.domain] = row;
check(
  'DB: a baseline exists exactly for the domains the lead confirmed with a real status',
  rows1.every((row) => (row.baseline_status !== null) === (row.status !== 'insufficient_data')),
  rows1.map((x) => [x.domain, x.status, x.baseline_status]),
);
check(
  'DB: baseline_status/score equal the confirmed status/score, classification id is c1, baseline_at is the confirm moment',
  rows1
    .filter((x) => x.baseline_status)
    .every(
      (x) =>
        x.baseline_status === x.status &&
        x.baseline_score === x.score &&
        x.baseline_classification_id === c1.id &&
        new Date(x.baseline_at).getTime() >= tBefore - 2000 &&
        new Date(x.baseline_at).getTime() <= tAfter + 2000,
    ),
  rows1.filter((x) => x.baseline_status),
);
r = await getMap(HM, p1.token);
m1 = r.body.data;
check(
  'the health map shows the baseline {status, score, at, classification_id} of each confirmed domain',
  m1.domains.every((d: Json) => {
    const row = baseline1[d.domain];
    if (!row?.baseline_status) return d.baseline === null;
    return (
      d.baseline.status === row.baseline_status &&
      d.baseline.score === row.baseline_score &&
      d.baseline.classification_id === c1.id &&
      d.baseline.at === iso(row.baseline_at)
    );
  }),
  m1.domains.map((d: Json) => d.baseline),
);
check(
  'current is now confirmed with the lead’s state, nothing awaits confirmation, trend is unchanged',
  m1.domains
    .filter((d: Json) => d.baseline)
    .every(
      (d: Json) =>
        d.current.confirmed === true &&
        d.current.awaiting_confirmation === false &&
        d.trend_vs_baseline === 'unchanged' &&
        d.current.confirmed_state.status === d.baseline.status &&
        d.current.confirmed_state.set_by === 'clinician',
    ),
);
check(
  'every field equals the rebuilt value (care team)',
  compareMap(m1, await expectedMap(HM, 'care_team'), 'care_team').length === 0,
  compareMap(m1, await expectedMap(HM, 'care_team'), 'care_team'),
);
check('overall.stage is reverse (rro_state)', m1.overall.stage === 'reverse');

// a profile confirmed by the lead's own domains, with no classification at all
r = await confirm(NOCLS, p1.token, {
  state: 'reverse',
  reason: 'Clinic assessment: gut and metabolic findings.',
  domains: [
    { domain: 'gut', status: 'restore', score: 2 },
    { domain: 'metabolic', status: 'reverse', score: 3 },
  ],
});
check(
  'NOCLS: the lead confirms two domains of their own, no classification cited (200)',
  r.status === 200,
  r.body,
);
r = await getMap(NOCLS, p1.token);
const nc = r.body.data as Json;
const ncGut = nc.domains.find((d: Json) => d.domain === 'gut');
check(
  'NOCLS: baseline set with a null classification id; current is insufficient_data but confirmed is true (not awaiting)',
  ncGut.baseline?.status === 'restore' &&
    ncGut.baseline.score === 2 &&
    ncGut.baseline.classification_id === null &&
    ncGut.baseline.at !== null &&
    ncGut.current.status === 'insufficient_data' &&
    ncGut.current.confirmed === true &&
    ncGut.current.confirmed_state.status === 'restore' &&
    ncGut.current.awaiting_confirmation === false &&
    ncGut.trend_vs_baseline === null,
  ncGut,
);
check(
  'NOCLS: every field equals the rebuilt value',
  compareMap(nc, await expectedMap(NOCLS, 'care_team'), 'care_team').length === 0,
  compareMap(nc, await expectedMap(NOCLS, 'care_team'), 'care_team'),
);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('3. plan, draft, tracking: why / working on / next');
await fresh();
const PLAN = {
  title: 'Metabolic reset, phase 1',
  summary: 'Food, movement and sleep.',
  items: [
    {
      item_key: 'metabolic_walk_after_meals',
      label: 'Walk after a main meal',
      category: 'training',
      frequency: 'daily',
      target_count: 1,
    },
    {
      item_key: 'gut_plant_variety',
      label: 'Thirty plants a week',
      category: 'nutrition',
      frequency: 'weekly',
      target_count: 3,
    },
    {
      item_key: 'sleep_recovery_wind_down',
      label: 'Evening wind-down routine',
      category: 'lifestyle',
      frequency: 'custom',
      target_count: 4,
    },
    {
      item_key: 'morning_walk',
      label: 'Morning walk',
      category: 'training',
      frequency: 'daily',
      target_count: 1,
    },
  ],
};
r = await http('POST', `/profiles/${HM}/care-plans`, p1.token, withUrgentLine(PLAN));
check('plan drafted by the lead (201)', r.status === 201, r.body);
const planId = r.body.data.id;
r = await http('GET', HMAP(HM), ownerA.token);
check(
  'a plan that is only a draft shows to the owner as nothing: no task, no draft item (the owner never sees drafts)',
  r.status === 200 &&
    r.body.data.domains.every(
      (d: Json) => d.working_on.tasks.length === 0 && !('draft_items' in d.working_on),
    ) &&
    !JSON.stringify(r.body.data).includes('Walk after a main meal'),
  r.body.data?.domains?.[0]?.working_on,
);
r = await getMap(HM, p1.token);
check(
  'the care team sees the draft lines tagged to their domain',
  r.body.data.domains
    .find((d: Json) => d.domain === 'metabolic')
    .working_on.draft_items.some((i: Json) => i.item_key === 'metabolic_walk_after_meals'),
  r.body.data.domains.find((d: Json) => d.domain === 'metabolic').working_on,
);
r = await http('POST', `/profiles/${HM}/care-plans/${planId}/approve`, p1.token);
check('plan approved (200)', r.status === 200, r.body);
r = await http('POST', `/profiles/${HM}/care-plan/draft`, p1.token, undefined, AI);
check('AI draft v2 written by the lead (201, rules provider)', r.status === 201, r.body);
r = await http('POST', `/profiles/${HM}/clinician-notes`, p1.token, {
  body: 'Lead note: HbA1c recheck planned, hold the insulin conversation.',
});
check('a clinician note exists (201), it must never reach the owner', r.status === 201, r.body);
r = await http('POST', `/profiles/${HM}/check-ins`, ownerA.token, {
  entries: [
    { item_key: 'metabolic_walk_after_meals', done_count: 1 },
    { item_key: 'gut_plant_variety', done_count: 1 },
  ],
  wellbeing_score: 4,
});
check('the owner records a check-in today (201)', r.status === 201, r.body);

r = await getMap(HM, p1.token);
const m2 = r.body.data as Json;
const metab = m2.domains.find((d: Json) => d.domain === 'metabolic');
const gut = m2.domains.find((d: Json) => d.domain === 'gut');
const sleep_ = m2.domains.find((d: Json) => d.domain === 'sleep_recovery');
check(
  'working on: the approved tasks sit under the domain their item_key names',
  metab.working_on.tasks.map((t: Json) => t.item_key).join() === 'metabolic_walk_after_meals' &&
    gut.working_on.tasks.map((t: Json) => t.item_key).join() === 'gut_plant_variety' &&
    sleep_.working_on.tasks.map((t: Json) => t.item_key).join() === 'sleep_recovery_wind_down',
  [metab.working_on.tasks, gut.working_on.tasks],
);
check(
  'a task with no domain prefix (morning_walk) is under no domain and is counted as unassigned',
  m2.domains.every(
    (d: Json) => !d.working_on.tasks.some((t: Json) => t.item_key === 'morning_walk'),
  ) && m2.overall.unassigned_task_count === 1,
  m2.overall,
);
check(
  'next: the daily task done today is not pending; the weekly one at 1 of 3 and the custom one at 0 of 4 are',
  metab.next.pending_tasks.length === 0 &&
    gut.next.pending_tasks[0]?.done === 1 &&
    gut.next.pending_tasks[0]?.expected === 3 &&
    sleep_.next.pending_tasks[0]?.done === 0 &&
    sleep_.next.pending_tasks[0]?.expected === 4,
  [metab.next, gut.next, sleep_.next],
);
check(
  'next check-in: last check-in today, not overdue, due date = last + the reminder interval',
  m2.overall.next_check_in.last_check_in_date === todayStr() &&
    m2.overall.next_check_in.overdue === false &&
    m2.overall.next_check_in.due_date === addDays(todayStr(), AFTER_DAYS),
  m2.overall.next_check_in,
);
check(
  'next review: counted from the last stage change, observation period from ai-content (a whole number of days later)',
  m2.overall.next_review_counted_from === 'stage_change' &&
    typeof m2.overall.next_review_due === 'string',
  m2.overall,
);
check(
  'a reassessment was queued by the check-in: the team sees the pending count equal to the table',
  m2.overall.reassessment_pending >= 1,
  m2.overall.reassessment_pending,
);
check(
  'why (care team): the evidence lines are exactly the basis stored by ai-content for that domain',
  Bun.deepEquals(
    JSON.parse(JSON.stringify(metab.why.lines)),
    JSON.parse(JSON.stringify(c1Row.domain_scores.domains.metabolic.basis)),
  ) &&
    metab.why.lines.length >= 1 &&
    metab.why.available === true,
  metab.why,
);
check(
  'every field equals the rebuilt value (care team) with plan, draft, check-in and reassessments in place',
  compareMap(m2, await expectedMap(HM, 'care_team'), 'care_team').length === 0,
  compareMap(m2, await expectedMap(HM, 'care_team'), 'care_team'),
);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('4. current moves, baseline does not');
await fresh();
await intake(HM, {
  symptoms: ['overweight'],
  conditions: [],
  functional: { gripStrengthKg: 35, vo2MaxMlKgMin: 40, method: 'clinician_measured' },
});
const c2 = await classify(HM);
const c2Row = await latestCls(HM);
check('a second, different classification is stored', c2.id !== c1.id && c2Row.id === c2.id);
r = await getMap(HM, p1.token);
let m3 = r.body.data as Json;
const dom3 = (d: string) => m3.domains.find((x: Json) => x.domain === d);
check(
  'current moved to the second classification for every domain it covers',
  m3.domains.every(
    (d: Json) => d.current.classification_id === c2.id && d.current.at === iso(c2Row.created_at),
  ),
  m3.domains.map((d: Json) => [d.domain, d.current.classification_id]),
);
check(
  'baseline is untouched by the later classification (still the first confirmed status, still c1)',
  m3.domains.every((d: Json) => {
    const row = baseline1[d.domain];
    return row?.baseline_status
      ? d.baseline.status === row.baseline_status &&
          d.baseline.classification_id === c1.id &&
          d.baseline.at === iso(row.baseline_at)
      : d.baseline === null;
  }),
);
check(
  'metabolic improved on the classification (3 to 2) while the physician-confirmed state is still reverse: it awaits confirmation',
  dom3('metabolic').current.score === 2 &&
    dom3('metabolic').current.status === 'restore' &&
    dom3('metabolic').current.confirmed_state.status === 'reverse' &&
    dom3('metabolic').current.awaiting_confirmation === true &&
    dom3('metabolic').trend_vs_baseline === 'improved',
  dom3('metabolic'),
);
check(
  'ninety_day is still null with not_enough_history (every classification is minutes old); DB: none is older than 90 days',
  m3.domains.every(
    (d: Json) => d.ninety_day.reason === 'not_enough_history' && d.ninety_day.status === null,
  ) &&
    (
      await aiDb`SELECT 1 FROM rro_classifications WHERE profile_id=${HM}::uuid AND created_at <= now() - interval '90 days'`
    ).length === 0,
);
check(
  'every field equals the rebuilt value',
  compareMap(m3, await expectedMap(HM, 'care_team'), 'care_team').length === 0,
  compareMap(m3, await expectedMap(HM, 'care_team'), 'care_team'),
);

// G106: the owner sees only what a physician confirmed; an unconfirmed AI result awaits the review.
r = await getMap(HM, ownerA.token);
const owAwait = r.body.data as Json;
const owMetabolic = owAwait.domains.find((x: Json) => x.domain === 'metabolic');
check(
  'G106 owner: metabolic is awaiting the clinician (state, flag), shows the CONFIRMED reverse and score 3, never the AI restore / 2',
  owMetabolic.current.state === 'awaiting_clinician_review' &&
    owMetabolic.current.awaiting_confirmation === true &&
    owMetabolic.current.status === 'reverse' &&
    owMetabolic.current.score === 3 &&
    owMetabolic.trend_vs_baseline === 'unchanged',
  owMetabolic.current,
);
check(
  'G106 owner key absence: no classification_id, no confirmed_state, no ai status anywhere in current; the summary names no AI result',
  owAwait.domains.every(
    (d: Json) =>
      !('classification_id' in d.current) &&
      !('confirmed_state' in d.current) &&
      !('awaiting_since' in d.current),
  ) && owMetabolic.why.summary.startsWith('Metabolism'),
  owMetabolic.why,
);
const owAwaiting = owAwait.domains.filter((d: Json) => d.current.awaiting_confirmation === true);
const cs2 = (await latestCls(HM)).domain_scores.domains as Json;
check(
  'G106 owner: every domain awaiting review has state awaiting_clinician_review and, where nothing was ever confirmed, status and score null (DB: no domain state row)',
  owAwaiting.length >= 1 &&
    (
      await Promise.all(
        owAwaiting.map(async (d: Json) => {
          const [st] =
            await sql`SELECT 1 FROM rro_domain_state WHERE profile_id=${HM}::uuid AND domain=${d.domain}`;
          return (
            d.current.state === 'awaiting_clinician_review' &&
            (st !== undefined || (d.current.status === null && d.current.score === null)) &&
            (d.current.status === null ||
              d.current.status !== cs2[d.domain]?.status ||
              st !== undefined)
          );
        }),
      )
    ).every(Boolean),
  owAwaiting.map((d: Json) => [d.domain, d.current]),
);
check(
  'G106 owner: every field equals the rebuilt owner value while a classification awaits',
  compareMap(owAwait, await expectedMap(HM, 'owner'), 'owner').length === 0,
  compareMap(owAwait, await expectedMap(HM, 'owner'), 'owner'),
);
r = await getMap(HM, p1.token);
check(
  'G106 care team still sees BOTH: the confirmed reverse and the latest AI restore',
  r.body.data.domains.find((x: Json) => x.domain === 'metabolic').current.status === 'restore' &&
    r.body.data.domains.find((x: Json) => x.domain === 'metabolic').current.confirmed_state
      .status === 'reverse',
);

r = await confirm(HM, p1.token, {
  state: 'restore',
  classificationId: c2.id,
  reason: 'Glycaemic control improved; moving to Restore.',
});
check('the lead confirms Restore with the second classification (200)', r.status === 200, r.body);
const rows2 =
  await sql`SELECT * FROM rro_domain_state WHERE profile_id=${HM}::uuid ORDER BY domain`;
const firstBase = (domain: string) => {
  const was = baseline1[domain];
  return was?.baseline_status ? was : null;
};
check(
  'DB: a baseline fixed at the first confirm is never overwritten by the second',
  rows2.every((row) => {
    const was = firstBase(row.domain);
    return (
      !was ||
      (row.baseline_status === was.baseline_status &&
        row.baseline_score === was.baseline_score &&
        iso(row.baseline_at) === iso(was.baseline_at) &&
        row.baseline_classification_id === c1.id)
    );
  }),
  rows2.map((x) => [x.domain, x.baseline_status, x.status]),
);
const lateStarters = rows2.filter((row) => !firstBase(row.domain) && row.baseline_status);
check(
  'DB: a domain with no status at the first confirm gets its baseline at the second (its first confirmed status, citing c2)',
  lateStarters.length >= 1 &&
    lateStarters.every(
      (x) => x.baseline_status === x.status && x.baseline_classification_id === c2.id,
    ),
  lateStarters.map((x) => [x.domain, x.baseline_status, x.baseline_classification_id]),
);
r = await getMap(HM, p1.token);
m3 = r.body.data;
check(
  'the confirmed state moved with the lead’s decision; metabolic is confirmed restore, nothing awaits',
  dom3('metabolic').current.confirmed_state.status === 'restore' &&
    dom3('metabolic').current.confirmed_state.score === 2 &&
    dom3('metabolic').current.awaiting_confirmation === false &&
    dom3('metabolic').baseline.status === 'reverse',
  dom3('metabolic'),
);
check(
  'trend vs baseline: metabolic improved (reverse to restore)',
  dom3('metabolic').trend_vs_baseline === 'improved',
);
check(
  'every field equals the rebuilt value after the second confirm',
  compareMap(m3, await expectedMap(HM, 'care_team'), 'care_team').length === 0,
  compareMap(m3, await expectedMap(HM, 'care_team'), 'care_team'),
);
check('overall.stage is restore', m3.overall.stage === 'restore');
r = await getMap(HM, ownerA.token);
const owAfter = r.body.data.domains.find((x: Json) => x.domain === 'metabolic');
check(
  'G106 owner: after the lead’s confirm, metabolic shows restore / 2 as confirmed, nothing awaiting',
  owAfter.current.state === 'confirmed' &&
    owAfter.current.status === 'restore' &&
    owAfter.current.score === 2 &&
    owAfter.current.awaiting_confirmation === false &&
    owAfter.trend_vs_baseline === 'improved',
  owAfter.current,
);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('5. goals: lead sets, history is append-only, latest wins');
await fresh();
let snap = await snapshot(HM);
const [{ n: goalsBefore }] =
  await sql`SELECT count(*)::int AS n FROM profile_domain_goal WHERE profile_id=${HM}::uuid`;
const NOTE1 = 'Aim to hold Optimise by the next review.';
r = await http('PUT', GOALP(HM, 'metabolic'), p1.token, { target: 'optimise', note: NOTE1 });
check(
  'the lead sets metabolic: optimise (200, recorded)',
  r.status === 200 && r.body.data.recorded === true,
  r.body,
);
const g1 = r.body.data.goal as Json;
check(
  'response: goal row fields (id, domain, target, note, set_by = the lead’s users.id, set_at)',
  g1.domain === 'metabolic' &&
    g1.target === 'optimise' &&
    g1.note === NOTE1 &&
    g1.set_by === p1.userId &&
    g1.profile_id === HM &&
    !!g1.set_at &&
    r.body.data.previous === null,
  g1,
);
const [gRow] = await sql`SELECT * FROM profile_domain_goal WHERE id=${g1.id}::uuid`;
check(
  'DB: the row equals the response in every column',
  gRow &&
    gRow.profile_id === HM &&
    gRow.domain === 'metabolic' &&
    gRow.target_status === 'optimise' &&
    gRow.note === NOTE1 &&
    gRow.set_by_user_id === p1.userId &&
    iso(gRow.set_at) === iso(g1.set_at),
  gRow,
);
await sleep(700);
const [aud] =
  await sql`SELECT * FROM care_team_audit WHERE profile_id=${HM}::uuid AND action='domain_goal_set' ORDER BY created_at DESC LIMIT 1`;
check(
  'DB: one care_team_audit row names the lead, the domain, the target and the goal id',
  aud &&
    aud.actor_user_id === p1.userId &&
    aud.membership_id === seat[HM] &&
    aud.metadata.domain === 'metabolic' &&
    aud.metadata.target === 'optimise' &&
    aud.metadata.goal_id === g1.id &&
    aud.metadata.previous_target === null,
  aud,
);
let after = await snapshot(HM);
check(
  'side effects: only the goal table, the care team audit and the PHI log changed (+1 each... PHI +1 for the request)',
  JSON.stringify(changed(snap, after).sort()) === JSON.stringify(['goals', 'phi', 'teamAudit']) &&
    after.goals === snap.goals + 1 &&
    after.teamAudit === snap.teamAudit + 1 &&
    after.phi === snap.phi + 1,
  {
    changed: changed(snap, after),
    snap: [snap.goals, snap.teamAudit, snap.phi],
    after: [after.goals, after.teamAudit, after.phi],
  },
);
const [legacy] =
  await sql`SELECT count(*)::int AS n FROM rro_domain_state WHERE profile_id=${HM}::uuid AND goal_status IS NOT NULL`;
check('the legacy rro_domain_state.goal_status column is not written', legacy.n === 0, legacy);

r = await getMap(HM, p1.token);
m3 = r.body.data;
const gm = m3.domains.find((d: Json) => d.domain === 'metabolic');
check(
  'the care team’s map shows the goal {target, set_by, set_at, note}',
  gm.goal.target === 'optimise' &&
    gm.goal.set_by === p1.userId &&
    gm.goal.note === NOTE1 &&
    gm.goal.set_at === iso(gRow.set_at),
  gm.goal,
);
check(
  'a domain with no goal is null',
  m3.domains.filter((d: Json) => d.domain !== 'metabolic').every((d: Json) => d.goal === null),
);
r = await getMap(HM, ownerA.token);
const gmOwner = r.body.data.domains.find((d: Json) => d.domain === 'metabolic');
check(
  'the owner sees the goal as {target, set_at} only: no note, no set_by',
  JSON.stringify(Object.keys(gmOwner.goal).sort()) === JSON.stringify(['set_at', 'target']) &&
    gmOwner.goal.target === 'optimise',
  gmOwner.goal,
);

// latest wins, history append-only
await sleep(50);
r = await http('PUT', GOALP(HM, 'metabolic'), p1.token, { target: 'restore' });
check(
  'the lead changes the goal to restore, no note (200, recorded)',
  r.status === 200 && r.body.data.recorded === true,
  r.body,
);
check(
  'previous is reported (target optimise, its set_at)',
  r.body.data.previous?.target === 'optimise' &&
    iso(r.body.data.previous.set_at) === iso(gRow.set_at),
  r.body.data.previous,
);
const g2 = r.body.data.goal as Json;
const hist =
  await sql`SELECT * FROM profile_domain_goal WHERE profile_id=${HM}::uuid AND domain='metabolic' ORDER BY set_at, id`;
check(
  'DB: two rows now (append-only history), the first untouched',
  hist.length === 2 &&
    hist[0].id === g1.id &&
    hist[0].target_status === 'optimise' &&
    hist[0].note === NOTE1 &&
    hist[1].id === g2.id &&
    hist[1].note === null,
  hist.map((h) => [h.target_status, h.note]),
);
const [cur] =
  await sql`SELECT * FROM profile_domain_goal_current WHERE profile_id=${HM}::uuid AND domain='metabolic'`;
check(
  'DB: the latest-wins view returns the newer row',
  cur.id === g2.id && cur.target_status === 'restore',
  cur,
);
r = await getMap(HM, p1.token);
check(
  'the health map shows the newer goal (restore, null note)',
  r.body.data.domains.find((d: Json) => d.domain === 'metabolic').goal.target === 'restore' &&
    r.body.data.domains.find((d: Json) => d.domain === 'metabolic').goal.note === null,
);
r = await http('PUT', GOALP(HM, 'metabolic'), p1.token, { target: 'restore' });
check(
  'repeating the goal in force records nothing (200, recorded false), the DB still has two rows',
  r.status === 200 &&
    r.body.data.recorded === false &&
    r.body.data.goal.id === g2.id &&
    (
      await sql`SELECT 1 FROM profile_domain_goal WHERE profile_id=${HM}::uuid AND domain='metabolic'`
    ).length === 2,
  r.body,
);
r = await http('PUT', GOALP(HM, 'metabolic'), p1.token, {
  target: 'restore',
  note: 'Same target, a note added.',
});
check(
  'the same target with a new note IS a change (recorded)',
  r.status === 200 && r.body.data.recorded === true,
  r.body,
);
r = await http('PUT', GOALP(HM, 'gut'), p1.token, { target: 'optimise' });
check(
  'a goal on another domain is independent (recorded)',
  r.status === 200 && r.body.data.recorded === true,
  r.body,
);
r = await getMap(HM, p1.token);
check(
  'the map after the goal changes equals the rebuilt value (latest wins per domain)',
  compareMap(r.body.data, await expectedMap(HM, 'care_team'), 'care_team').length === 0,
  compareMap(r.body.data, await expectedMap(HM, 'care_team'), 'care_team'),
);

// constraint / trigger probes: direct SQL on the append-only table, each refused by the database itself
const probe = async (query: () => Promise<unknown>) => {
  try {
    await query();
    return null;
  } catch (e) {
    return String((e as Error).message ?? e);
  }
};
let err = await probe(
  () => sql`UPDATE profile_domain_goal SET note='tampered' WHERE id=${g1.id}::uuid`,
); // probe: append-only trigger
check(
  'probe: UPDATE of a goal row is refused by the trigger',
  !!err && /append-only/.test(err),
  err,
);
err = await probe(() => sql`DELETE FROM profile_domain_goal WHERE id=${g1.id}::uuid`); // probe: append-only trigger
check(
  'probe: DELETE of a goal row is refused by the trigger',
  !!err && /append-only/.test(err),
  err,
);
err = await probe(
  () =>
    sql`INSERT INTO profile_domain_goal (profile_id, domain, target_status, set_by_user_id) VALUES (${HM}::uuid, 'gut', 'reverse', ${p1.userId}::uuid)`,
); // probe: CHECK target in (restore, optimise)
check(
  'probe: a target of reverse is refused by the CHECK constraint',
  !!err && /profile_domain_goal_target_check/.test(err),
  err,
);
err = await probe(
  () =>
    sql`INSERT INTO profile_domain_goal (profile_id, domain, target_status, note, set_by_user_id) VALUES (${HM}::uuid, 'gut', 'optimise', '', ${p1.userId}::uuid)`,
); // probe: CHECK note length
check(
  'probe: an empty note is refused by the CHECK constraint',
  !!err && /profile_domain_goal_note_check/.test(err),
  err,
);
const [still] =
  await sql`SELECT note, target_status FROM profile_domain_goal WHERE id=${g1.id}::uuid`;
check(
  'the probed row is intact',
  still?.note === NOTE1 && still.target_status === 'optimise',
  still,
);

section('5b. goals: who may set one, and the negative matrix');
await fresh();
snap = await snapshot(HM);
const goalBody = { target: 'optimise' };
r = await http('PUT', GOALP(HM, 'liver'), p2.token, goalBody);
check('a doctor who is not the lead: 403', r.status === 403, r.body);
r = await http('PUT', GOALP(HM, 'liver'), ownerA.token, goalBody);
check('the account holder: 403 (no health_map:write)', r.status === 403, r.body);
r = await http('PUT', GOALP(HM, 'liver'), admin.token, goalBody);
check('an admin with no seat: 403 (not the lead)', r.status === 403, r.body);
r = await http('PUT', GOALP(HM, 'liver'), limitedToken, goalBody);
check('a token with no health_map:write: 403', r.status === 403, r.body);
r = await http('PUT', GOALP(HM, 'liver'), p4.token, goalBody);
check('a provider with no seat on the profile: 404', r.status === 404, r.body);
r = await http('PUT', GOALP(PB, 'liver'), p1.token, goalBody);
check('cross-tenant: p1 on ownerB’s profile PB: 404', r.status === 404, r.body);
r = await http('PUT', GOALP(HM, 'liver'), pPend.token, goalBody);
// G108: the goal PUT answers 404 to a seat that is not active, as the READ does (confirm and
// red-flag clear keep their own 403 for former seats).
check('a pending-consent seat: 404 (no standing, same as the read)', r.status === 404, r.body);
r = await http('PUT', GOALP(HM, 'liver'), pGone.token, goalBody);
check('a removed member: 404 (same rule as the read)', r.status === 404, r.body);
r = await http('PUT', GOALP(HM, 'liver'), null, goalBody);
check('no token: 401', r.status === 401, r.body);
r = await http('PUT', GOALP(HM, 'metabolism'), p1.token, goalBody);
check('an unknown domain key: 400', r.status === 400, r.body);
r = await http('PUT', GOALP(HM, 'Metabolic'), p1.token, goalBody);
check('a wrong-case domain key: 400', r.status === 400, r.body);
for (const [name, body] of [
  ['target reverse', { target: 'reverse' }],
  ['target acute', { target: 'acute' }],
  ['no target', {}],
  ['an unknown key', { target: 'optimise', extra: 1 }],
  ['a blank note', { target: 'optimise', note: '   ' }],
  ['a 1001 character note', { target: 'optimise', note: 'x'.repeat(1001) }],
  ['target not a string', { target: 5 }],
] as const) {
  r = await http('PUT', GOALP(HM, 'liver'), p1.token, body);
  check(`a bad body (${name}): 400`, r.status === 400, r.body);
}
r = await malformedJson('PUT', GOALP(HM, 'liver'), p1.token);
check('malformed JSON: 400', r.status === 400, r.body);
r = await http('PUT', '/profiles/not-a-uuid/health-map/goals/liver', p1.token, goalBody);
check('a profile id that is not a UUID: 400', r.status === 400, r.body);
r = await http('PUT', GOALP(HM, 'liver'), p1.token, { target: 'optimise', note: 'x'.repeat(1000) });
check(
  'a 1000 character note is accepted (the limit is inclusive)',
  r.status === 200 && r.body.data.recorded === true,
  r.body,
);
await sleep(700);
after = await snapshot(HM);
check(
  'side effects: the refusals wrote nothing except audit and the one accepted goal',
  JSON.stringify(changed(snap, after).sort()) === JSON.stringify(['goals', 'phi', 'teamAudit']) &&
    after.goals === snap.goals + 1,
  changed(snap, after),
);
await expectRevoked(p1.account, 'PUT', GOALP(HM, 'liver'), goalBody);
await fresh();
// inactive profile
r = await http('PUT', GOALP(INACT, 'liver'), p1.token, goalBody);
check('INACT (active) accepts a goal first (200)', r.status === 200, r.body);
r = await deactivateProfile(ownerA.token, INACT);
check('the owner deactivates INACT', r.status === 200, r.body);
r = await http('PUT', GOALP(INACT, 'liver'), p1.token, { target: 'restore' });
check('an inactive profile: PUT 404', r.status === 404, r.body);
const [{ n: inactGoals }] =
  await sql`SELECT count(*)::int AS n FROM profile_domain_goal WHERE profile_id=${INACT}::uuid`;
check('DB: the inactive profile gained no goal row', inactGoals === 1, inactGoals);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('6. owner view: plain language, care-team fields absent');
await fresh();
r = await http('POST', `/profiles/${HM}/red-flags`, p2.token, {
  flag: 'severe_hypertension',
  note: 'BP 190/120 at the clinic.',
});
check('p2 raises a red flag (201); its text is a clinician’s record', r.status === 201, r.body);
const flagId = r.body.data.id as string;
r = await getMap(HM, ownerA.token);
check('the owner reads the health map (200)', r.status === 200 && r.body.success === true, r.body);
const ow = r.body.data as Json;
const owText = JSON.stringify(ow);
check('view is owner', ow.view === 'owner');
check(
  'every field equals the rebuilt owner value',
  compareMap(ow, await expectedMap(HM, 'owner'), 'owner').length === 0,
  compareMap(ow, await expectedMap(HM, 'owner'), 'owner'),
);
check(
  'overall: the owner gets the open flag COUNT (1) and no flag keys, no review_required, no reassessment, no counted_from',
  ow.overall.open_flag_count === 1 &&
    !('open_flags' in ow.overall) &&
    !('review_required' in ow.overall) &&
    !('reassessment_pending' in ow.overall) &&
    !('next_review_counted_from' in ow.overall),
  ow.overall,
);
check(
  'key absence: no lines, draft_items, set_by on confirmed_state, no insufficient_reasons anywhere in the owner answer',
  ow.domains.every(
    (d: Json) =>
      !('lines' in d.why) &&
      !('draft_items' in d.working_on) &&
      !('set_by' in (d.current.confirmed_state ?? {})) &&
      !('insufficient_reasons' in d.why) &&
      JSON.stringify(Object.keys(d.why).sort()) === JSON.stringify(['available', 'summary']),
  ),
  ow.domains[0].why,
);
check(
  'owner sections_status has no reassessment key',
  !('reassessment' in ow.sections_status) && 'flags' in ow.sections_status,
  ow.sections_status,
);
const [dbFlag] = await sql`SELECT * FROM profile_red_flags WHERE id=${flagId}::uuid`;
const clsRow = await latestCls(HM);
const basisTexts: string[] = Object.values(clsRow.domain_scores.domains as Json).flatMap((d) =>
  ((d as Json).basis as Json[]).map((b) => b.text as string).filter((t) => t && t.length > 8),
);
const draftRow = (await expectedMap(HM, 'care_team')).domains.flatMap((d: Json) =>
  d.working_on.draft_items.map((i: Json) => i.label as string),
);
const taskLabels = new Set(
  (await sql`SELECT label FROM care_plan_task WHERE profile_id=${HM}::uuid`).map(
    (t) => t.label as string,
  ),
);
const draftOnly = draftRow.filter((l: string) => !taskLabels.has(l));
check(
  'owner text has none of: the flag key, flag note, clinician note, set_by user id, the goal note, flag id',
  !owText.includes('severe_hypertension') &&
    !owText.includes('BP 190/120') &&
    !owText.includes('HbA1c recheck') &&
    !owText.includes(p1.userId) &&
    !owText.includes(NOTE1) &&
    !owText.includes('Same target, a note added') &&
    !owText.includes(flagId) &&
    dbFlag.flag_key === 'severe_hypertension',
);
check(
  'owner text has none of the evidence text stored by ai-content, nor a rule id',
  basisTexts.length > 0 &&
    basisTexts.every((t) => !owText.includes(t)) &&
    !/kw\.[a-z_]+\.\d/.test(owText),
  { sample: basisTexts[0] },
);
check(
  'owner text has none of the draft-only plan lines',
  draftOnly.length > 0 && draftOnly.every((l: string) => !owText.includes(l)),
  draftOnly,
);
check(
  'owner why is a plain sentence naming the area and the kinds of evidence',
  ow.domains
    .filter((d: Json) => d.current.status !== 'insufficient_data')
    .every((d: Json) => d.why.summary.startsWith(d.label)),
  ow.domains.map((d: Json) => d.why.summary),
);
check(
  'owner working_on: the approved tasks only, with their keys',
  ow.domains.find((d: Json) => d.domain === 'metabolic').working_on.tasks[0].label ===
    'Walk after a main meal',
);
r = await getMap(HM, p1.token);
const lead = r.body.data as Json;
const leadText = JSON.stringify(lead);
check(
  'care team view: view care_team, the flag key, the flag, review_required, reassessments and draft items are all there',
  lead.view === 'care_team' &&
    lead.overall.open_flag_count === 1 &&
    lead.overall.open_flags[0].flag_key === 'severe_hypertension' &&
    lead.overall.open_flags[0].id === flagId &&
    lead.overall.review_required === true &&
    lead.overall.reassessment_pending >= 1 &&
    leadText.includes('Same target, a note added') &&
    lead.domains.every((d: Json) => Array.isArray(d.why.lines) && 'draft_items' in d.working_on),
  lead.overall,
);
check(
  'care team: every field equals the rebuilt value with a flag open',
  compareMap(lead, await expectedMap(HM, 'care_team'), 'care_team').length === 0,
  compareMap(lead, await expectedMap(HM, 'care_team'), 'care_team'),
);
r = await getMap(HM, p2.token);
check(
  'a non-lead member gets the full care team view too, equal to the lead’s (apart from the timestamp)',
  r.status === 200 &&
    r.body.data.view === 'care_team' &&
    Bun.deepEquals({ ...r.body.data, generated_at: 0 }, { ...lead, generated_at: 0 }),
);
r = await http('POST', `/profiles/${HM}/red-flags/${flagId}/clear`, p1.token, {
  note: 'Repeat BP 128/80.',
});
check('the lead clears the flag (200)', r.status === 200, r.body);
r = await getMap(HM, p1.token);
check(
  'after clearing: no open flags, review_required false',
  r.body.data.overall.open_flag_count === 0 &&
    r.body.data.overall.review_required === false &&
    r.body.data.overall.open_flags.length === 0,
  r.body.data.overall,
);
check(
  'and the owner’s count is 0',
  (await getMap(HM, ownerA.token)).body.data.overall.open_flag_count === 0,
);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('7. who may read: the negative matrix');
await fresh();
r = await getMap(HM, null as unknown as string);
check('no token: 401', r.status === 401, r.body);
r = await getMap(PB, ownerA.token);
check('cross-tenant: ownerA on ownerB’s profile: 404', r.status === 404, r.body);
r = await getMap(PB, p1.token);
check('cross-tenant: p1 (a lead elsewhere) on PB: 404', r.status === 404, r.body);
r = await getMap(HM, ownerB.token);
check('cross-tenant: ownerB on ownerA’s profile: 404', r.status === 404, r.body);
r = await getMap(HM, p4.token);
check('a provider with no seat: 404', r.status === 404, r.body);
r = await getMap(HM, p3.token);
check('a lead of another profile: 404', r.status === 404, r.body);
r = await getMap(HM, pPend.token);
check('a pending-consent seat: 404', r.status === 404, r.body);
r = await getMap(HM, pGone.token);
check('a removed member: 404', r.status === 404, r.body);
r = await getMap(HM, admin.token);
check('an admin with no seat: 403 (no seat, no clinical view)', r.status === 403, r.body);
r = await getMap(HM, limitedToken);
check('a token without health_map:read: 403', r.status === 403, r.body);
r = await getMap(INACT, ownerA.token);
check('an inactive profile: the owner gets 404', r.status === 404, r.body);
r = await getMap(INACT, p1.token);
check('an inactive profile: the lead gets 404', r.status === 404, r.body);
r = await getMap('not-a-uuid', p1.token);
check('a profile id that is not a UUID: 400', r.status === 400, r.body);
r = await http('GET', `${HMAP(HM)}?limit=5`, p1.token);
check(
  'an unknown query parameter: 400',
  r.status === 400 && r.body.error.code === 'VALIDATION_ERROR',
  r.body,
);
r = await http('GET', `${HMAP(HM)}/`, null as unknown as string);
check('the trailing-slash path without a token is 401, not a leak', r.status === 401, r.status);
await expectRevoked(ownerA, 'GET', HMAP(HM));
await expectRevoked(p1.account, 'GET', HMAP(HM));
const [{ n: aiRowsPb }] =
  await aiDb`SELECT count(*)::int AS n FROM rro_classifications WHERE profile_id=${PB}::uuid`;
check('cross-tenant reads created nothing for PB', aiRowsPb === 0);
// the response for a profile the caller cannot see leaks nothing about it
r = await getMap(PB, p1.token);
check(
  'the 404 body names no profile data',
  !JSON.stringify(r.body).includes('Other') && r.body.success === false,
  r.body,
);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('8. PHI audit');
await sleep(800);
const p1Rows =
  await sql`SELECT * FROM phi_access_log WHERE profile_id=${HM}::uuid AND actor_id=${p1.credentialId} AND action='health_map.access' ORDER BY occurred_at`;
check(
  'every GET and PUT by the lead has a middleware row (purpose care_delivery, resource_type health_map, GET or PUT, path under the profile)',
  p1Rows.length >= 15 &&
    p1Rows.every(
      (a) =>
        a.purpose === 'care_delivery' &&
        a.resource_type === 'health_map' &&
        a.path.startsWith(`/profiles/${HM}/health-map`) &&
        ['GET', 'PUT'].includes(a.method),
    ),
  p1Rows.length,
);
check(
  'the 200s and the refusals are both there, success flag matches the status',
  p1Rows.some((a) => a.status_code === 200 && a.success) &&
    p1Rows.some((a) => a.status_code === 400 && !a.success),
);
const sectionRows =
  await sql`SELECT * FROM phi_access_log WHERE profile_id=${HM}::uuid AND action='health_map.read.sections' ORDER BY occurred_at`;
const byOwner = sectionRows.filter((a) => a.actor_id === ownerA.credentialId);
const byLead = sectionRows.filter((a) => a.actor_id === p1.credentialId);
check(
  'successful reads add a section row naming the view and the sections: owner rows say owner, lead rows say care_team',
  byOwner.length >= 3 &&
    byOwner.every(
      (a) =>
        a.detail.view === 'owner' &&
        a.detail.sections_status.domain_state === 'ok' &&
        !('reassessment' in a.detail.sections_status),
    ) &&
    byLead.length >= 5 &&
    byLead.every(
      (a) => a.detail.view === 'care_team' && 'reassessment' in a.detail.sections_status,
    ),
  { owner: byOwner.length, lead: byLead.length },
);
check(
  'refusals leave no section row (the 403/404 callers have none)',
  sectionRows.every(
    (a) =>
      ![
        p4.credentialId,
        admin.credentialId,
        ownerB.credentialId,
        pPend.account.credentialId,
        pGone.account.credentialId,
      ].includes(a.actor_id),
  ),
);
const refusals =
  await sql`SELECT actor_id, status_code, success FROM phi_access_log WHERE action='health_map.access' AND actor_id = ANY(${[p4.credentialId, admin.credentialId, ownerB.credentialId]}) `;
check(
  'the refusals themselves are logged (403 for the admin, 404 for the strangers), success false',
  refusals.some((a) => a.actor_id === admin.credentialId && a.status_code === 403 && !a.success) &&
    refusals.some((a) => a.actor_id === p4.credentialId && a.status_code === 404 && !a.success) &&
    refusals.some((a) => a.actor_id === ownerB.credentialId && a.status_code === 404 && !a.success),
  refusals,
);
const anon =
  await sql`SELECT 1 FROM phi_access_log WHERE actor_id='anonymous' AND action='health_map.access' AND status_code=401 AND occurred_at > now() - interval '30 minutes'`;
check('the unauthenticated attempt is logged (401)', anon.length >= 1);
const [{ n: aiPhi }] =
  await aiDb`SELECT count(*)::int AS n FROM phi_access_log WHERE profile_id=${HM}::uuid AND actor_id=${ownerA.credentialId} AND occurred_at > now() - interval '30 minutes' AND action LIKE 'health_map%'`.catch(
    () => [{ n: 0 }],
  );
check('ai-content logged no health-map access (it is user-provider’s route)', aiPhi === 0);
const beforeGet = await snapshot(HM);
r = await getMap(HM, p1.token);
await sleep(500);
const afterGet = await snapshot(HM);
check(
  'a GET changes nothing but the PHI log (+2: middleware and sections)',
  JSON.stringify(changed(beforeGet, afterGet)) === JSON.stringify(['phi']) &&
    afterGet.phi === beforeGet.phi + 2,
  { changed: changed(beforeGet, afterGet), d: afterGet.phi - beforeGet.phi },
);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('9. ai-content down: what user-provider holds is kept, the rest says why');
await fresh();
const liveLead = (await getMap(HM, p1.token)).body.data as Json;
const liveOwner = (await getMap(HM, ownerA.token)).body.data as Json;
r = await getMap(HM, p1.token, DEAD);
check(
  'the degraded instance answers 200 for the lead',
  r.status === 200 && r.body.success === true,
  r.body,
);
const dd = r.body.data as Json;
check(
  'classification, basis and history are unavailable with a reason code each; the other sections are ok',
  dd.sections_status.classification === 'unavailable' &&
    dd.sections_status.basis === 'unavailable' &&
    dd.sections_status.history === 'unavailable' &&
    ['domain_state', 'goals', 'plan', 'check_in', 'flags', 'reassessment'].every(
      (s) => dd.sections_status[s] === 'ok',
    ) &&
    ['classification', 'basis', 'history'].every((s) =>
      /^[A-Z0-9_]{3,60}$/.test(dd.unavailable_reasons[s] ?? ''),
    ),
  { s: dd.sections_status, why: dd.unavailable_reasons },
);
check(
  'current is unavailable (available false, reason code, null status/score/at) in every domain',
  dd.domains.every(
    (d: Json) =>
      d.current.available === false &&
      /^[A-Z0-9_]{3,60}$/.test(d.current.reason) &&
      d.current.status === null &&
      d.current.score === null &&
      d.current.at === null &&
      d.current.classification_id === null &&
      d.current.awaiting_confirmation === false &&
      d.trend_vs_baseline === null,
  ),
  dd.domains[0].current,
);
check(
  'ninety_day says unavailable; why says unavailable with no lines and no summary',
  dd.domains.every(
    (d: Json) =>
      d.ninety_day.reason === 'unavailable' &&
      d.ninety_day.status === null &&
      d.why.available === false &&
      d.why.lines.length === 0 &&
      d.why.summary === null,
  ),
);
check(
  'what user-provider holds is kept and equal to the live answer: baseline, confirmed state, goal, working on, next, flags',
  dd.domains.every((d: Json, i: number) => {
    const l = liveLead.domains[i];
    return (
      Bun.deepEquals(d.baseline, l.baseline) &&
      Bun.deepEquals(d.current.confirmed_state, l.current.confirmed_state) &&
      d.current.confirmed === l.current.confirmed &&
      Bun.deepEquals(d.goal, l.goal) &&
      Bun.deepEquals(d.working_on, l.working_on) &&
      Bun.deepEquals(d.next, l.next)
    );
  }) &&
    dd.overall.stage === liveLead.overall.stage &&
    dd.overall.open_flag_count === liveLead.overall.open_flag_count &&
    dd.overall.reassessment_pending === liveLead.overall.reassessment_pending &&
    Bun.deepEquals(dd.overall.next_check_in, liveLead.overall.next_check_in),
);
check(
  'the next review date needs ai-content’s observation period, so it is null here',
  dd.overall.next_review_due === null,
  dd.overall,
);
check(
  'DB cross-check on the degraded answer (baseline, confirmed state, goal, tasks) equals the tables',
  compareMap(dd, await expectedMap(HM, 'care_team', false), 'care_team').filter(
    (x) => !x.startsWith('overall.next_review'),
  ).length === 0,
  compareMap(dd, await expectedMap(HM, 'care_team', false), 'care_team'),
);
r = await getMap(HM, ownerA.token, DEAD);
const od = r.body.data as Json;
check(
  'the owner degrades the same way (200, view owner, no reassessment key), baseline and goal kept',
  r.status === 200 &&
    od.view === 'owner' &&
    od.sections_status.classification === 'unavailable' &&
    !('reassessment' in od.sections_status) &&
    od.domains.every(
      (d: Json, i: number) =>
        Bun.deepEquals(d.baseline, liveOwner.domains[i].baseline) &&
        Bun.deepEquals(d.goal, liveOwner.domains[i].goal) &&
        (d.why.summary === null) === (d.current.status === null),
    ),
  od.sections_status,
);
r = await getMap(HM, ownerA.token, DEAD);
check(
  'refusals are unchanged on the degraded instance: owner of another profile 404, admin 403',
  (await getMap(HM, ownerB.token, DEAD)).status === 404 &&
    (await getMap(HM, admin.token, DEAD)).status === 403,
);
r = await http('PUT', GOALP(HM, 'brain_mental'), p1.token, { target: 'optimise' }, DEAD);
check(
  'a goal can be set while ai-content is down (it is user-provider’s own data) (200)',
  r.status === 200 && r.body.data.recorded === true,
  r.body,
);
await sleep(500);
const degradedAudit =
  await sql`SELECT detail FROM phi_access_log WHERE profile_id=${HM}::uuid AND action='health_map.read.sections' AND detail->'sections_status'->>'classification'='unavailable' ORDER BY occurred_at DESC LIMIT 1`;
check(
  'the audit row of a degraded read records which sections were unavailable',
  degradedAudit.length === 1,
  degradedAudit,
);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('10. rate limit: 60 a minute per account');
await fresh();
let hit = 0;
for (let i = 1; i <= 70 && !hit; i++)
  if ((await getMap('not-a-uuid', p4.token)).status === 429) hit = i;
check(
  'the health map is rate limited (429 within 70 calls, malformed ids counted too)',
  hit > 0 && hit <= 62,
  { hit },
);
check(
  'the limiter is per account: the lead is unaffected',
  (await getMap(EMPTY, p1.token)).status === 200,
);
await clearRateLimit('health-map', p4.credentialId);
let hit2 = 0;
for (let i = 1; i <= 70 && !hit2; i++)
  if ((await http('PUT', GOALP(RL, 'gut'), p4.token, { target: 'optimise' })).status === 429)
    hit2 = i;
check('the same window covers the PUT route (429 within 70 calls)', hit2 > 0, { hit2 });
await clearRateLimit('health-map', p4.credentialId);

// ═════════════════════════════════════════════════════════════════════════════════════════════
section('11. gate: the final answer once more, against every source');
await fresh();
r = await getMap(HM, p1.token);
check(
  'final lead view equals the tables and ai-content’s stored classification',
  compareMap(r.body.data, await expectedMap(HM, 'care_team'), 'care_team').length === 0,
  compareMap(r.body.data, await expectedMap(HM, 'care_team'), 'care_team'),
);
r = await getMap(HM, ownerA.token);
check(
  'final owner view equals the tables and ai-content’s stored classification',
  compareMap(r.body.data, await expectedMap(HM, 'owner'), 'owner').length === 0,
  compareMap(r.body.data, await expectedMap(HM, 'owner'), 'owner'),
);

if (process.env.HM_DUMP) {
  // Optional: write the two final answers to a folder, to paste real shapes into the docs.
  await Bun.write(
    `${process.env.HM_DUMP}/care_team.json`,
    JSON.stringify((await getMap(HM, p1.token)).body, null, 2),
  );
  await Bun.write(
    `${process.env.HM_DUMP}/owner.json`,
    JSON.stringify((await getMap(HM, ownerA.token)).body, null, 2),
  );
}

// cleanup: this run's own ai-content rows (nothing else is deleted)
const mine = [HM, EMPTY, NOCLS, INACT, RL, PB];
await aiDb`DELETE FROM rro_classifications WHERE profile_id = ANY(${mine}::uuid[])`.catch(() => {});
await aiDb`DELETE FROM intake_submissions WHERE profile_id = ANY(${mine}::uuid[])`.catch(() => {});
await stopDead();
await finish(stopDead);
