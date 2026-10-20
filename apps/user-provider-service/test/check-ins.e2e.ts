/**
 * Check-ins API + missed check-in reminder (V-W11-2). Framework section 12 steps 7-8
 * (Intervention, Continuous measurement); spec 12 care plans, tasks and check-ins.
 *
 * Real tokens, real routes, the database as the judge, Mailpit as the judge of the email
 * (prep/testing/README.md). The reminder job is triggered the way a scheduler would: an
 * HMAC-signed call to the internal route.
 *
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3021 TEST_BASE_URL=http://localhost:3022 \
 *     bun run apps/user-provider-service/test/check-ins.e2e.ts
 */
import crypto from 'node:crypto';
import {
  http,
  AuditTracker,
  type Json,
  MAILPIT,
  PLAN_V1,
  PLAN_V2,
  RUN,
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

const fix = await setupFixture('w11ci');
const { A, B, p1, p2, p3, admin, noPermToken } = fix;
const T = new AuditTracker();
const ACTION = 'check_in.access';

try {
  const dad = await fix.mkProfile('Dad');
  const bare = await fix.mkProfile('Bare'); // no plan, no team
  const gone = await fix.mkProfile('Gone');
  for (const pid of [dad, gone]) await fix.addMember(pid, p1, 'lead', admin);
  await fix.addMember(fix.selfA, p1, 'lead', admin);
  await fix.addMember(dad, p2, 'doctor', p1.token);
  const dadPlan = await fix.approvePlan(dad, p1.token, PLAN_V1);
  await fix.approvePlan(fix.selfA, p1.token, PLAN_V1);
  await fix.approvePlan(gone, p1.token, PLAN_V1);
  const del = await http('DELETE', `/profiles/${gone}`, A.token);
  check('owner deactivates gone', del.status === 200, del.body);

  const tracked = [dad, bare, gone, fix.selfA, fix.selfB];
  const post = async (token: string | null, pid: string, body: unknown, track = true) => {
    const r = await http('POST', `/profiles/${pid}/check-ins`, token, body);
    if (track) T.record(pid, ACTION, r.status);
    return r;
  };
  const list = async (token: string | null, pid: string, qs = '', track = true) => {
    const r = await http('GET', `/profiles/${pid}/check-ins${qs}`, token);
    if (track) T.record(pid, ACTION, r.status);
    return r;
  };
  // postgres.js hands a DATE back as a UTC-midnight Date; the API speaks YYYY-MM-DD.
  const ymd = <T extends Json>(x: T) => ({
    ...x,
    check_in_date: new Date(x.check_in_date).toISOString().slice(0, 10),
  });
  const rows = async (pid: string) =>
    (
      await core`SELECT * FROM care_plan_check_in WHERE profile_id = ${pid}::uuid ORDER BY check_in_date DESC`
    ).map(ymd);
  const snap = async () =>
    (
      await core`SELECT * FROM care_plan_check_in WHERE profile_id = ANY(${tracked}::uuid[]) ORDER BY id`
    ).map(ymd);
  const today = utcToday();
  const day = (n: number) => utcToday(n);
  const walk = (n = 1) => ({ item_key: 'morning_walk', done_count: n });
  const valid = { entries: [walk()], wellbeing_score: 4 };

  // ── 1. Negative matrix ──────────────────────────────────────────────────────
  section('1. POST check-ins: negative matrix, nothing may change');
  const before = await snap();
  check('start: no check-ins for any tracked profile', before.length === 0);
  let r = await post(null, dad, valid);
  check('no token -> 401', r.status === 401, r.body);
  r = await post(noPermToken, dad, valid);
  check('role without check_in:write -> 403', r.status === 403, r.body);
  r = await post(admin, dad, valid);
  check(
    'admin (holds the permission, no relationship) -> 403 from the service',
    r.status === 403 && r.body.error.code === 'FORBIDDEN',
    r.body,
  );
  r = await post(B.token, dad, valid);
  check("another account's user (has the permission) -> 404", r.status === 404, r.body);
  r = await post(p3.token, dad, valid);
  check('provider with no relationship -> 404', r.status === 404, r.body);
  r = await post(p2.token, fix.selfA, valid);
  check("a dad-only member on the owner's SELF profile -> 404", r.status === 404, r.body);
  r = await post(A.token, gone, valid);
  check('inactive profile -> 404 for the owner', r.status === 404, r.body);
  r = await post(p1.token, gone, valid);
  check('inactive profile -> 404 for the former lead', r.status === 404);
  r = await post(A.token, crypto.randomUUID(), valid);
  check('unknown profile -> 404', r.status === 404);
  r = await post(A.token, 'not-a-uuid', valid, false);
  check('malformed profile id -> 400', r.status === 400, r.body);
  r = await post(A.token, bare, { entries: [], wellbeing_score: 3 });
  check(
    'profile with no active care plan tasks -> 409 NO_ACTIVE_CARE_PLAN',
    r.status === 409 && r.body.error.code === 'NO_ACTIVE_CARE_PLAN',
    r.body,
  );

  r = await post(A.token, dad, { ...valid, check_in_date: day(1) });
  check(
    'a date in the future -> 400 INVALID_CHECK_IN_DATE',
    r.status === 400 && r.body.error.code === 'INVALID_CHECK_IN_DATE',
    r.body,
  );
  r = await post(A.token, dad, { ...valid, check_in_date: day(-15) });
  check(
    'a date 15 days ago -> 400 INVALID_CHECK_IN_DATE',
    r.status === 400 && r.body.error.code === 'INVALID_CHECK_IN_DATE',
    r.body,
  );
  r = await post(A.token, dad, {
    entries: [
      { item_key: 'quad_strength_set', done_count: 1 },
      { item_key: 'ghost_item', done_count: 1 },
      { item_key: 'other_ghost', done_count: 2 },
    ],
  });
  check(
    'unknown item_keys -> 400 UNKNOWN_ITEM_KEYS listing exactly the unknown ones',
    r.status === 400 &&
      r.body.error.code === 'UNKNOWN_ITEM_KEYS' &&
      Bun.deepEquals(r.body.error.details?.unknown_item_keys, ['ghost_item', 'other_ghost']) &&
      r.body.error.message.includes('ghost_item') &&
      r.body.error.message.includes('other_ghost'),
    r.body,
  );
  for (const [name, b] of [
    ['source in the body (strict: it is derived, never sent)', { ...valid, source: 'clinician' }],
    ['checked_in_by_user_id in the body', { ...valid, checked_in_by_user_id: crypto.randomUUID() }],
    ['profile_id in the body', { ...valid, profile_id: crypto.randomUUID() }],
    ['date format 21-10-2026', { ...valid, check_in_date: '21-10-2026' }],
    ['impossible date 2026-02-31', { ...valid, check_in_date: '2026-02-31' }],
    ['entries not an array', { entries: 'morning_walk' }],
    ['done_count negative', { entries: [walk(-1)] }],
    ['done_count fractional', { entries: [walk(1.5)] }],
    ['done_count over 1000', { entries: [walk(1001)] }],
    ['done_count a string', { entries: [{ item_key: 'morning_walk', done_count: '1' }] }],
    ['item_key not snake_case', { entries: [{ item_key: 'Morning Walk', done_count: 1 }] }],
    [
      'entry with extra field',
      { entries: [{ item_key: 'morning_walk', done_count: 1, label: 'x' }] },
    ],
    ['duplicate item_key', { entries: [walk(1), walk(2)] }],
    [
      '101 entries',
      {
        entries: Array.from({ length: 101 }, (_, i) => ({ item_key: `item_${i}`, done_count: 1 })),
      },
    ],
    ['wellbeing 0', { ...valid, wellbeing_score: 0 }],
    ['wellbeing 6', { ...valid, wellbeing_score: 6 }],
    ['wellbeing 2.5', { ...valid, wellbeing_score: 2.5 }],
    ['note over 2000', { ...valid, note: 'n'.repeat(2001) }],
    ['array payload', [valid]],
  ] as const) {
    r = await post(A.token, dad, b);
    check(`malformed body (${name}) -> 400`, r.status === 400, r.body);
  }
  r = await post(A.token, dad, '{not json');
  check('non-JSON body -> 400', r.status === 400, r.body);
  check('every refusal above changed nothing', Bun.deepEquals(await snap(), before));

  // ── 2. Success ──────────────────────────────────────────────────────────────
  section('2. POST check-ins: success, source derivation, cross-checks');
  const asView = (x: Json) => ({
    id: x.id,
    profile_id: x.profile_id,
    care_plan_id: x.care_plan_id,
    checked_in_by_user_id: x.checked_in_by_user_id,
    check_in_date: x.check_in_date,
    entries: x.entries,
    wellbeing_score: x.wellbeing_score,
    note: x.note,
    source: x.source,
    created_at: iso(x.created_at),
  });
  const body1 = {
    entries: [
      walk(1),
      { item_key: 'quad_strength_set', done_count: 2 },
      { item_key: 'breathing_session', done_count: 0 },
    ],
    wellbeing_score: 4,
    note: '  Knee stiff in the morning.  ',
  };
  r = await post(A.token, dad, body1);
  check('owner of a DEPENDENT: 201', r.status === 201, r.body);
  const [row] = await rows(dad);
  check(
    'source is caregiver; date defaults to today (UTC); submitter is the owner',
    r.body.data.source === 'caregiver' &&
      r.body.data.check_in_date === today &&
      r.body.data.checked_in_by_user_id === fix.aUserId,
    r.body.data,
  );
  check('response equals the DB row, field for field', Bun.deepEquals(r.body.data, asView(row)), {
    res: r.body.data,
    row: asView(row),
  });
  check(
    'DB: entries, score, trimmed note and plan id are as sent',
    Bun.deepEquals(row?.entries, body1.entries) &&
      row?.wellbeing_score === 4 &&
      row?.note === 'Knee stiff in the morning.' &&
      row?.care_plan_id === dadPlan &&
      row?.profile_id === dad,
    row,
  );
  check('exactly one row was added, nowhere else', (await snap()).length === 1);

  r = await post(A.token, fix.selfA, { entries: [walk(1)], wellbeing_score: 5 });
  const [selfRow] = await rows(fix.selfA);
  check(
    'owner of their OWN (self) profile: 201, source patient',
    r.status === 201 && r.body.data.source === 'patient' && selfRow?.source === 'patient',
    r.body,
  );

  r = await post(p1.token, dad, { check_in_date: day(-3), entries: [walk(1)], note: '   ' });
  const rowThree = (await rows(dad)).find((x) => x.check_in_date === day(-3));
  check(
    'team member (lead): 201, source clinician, submitter is the lead, backdated 3 days',
    r.status === 201 &&
      r.body.data.source === 'clinician' &&
      rowThree?.checked_in_by_user_id === p1.userId &&
      rowThree?.source === 'clinician',
    r.body,
  );
  check(
    'a whitespace-only note is stored as NULL',
    rowThree?.note === null && r.body.data.note === null,
  );
  check(
    'the date is stored exactly as sent',
    r.body.data.check_in_date === day(-3) && rowThree?.check_in_date === day(-3),
  );

  r = await post(p2.token, dad, { check_in_date: day(-14), entries: [walk(0)] });
  check(
    'boundary: exactly 14 days ago -> 201; done_count 0 is allowed',
    r.status === 201 && r.body.data.source === 'clinician',
    r.body,
  );
  r = await post(A.token, dad, { check_in_date: day(-7), note: 'Felt unwell, did nothing.' });
  check(
    'entries may be omitted (note only) -> 201 with entries []',
    r.status === 201 &&
      Bun.deepEquals(r.body.data.entries, []) &&
      r.body.data.wellbeing_score === null,
    r.body,
  );
  r = await post(A.token, dad, { check_in_date: day(-8), entries: [walk(1)], wellbeing_score: 1 });
  check('wellbeing 1 (lower bound) accepted', r.status === 201);
  const dadCount = (await rows(dad)).length;
  check(
    'DB: dad has 5 check-ins, selfA 1, others none',
    dadCount === 5 &&
      (await rows(fix.selfA)).length === 1 &&
      (await rows(bare)).length === 0 &&
      (await rows(fix.selfB)).length === 0,
    dadCount,
  );

  section('3. one check-in per profile per day, even under concurrency');
  const original = (await rows(dad)).find((x) => x.check_in_date === today);
  const snapBefore = await snap();
  r = await post(A.token, dad, { entries: [walk(9)] });
  check(
    'same caller, same day -> 409 CHECK_IN_EXISTS',
    r.status === 409 && r.body.error.code === 'CHECK_IN_EXISTS',
    r.body,
  );
  r = await post(p1.token, dad, { check_in_date: today, entries: [walk(9)] });
  check(
    'a different caller, same day -> 409 too',
    r.status === 409 && r.body.error.code === 'CHECK_IN_EXISTS',
    r.body,
  );
  check(
    'the original row is byte-for-byte unchanged and nothing was added',
    Bun.deepEquals(await snap(), snapBefore) &&
      Bun.deepEquals(
        (await rows(dad)).find((x) => x.check_in_date === today),
        original,
      ),
  );
  const [c1, c2] = await Promise.all([
    post(A.token, dad, { check_in_date: day(-5), entries: [walk(1)] }),
    post(p1.token, dad, { check_in_date: day(-5), entries: [walk(2)] }),
  ]);
  check(
    'two simultaneous submissions for one day: exactly one 201 and one 409',
    [c1.status, c2.status].sort().join() === '201,409',
    [c1.status, c2.status],
  );
  check(
    'DB: one row for that day',
    (await rows(dad)).filter((x) => x.check_in_date === day(-5)).length === 1,
  );

  // ── 4. Reads ────────────────────────────────────────────────────────────────
  section('4. GET check-ins');
  const dadRows = await rows(dad);
  r = await list(A.token, dad);
  check(
    'owner: 200, every check-in newest date first, fields equal the DB rows',
    r.status === 200 &&
      r.body.data.length === dadRows.length &&
      Bun.deepEquals(r.body.data, dadRows.map(asView)),
    r.body.data?.map((x: Json) => x.check_in_date),
  );
  check(
    'pagination block matches',
    r.body.pagination.total === dadRows.length &&
      r.body.pagination.page === 1 &&
      r.body.pagination.limit === 20,
  );
  r = await list(p2.token, dad);
  check(
    "a care team member reads the owner's check-ins (incl. source caregiver)",
    r.status === 200 &&
      r.body.data.length === dadRows.length &&
      r.body.data.some((x: Json) => x.source === 'caregiver'),
  );
  r = await list(p1.token, dad, `?from=${day(-5)}&to=${day(-3)}`);
  check(
    'from/to filter is inclusive',
    r.status === 200 &&
      Bun.deepEquals(
        r.body.data.map((x: Json) => x.check_in_date),
        [day(-3), day(-5)],
      ),
    r.body.data?.map((x: Json) => x.check_in_date),
  );
  r = await list(A.token, dad, `?from=${day(-3)}`);
  check('from only', r.status === 200 && r.body.data.length === 2);
  r = await list(A.token, dad, '?limit=2&page=2');
  check(
    'paging: page 2 of limit 2 = the 3rd and 4th newest',
    r.status === 200 &&
      Bun.deepEquals(
        r.body.data.map((x: Json) => x.id),
        dadRows.slice(2, 4).map((x) => x.id),
      ) &&
      r.body.pagination.totalPages === 3,
  );
  r = await list(A.token, dad, '?page=9');
  check('a page past the end is empty', r.status === 200 && r.body.data.length === 0);
  r = await list(A.token, fix.selfA);
  check(
    'the owner reads their own profile',
    r.status === 200 && r.body.data.length === 1 && r.body.data[0].source === 'patient',
  );
  const b4 = await snap();
  r = await list(null, dad);
  check('no token -> 401', r.status === 401);
  r = await list(noPermToken, dad);
  check('role without check_in:read -> 403', r.status === 403);
  r = await list(admin, dad);
  check('admin -> 403', r.status === 403);
  r = await list(B.token, dad);
  check('another account -> 404', r.status === 404);
  r = await list(p3.token, dad);
  check('provider with no relationship -> 404', r.status === 404);
  r = await list(B.token, fix.selfA);
  check(
    "cross-tenant: another user cannot read the owner's SELF profile check-ins -> 404",
    r.status === 404,
  );
  r = await list(A.token, gone);
  check('inactive profile -> 404', r.status === 404);
  r = await list(A.token, crypto.randomUUID());
  check('unknown profile -> 404', r.status === 404);
  r = await list(A.token, 'not-a-uuid', '', false);
  check('malformed profile id -> 400', r.status === 400);
  for (const qs of [
    `?from=${day(-1)}&to=${day(-5)}`,
    '?from=junk',
    '?to=2026-02-31',
    '?page=0',
    '?limit=0',
    '?limit=101',
    '?page=x',
  ]) {
    r = await list(A.token, dad, qs);
    check(`bad query ${qs} -> 400`, r.status === 400, r.body);
  }
  check('reads changed nothing', Bun.deepEquals(await snap(), b4));

  // ── 5. A superseded item_key is rejected ────────────────────────────────────
  section('5. a check-in against a superseded item_key is rejected');
  const frozen = await snap();
  await fix.approveNextVersion(dad, dadPlan, p1.token, PLAN_V2);
  r = await post(A.token, dad, {
    check_in_date: day(-1),
    entries: [{ item_key: 'quad_strength_set', done_count: 1 }],
  });
  check(
    'quad_strength_set (v1 only) is now unknown -> 400 UNKNOWN_ITEM_KEYS',
    r.status === 400 &&
      r.body.error.code === 'UNKNOWN_ITEM_KEYS' &&
      Bun.deepEquals(r.body.error.details?.unknown_item_keys, ['quad_strength_set']),
    r.body,
  );
  r = await post(A.token, dad, {
    check_in_date: day(-1),
    entries: [walk(1), { item_key: 'quad_strength_set', done_count: 1 }],
  });
  check('a valid key beside a superseded one still rejects the whole check-in', r.status === 400);
  check('nothing was written by the rejections', Bun.deepEquals(await snap(), frozen));
  r = await post(A.token, dad, {
    check_in_date: day(-1),
    entries: [{ item_key: 'hip_stretch', done_count: 1 }, walk(2)],
  });
  const [planNow] = await core`SELECT id FROM care_plans WHERE profile_id = ${dad}::uuid`;
  check(
    'hip_stretch (new in v2) is accepted; the check-in points at the same plan',
    r.status === 201 && r.body.data.care_plan_id === planNow?.id,
    r.body,
  );
  const frozenIds = frozen.map((x) => x.id);
  const afterIds = (await snap()).filter((x) => frozenIds.includes(x.id));
  check(
    'history is untouched by the new version (old check-ins identical)',
    Bun.deepEquals(afterIds, frozen),
  );

  // ── 6. Append-only, constraints ─────────────────────────────────────────────
  section('6. append-only and constraints');
  const target = frozen[0];
  const put = await http('PUT', `/profiles/${dad}/check-ins/${target?.id}`, A.token, valid);
  const dele = await http('DELETE', `/profiles/${dad}/check-ins/${target?.id}`, A.token);
  const patch = await http('PATCH', `/profiles/${dad}/check-ins/${target?.id}`, A.token, valid);
  check(
    'no edit / delete route exists (404 each)',
    put.status === 404 && dele.status === 404 && patch.status === 404,
    [put.status, dele.status, patch.status],
  );
  const upd =
    await core`UPDATE care_plan_check_in SET wellbeing_score = 1 WHERE id = ${target?.id}::uuid`.then(
      () => 'ok',
      (e) => (e as { code?: string }).code,
    );
  const dlt = await core`DELETE FROM care_plan_check_in WHERE id = ${target?.id}::uuid`.then(
    () => 'ok',
    (e) => (e as { code?: string }).code,
  );
  check('the database refuses UPDATE and DELETE (trigger)', upd === '42501' && dlt === '42501', [
    upd,
    dlt,
  ]);
  const ins = (date: string, extra = 'NULL') =>
    core
      .unsafe(
        `INSERT INTO care_plan_check_in (profile_id, care_plan_id, checked_in_by_user_id, check_in_date, source, wellbeing_score) VALUES ('${dad}', '${planNow?.id}', '${fix.aUserId}', '${date}', 'patient', ${extra})`,
      )
      .then(
        () => 'ok',
        (e) => (e as { code?: string }).code,
      );
  check(
    'UNIQUE(profile_id, check_in_date) refuses a duplicate at the database',
    (await ins(today)) === '23505',
  );
  check('CHECK refuses wellbeing_score 7 at the database', (await ins(day(-10), '7')) === '23514');
  check('and none of the probes wrote a row', (await snap()).length === frozen.length + 1);

  // ── 7. revoked token, 429, swagger ──────────────────────────────────────────
  section('7. revoked token, rate limit, swagger');
  const R = await register('revoked', 'w11ci');
  const selfR = (await http('GET', '/profiles', R.token)).body.data.find((p: Json) => p.is_self).id;
  r = await list(R.token, selfR, '', false);
  check('control: own profile list -> 200 before logout', r.status === 200);
  await authHttp('POST', '/auth/logout', R.token);
  r = await post(R.token, selfR, valid, false);
  check('revoked (logged-out) token -> 401 on POST', r.status === 401, r.body);
  r = await list(R.token, selfR, '', false);
  check('revoked token -> 401 on GET', r.status === 401);

  await clearRateLimit('check-ins', fix.C.credentialId);
  let limitedAt = -1;
  let limitedBody: Json = null;
  for (let i = 1; i <= 140 && limitedAt < 0; i++) {
    const x = await http('GET', `/profiles/${fix.selfC}/check-ins`, noPermToken);
    if (x.status === 429) {
      limitedAt = i;
      limitedBody = x.body;
    }
  }
  check('rate limit: 429 after a real budget', limitedAt > 100 && limitedAt <= 125, limitedAt);
  check('429 body is a rate-limit error', limitedBody?.error?.code === 'RATE_LIMITED');
  check('another account is unaffected', (await list(A.token, dad)).status === 200);
  await clearRateLimit('check-ins', fix.C.credentialId);

  const spec = (await (await fetch(`${UP}/docs/json`)).json()) as Json;
  const op = spec.paths?.['/profiles/{id}/check-ins']?.post;
  check(
    'swagger: POST check-ins has a body example and a 201 example',
    Boolean(op?.requestBody?.content?.['application/json']?.schema?.example) &&
      Boolean(op?.responses?.['201']?.content?.['application/json']?.example),
  );
  check(
    'swagger: GET check-ins and the two internal routes are documented',
    Boolean(spec.paths?.['/profiles/{id}/check-ins']?.get) &&
      Boolean(spec.paths?.['/internal/check-ins/run-reminders']?.post) &&
      Boolean(spec.paths?.['/internal/outcomes/compute']?.post),
  );

  // ── 8. Missed check-in reminders ────────────────────────────────────────────
  section('8. missed check-in reminders (HMAC route, Mailpit, notification log, reminder log)');
  const RUN_ROUTE = '/internal/check-ins/run-reminders';
  const firstNameOf = async (pid: string) =>
    (await core`SELECT first_name FROM profiles WHERE id = ${pid}::uuid`)[0]?.first_name as string;
  const mails = async (addr: string) => {
    const s = (await (
      await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${addr}`)}`)
    ).json()) as Json;
    return (s.messages ?? []) as Json[];
  };
  const waitForMails = async (addr: string, n: number) => {
    for (let i = 0; i < 20; i++) {
      if ((await mails(addr)).length >= n) return;
      await Bun.sleep(150);
    }
  };
  interface Rem {
    pid: string;
    addr: string | null;
    name: string;
  }
  const mkRem = async (
    label: string,
    o: { plan: boolean; target: boolean; checkInDaysAgo?: number },
  ): Promise<Rem> => {
    const pid = await fix.mkProfile(label);
    const addr = o.target ? `rem-${label.toLowerCase()}-${RUN}@longeny.test` : null;
    if (addr) {
      const t = await http('POST', `/profiles/${pid}/notification-targets`, A.token, {
        channel: 'email',
        destination: addr,
      });
      if (t.status !== 201) throw new Error(`target ${label}: ${JSON.stringify(t.body)}`);
    }
    if (o.plan) {
      await fix.addMember(pid, p1, 'lead', admin);
      await fix.approvePlan(pid, p1.token, PLAN_V1);
    }
    if (o.checkInDaysAgo !== undefined) {
      const c = await http('POST', `/profiles/${pid}/check-ins`, A.token, {
        check_in_date: day(-o.checkInDaysAgo),
        entries: [walk(1)],
      });
      if (c.status !== 201) throw new Error(`check-in ${label}: ${JSON.stringify(c.body)}`);
    }
    return { pid, addr, name: await firstNameOf(pid) };
  };
  const R1 = await mkRem('RemNever', { plan: true, target: true }); // new plan, never checked in
  const R2 = await mkRem('RemRecent', { plan: true, target: true, checkInDaysAgo: 0 }); // checked in today
  const R3 = await mkRem('RemNoPlan', { plan: false, target: true }); // no tasks
  const R4 = await mkRem('RemInactive', { plan: true, target: true, checkInDaysAgo: 6 });
  const dR4 = await http('DELETE', `/profiles/${R4.pid}`, A.token);
  check('R4 deactivated by its owner', dR4.status === 200);
  const R5 = await mkRem('RemStale', { plan: true, target: true, checkInDaysAgo: 5 }); // overdue
  const R6 = await mkRem('RemNoTarget', { plan: true, target: false, checkInDaysAgo: 5 }); // overdue, nowhere to send
  const all = [R1, R2, R3, R4, R5, R6];

  // HMAC negatives first: nothing may be sent or logged.
  const remLogs = async () =>
    (
      await core`SELECT * FROM check_in_reminder_log WHERE profile_id = ANY(${all.map((x) => x.pid)}::uuid[]) ORDER BY profile_id, reminder_date`
    ).map((x) => ({ ...x, reminder_date: new Date(x.reminder_date).toISOString().slice(0, 10) }));
  const notifs = () =>
    core`SELECT * FROM notification_log WHERE profile_id = ANY(${all.map((x) => x.pid)}::uuid[]) ORDER BY created_at, id`;
  const logsBefore = await remLogs();
  const notifBefore = await notifs();
  r = await hmac('POST', RUN_ROUTE, {}, { signature: 'deadbeef' });
  check('bad HMAC signature -> 401', r.status === 401, r.body);
  r = await hmac('POST', RUN_ROUTE, {}, { omitHeaders: true });
  check('no HMAC headers -> 401', r.status === 401);
  r = await hmac('POST', RUN_ROUTE, {}, { timestamp: Date.now() - 10 * 60_000 });
  check('stale timestamp -> 401', r.status === 401);
  r = await fetch(`${UP}${RUN_ROUTE}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${A.token}`, 'Content-Type': 'application/json' },
    body: '{}',
  }).then((x) => x.status);
  check('a user JWT is not a service credential -> 401', r === 401, r);
  const badNow = await hmac('POST', RUN_ROUTE, { now: 'yesterday' });
  check('now that is not an ISO instant -> 400', badNow.status === 400, badNow.body);
  const extra = await hmac('POST', RUN_ROUTE, { profileId: R1.pid });
  check('unknown field -> 400', extra.status === 400, extra.body);
  check(
    'no refusal sent mail or wrote a row',
    Bun.deepEquals(await remLogs(), logsBefore) &&
      Bun.deepEquals(await notifs(), notifBefore) &&
      (await mails(R5.addr as string)).length === 0,
  );

  // Run 1: as of now.
  const run1 = await hmac('POST', RUN_ROUTE, {});
  check('run 1: 200', run1.status === 200, run1.body);
  check(
    'run 1: reports the configured threshold and today',
    run1.body.data.after_days === 2 && run1.body.data.reminder_date === today,
    run1.body.data,
  );
  check(
    'run 1: counts are plausible (other profiles in the database may add to them)',
    run1.body.data.sent >= 1 && run1.body.data.failed >= 1 && run1.body.data.evaluated >= 4,
  );
  await waitForMails(R5.addr as string, 1);
  const log1 = await remLogs();
  const logOf = (l: Json[], x: Rem) => l.filter((y) => y.profile_id === x.pid);
  check(
    'R5 (last check-in 5 days ago): one reminder log row, status sent, dated today',
    logOf(log1, R5).length === 1 &&
      logOf(log1, R5)[0]?.notification_status === 'sent' &&
      logOf(log1, R5)[0]?.reminder_date === today,
    logOf(log1, R5),
  );
  check(
    'R6 (overdue, no notification target): reminder log row status failed',
    logOf(log1, R6).length === 1 && logOf(log1, R6)[0]?.notification_status === 'failed',
    logOf(log1, R6),
  );
  for (const [x, why] of [
    [R1, 'plan is new, no check-in yet'],
    [R2, 'checked in today'],
    [R3, 'no tasks'],
    [R4, 'deactivated'],
  ] as const) {
    check(
      `${x.name} (${why}): no reminder log row, no mail, no notification`,
      logOf(log1, x).length === 0 &&
        (await mails(x.addr as string)).length === 0 &&
        (await notifs()).filter((n) => n.profile_id === x.pid).length === 0,
    );
  }
  const m5 = await mails(R5.addr as string);
  check('Mailpit: exactly one message to R5', m5.length === 1, m5.length);
  const full = (await (await fetch(`${MAILPIT}/api/v1/message/${m5[0]?.ID}`)).json()) as Json;
  check(
    'the message is addressed to R5 only, from the platform',
    full.To?.length === 1 &&
      full.To[0].Address === R5.addr &&
      full.From?.Address === 'noreply@longeny.com',
    { to: full.To, from: full.From },
  );
  check(
    'the copy is plain: greets by first name, no clinical detail',
    full.Text?.includes(R5.name) &&
      !/knee|walk|quad|breathing|rehabilitation|wellbeing|score/i.test(
        `${full.Subject} ${full.Text}`,
      ) &&
      !/urgent|warning|missed|overdue|alert/i.test(`${full.Subject} ${full.Text}`),
    { subject: full.Subject, text: full.Text },
  );
  const n5 = (await notifs()).filter((n) => n.profile_id === R5.pid);
  check(
    'notification_log: one sent email row with the reminder metadata',
    n5.length === 1 &&
      n5[0]?.channel === 'email' &&
      n5[0]?.status === 'sent' &&
      n5[0]?.sent_at &&
      n5[0]?.metadata?.kind === 'check_in_reminder' &&
      n5[0]?.metadata?.reminder_date === today &&
      n5[0]?.subject === full.Subject,
    n5,
  );
  const n6 = (await notifs()).filter((n) => n.profile_id === R6.pid);
  check(
    'notification_log: R6 has a failed row saying why',
    n6.length === 1 &&
      n6[0]?.status === 'failed' &&
      /No active notification target/.test(n6[0]?.error ?? ''),
    n6,
  );

  // Run 2: same instant — idempotent.
  const notif1 = await notifs();
  const run2 = await hmac('POST', RUN_ROUTE, {});
  check(
    'run 2: 200, sent 0 and failed 0 (a second run sends nothing)',
    run2.status === 200 &&
      run2.body.data.sent === 0 &&
      run2.body.data.failed === 0 &&
      run2.body.data.already_reminded >= 2,
    run2.body,
  );
  await Bun.sleep(300);
  check(
    'run 2: logs and notifications unchanged, still one mail to R5',
    Bun.deepEquals(await remLogs(), log1) &&
      Bun.deepEquals(await notifs(), notif1) &&
      (await mails(R5.addr as string)).length === 1,
  );
  check(
    'run 2: the notification_log did not grow',
    (await notifs()).filter((n) => n.profile_id === R5.pid).length === 1,
  );

  // Run 3: three days later.
  const later = new Date(Date.now() + 3 * 86_400_000);
  const run3 = await hmac('POST', RUN_ROUTE, { now: later.toISOString() });
  check(
    'run 3 (as of +3 days): 200',
    run3.status === 200 && run3.body.data.reminder_date === later.toISOString().slice(0, 10),
    run3.body,
  );
  await waitForMails(R1.addr as string, 1);
  await waitForMails(R2.addr as string, 1);
  await waitForMails(R5.addr as string, 2);
  const log3 = await remLogs();
  check(
    'R1 (plan now 3 days old, never checked in): reminded',
    logOf(log3, R1).length === 1 &&
      logOf(log3, R1)[0]?.notification_status === 'sent' &&
      (await mails(R1.addr as string)).length === 1,
  );
  check(
    'R2 (last check-in 3 days before the evaluation instant): reminded',
    logOf(log3, R2).length === 1 && (await mails(R2.addr as string)).length === 1,
  );
  check(
    'R5 gets its second reminder only because it is a new day',
    logOf(log3, R5).length === 2 && (await mails(R5.addr as string)).length === 2,
  );
  check('R6 logged failed again for the new day', logOf(log3, R6).length === 2);
  check(
    'R3 (no tasks) and R4 (inactive) are still never contacted',
    logOf(log3, R3).length === 0 &&
      logOf(log3, R4).length === 0 &&
      (await mails(R3.addr as string)).length === 0 &&
      (await mails(R4.addr as string)).length === 0,
  );
  const run4 = await hmac('POST', RUN_ROUTE, { now: later.toISOString() });
  check(
    'run 4 (same later instant): sends nothing again',
    run4.status === 200 && run4.body.data.sent === 0 && run4.body.data.failed === 0,
  );
  check(
    'UNIQUE(profile_id, reminder_date) at the database',
    (await core`INSERT INTO check_in_reminder_log (profile_id, reminder_date, notification_status) VALUES (${R5.pid}::uuid, ${today}, 'sent')`.then(
      () => 'ok',
      (e) => (e as { code?: string }).code,
    )) === '23505',
  );

  // ── 9. PHI audit ────────────────────────────────────────────────────────────
  section('9. phi_access_log');
  await T.verify([dad, bare, gone, fix.selfA, fix.selfB], ACTION, 'check-ins');
  const ok =
    await core`SELECT * FROM phi_access_log WHERE profile_id = ${dad}::uuid AND action = ${ACTION} AND status_code = 201 LIMIT 1`;
  check(
    'a successful write is attributed with method, path and resource type',
    ok[0]?.method === 'POST' &&
      ok[0]?.path === `/profiles/${dad}/check-ins` &&
      ok[0]?.resource_type === 'check_in',
    ok[0],
  );
} finally {
  await finish(fix);
}
