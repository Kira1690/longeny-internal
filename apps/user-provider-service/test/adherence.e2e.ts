/**
 * Adherence + outcomes (V-W11-3). Framework section 12 step 8 (Continuous measurement); spec 12
 * care plans, tasks and check-ins; the Week 11 exit criterion "a week of check-ins yields an
 * adherence number".
 *
 * Check-ins are made through the real route over the last 12 days (the most the API allows).
 * The numbers the adherence route returns are cross-checked two ways: against constants worked
 * out by hand in this file, and against a calculation done here from the RAW check_in and task
 * rows read out of the database, written independently of computeAdherence.
 *
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3021 TEST_BASE_URL=http://localhost:3022 \
 *     bun run apps/user-provider-service/test/adherence.e2e.ts
 */
import crypto from 'node:crypto';
import {
  http,
  AuditTracker,
  type Json,
  PLAN_V2,
  type PlanContent,
  UP,
  authHttp,
  check,
  clearRateLimit,
  core,
  finish,
  hmac,
  iso,
  register,
  section,
  setupFixture,
  utcToday,
} from './support/tracking-fixture.js';

const fix = await setupFixture('w11ad');
const { A, B, p1, p2, p3, admin, noPermToken } = fix;
const T = new AuditTracker();
const ADH = 'adherence.access';
const OUT = 'profile_outcome.access';

const PLAN: PlanContent = {
  title: 'Mobility plan',
  items: [
    {
      item_key: 'morning_walk',
      label: 'Morning walk',
      category: 'movement',
      frequency: 'daily',
      target_count: 1,
    },
    {
      item_key: 'hip_stretch',
      label: 'Hip stretch',
      category: 'movement',
      frequency: 'daily',
      target_count: 2,
    },
    {
      item_key: 'quad_strength_set',
      label: 'Quadriceps set',
      category: 'movement',
      frequency: 'weekly',
      target_count: 3,
    },
    {
      item_key: 'breathing_session',
      label: 'Breathing session',
      frequency: 'custom',
      target_count: 5,
    },
  ],
};

try {
  const dad = await fix.mkProfile('Dad');
  const bare = await fix.mkProfile('Bare'); // no plan
  const gone = await fix.mkProfile('Gone');
  await fix.addMember(dad, p1, 'lead', admin);
  await fix.addMember(dad, p2, 'doctor', p1.token);
  await fix.addMember(gone, p1, 'lead', admin);
  const dadPlan = await fix.approvePlan(dad, p1.token, PLAN);
  await fix.approvePlan(gone, p1.token, PLAN);
  check(
    'owner deactivates gone',
    (await http('DELETE', `/profiles/${gone}`, A.token)).status === 200,
  );

  const day = (n: number) => utcToday(n);
  const today = day(0);
  const ymd = (d: Date | string) => new Date(d).toISOString().slice(0, 10);

  const getAdh = async (token: string | null, pid: string, qs = '', track = true) => {
    const r = await http('GET', `/profiles/${pid}/adherence${qs}`, token);
    if (track) T.record(pid, ADH, r.status);
    return r;
  };
  const getOut = async (token: string | null, pid: string, qs = '', track = true) => {
    const r = await http('GET', `/profiles/${pid}/outcomes${qs}`, token);
    if (track) T.record(pid, OUT, r.status);
    return r;
  };

  // ── 1. Real check-ins over the window ───────────────────────────────────────
  section('1. a week and more of check-ins through the real route');
  const entries = (o: Record<string, number>) =>
    Object.entries(o).map(([item_key, done_count]) => ({ item_key, done_count }));
  const plan: Array<[string, number, Record<string, number>]> = [
    [A.token, 0, { morning_walk: 1, hip_stretch: 2, quad_strength_set: 1 }],
    [A.token, 1, { morning_walk: 1, hip_stretch: 1 }],
    [A.token, 2, { morning_walk: 0 }],
    [A.token, 3, { morning_walk: 1, hip_stretch: 2, quad_strength_set: 2, breathing_session: 2 }],
    [A.token, 5, { morning_walk: 1, hip_stretch: 5, quad_strength_set: 1 }],
    [A.token, 6, { breathing_session: 3 }],
    [A.token, 9, { morning_walk: 1 }],
    [p1.token, 10, { morning_walk: 1, hip_stretch: 1 }], // the lead records one too
    [A.token, 12, { morning_walk: 1, hip_stretch: 2 }],
  ];
  for (const [token, ago, e] of plan) {
    const r = await http('POST', `/profiles/${dad}/check-ins`, token, {
      check_in_date: day(-ago),
      entries: entries(e),
    });
    check(`check-in for ${day(-ago)} -> 201`, r.status === 201, r.body);
  }
  const raw = async () =>
    (
      await core`SELECT check_in_date, entries FROM care_plan_check_in WHERE profile_id = ${dad}::uuid`
    ).map((x) => ({
      date: ymd(x.check_in_date),
      entries: x.entries as Array<{ item_key: string; done_count: number }>,
    }));
  check('DB: 9 check-ins stored', (await raw()).length === 9);

  // The independent calculation: raw rows in, numbers out, no shared code with computeAdherence.
  const rawActiveTasks = () =>
    core`SELECT item_key, frequency, target_count FROM care_plan_task WHERE profile_id = ${dad}::uuid AND status = 'active' ORDER BY item_key`;
  const hand = async (from: string, to: string) => {
    const days = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
    const cis = (await raw()).filter((c) => c.date >= from && c.date <= to);
    const tasks = await rawActiveTasks();
    let sumExp = 0;
    let sumDone = 0;
    const items: Record<string, { expected: number; done: number; pct: number }> = {};
    for (const t of tasks) {
      const expected =
        t.frequency === 'daily'
          ? t.target_count * days
          : t.frequency === 'weekly'
            ? t.target_count * Math.ceil(days / 7)
            : t.target_count;
      let done = 0;
      for (const c of cis)
        for (const e of c.entries) if (e.item_key === t.item_key) done += e.done_count;
      done = Math.min(done, expected);
      items[t.item_key] = { expected, done, pct: Math.round((done / expected) * 10000) / 100 };
      sumExp += expected;
      sumDone += done;
    }
    return {
      days,
      count: cis.length,
      items,
      sumExp,
      sumDone,
      overall: sumExp > 0 ? Math.round((sumDone / sumExp) * 10000) / 100 : null,
    };
  };
  const matchesHand = async (body: Json, from: string, to: string) => {
    const h = await hand(from, to);
    return (
      body.from === from &&
      body.to === to &&
      body.days === h.days &&
      body.check_in_count === h.count &&
      body.expected_total === h.sumExp &&
      body.done_total === h.sumDone &&
      body.overall_pct === h.overall &&
      body.items.length === Object.keys(h.items).length &&
      body.items.every(
        (i: Json) =>
          h.items[i.item_key] &&
          i.expected === h.items[i.item_key]?.expected &&
          i.done === h.items[i.item_key]?.done &&
          i.pct === h.items[i.item_key]?.pct,
      )
    );
  };
  const item = (body: Json, key: string) => body.items.find((i: Json) => i.item_key === key);

  // ── 2. The numbers ──────────────────────────────────────────────────────────
  section('2. GET adherence: hand-worked constants and the raw-row calculation');
  let r = await getAdh(A.token, dad);
  check(
    'default window: 200, the last 28 days ending today',
    r.status === 200 &&
      r.body.data.from === day(-27) &&
      r.body.data.to === today &&
      r.body.data.days === 28 &&
      r.body.data.profile_id === dad,
    r.body,
  );
  check(
    '28 days, by hand: walk 7/28 (25), stretch 13/56 (23.21), quad 4/12 (33.33), breathing 5/5 (100)',
    item(r.body.data, 'morning_walk')?.done === 7 &&
      item(r.body.data, 'morning_walk')?.expected === 28 &&
      item(r.body.data, 'morning_walk')?.pct === 25 &&
      item(r.body.data, 'hip_stretch')?.done === 13 &&
      item(r.body.data, 'hip_stretch')?.expected === 56 &&
      item(r.body.data, 'hip_stretch')?.pct === 23.21 &&
      item(r.body.data, 'quad_strength_set')?.done === 4 &&
      item(r.body.data, 'quad_strength_set')?.expected === 12 &&
      item(r.body.data, 'quad_strength_set')?.pct === 33.33 &&
      item(r.body.data, 'breathing_session')?.done === 5 &&
      item(r.body.data, 'breathing_session')?.expected === 5 &&
      item(r.body.data, 'breathing_session')?.pct === 100,
    r.body.data.items,
  );
  check(
    '28 days, by hand: overall 29/101 = 28.71, 9 check-ins, nothing excluded',
    r.body.data.overall_pct === 28.71 &&
      r.body.data.expected_total === 101 &&
      r.body.data.done_total === 29 &&
      r.body.data.check_in_count === 9 &&
      r.body.data.excluded.length === 0,
    r.body.data,
  );
  check(
    '28 days: equals the calculation from the raw database rows',
    await matchesHand(r.body.data, day(-27), today),
  );
  check(
    'item labels, frequencies and targets come from the tasks',
    item(r.body.data, 'quad_strength_set')?.label === 'Quadriceps set' &&
      item(r.body.data, 'quad_strength_set')?.frequency === 'weekly' &&
      item(r.body.data, 'quad_strength_set')?.target_count === 3,
  );

  r = await getAdh(A.token, dad, `?from=${day(-6)}&to=${today}`);
  check(
    '7 days, by hand: walk 4/7, stretch 10/14, quad 4 capped to 3/3, breathing 5/5; overall 22/29 = 75.86',
    r.status === 200 &&
      item(r.body.data, 'morning_walk')?.pct === 57.14 &&
      item(r.body.data, 'hip_stretch')?.pct === 71.43 &&
      item(r.body.data, 'quad_strength_set')?.done === 3 &&
      item(r.body.data, 'quad_strength_set')?.pct === 100 &&
      r.body.data.overall_pct === 75.86 &&
      r.body.data.check_in_count === 6,
    r.body.data,
  );
  check('7 days: equals the raw-row calculation', await matchesHand(r.body.data, day(-6), today));

  r = await getAdh(A.token, dad, `?from=${today}&to=${today}`);
  check(
    '1 day, by hand: walk 1/1, stretch 2/2, quad 1/3 (weekly counts once), breathing 0/5; overall 4/11 = 36.36',
    r.status === 200 &&
      r.body.data.days === 1 &&
      r.body.data.check_in_count === 1 &&
      item(r.body.data, 'quad_strength_set')?.expected === 3 &&
      r.body.data.expected_total === 11 &&
      r.body.data.done_total === 4 &&
      r.body.data.overall_pct === 36.36,
    r.body.data,
  );
  check('1 day: equals the raw-row calculation', await matchesHand(r.body.data, today, today));

  r = await getAdh(A.token, dad, `?from=${day(-9)}&to=${today}`);
  check(
    '10 days, by hand: weekly x2 (quad 4/6 = 66.67); overall 24/41 = 58.54; 7 check-ins',
    r.status === 200 &&
      item(r.body.data, 'quad_strength_set')?.expected === 6 &&
      item(r.body.data, 'quad_strength_set')?.pct === 66.67 &&
      r.body.data.expected_total === 41 &&
      r.body.data.done_total === 24 &&
      r.body.data.overall_pct === 58.54 &&
      r.body.data.check_in_count === 7,
    r.body.data,
  );
  check('10 days: equals the raw-row calculation', await matchesHand(r.body.data, day(-9), today));

  r = await getAdh(A.token, dad, `?to=${day(-5)}`);
  check(
    'only `to`: from defaults to 27 days before it',
    r.status === 200 &&
      r.body.data.from === day(-32) &&
      r.body.data.to === day(-5) &&
      (await matchesHand(r.body.data, day(-32), day(-5))),
    r.body.data,
  );
  r = await getAdh(A.token, dad, `?from=${day(-3)}`);
  check(
    'only `from`: to defaults to today',
    r.status === 200 &&
      r.body.data.to === today &&
      r.body.data.days === 4 &&
      (await matchesHand(r.body.data, day(-3), today)),
  );
  r = await getAdh(A.token, dad, '?from=2025-01-01&to=2025-01-07');
  check(
    'a window with no check-ins: 0 percent (tasks expected, none done), not null',
    r.status === 200 &&
      r.body.data.check_in_count === 0 &&
      r.body.data.overall_pct === 0 &&
      r.body.data.expected_total > 0 &&
      r.body.data.done_total === 0,
    r.body.data,
  );
  r = await getAdh(A.token, dad, `?from=${day(-365)}&to=${today}`);
  check(
    '366 days (the maximum) is accepted and matches the raw rows',
    r.status === 200 &&
      r.body.data.days === 366 &&
      (await matchesHand(r.body.data, day(-365), today)),
  );
  r = await getAdh(p2.token, dad);
  check(
    'an active care team member sees the same numbers',
    r.status === 200 && r.body.data.overall_pct === 28.71,
  );
  r = await getAdh(p1.token, dad);
  check('the lead too', r.status === 200 && r.body.data.overall_pct === 28.71);

  r = await getAdh(A.token, bare);
  check(
    'a profile with no care plan: overall_pct is null (never 0), nothing expected',
    r.status === 200 &&
      r.body.data.overall_pct === null &&
      r.body.data.items.length === 0 &&
      r.body.data.expected_total === 0 &&
      r.body.data.check_in_count === 0,
    r.body.data,
  );

  // ── 3. Negative matrix ──────────────────────────────────────────────────────
  section('3. GET adherence: negative matrix, read-only');
  const tables = async () => ({
    ci: await core`SELECT * FROM care_plan_check_in WHERE profile_id = ANY(${[dad, bare, gone]}::uuid[]) ORDER BY id`,
    tk: await core`SELECT * FROM care_plan_task WHERE profile_id = ANY(${[dad, bare, gone]}::uuid[]) ORDER BY id`,
    out: await core`SELECT * FROM profile_outcome WHERE profile_id = ANY(${[dad, bare, gone]}::uuid[]) ORDER BY id`,
  });
  const before = await tables();
  r = await getAdh(null, dad);
  check('no token -> 401', r.status === 401);
  r = await getAdh(noPermToken, dad);
  check('role without adherence:read -> 403', r.status === 403);
  r = await getAdh(admin, dad);
  check(
    'admin -> 403 (adherence is for the owner and the team)',
    r.status === 403 && r.body.error.code === 'FORBIDDEN',
  );
  r = await getAdh(B.token, dad);
  check("another account's user -> 404", r.status === 404);
  r = await getAdh(p3.token, dad);
  check('provider with no relationship -> 404', r.status === 404);
  r = await getAdh(p2.token, bare);
  check('a dad-only member on another profile -> 404', r.status === 404);
  r = await getAdh(A.token, gone);
  check('inactive profile -> 404', r.status === 404);
  r = await getAdh(A.token, crypto.randomUUID());
  check('unknown profile -> 404', r.status === 404);
  r = await getAdh(A.token, 'not-a-uuid', '', false);
  check('malformed profile id -> 400', r.status === 400);
  for (const [name, qs, code] of [
    ['from after to', `?from=${day(-1)}&to=${day(-5)}`, 'INVALID_RANGE'],
    ['to in the future', `?to=${day(1)}`, 'INVALID_RANGE'],
    ['367 days', `?from=${day(-366)}&to=${today}`, 'INVALID_RANGE'],
    ['malformed from', '?from=yesterday', 'VALIDATION_ERROR'],
    ['impossible date', '?to=2026-02-31', 'VALIDATION_ERROR'],
    ['wrong format', '?from=20.10.2026', 'VALIDATION_ERROR'],
  ] as const) {
    r = await getAdh(A.token, dad, qs);
    check(`${name} -> 400 ${code}`, r.status === 400 && r.body.error.code === code, r.body);
  }
  check('no read changed any row', Bun.deepEquals(await tables(), before));

  // ── 4. A new plan version changes what is measured ──────────────────────────
  section('4. plan version 2: the active tasks are what adherence measures');
  await fix.approveNextVersion(dad, dadPlan, p1.token, PLAN_V2);
  r = await getAdh(A.token, dad);
  check(
    'v2 keys only (quad_strength_set is gone), numbers equal the raw-row calculation',
    r.status === 200 &&
      r.body.data.items.map((i: Json) => i.item_key).join() ===
        'breathing_session,hip_stretch,morning_walk' &&
      (await matchesHand(r.body.data, day(-27), today)),
    r.body.data,
  );
  check(
    'by hand: walk 7/56 (12.5), stretch 13/28 (46.43), breathing 5/5; overall 25/89 = 28.09',
    item(r.body.data, 'morning_walk')?.pct === 12.5 &&
      item(r.body.data, 'hip_stretch')?.pct === 46.43 &&
      r.body.data.overall_pct === 28.09,
    r.body.data,
  );

  // ── 5. Outcomes ─────────────────────────────────────────────────────────────
  section('5. POST /internal/outcomes/compute');
  const COMPUTE = '/internal/outcomes/compute';
  const P1 = { periodStart: day(-9), periodEnd: today };
  const outRows = async (pid: string) =>
    (
      await core`SELECT * FROM profile_outcome WHERE profile_id = ${pid}::uuid ORDER BY period_end DESC`
    ).map((x) => ({ ...x, period_start: ymd(x.period_start), period_end: ymd(x.period_end) }));
  const outBefore = await tables();
  r = await hmac('POST', COMPUTE, { ...P1, profileId: dad }, { signature: 'deadbeef' });
  check('bad HMAC signature -> 401', r.status === 401);
  r = await hmac('POST', COMPUTE, { ...P1, profileId: dad }, { omitHeaders: true });
  check('no HMAC headers -> 401', r.status === 401);
  r = await hmac(
    'POST',
    COMPUTE,
    { ...P1, profileId: dad },
    { timestamp: Date.now() - 10 * 60_000 },
  );
  check('stale timestamp -> 401', r.status === 401);
  r = await fetch(`${UP}${COMPUTE}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${p1.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...P1, profileId: dad }),
  }).then((x) => x.status);
  check('a provider JWT is not a service credential -> 401', r === 401, r);
  for (const [name, b] of [
    ['empty body', {}],
    ['missing periodEnd', { periodStart: day(-9) }],
    ['periodStart not a date', { periodStart: 'nope', periodEnd: today }],
    ['impossible date', { periodStart: '2026-02-31', periodEnd: today }],
    ['periodEnd before periodStart', { periodStart: today, periodEnd: day(-3) }],
    ['period of 367 days', { periodStart: day(-366), periodEnd: today }],
    ['periodEnd in the future', { periodStart: day(-3), periodEnd: day(2) }],
    ['profileId not a uuid', { ...P1, profileId: 'abc' }],
    ['unknown field', { ...P1, extra: 1 }],
  ] as const) {
    r = await hmac('POST', COMPUTE, b);
    check(`${name} -> 400`, r.status === 400, r.body);
  }
  r = await hmac('POST', COMPUTE, { ...P1, profileId: crypto.randomUUID() });
  check('unknown profileId -> 404', r.status === 404, r.body);
  r = await hmac('POST', COMPUTE, { ...P1, profileId: gone });
  check('deactivated profileId -> 404', r.status === 404, r.body);
  check('no refusal wrote an outcome row', Bun.deepEquals((await tables()).out, outBefore.out));

  const c1 = await hmac('POST', COMPUTE, { ...P1, profileId: dad });
  check(
    'dad, period 1: 200, created 1',
    c1.status === 200 &&
      c1.body.data.created === 1 &&
      c1.body.data.existing === 0 &&
      c1.body.data.profiles_considered === 1,
    c1.body,
  );
  let dadOut = await outRows(dad);
  const h1 = await hand(P1.periodStart, P1.periodEnd);
  const [dadRro] = await core`SELECT current_state FROM rro_state WHERE profile_id = ${dad}::uuid`;
  const [planNow] =
    await core`SELECT current_version FROM care_plans WHERE profile_id = ${dad}::uuid`;
  const o1 = dadOut[0];
  check(
    'DB: one row, adherence = the raw-row calculation, check-in count, plan version 2 (v2 is in effect)',
    dadOut.length === 1 &&
      o1?.period_start === P1.periodStart &&
      o1?.period_end === P1.periodEnd &&
      Number(o1?.adherence_pct) === h1.overall &&
      o1?.check_in_count === h1.count &&
      o1?.plan_version === planNow?.current_version &&
      o1?.plan_version === 2,
    { o1, h1 },
  );
  check(
    "DB: rro_state is the profile's state (intake when it has none) and domain_statuses is empty",
    o1?.rro_state === (dadRro?.current_state ?? 'intake') &&
      Bun.deepEquals(o1?.domain_statuses, {}),
    o1,
  );
  const view = (x: Json) => ({
    id: x.id,
    profile_id: x.profile_id,
    period_start: x.period_start,
    period_end: x.period_end,
    adherence_pct: x.adherence_pct === null ? null : Number(x.adherence_pct),
    check_in_count: x.check_in_count,
    rro_state: x.rro_state,
    domain_statuses: x.domain_statuses,
    plan_version: x.plan_version,
    computed_at: iso(x.computed_at),
  });
  check(
    'the compute response carries the stored row, field for field',
    Bun.deepEquals(c1.body.data.outcome, view(o1)),
    c1.body.data.outcome,
  );

  // The profile's RRO state moves (real route, lead only). The stored row must NOT change.
  const conf = await http('POST', `/profiles/${dad}/rro-state/confirm`, p1.token, {
    state: 'reverse',
    reason: 'Lead review for the outcomes test.',
    domains: [
      { domain: 'liver', status: 'reverse', score: 2 },
      { domain: 'metabolic', status: 'restore', score: 3 },
    ],
  });
  check(
    'lead confirms rro state reverse with two domain statuses (real route)',
    conf.status === 200,
    conf.body,
  );
  const c1b = await hmac('POST', COMPUTE, { ...P1, profileId: dad });
  check(
    'same period again: created 0, existing 1',
    c1b.status === 200 && c1b.body.data.created === 0 && c1b.body.data.existing === 1,
    c1b.body,
  );
  check(
    'and the stored row is returned exactly as it was (still intake, same computed_at)',
    Bun.deepEquals(c1b.body.data.outcome, view(o1)) &&
      Bun.deepEquals((await outRows(dad))[0], o1) &&
      c1b.body.data.outcome.rro_state === 'intake',
    c1b.body.data.outcome,
  );
  check('exactly one row still', (await outRows(dad)).length === 1);

  const P2 = { periodStart: day(-20), periodEnd: day(-14) };
  const c2 = await hmac('POST', COMPUTE, { ...P2, profileId: dad });
  dadOut = await outRows(dad);
  const o2 = dadOut.find((x) => x.period_end === P2.periodEnd);
  check(
    'dad, period 2 (no check-ins in it): created, adherence 0.00 (tasks expected, none done) — not null',
    c2.status === 200 &&
      c2.body.data.created === 1 &&
      o2 &&
      Number(o2.adherence_pct) === 0 &&
      o2.adherence_pct !== null &&
      o2.check_in_count === 0,
    o2,
  );
  check(
    'period 2 sees the NEW state: reverse, with the two domain statuses',
    o2?.rro_state === 'reverse' &&
      Bun.deepEquals(o2?.domain_statuses, { liver: 'reverse', metabolic: 'restore' }),
    o2,
  );
  check(
    'period 1 is still untouched',
    Bun.deepEquals(
      dadOut.find((x) => x.period_end === P1.periodEnd),
      o1,
    ),
  );

  const cb = await hmac('POST', COMPUTE, { ...P1, profileId: bare });
  const bareOut = (await outRows(bare))[0];
  check(
    'a profile with no plan: row with adherence NULL, plan_version NULL, no check-ins',
    cb.status === 200 &&
      bareOut?.adherence_pct === null &&
      bareOut?.plan_version === null &&
      bareOut?.check_in_count === 0 &&
      cb.body.data.outcome.adherence_pct === null,
    bareOut,
  );

  // Batch rows are keyed by period alone for every profile in the database, so the period is
  // random: a rerun on the same day must not find the previous run's rows.
  const k = 40 + Math.floor(Math.random() * 3000);
  const P3 = { periodStart: day(-27 - k), periodEnd: day(-21 - k) };
  const rowsAt = (p: typeof P3) =>
    core`SELECT profile_id FROM profile_outcome WHERE period_start = ${p.periodStart} AND period_end = ${p.periodEnd}`;
  const batch = await hmac('POST', COMPUTE, P3);
  const batchRows = await rowsAt(P3);
  check(
    'batch (no profileId): 200, counts add up',
    batch.status === 200 &&
      batch.body.data.created === batchRows.length &&
      batch.body.data.created >= 1 &&
      batch.body.data.existing === 0 &&
      batch.body.data.profiles_considered >= batch.body.data.created,
    batch.body,
  );
  const ids = new Set(batchRows.map((x) => x.profile_id));
  check(
    'batch: dad (active tasks) has a row; bare (nothing to measure) and gone (inactive) do not',
    ids.has(dad) && !ids.has(bare) && !ids.has(gone),
  );
  const batch2 = await hmac('POST', COMPUTE, P3);
  check(
    'batch again: created 0 (idempotent), row count unchanged',
    batch2.status === 200 &&
      batch2.body.data.created === 0 &&
      batch2.body.data.existing === batch.body.data.created &&
      (await rowsAt(P3)).length === batchRows.length,
    batch2.body,
  );
  check(
    'UNIQUE(profile_id, period_start, period_end) at the database',
    (await core`INSERT INTO profile_outcome (profile_id, period_start, period_end, check_in_count, rro_state) VALUES (${dad}::uuid, ${P1.periodStart}, ${P1.periodEnd}, 0, 'intake')`.then(
      () => 'ok',
      (e) => (e as { code?: string }).code,
    )) === '23505',
  );

  // ── 6. GET outcomes ─────────────────────────────────────────────────────────
  section('6. GET outcomes');
  dadOut = await outRows(dad);
  r = await getOut(A.token, dad);
  check(
    'owner: 200, 3 rows, newest period first, every field equals the DB row',
    r.status === 200 &&
      r.body.data.length === 3 &&
      Bun.deepEquals(
        r.body.data.map((x: Json) => x.period_end),
        [P1.periodEnd, P2.periodEnd, P3.periodEnd],
      ) &&
      Bun.deepEquals(r.body.data, dadOut.map(view)),
    r.body.data,
  );
  check('pagination block matches', r.body.pagination.total === 3 && r.body.pagination.page === 1);
  r = await getOut(p2.token, dad);
  check('a care team member reads them too', r.status === 200 && r.body.data.length === 3);
  r = await getOut(A.token, dad, '?limit=2&page=2');
  check(
    'paging: page 2 of limit 2 is the oldest row',
    r.status === 200 &&
      r.body.data.length === 1 &&
      r.body.data[0].period_end === P3.periodEnd &&
      r.body.pagination.totalPages === 2,
  );
  r = await getOut(A.token, bare);
  check(
    'bare: its one row, adherence null',
    r.status === 200 && r.body.data.length === 1 && r.body.data[0].adherence_pct === null,
  );
  const b6 = await tables();
  r = await getOut(null, dad);
  check('no token -> 401', r.status === 401);
  r = await getOut(noPermToken, dad);
  check('role without adherence:read -> 403', r.status === 403);
  r = await getOut(admin, dad);
  check('admin -> 403', r.status === 403);
  r = await getOut(B.token, dad);
  check('another account -> 404', r.status === 404);
  r = await getOut(p3.token, dad);
  check('provider with no relationship -> 404', r.status === 404);
  r = await getOut(A.token, gone);
  check('inactive profile -> 404 (its rows are kept, not served)', r.status === 404);
  r = await getOut(A.token, crypto.randomUUID());
  check('unknown profile -> 404', r.status === 404);
  r = await getOut(A.token, 'not-a-uuid', '', false);
  check('malformed profile id -> 400', r.status === 400);
  for (const qs of ['?page=0', '?limit=0', '?limit=101', '?page=x']) {
    r = await getOut(A.token, dad, qs);
    check(`bad paging ${qs} -> 400`, r.status === 400, r.body);
  }
  check('reads changed nothing', Bun.deepEquals(await tables(), b6));

  // ── 7. revoked token, 429, swagger ──────────────────────────────────────────
  section('7. revoked token, rate limit, swagger');
  const R = await register('revoked', 'w11ad');
  const selfR = (await http('GET', '/profiles', R.token)).body.data.find((p: Json) => p.is_self).id;
  r = await getAdh(R.token, selfR, '', false);
  check(
    'control: own profile adherence -> 200 before logout',
    r.status === 200 && r.body.data.overall_pct === null,
  );
  await authHttp('POST', '/auth/logout', R.token);
  r = await getAdh(R.token, selfR, '', false);
  check('revoked (logged-out) token -> 401', r.status === 401);
  await clearRateLimit('adherence', fix.C.credentialId);
  let limitedAt = -1;
  for (let i = 1; i <= 140 && limitedAt < 0; i++) {
    const x = await http('GET', `/profiles/${fix.selfC}/adherence`, noPermToken);
    if (x.status === 429) limitedAt = i;
  }
  check('rate limit: 429 after a real budget', limitedAt > 100 && limitedAt <= 125, limitedAt);
  check('another account is unaffected', (await getAdh(A.token, dad)).status === 200);
  await clearRateLimit('adherence', fix.C.credentialId);
  const spec = (await (await fetch(`${UP}/docs/json`)).json()) as Json;
  const adhOp = spec.paths?.['/profiles/{id}/adherence']?.get;
  const outOp = spec.paths?.['/profiles/{id}/outcomes']?.get;
  check(
    'swagger: adherence and outcomes documented with 200 examples',
    Boolean(adhOp?.responses?.['200']?.content?.['application/json']?.example) &&
      Boolean(outOp?.responses?.['200']?.content?.['application/json']?.example),
  );
  check(
    'swagger: the compute route documents its body example',
    Boolean(
      spec.paths?.['/internal/outcomes/compute']?.post?.requestBody?.content?.['application/json']
        ?.schema?.example,
    ),
  );

  // ── 8. PHI audit ────────────────────────────────────────────────────────────
  section('8. phi_access_log');
  await T.verify([dad, bare, gone], ADH, 'adherence');
  await T.verify([dad, bare, gone], OUT, 'outcomes');
} finally {
  await finish(fix);
}
