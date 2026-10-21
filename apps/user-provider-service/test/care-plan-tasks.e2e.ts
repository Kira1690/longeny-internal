/**
 * Care plan tasks + clinician notes (V-W11-1). Framework section 12 step 7 (Intervention).
 *
 * Real accounts, tokens, providers, profiles, care teams and care plans (see
 * test/support/tracking-fixture.ts). Every response is cross-checked against the database row;
 * every refusal is followed by a check that nothing changed; every call lands in phi_access_log.
 *
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3021 TEST_BASE_URL=http://localhost:3022 \
 *     bun run apps/user-provider-service/test/care-plan-tasks.e2e.ts
 */
import crypto from 'node:crypto';
import { URGENT_LINE_KEY, withUrgentLine } from '../../../testing/real-api.js';
import {
  http,
  AuditTracker,
  type Json,
  PLAN_V1,
  PLAN_V2,
  UP,
  authHttp,
  check,
  clearRateLimit,
  core,
  finish,
  iso,
  register,
  section,
  setupFixture,
} from './support/tracking-fixture.js';

const fix = await setupFixture('w11tk');
const { A, B, p1, p2, p3, p4, admin, noPermToken } = fix;
const T = new AuditTracker();

try {
  const dad = await fix.mkProfile('Dad');
  const mum = await fix.mkProfile('Mum');
  const gone = await fix.mkProfile('Gone');
  const bare = await fix.mkProfile('Bare'); // never gets a plan
  for (const pid of [dad, mum, gone]) await fix.addMember(pid, p1, 'lead', admin);
  const dadDoctor = await fix.addMember(dad, p2, 'doctor', p1.token);
  await fix.addMember(dad, p4, 'coach', p1.token);

  const TASK_ACTION = 'care_plan_task.access';
  const NOTE_ACTION = 'clinician_note.access';
  const getTasks = async (token: string | null, pid: string, qs = '', track = true) => {
    const r = await http('GET', `/profiles/${pid}/care-plan/tasks${qs}`, token);
    if (track) T.record(pid, TASK_ACTION, r.status);
    return r;
  };
  const postNote = async (token: string | null, pid: string, body: unknown, track = true) => {
    const r = await http('POST', `/profiles/${pid}/clinician-notes`, token, body);
    if (track) T.record(pid, NOTE_ACTION, r.status);
    return r;
  };
  const getNotes = async (token: string | null, pid: string, qs = '', track = true) => {
    const r = await http('GET', `/profiles/${pid}/clinician-notes${qs}`, token);
    if (track) T.record(pid, NOTE_ACTION, r.status);
    return r;
  };
  const taskRows = (pid: string) =>
    core`SELECT * FROM care_plan_task WHERE profile_id = ${pid}::uuid ORDER BY version, item_key`;
  const noteRows = (pid: string) =>
    core`SELECT * FROM clinician_note WHERE profile_id = ${pid}::uuid ORDER BY created_at, id`;
  const taskSnapshot = async () =>
    core`SELECT * FROM care_plan_task WHERE profile_id = ANY(${[dad, mum, gone, bare]}::uuid[]) ORDER BY id`;

  // ── 1. Before any plan ──────────────────────────────────────────────────────
  section('1. no plan yet: no tasks');
  let r = await getTasks(A.token, dad);
  check('owner: 200 and an empty list', r.status === 200 && r.body.data.length === 0, r.body);
  r = await getTasks(p1.token, dad, '?status=all');
  check('lead, status=all: 200 and an empty list', r.status === 200 && r.body.data.length === 0);
  check('DB: no task rows for dad', (await taskRows(dad)).length === 0);

  // ── 2. Drafting makes no tasks; approval does ───────────────────────────────
  section('2. approval generates the tasks (same transaction)');
  const created = await http('POST', `/profiles/${dad}/care-plans`, p1.token, PLAN_V1);
  const planId: string = created.body.data.id;
  check('lead drafts version 1', created.status === 201, created.body);
  check('a DRAFT creates no tasks', (await taskRows(dad)).length === 0);
  r = await getTasks(A.token, dad);
  check('owner still sees no tasks for a draft', r.status === 200 && r.body.data.length === 0);

  const mumPlanId = await fix.approvePlan(mum, p1.token, PLAN_V2);
  const mumBefore = await taskRows(mum);
  check('mum: approval created her 3 tasks', mumBefore.length === 3, mumBefore.length);

  // G252: the plan was drafted without the urgent-care line, so it cannot be approved yet.
  const refused = await http('POST', `/profiles/${dad}/care-plans/${planId}/approve`, p1.token);
  check(
    'approval is refused without the urgent-care line: 409 CARE_PLAN_URGENT_CARE_LINE_REQUIRED',
    refused.status === 409 && refused.body.error?.code === 'CARE_PLAN_URGENT_CARE_LINE_REQUIRED',
    refused.body,
  );
  check('and the refusal made no task', (await taskRows(dad)).length === 0);
  const written = await http(
    'PUT',
    `/profiles/${dad}/care-plans/${planId}`,
    p1.token,
    withUrgentLine(PLAN_V1),
  );
  check(
    'the lead writes the urgent-care line into the draft',
    written.status === 200,
    written.body,
  );
  const approved = await http('POST', `/profiles/${dad}/care-plans/${planId}/approve`, p1.token);
  check('lead approves version 1', approved.status === 200, approved.body);
  check(
    'the approved version holds the urgent-care line but it created no task',
    approved.body.data?.versions?.[0]?.items?.some((i: Json) => i.item_key === URGENT_LINE_KEY) &&
      !(await taskRows(dad)).some((x) => x.item_key === URGENT_LINE_KEY),
  );
  const [ver1] =
    await core`SELECT * FROM care_plan_versions WHERE care_plan_id = ${planId}::uuid AND version = 1`;
  const rows1 = await taskRows(dad);
  check(
    'DB: exactly 3 tasks, all active, all version 1',
    rows1.length === 3 && rows1.every((x) => x.status === 'active' && x.version === 1),
    rows1.length,
  );
  check(
    'DB: tasks mirror the approved version items, field for field',
    PLAN_V1.items.every((item) => {
      const row = rows1.find((x) => x.item_key === item.item_key);
      return (
        row &&
        row.label === item.label &&
        (row.category ?? null) === (item.category ?? null) &&
        row.frequency === item.frequency &&
        row.target_count === item.target_count &&
        (row.instructions ?? null) === (item.instructions ?? null) &&
        row.care_plan_id === planId &&
        row.plan_version_id === ver1?.id &&
        row.profile_id === dad &&
        row.superseded_at === null
      );
    }),
    rows1,
  );
  check(
    'DB: active_from is the approval instant',
    rows1.every(
      (x) =>
        Math.abs(new Date(x.active_from).getTime() - new Date(ver1?.approved_at).getTime()) < 2000,
    ),
  );
  check('mum untouched by dad approval', Bun.deepEquals(await taskRows(mum), mumBefore));

  r = await getTasks(A.token, dad);
  check('owner: 200, 3 active tasks', r.status === 200 && r.body.data.length === 3, r.body);
  const asView = (x: Json) => ({
    id: x.id,
    profile_id: x.profile_id,
    care_plan_id: x.care_plan_id,
    plan_version_id: x.plan_version_id,
    version: x.version,
    item_key: x.item_key,
    label: x.label,
    category: x.category,
    frequency: x.frequency,
    target_count: x.target_count,
    instructions: x.instructions,
    status: x.status,
    active_from: iso(x.active_from),
    superseded_at: iso(x.superseded_at),
  });
  check(
    'every response field equals the DB row (and no extra fields)',
    Bun.deepEquals(
      r.body.data.map((x: Json) => ({ ...x })),
      [...rows1].sort((a, b) => a.item_key.localeCompare(b.item_key)).map(asView),
    ),
    r.body.data,
  );
  for (const [name, token] of [
    ['lead', p1.token],
    ['doctor member', p2.token],
    ['coach member', p4.token],
    ['admin', admin],
  ] as const) {
    r = await getTasks(token, dad);
    check(
      `${name}: 200 with the same 3 tasks`,
      r.status === 200 && r.body.data.length === 3,
      r.body,
    );
  }

  // ── 3. Task read: negative matrix ───────────────────────────────────────────
  section('3. GET tasks: negative matrix');
  const snap = await taskSnapshot();
  r = await getTasks(null, dad);
  check('no token -> 401', r.status === 401, r.body);
  r = await getTasks(noPermToken, dad);
  check('role without the permission -> 403', r.status === 403, r.body);
  r = await getTasks(B.token, dad);
  check('unrelated user (has permission) -> 404', r.status === 404, r.body);
  r = await getTasks(p3.token, dad);
  check('provider with no relationship -> 404', r.status === 404, r.body);
  r = await getTasks(p3.token, dad, '?status=all');
  check('provider with no relationship, status=all -> 404 (not 403)', r.status === 404);
  r = await getTasks(A.token, dad, '?status=all');
  check('owner asking for status=all (superseded history) -> 403', r.status === 403, r.body);
  r = await getTasks(A.token, dad, '?status=bogus');
  check('status=bogus -> 400', r.status === 400, r.body);
  r = await getTasks(A.token, crypto.randomUUID());
  check('unknown profile -> 404', r.status === 404);
  r = await getTasks(A.token, 'not-a-uuid', '', false);
  check('malformed profile id -> 400', r.status === 400, r.body);
  r = await getTasks(B.token, mum);
  check(
    "a user cannot read another account's profile tasks (cross-tenant) -> 404",
    r.status === 404,
  );
  r = await getTasks(p2.token, mum);
  check("a dad-only member cannot read mum's tasks -> 404", r.status === 404);
  check('refusals changed nothing', Bun.deepEquals(await taskSnapshot(), snap));

  // ── 4. Version 2 supersedes version 1 ───────────────────────────────────────
  section('4. approving version 2 supersedes version 1 tasks');
  const put = await http(
    'PUT',
    `/profiles/${dad}/care-plans/${planId}`,
    p1.token,
    withUrgentLine(PLAN_V2),
  );
  check('lead drafts version 2', put.status === 200, put.body);
  const afterDraft = await taskRows(dad);
  check('a v2 DRAFT changes no task', Bun.deepEquals(afterDraft, rows1));
  r = await getTasks(A.token, dad);
  check(
    'owner still sees the v1 tasks while v2 is a draft',
    r.body.data.every((x: Json) => x.version === 1) && r.body.data.length === 3,
  );

  const ap2 = await http('POST', `/profiles/${dad}/care-plans/${planId}/approve`, p1.token);
  check('lead approves version 2', ap2.status === 200, ap2.body);
  const [ver2] =
    await core`SELECT * FROM care_plan_versions WHERE care_plan_id = ${planId}::uuid AND version = 2`;
  const rows2 = await taskRows(dad);
  const v1After = rows2.filter((x) => x.version === 1);
  const v2After = rows2.filter((x) => x.version === 2);
  check(
    'DB: 6 task rows (3 superseded v1 + 3 active v2)',
    rows2.length === 6 && v1After.length === 3 && v2After.length === 3,
    rows2.length,
  );
  check(
    'DB: every v1 task is superseded with superseded_at set',
    v1After.every((x) => x.status === 'superseded' && x.superseded_at !== null),
  );
  check(
    'DB: nothing else about the v1 tasks changed',
    v1After.every((x) => {
      const before = rows1.find((y) => y.id === x.id);
      return (
        before &&
        [
          'profile_id',
          'care_plan_id',
          'plan_version_id',
          'version',
          'item_key',
          'label',
          'category',
          'frequency',
          'target_count',
          'instructions',
        ].every((k) => Bun.deepEquals(before[k], x[k])) &&
        iso(before.active_from) === iso(x.active_from)
      );
    }),
  );
  check(
    'DB: v2 tasks are active, linked to version 2, and mirror its items',
    v2After.every(
      (x) => x.status === 'active' && x.plan_version_id === ver2?.id && x.superseded_at === null,
    ) &&
      PLAN_V2.items.every((item) => {
        const row = v2After.find((x) => x.item_key === item.item_key);
        return (
          row &&
          row.target_count === item.target_count &&
          row.label === item.label &&
          row.frequency === item.frequency
        );
      }),
    v2After,
  );
  check(
    'DB: v1 superseded_at equals v2 active_from (one instant, one transaction)',
    v1After.every((x) => iso(x.superseded_at) === iso(v2After[0]?.active_from)),
  );
  check(
    'the removed item (quad_strength_set) has no active task; hip_stretch is new',
    !v2After.some((x) => x.item_key === 'quad_strength_set') &&
      v2After.some((x) => x.item_key === 'hip_stretch'),
  );
  check('mum still untouched', Bun.deepEquals(await taskRows(mum), mumBefore));

  r = await getTasks(A.token, dad);
  check(
    'owner: only the 3 v2 tasks',
    r.status === 200 &&
      r.body.data.length === 3 &&
      r.body.data.every((x: Json) => x.version === 2 && x.status === 'active'),
    r.body,
  );
  check(
    'response equals DB rows',
    Bun.deepEquals(r.body.data.map((x: Json) => x.id).sort(), v2After.map((x) => x.id).sort()),
  );
  r = await getTasks(p1.token, dad, '?status=all');
  check(
    'team status=all: all 6, newest version first',
    r.status === 200 &&
      r.body.data.length === 6 &&
      r.body.data[0].version === 2 &&
      r.body.data[5].version === 1,
    r.body.data?.map((x: Json) => [x.version, x.item_key]),
  );
  r = await getTasks(admin, dad, '?status=all');
  check('admin status=all: 200, 6 rows', r.status === 200 && r.body.data.length === 6);

  // ── 5. Archive and deactivation end the tasks ───────────────────────────────
  section('5. archiving a plan and deactivating a profile supersede the tasks');
  const dadSnap = await taskRows(dad);
  r = await http('POST', `/profiles/${mum}/care-plans/${mumPlanId}/archive`, p1.token);
  check("lead archives mum's plan", r.status === 200, r.body);
  const mumAfter = await taskRows(mum);
  check(
    "DB: all 3 of mum's tasks superseded",
    mumAfter.length === 3 && mumAfter.every((x) => x.status === 'superseded' && x.superseded_at),
  );
  check("dad untouched by mum's archive", Bun.deepEquals(await taskRows(dad), dadSnap));
  r = await getTasks(A.token, mum);
  check('owner now sees no tasks for mum', r.status === 200 && r.body.data.length === 0);
  r = await getTasks(p1.token, mum, '?status=all');
  check('the team still reads the history (3 rows)', r.status === 200 && r.body.data.length === 3);

  await fix.approvePlan(gone, p1.token, PLAN_V1);
  check(
    'gone: 3 active tasks before deactivation',
    (await taskRows(gone)).filter((x) => x.status === 'active').length === 3,
  );
  const del = await http('DELETE', `/profiles/${gone}`, A.token);
  check('owner deactivates gone', del.status === 200, del.body);
  const goneAfter = await taskRows(gone);
  check(
    "DB: gone's tasks all superseded in the same deactivation",
    goneAfter.length === 3 && goneAfter.every((x) => x.status === 'superseded' && x.superseded_at),
  );
  const [gonePlan] = await core`SELECT status FROM care_plans WHERE profile_id = ${gone}::uuid`;
  check("DB: gone's plan archived (existing behaviour kept)", gonePlan?.status === 'archived');
  r = await getTasks(A.token, gone);
  check('inactive profile -> 404 for the owner', r.status === 404, r.body);
  r = await getTasks(p1.token, gone, '?status=all');
  check('inactive profile -> 404 for the former lead', r.status === 404);

  // ── 6. Constraints ──────────────────────────────────────────────────────────
  section('6. database constraints (probes)');
  const dup = await core`
    INSERT INTO care_plan_task (profile_id, care_plan_id, plan_version_id, version, item_key, label, frequency, target_count)
    VALUES (${dad}::uuid, ${planId}::uuid, ${ver2?.id}::uuid, 2, 'morning_walk', 'dup', 'daily', 1)`.then(
    () => 'inserted',
    (e) => (e as { code?: string }).code,
  );
  check('UNIQUE(care_plan_id, version, item_key) refuses a duplicate', dup === '23505', dup);
  check('and wrote nothing', (await taskRows(dad)).length === 6);

  // ── 7. Clinician notes: negative matrix ─────────────────────────────────────
  section('7. POST clinician-notes: negative matrix');
  const noteSnap = async () =>
    core`SELECT * FROM clinician_note WHERE profile_id = ANY(${[dad, mum, gone, bare, fix.selfA, fix.selfB]}::uuid[]) ORDER BY id`;
  const nBefore = await noteSnap();
  const good = { body: 'Knee swelling reduced since last visit.' };
  r = await postNote(null, dad, good);
  check('no token -> 401', r.status === 401, r.body);
  r = await postNote(noPermToken, dad, good);
  check('role without clinician_note:write -> 403', r.status === 403, r.body);
  r = await postNote(A.token, dad, good);
  check('account holder (no clinician_note:write) -> 403', r.status === 403, r.body);
  r = await postNote(admin, dad, good);
  check(
    'admin (holds the permission, not on the team) -> 403 from the service',
    r.status === 403 && r.body.error.code === 'FORBIDDEN',
    r.body,
  );
  r = await postNote(B.token, dad, good);
  check(
    'unrelated user -> 404 or 403 (no permission), never 201',
    r.status === 403 || r.status === 404,
    r.status,
  );
  r = await postNote(p3.token, dad, good);
  check('provider with no relationship -> 404', r.status === 404, r.body);
  r = await postNote(p1.token, mum, good);
  check(
    'the lead of mum may write on mum (control for the refusals around it)',
    r.status === 201,
    r.body,
  );
  r = await postNote(p2.token, mum, good);
  check("dad-only member on mum's profile -> 404", r.status === 404, r.body);
  r = await postNote(p1.token, gone, good);
  check('inactive profile -> 404', r.status === 404, r.body);
  r = await postNote(p1.token, crypto.randomUUID(), good);
  check('unknown profile -> 404', r.status === 404);
  r = await postNote(p1.token, 'not-a-uuid', good, false);
  check('malformed profile id -> 400', r.status === 400, r.body);
  r = await postNote(p1.token, bare, good);
  check(
    'team member with no relationship to THIS profile (bare has no team) -> 404',
    r.status === 404,
    r.body,
  );
  const nControl = await noteSnap();
  check(
    'exactly one note exists so far (the mum control), nothing else leaked',
    nControl.length === nBefore.length + 1,
  );
  for (const [name, b] of [
    ['empty body', { body: '' }],
    ['whitespace only', { body: '   \n ' }],
    ['5001 characters', { body: 'x'.repeat(5001) }],
    ['missing body', {}],
    ['body not a string', { body: 42 }],
    ['unknown field author_user_id (strict)', { body: 'x', author_user_id: crypto.randomUUID() }],
    ['unknown field author_role (strict)', { body: 'x', author_role: 'lead' }],
    ['array payload', ['x']],
  ] as const) {
    r = await postNote(p1.token, dad, b);
    check(`malformed body (${name}) -> 400`, r.status === 400, r.body);
  }
  r = await postNote(p1.token, dad, '{not json');
  check('non-JSON body -> 400', r.status === 400, r.body);
  check('none of the refusals wrote a note', (await noteSnap()).length === nControl.length);

  // ── 8. Notes: success, attribution, append-only ─────────────────────────────
  section('8. clinician notes: write, attribute, order, page, append-only');
  const w1 = await postNote(p1.token, dad, { body: '  Plan looks right.  ' });
  check('lead writes a note -> 201', w1.status === 201, w1.body);
  const [row1] = await core`SELECT * FROM clinician_note WHERE id = ${w1.body.data.id}::uuid`;
  check(
    'response equals the DB row; author and role come from the token and the seat',
    row1 &&
      Bun.deepEquals(w1.body.data, {
        id: row1.id,
        profile_id: dad,
        author_user_id: p1.userId,
        author_role: 'lead',
        body: 'Plan looks right.',
        created_at: iso(row1.created_at),
      }),
    { body: w1.body.data, row: row1 },
  );
  check('body was trimmed', row1?.body === 'Plan looks right.');
  const w2 = await postNote(p2.token, dad, { body: 'Reviewed bloods with the patient.' });
  check(
    'doctor writes a note, role doctor',
    w2.status === 201 &&
      w2.body.data.author_role === 'doctor' &&
      w2.body.data.author_user_id === p2.userId,
    w2.body,
  );
  const w3 = await postNote(p4.token, dad, { body: 'Coach note: walking 4 days a week.' });
  check(
    'a coach (non-drafting role) may write notes, role coach',
    w3.status === 201 && w3.body.data.author_role === 'coach',
    w3.body,
  );
  const bump = await http('PATCH', `/profiles/${dad}/care-team/${dadDoctor}`, p1.token, {
    role: 'physiotherapist',
  });
  check('lead re-roles the doctor to physiotherapist', bump.status === 200, bump.body);
  const w4 = await postNote(p2.token, dad, { body: 'Switching to the physio view.' });
  check(
    'author_role is the role AT WRITE TIME (now physiotherapist)',
    w4.status === 201 && w4.body.data.author_role === 'physiotherapist',
    w4.body,
  );
  const [oldRow] =
    await core`SELECT author_role FROM clinician_note WHERE id = ${w2.body.data.id}::uuid`;
  check('the earlier note still says doctor', oldRow?.author_role === 'doctor');
  const w5 = await postNote(p1.token, dad, { body: 'y'.repeat(5000) });
  check('exactly 5000 characters accepted', w5.status === 201 && w5.body.data.body.length === 5000);
  const dadNotes = await noteRows(dad);
  check(
    'DB: 5 notes on dad, none on bare/selfA/selfB',
    dadNotes.length === 5 &&
      (await noteRows(bare)).length === 0 &&
      (await noteRows(fix.selfA)).length === 0,
  );

  // removed member loses access
  const team = await http('GET', `/profiles/${dad}/care-team`, A.token);
  const coachSeat = team.body.data.find((m: Json) => m.provider.user_id === p4.userId)?.id;
  const rm = await http('DELETE', `/profiles/${dad}/care-team/${coachSeat}`, A.token);
  check('owner removes the coach', rm.status === 200, rm.body);
  r = await postNote(p4.token, dad, good);
  check('removed member can no longer write -> 404', r.status === 404, r.body);
  r = await getNotes(p4.token, dad);
  check('removed member can no longer read -> 404', r.status === 404, r.body);

  section('9. GET clinician-notes');
  r = await getNotes(p1.token, dad);
  const expectedOrder = [...dadNotes].sort(
    (a, b) =>
      new Date(b.created_at).getTime() - new Date(a.created_at).getTime() ||
      b.id.localeCompare(a.id),
  );
  check(
    'lead: 200, 5 notes newest first',
    r.status === 200 &&
      r.body.data.length === 5 &&
      Bun.deepEquals(
        r.body.data.map((x: Json) => x.id),
        expectedOrder.map((x) => x.id),
      ),
    r.body,
  );
  check(
    'every field equals the DB row',
    r.body.data.every((x: Json) => {
      const d = dadNotes.find((y) => y.id === x.id);
      return (
        d &&
        x.profile_id === d.profile_id &&
        x.author_user_id === d.author_user_id &&
        x.author_role === d.author_role &&
        x.body === d.body &&
        x.created_at === iso(d.created_at)
      );
    }),
  );
  check(
    'pagination block matches the table',
    r.body.pagination.total === 5 && r.body.pagination.page === 1 && r.body.pagination.limit === 20,
    r.body.pagination,
  );
  r = await getNotes(p2.token, dad);
  check('another active member reads the same notes', r.status === 200 && r.body.data.length === 5);
  r = await getNotes(p1.token, dad, '?limit=2&page=2');
  check(
    'page 2 of limit 2 = notes 3 and 4',
    r.status === 200 &&
      Bun.deepEquals(
        r.body.data.map((x: Json) => x.id),
        expectedOrder.slice(2, 4).map((x) => x.id),
      ) &&
      r.body.pagination.totalPages === 3,
    r.body.pagination,
  );
  r = await getNotes(p1.token, dad, '?limit=2&page=9');
  check('a page past the end is empty, not an error', r.status === 200 && r.body.data.length === 0);
  const before9 = await noteSnap();
  r = await getNotes(null, dad);
  check('no token -> 401', r.status === 401);
  r = await getNotes(noPermToken, dad);
  check('role without clinician_note:read -> 403', r.status === 403);
  r = await getNotes(A.token, dad);
  check(
    "account holder -> 403 (notes are the team's)",
    r.status === 403 && r.body.error.code !== undefined,
    r.body,
  );
  r = await getNotes(admin, dad);
  check('admin -> 403', r.status === 403);
  r = await getNotes(B.token, dad);
  check(
    'unrelated user -> 403/404, never data',
    (r.status === 403 || r.status === 404) && !r.body?.data?.length,
    r.status,
  );
  r = await getNotes(p3.token, dad);
  check('provider with no relationship -> 404', r.status === 404);
  r = await getNotes(p1.token, gone);
  check('inactive profile -> 404', r.status === 404);
  r = await getNotes(p1.token, crypto.randomUUID());
  check('unknown profile -> 404', r.status === 404);
  r = await getNotes(p1.token, 'not-a-uuid', '', false);
  check('malformed profile id -> 400', r.status === 400);
  for (const qs of ['?page=0', '?limit=0', '?limit=101', '?page=abc', '?limit=2.5']) {
    r = await getNotes(p1.token, dad, qs);
    check(`bad paging ${qs} -> 400`, r.status === 400, r.body);
  }
  check('reads changed nothing', Bun.deepEquals(await noteSnap(), before9));

  section('10. append-only');
  const put404 = await http(
    'PUT',
    `/profiles/${dad}/clinician-notes/${w1.body.data.id}`,
    p1.token,
    good,
  );
  const del404 = await http(
    'DELETE',
    `/profiles/${dad}/clinician-notes/${w1.body.data.id}`,
    p1.token,
  );
  const patch404 = await http(
    'PATCH',
    `/profiles/${dad}/clinician-notes/${w1.body.data.id}`,
    p1.token,
    good,
  );
  check(
    'no edit / delete route exists (404 each)',
    put404.status === 404 && del404.status === 404 && patch404.status === 404,
    [put404.status, del404.status, patch404.status],
  );
  const upd =
    await core`UPDATE clinician_note SET body = 'tampered' WHERE id = ${w1.body.data.id}::uuid`.then(
      () => 'ok',
      (e) => (e as { code?: string }).code,
    );
  const dlt = await core`DELETE FROM clinician_note WHERE id = ${w1.body.data.id}::uuid`.then(
    () => 'ok',
    (e) => (e as { code?: string }).code,
  );
  check('the database refuses UPDATE and DELETE (trigger)', upd === '42501' && dlt === '42501', [
    upd,
    dlt,
  ]);
  const [still] = await core`SELECT body FROM clinician_note WHERE id = ${w1.body.data.id}::uuid`;
  check('and the note is intact', still?.body === 'Plan looks right.');
  const badBody =
    await core`INSERT INTO clinician_note (profile_id, author_user_id, author_role, body) VALUES (${dad}::uuid, ${p1.userId}::uuid, 'lead', '')`.then(
      () => 'ok',
      (e) => (e as { code?: string }).code,
    );
  check('CHECK refuses an empty body at the database', badBody === '23514', badBody);

  // ── 11. Revoked token, 429, Swagger ─────────────────────────────────────────
  section('11. revoked token, rate limit, swagger');
  const R = await register('revoked', 'w11tk');
  const selfR = (await http('GET', '/profiles', R.token)).body.data.find((p: Json) => p.is_self).id;
  r = await getTasks(R.token, selfR, '', false);
  check('control: own profile tasks -> 200 before logout', r.status === 200, r.body);
  await authHttp('POST', '/auth/logout', R.token);
  r = await getTasks(R.token, selfR, '', false);
  check('revoked (logged-out) token -> 401', r.status === 401, r.body);

  await clearRateLimit('care-plan-tasks', fix.C.credentialId);
  let limitedAt = -1;
  let limitedBody: Json = null;
  for (let i = 1; i <= 140 && limitedAt < 0; i++) {
    const x = await http('GET', `/profiles/${fix.selfC}/care-plan/tasks`, noPermToken);
    if (x.status === 429) {
      limitedAt = i;
      limitedBody = x.body;
    }
  }
  check(
    'rate limit: the account is refused with 429 after a real budget',
    limitedAt > 100 && limitedAt <= 125,
    limitedAt,
  );
  check('429 body is a rate-limit error', limitedBody?.error?.code === 'RATE_LIMITED', limitedBody);
  const ctl = await getTasks(A.token, dad);
  check('another account is unaffected', ctl.status === 200);
  await clearRateLimit('care-plan-tasks', fix.C.credentialId);

  const spec = (await (await fetch(`${UP}/docs/json`)).json()) as Json;
  const taskOp = spec.paths?.['/profiles/{id}/care-plan/tasks']?.get;
  const noteOp = spec.paths?.['/profiles/{id}/clinician-notes']?.post;
  check(
    'swagger documents GET tasks with a 200 example',
    Boolean(taskOp?.responses?.['200']?.content?.['application/json']?.example),
    taskOp && Object.keys(taskOp),
  );
  check(
    'swagger documents POST notes with a body example and a 201 example',
    Boolean(noteOp?.requestBody?.content?.['application/json']?.schema?.example) &&
      Boolean(noteOp?.responses?.['201']?.content?.['application/json']?.example),
  );

  // ── 12. PHI audit ───────────────────────────────────────────────────────────
  section('12. phi_access_log');
  await T.verify([dad, mum, gone, bare], TASK_ACTION, 'tasks');
  await T.verify([dad, mum, gone, bare], NOTE_ACTION, 'notes');
  const sample =
    await core`SELECT * FROM phi_access_log WHERE profile_id = ${dad}::uuid AND action = ${NOTE_ACTION} AND status_code = 201 LIMIT 1`;
  check(
    'a successful note write is attributed to a provider actor',
    sample[0]?.actor_role === 'provider' &&
      sample[0]?.method === 'POST' &&
      sample[0]?.path === `/profiles/${dad}/clinician-notes` &&
      sample[0]?.resource_type === 'clinician_note',
    sample[0],
  );
} finally {
  await finish(fix);
}
