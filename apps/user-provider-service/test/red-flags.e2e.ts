/**
 * Red-flag override and acute (V-W12-5), framework section 3.4-3.5, 7, 8 and workflow step 5
 * "Clinical review & RRO pathway", under the testing improvement principle (prep/testing/README.md):
 * zero mock, zero stub, zero seeding.
 *
 * Every actor is created through the real routes: accounts register and log in through auth-service;
 * providers register, are verified by an admin and get the provider role from the seeded super admin;
 * profiles come from POST /profiles; the care team is proposed by the lead and confirmed by the
 * account holder; the care plan, the notes and the check-ins use their real routes. The classifier
 * path is the real internal HMAC route, signed the way ai-content signs it. No token is signed here
 * and no row is inserted: the SQL below is READ-ONLY verification, the commented constraint and
 * trigger probes (an INSERT/UPDATE/DELETE the database must refuse), and nothing else.
 *
 * Run:
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3141 TEST_BASE_URL=http://localhost:3142 \
 *     bun run apps/user-provider-service/test/red-flags.e2e.ts
 * Needs auth-service, user-provider-service, Postgres, Redis, Mailpit (the lead's alert is a real email).
 */
import { withUrgentLine } from '../../../testing/real-api.js';
import {
  http,
  AI,
  AUTH,
  type Json,
  MAILPIT,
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
  malformedJson,
  register,
  requireServices,
  rowDiff,
  section,
  skip,
  core as sql,
  userRowId,
  waitFor,
  withPermissions,
} from '../../../testing/real-api.js';

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
]);
try {
  if (!(await fetch(`${MAILPIT}/api/v1/info`)).ok) throw new Error('not ok');
} catch (e) {
  console.error(`mailpit not reachable at ${MAILPIT}: ${e}`);
  process.exit(1);
}

const uuid = () => crypto.randomUUID();
const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);

// ── Fixture: all through real routes ─────────────────────────────────────────

section('setup through real routes');
const sup = await loginSuperAdmin();
const ownerA = await register('ownerA', 'rflag'); // account holder of P, PZ, PC, PN, PO, PI
// ownerB holds EVERY red-flag permission (user + provider roles) and owns profile PB, so only the
// service-layer rules can refuse them on their own profile.
const ownerB = await register('ownerB', 'rflag');
const ownerBToken = await assignRoles(sup, ownerB, ['user', 'provider']);
const admin = await makeAdmin('admin', 'rflag');
const p1 = await makeProvider('p1', 'rflag', { superToken: sup }); // lead of P, PZ, PC, PO, PI
const p2 = await makeProvider('p2', 'rflag', { superToken: sup }); // nutrition member (default provider perms)
const p3 = await makeProvider('p3', 'rflag', { superToken: sup }); // doctor member
const p4 = await makeProvider('p4', 'rflag', { superToken: sup }); // provider with every permission, no seat anywhere
const p6 = await makeProvider('p6', 'rflag', { superToken: sup }); // coach member, will lose red_flag:raise
const p7 = await makeProvider('p7', 'rflag', { superToken: sup }); // ancillary member, will hold red_flag:raise ONLY
const p8 = await makeProvider('p8', 'rflag', { superToken: sup }); // doctor member, rate-limit subject

const P = (await createProfile(ownerA.token, 'Ramesh')).id;
const PZ = (await createProfile(ownerA.token, 'Zoya')).id; // a second patient of the same lead
const PC = (await createProfile(ownerA.token, 'Chitra')).id; // classifier path
const PN = (await createProfile(ownerA.token, 'Nikhil')).id; // classifier path, no care team at all
const PO = (await createProfile(ownerA.token, 'Omkar')).id; // walked up to optimise
const PI = (await createProfile(ownerA.token, 'Indira')).id; // deactivated
const PB = (await createProfile(ownerB.token, 'Bhavna')).id; // ownerB's own patient

const mP1 = await addTeamMember(P, p1, 'lead', admin.token, ownerA.token);
const mP2 = await addTeamMember(P, p2, 'nutrition', p1.token, ownerA.token);
const mP3 = await addTeamMember(P, p3, 'doctor', p1.token, ownerA.token);
await addTeamMember(P, p6, 'coach', p1.token, ownerA.token);
await addTeamMember(P, p7, 'ancillary', p1.token, ownerA.token);
await addTeamMember(P, p8, 'doctor', p1.token, ownerA.token);
await addTeamMember(PZ, p1, 'lead', admin.token, ownerA.token);
await addTeamMember(PC, p1, 'lead', admin.token, ownerA.token);
await addTeamMember(PO, p1, 'lead', admin.token, ownerA.token);
await addTeamMember(PI, p1, 'lead', admin.token, ownerA.token);
await addTeamMember(PB, p3, 'lead', admin.token, ownerB.token);

// p6: a member who may read flags but not raise them. p7: a member who may raise but not read.
const p6Token = await withPermissions(sup, p6.account, ['red_flag:read'], 'rflag');
const p7Token = await withPermissions(sup, p7.account, ['red_flag:raise'], 'rflag');

const ownerARow = await userRowId(ownerA.credentialId);
const BASE = `/profiles/${P}/red-flags`;
const PLANS = `/profiles/${P}/care-plans`;

// ── helpers ──────────────────────────────────────────────────────────────────
const flagRows = (profileId: string) =>
  sql`SELECT * FROM profile_red_flags WHERE profile_id = ${profileId}::uuid ORDER BY raised_at, id`;
const flagRow = async (id: string) =>
  (await sql`SELECT * FROM profile_red_flags WHERE id = ${id}::uuid`)[0] as Json;
const stateRow = async (profileId: string) =>
  (await sql`SELECT * FROM rro_state WHERE profile_id = ${profileId}::uuid`)[0] as Json;
const auditRows = (profileId: string, action: string) =>
  sql`SELECT * FROM care_team_audit WHERE profile_id = ${profileId}::uuid AND action = ${action} ORDER BY created_at, id`;
const alertRows = (profileId: string) =>
  sql`SELECT * FROM notification_log WHERE profile_id = ${profileId}::uuid
        AND metadata->>'kind' = 'red_flag_lead_alert' ORDER BY created_at, id`;

/** Everything a red-flag operation could touch for one profile, as comparable text. */
async function snapshot(profileId: string, except: string[] = []) {
  const tables: Record<string, () => Promise<unknown>> = {
    profile_red_flags: () => flagRows(profileId),
    rro_state: () => sql`SELECT * FROM rro_state WHERE profile_id = ${profileId}::uuid`,
    rro_transition: () =>
      sql`SELECT * FROM rro_transition WHERE profile_id = ${profileId}::uuid ORDER BY id`,
    rro_domain_state: () =>
      sql`SELECT * FROM rro_domain_state WHERE profile_id = ${profileId}::uuid ORDER BY id`,
    care_plans: () =>
      sql`SELECT * FROM care_plans WHERE profile_id = ${profileId}::uuid ORDER BY id`,
    care_plan_versions: () =>
      sql`SELECT * FROM care_plan_versions WHERE care_plan_id IN
            (SELECT id FROM care_plans WHERE profile_id = ${profileId}::uuid) ORDER BY id`,
    care_plan_task: () =>
      sql`SELECT * FROM care_plan_task WHERE profile_id = ${profileId}::uuid ORDER BY id`,
    care_plan_check_in: () =>
      sql`SELECT id FROM care_plan_check_in WHERE profile_id = ${profileId}::uuid ORDER BY id`,
    clinician_note: () =>
      sql`SELECT id FROM clinician_note WHERE profile_id = ${profileId}::uuid ORDER BY id`,
    care_team_audit: () =>
      sql`SELECT id FROM care_team_audit WHERE profile_id = ${profileId}::uuid ORDER BY id`,
    notification_log: () =>
      sql`SELECT id, status FROM notification_log WHERE profile_id = ${profileId}::uuid ORDER BY id`,
    care_team_member: () =>
      sql`SELECT * FROM care_team_member WHERE profile_id = ${profileId}::uuid ORDER BY id`,
  };
  const out: Record<string, string> = {};
  for (const [name, read] of Object.entries(tables)) {
    if (!except.includes(name)) out[name] = JSON.stringify(await read());
  }
  return out;
}
const sameSnapshot = (a: Record<string, string>, b: Record<string, string>) =>
  Object.keys(a).filter((k) => a[k] !== b[k]);

async function mailTo(email: string, subjectPart: string) {
  const find = async () => {
    const res = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`);
    const j = (await res.json()) as Json;
    return ((j.messages ?? []) as Json[]).filter((m) =>
      (m.Subject as string).includes(subjectPart),
    );
  };
  return waitFor(find, (m) => m.length > 0, 6000);
}

const content = (title: string, keys: string[] = ['morning_walk', 'quad_strength_set']) =>
  withUrgentLine({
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

let r: Awaited<ReturnType<typeof http>>;

// ── 0. A care plan and a confirmed stage exist BEFORE any flag ───────────────
section('0. Before any flag: plan approval works, nothing is in review');
r = await http('POST', PLANS, p1.token, content('Knee rehab, phase 1'));
check('lead drafts plan v1 (201)', r.status === 201, r);
const planId: string = r.body.data?.id;
r = await http('POST', `${PLANS}/${planId}/approve`, p1.token);
check(
  'lead approves v1 with no flag (200, plan active)',
  r.status === 200 && r.body.data?.status === 'active',
  r,
);
r = await http('GET', BASE, p1.token);
check(
  'GET red-flags on a clean profile: no flags, review not required',
  r.status === 200 &&
    r.body.data?.flags?.length === 0 &&
    r.body.data?.open_count === 0 &&
    r.body.data?.review_required === false &&
    r.body.data?.review_reason === null,
  r.body,
);
{
  const s = await stateRow(P);
  check(
    'rro_state starts in intake, review_required false',
    s.current_state === 'intake' && s.review_required === false && s.review_reason === null,
    s,
  );
}

// ── 1. Raise by the lead ─────────────────────────────────────────────────────
section('1. Lead raises a red flag: row, state, suggestion, audit; nothing else moves');
const note1 = 'BP 190/120 at the clinic visit, repeated after rest.';
const before1 = await snapshot(P);
r = await http('POST', BASE, p1.token, { flag: 'severe_hypertension', note: note1 });
check('201 Created', r.status === 201, r);
const f1: Json = r.body.data;
{
  const row = await flagRow(f1?.id);
  check(
    'every response field equals the profile_red_flags row',
    rowDiff(f1, row).length === 0,
    rowDiff(f1, row),
  );
  check(
    'row: clinician, open, raised by the lead (JWT sub), note kept, no classification, not cleared',
    row.profile_id === P &&
      row.flag_key === 'severe_hypertension' &&
      row.source === 'clinician' &&
      row.raised_by_auth_id === p1.credentialId &&
      row.note === note1 &&
      row.classification_id === null &&
      row.status === 'open' &&
      row.cleared_by_auth_id === null &&
      row.cleared_at === null &&
      row.clear_note === null,
    row,
  );
  const s = await stateRow(P);
  check(
    'rro_state: review_required true with the reason, stage unchanged',
    s.review_required === true &&
      s.review_reason === 'Open red flag (1): severe_hypertension' &&
      s.current_state === 'intake',
    s,
  );
  check(
    'Reverse is the pending suggestion (rules), with the override as its rationale',
    s.suggested_state === 'reverse' &&
      s.suggested_by === 'rules' &&
      s.suggested_classification_id === null &&
      s.suggested_rationale === 'Red flag override (framework section 8): severe_hypertension',
    s,
  );
  const au = await auditRows(P, 'red_flag_raised');
  check(
    'care_team_audit: one red_flag_raised row under the lead’s seat',
    au.length === 1 &&
      au[0]?.membership_id === mP1 &&
      au[0]?.actor_user_id === p1.userId &&
      au[0]?.metadata?.flag_id === f1.id &&
      au[0]?.metadata?.flag_key === 'severe_hypertension' &&
      au[0]?.metadata?.source === 'clinician',
    au,
  );
  check(
    'the lead is not alerted about their own flag (no notification row)',
    (await alertRows(P)).length === 0,
  );
}
{
  const after = await snapshot(P);
  const changed = sameSnapshot(before1, after);
  check(
    'only profile_red_flags, rro_state and care_team_audit changed (plan, tasks, transitions, notes, team untouched)',
    changed.sort().join(',') === 'care_team_audit,profile_red_flags,rro_state',
    changed,
  );
}

// ── 2. Raise by other members, with and without the permission ───────────────
section('2. Other care-team members raise; the permission and the seat both count');
r = await http('POST', BASE, p3.token, {
  flag: 'other',
  note: 'Patient reports new chest tightness on exertion.',
});
check('doctor member with the permission raises "other" (201)', r.status === 201, r);
const f2: Json = r.body.data;
check(
  'row is clinician-sourced and raised by p3',
  (await flagRow(f2?.id)).raised_by_auth_id === p3.credentialId && f2?.flag_key === 'other',
);
r = await http('POST', BASE, p2.token, { flag: 'gi_bleeding', note: 'Black stools for two days.' });
check(
  'nutrition member raises a section 8 term (201): any seat, not only doctors',
  r.status === 201,
  r,
);
const f3: Json = r.body.data;
{
  const before = await snapshot(P);
  r = await http('POST', BASE, p6Token, { flag: 'major_deterioration', note: 'x' });
  check('member WITHOUT red_flag:raise -> 403', r.status === 403, r);
  r = await http('POST', BASE, p7Token, {
    flag: 'unexplained_weight_loss',
    note: 'Down 6 kg in a month.',
  });
  check('member holding ONLY red_flag:raise raises (201)', r.status === 201, r);
  const f7 = r.body.data;
  check('p7 flag attributed to p7', (await flagRow(f7?.id)).raised_by_auth_id === p7.credentialId);
  const changed = sameSnapshot(before, await snapshot(P));
  check(
    'the 403 changed nothing; p7’s flag changed only flags, state, audit and the lead’s alert',
    changed.sort().join(',') === 'care_team_audit,notification_log,profile_red_flags,rro_state',
    changed,
  );
}
{
  const s = await stateRow(P);
  const open =
    await sql`SELECT flag_key FROM profile_red_flags WHERE profile_id = ${P}::uuid AND status = 'open'`;
  check('four open flags', open.length === 4, open);
  check(
    'review_reason counts and names them',
    s.review_reason?.startsWith('Open red flags (4): ') &&
      ['severe_hypertension', 'other', 'gi_bleeding', 'unexplained_weight_loss'].every((k) =>
        s.review_reason.includes(k),
      ),
    s.review_reason,
  );
  const au = await auditRows(P, 'red_flag_raised');
  check(
    'one audit row per flag, each under its raiser’s own seat',
    au.length === 4 &&
      au.some((a) => a.membership_id === mP3 && a.metadata?.flag_id === f2.id) &&
      au.some((a) => a.membership_id === mP2 && a.metadata?.flag_id === f3.id),
    au.length,
  );
}

section('2b. The lead is notified when someone else raises (real email, notification row)');
{
  const rows = await waitFor(
    () => alertRows(P),
    (x) => x.length >= 3,
    6000,
  );
  check(
    'three alert rows (p3, p2, p7 raised; the lead’s own was skipped)',
    rows.length === 3,
    rows.length,
  );
  const forF2 = rows.find((x) => (x.metadata?.flag_ids as string[]).includes(f2.id));
  check(
    'row for p3’s flag: email, to the lead (recipient_user_id), sent, care_team audience, not acute',
    forF2?.channel === 'email' &&
      forF2?.status === 'sent' &&
      forF2?.sent_at !== null &&
      forF2?.error === null &&
      forF2?.target_id === null &&
      forF2?.metadata?.recipient_user_id === p1.userId &&
      forF2?.metadata?.audience === 'care_team' &&
      forF2?.metadata?.acute === false &&
      JSON.stringify(forF2?.metadata?.flag_keys) === JSON.stringify(['other']) &&
      forF2?.subject.startsWith('Clinical review required for ') &&
      !forF2?.body.includes('chest tightness'),
    forF2,
  );
  const mails = await mailTo(p1.account.email, 'Clinical review required');
  check('Mailpit holds the message addressed to the lead', mails.length >= 3, mails.length);
  const text = await (await fetch(`${MAILPIT}/api/v1/message/${mails[0]?.ID}`)).json();
  check(
    'the email names the flag and what is paused, and never the clinical note',
    /red flag/i.test((text as Json).Text) &&
      /paused/i.test((text as Json).Text) &&
      !/chest tightness|black stools/i.test((text as Json).Text),
    (text as Json).Text,
  );
  r = await http('GET', `/profiles/${P}/notifications`, ownerA.token);
  check(
    'the account holder’s notification list hides the care-team alerts',
    r.status === 200 &&
      !JSON.stringify(r.body).includes('red_flag_lead_alert') &&
      !JSON.stringify(r.body).includes('Clinical review required'),
    r.body,
  );
}

// ── 3. Who may not raise ─────────────────────────────────────────────────────
section('3. Raise: negative matrix, nothing may change');
{
  const before = await snapshot(P);
  const body = { flag: 'gi_bleeding', note: 'x' };
  r = await http('POST', BASE, null, body);
  check('no token -> 401', r.status === 401, r.status);
  r = await http('POST', BASE, ownerA.token, body);
  check('account holder (user role, no permission) -> 403', r.status === 403, r.status);
  r = await http('POST', `/profiles/${PB}/red-flags`, ownerBToken, body);
  check(
    'account holder WITH the permission on their own profile -> 403 from the service',
    r.status === 403 && /care team/i.test(JSON.stringify(r.body)),
    r,
  );
  r = await http('POST', BASE, admin.token, body);
  check('admin (holds the permission, has no seat) -> 403', r.status === 403, r);
  r = await http('POST', BASE, p4.token, body);
  check('provider with the permission but no seat on this patient -> 404', r.status === 404, r);
  r = await http('POST', BASE, ownerBToken, body);
  check('another account holder (cross-tenant) -> 404', r.status === 404, r);
  r = await http('POST', `/profiles/${uuid()}/red-flags`, p1.token, body);
  check('unknown profile -> 404', r.status === 404, r.status);
  r = await http('POST', '/profiles/not-a-uuid/red-flags', p1.token, body);
  check('malformed profile id -> 400', r.status === 400, r);
  r = await http('POST', BASE, p1.token, { flag: 'fever', note: 'x' });
  check('unknown flag key -> 400', r.status === 400, r);
  r = await http('POST', BASE, p1.token, { flag: 'acute', note: 'x' });
  check('"acute" is the classifier’s key, not a clinician’s -> 400', r.status === 400, r);
  r = await http('POST', BASE, p1.token, { flag: 'gi_bleeding' });
  check('missing note -> 400', r.status === 400, r);
  r = await http('POST', BASE, p1.token, { flag: 'gi_bleeding', note: '   ' });
  check('blank note -> 400', r.status === 400, r);
  r = await http('POST', BASE, p1.token, { flag: 'gi_bleeding', note: 'x', status: 'cleared' });
  check('extra field -> 400', r.status === 400, r);
  r = await http('POST', BASE, p1.token, { flag: 'gi_bleeding', note: 'x'.repeat(2001) });
  check('note over 2000 characters -> 400', r.status === 400, r);
  r = await malformedJson('POST', BASE, p1.token);
  check('unparseable JSON -> 400', r.status === 400, r);
  check(
    'none of the refusals changed any row',
    sameSnapshot(before, await snapshot(P)).length === 0,
  );
  await expectRevoked(p3.account, 'POST', BASE, { flag: 'other', note: 'x' });
}

// ── 4. Read: who sees what ───────────────────────────────────────────────────
section('4. GET red-flags: the care team and admins read; the account holder does not');
r = await http('GET', BASE, p1.token);
check('lead lists (200)', r.status === 200, r);
{
  const rows = await flagRows(P);
  const flags: Json[] = r.body.data?.flags ?? [];
  check(
    'every listed flag equals its row, newest first',
    flags.length === rows.length &&
      flags.every((f) => rowDiff(f, rows.find((x) => x.id === f.id) ?? {}).length === 0) &&
      flags.map((f) => f.raised_at).join() ===
        [...flags]
          .map((f) => f.raised_at)
          .sort()
          .reverse()
          .join(),
    flags.length,
  );
  const s = await stateRow(P);
  check(
    'review_required, review_reason and open_count agree with rro_state and the rows',
    r.body.data.review_required === s.review_required &&
      r.body.data.review_reason === s.review_reason &&
      r.body.data.open_count === rows.filter((x) => x.status === 'open').length,
    r.body.data,
  );
}
r = await http('GET', `${BASE}?status=cleared`, p1.token);
check(
  '?status=cleared: none yet, but open_count still reports the open ones',
  r.status === 200 && r.body.data.flags.length === 0 && r.body.data.open_count === 4,
  r.body.data,
);
r = await http('GET', `${BASE}?status=open`, p1.token);
check(
  '?status=open lists all four',
  r.status === 200 && r.body.data.flags.length === 4,
  r.body.data,
);
r = await http('GET', `${BASE}?status=closed`, p1.token);
check('?status=closed -> 400', r.status === 400, r);
r = await http('GET', BASE, p6Token);
check('member holding red_flag:read lists (200)', r.status === 200, r.status);
r = await http('GET', BASE, p7Token);
check('member WITHOUT red_flag:read -> 403', r.status === 403, r.status);
r = await http('GET', BASE, admin.token);
check('admin reads (200)', r.status === 200, r.status);
r = await http('GET', BASE, ownerA.token);
check('account holder -> 403', r.status === 403, r.status);
r = await http('GET', `/profiles/${PB}/red-flags`, ownerBToken);
check(
  'account holder WITH the permission on their own profile -> 403 from the service',
  r.status === 403,
  r,
);
r = await http('GET', BASE, p4.token);
check('provider with no seat -> 404', r.status === 404, r.status);
r = await http('GET', BASE, ownerBToken);
check('another account holder -> 404', r.status === 404, r.status);
r = await http('GET', BASE, null);
check('no token -> 401', r.status === 401, r.status);
r = await http('GET', '/profiles/nope/red-flags', p1.token);
check('malformed profile id -> 400', r.status === 400, r.status);
r = await http('GET', `/profiles/${uuid()}/red-flags`, p1.token);
check('unknown profile -> 404', r.status === 404, r.status);
await expectRevoked(p2.account, 'GET', BASE);

section(
  '4b. The RRO state tells the account holder that review is required, and how many, not what',
);
r = await http('GET', `/profiles/${P}/rro-state`, ownerA.token);
check(
  'GET rro-state: review_required, reason, open_red_flag_count',
  r.status === 200 &&
    r.body.data?.review_required === true &&
    r.body.data?.open_red_flag_count === 4 &&
    r.body.data?.suggested_state === 'reverse',
  r.body.data,
);
check(
  'and carries no flag text, key or note',
  !('flags' in r.body.data) &&
    !JSON.stringify(r.body.data).includes('Black stools') &&
    !JSON.stringify(r.body.data).includes('BP 190') &&
    !JSON.stringify(r.body.data).includes('chest tightness'),
);
{
  // G77: the owner sees the COUNT, never the key. Two columns are deliberately generic for the owner
  // (review_reason, and a flag-driven suggested_rationale); every other column equals the row.
  const s = await stateRow(P);
  const ownerIgnore = ['history', 'review_reason', 'suggested_rationale'];
  check(
    'the response row equals rro_state (every column but the two generic ones)',
    rowDiff(r.body.data, s, { ignore: ownerIgnore, allowExtra: ['history', 'open_red_flag_count'] })
      .length === 0,
    rowDiff(r.body.data, s, {
      ignore: ownerIgnore,
      allowExtra: ['history', 'open_red_flag_count'],
    }),
  );
  const flagKeys = (
    await sql`SELECT DISTINCT flag_key FROM profile_red_flags WHERE profile_id = ${P}::uuid AND status = 'open'`
  ).map((x) => x.flag_key as string);
  const ownerText = JSON.stringify(r.body.data);
  check(
    'G77: the row itself holds the specific reason (it names the keys), so the generic text is applied on the way out',
    typeof s.review_reason === 'string' &&
      flagKeys.length >= 1 &&
      flagKeys.every((k) => s.review_reason.includes(k)),
    s.review_reason,
  );
  check(
    'G77: owner review_reason is the generic clinical_review (field present, shape unchanged)',
    'review_reason' in r.body.data && r.body.data.review_reason === 'clinical_review',
    r.body.data.review_reason,
  );
  check(
    'G77: no open flag key appears anywhere in the owner response',
    flagKeys.every((k) => !ownerText.includes(k)),
    { flagKeys, ownerText: ownerText.slice(0, 400) },
  );
  check(
    'G77: the flag-driven suggestion rationale is generic for the owner (the row names the key)',
    s.suggested_rationale === 'Red flag override (framework section 8): severe_hypertension' ||
      String(s.suggested_rationale).startsWith('Red flag')
      ? r.body.data.suggested_rationale === 'Clinical review required'
      : r.body.data.suggested_rationale === s.suggested_rationale,
    { api: r.body.data.suggested_rationale, row: s.suggested_rationale },
  );
  // The same state is reachable through GET /profiles/:id and POST /profiles/:id/activate.
  const g = await http('GET', `/profiles/${P}`, ownerA.token);
  check(
    'G77: GET /profiles/:id rroState is generic too (no key, reason clinical_review)',
    g.status === 200 &&
      g.body.data?.rroState?.review_reason === 'clinical_review' &&
      flagKeys.every((k) => !JSON.stringify(g.body.data).includes(k)),
    g.body.data?.rroState,
  );
  const ac = await http('POST', `/profiles/${P}/activate`, ownerA.token);
  check(
    'G77: POST /profiles/:id/activate rroState is generic too',
    ac.status === 200 &&
      ac.body.data?.rroState?.review_reason === 'clinical_review' &&
      flagKeys.every((k) => !JSON.stringify(ac.body.data).includes(k)),
    ac.body.data?.rroState,
  );
  // The care team still gets the specific reason (same text as the row).
  const cl = await http('GET', BASE, p1.token);
  check(
    'G77: the lead (care team) still gets the specific review_reason, equal to the row',
    cl.status === 200 &&
      cl.body.data?.review_reason === s.review_reason &&
      flagKeys.every((k) => cl.body.data.review_reason.includes(k)),
    cl.body.data?.review_reason,
  );
  const cd = await http('GET', `/profiles/${P}/case`, p1.token);
  check(
    'G77: the case detail (care team) still carries the specific reason from the row',
    cd.status === 200 && cd.body.data?.rro?.review_reason === s.review_reason,
    cd.body.data?.rro?.review_reason,
  );
  // And once nothing is open the owner's field is null (checked in section 6 after the clears).
}

// ── 5. While review is required ──────────────────────────────────────────────
section(
  '5. While a flag is open: approval and stage changes refuse 409; everything else stays open',
);
r = await http(
  'PUT',
  `${PLANS}/${planId}`,
  p1.token,
  content('Knee rehab, phase 2', ['morning_walk', 'quad_strength_set', 'hamstring_stretch']),
);
check('plan DRAFT creation stays open (v2 draft, 200)', r.status === 200 || r.status === 201, r);
const openIds = (
  await sql`SELECT id FROM profile_red_flags WHERE profile_id = ${P}::uuid AND status = 'open'`
)
  .map((x) => x.id)
  .sort();
{
  const before = await snapshot(P);
  r = await http('POST', `${PLANS}/${planId}/approve`, p1.token);
  check(
    'plan APPROVAL -> 409 CLINICAL_REVIEW_REQUIRED',
    r.status === 409 && r.body.error?.code === 'CLINICAL_REVIEW_REQUIRED',
    r,
  );
  check(
    'the body lists the open flags (id, key, source, raised_at, note)',
    JSON.stringify((r.body.error?.details?.openFlags ?? []).map((f: Json) => f.id).sort()) ===
      JSON.stringify(openIds) &&
      r.body.error.details.openFlags.every(
        (f: Json) => f.flag_key && f.source && f.raised_at && 'note' in f,
      ),
    r.body.error,
  );
  const after = await snapshot(P);
  const changed = sameSnapshot(before, after);
  check(
    'the refused approval changed nothing but the audit trail (v2 still a draft, tasks as before)',
    changed.join(',') === 'care_team_audit',
    changed,
  );
  const blocked = await auditRows(P, 'red_flag_blocked');
  check(
    'care_team_audit records the refusal: who, what and which flags',
    blocked.length === 1 &&
      blocked[0]?.membership_id === mP1 &&
      blocked[0]?.actor_user_id === p1.userId &&
      blocked[0]?.metadata?.operation === 'care_plan_approve' &&
      JSON.stringify([...(blocked[0]?.metadata?.open_flag_ids ?? [])].sort()) ===
        JSON.stringify(openIds),
    blocked,
  );

  r = await http('POST', `/profiles/${P}/rro-state/confirm`, p1.token, {
    state: 'reverse',
    reason: 'Agree with the override.',
  });
  check(
    'RRO confirm -> 409 CLINICAL_REVIEW_REQUIRED',
    r.status === 409 && r.body.error?.code === 'CLINICAL_REVIEW_REQUIRED',
    r,
  );
  check(
    'with the open flags in the body',
    (r.body.error?.details?.openFlags ?? []).length === 4,
    r.body.error,
  );
  r = await hmac('POST', '/internal/rro-state/transition', {
    profileId: P,
    toState: 'reverse',
    source: 'clinician',
    reason: 'x',
  });
  check(
    'internal stage transition (any source) -> 409 CLINICAL_REVIEW_REQUIRED',
    r.status === 409 && r.body.error?.code === 'CLINICAL_REVIEW_REQUIRED',
    r,
  );
  r = await hmac('POST', '/internal/rro-state/transition', {
    profileId: P,
    toState: 'reverse',
    source: 'system',
  });
  check('also for the system source', r.status === 409, r.status);
  const afterAll = await snapshot(P);
  check(
    'refused confirm and transitions: stage, transitions, domains, plan and suggestion unchanged (only the audit grew)',
    sameSnapshot(after, afterAll).join(',') === 'care_team_audit',
    sameSnapshot(after, afterAll),
  );
  const blocked2 = await auditRows(P, 'red_flag_blocked');
  const ops = blocked2.map((b) => b.metadata?.operation).sort();
  check(
    'three more refusals audited: confirm under the lead, two transitions under the system actor',
    ops.join(',') === 'care_plan_approve,rro_confirm,rro_transition,rro_transition' &&
      blocked2
        .filter((b) => b.metadata?.operation === 'rro_transition')
        .every((b) => b.actor_user_id === '00000000-0000-0000-0000-000000000000') &&
      blocked2.find((b) => b.metadata?.operation === 'rro_confirm')?.membership_id === mP1,
    ops,
  );
  const phi = await waitFor(
    () => sql`SELECT status_code, success, actor_id FROM phi_access_log
               WHERE profile_id = ${P}::uuid AND method = 'POST' AND path LIKE '%/approve' AND status_code = 409`,
    (x) => x.length >= 1,
  );
  check(
    'the PHI access log holds the 409 on the approve route',
    phi.length >= 1 && phi.every((x) => x.success === false),
    phi,
  );
}

section('5b. Reads, notes, tasks and check-ins stay open while a flag is open');
r = await http('GET', PLANS, p1.token);
check('GET care plans (200)', r.status === 200, r.status);
r = await http('GET', `/profiles/${P}/rro-state`, ownerA.token);
check('GET rro-state (200)', r.status === 200, r.status);
r = await http('GET', `/profiles/${P}/care-plan/tasks`, ownerA.token);
check('GET tasks (200, the approved v1 tasks)', r.status === 200 && r.body.data?.length === 2, r);
{
  const before =
    await sql`SELECT count(*)::int AS n FROM clinician_note WHERE profile_id = ${P}::uuid`;
  r = await http('POST', `/profiles/${P}/clinician-notes`, p3.token, {
    body: 'Reviewed with the patient; BP recheck booked.',
  });
  check('clinician note (201)', r.status === 201, r);
  const after =
    await sql`SELECT count(*)::int AS n FROM clinician_note WHERE profile_id = ${P}::uuid`;
  check('and it is in the database', after[0]?.n === (before[0]?.n ?? 0) + 1);
}
r = await http('GET', `/profiles/${P}/clinician-notes`, p3.token);
check('GET notes (200)', r.status === 200, r.status);
r = await http('POST', `/profiles/${P}/check-ins`, ownerA.token, {
  entries: [{ item_key: 'morning_walk', done_count: 1 }],
});
check('check-in by the account holder (201)', r.status === 201, r);
r = await http('GET', `/profiles/${P}/check-ins`, ownerA.token);
check('GET check-ins (200)', r.status === 200, r.status);
r = await http('POST', `/profiles/${P}/red-flags`, p3.token, {
  flag: 'major_deterioration',
  note: 'Missed three days; confused on the phone.',
});
check('raising a further flag while in review is fine (201)', r.status === 201, r);
const f5: Json = r.body.data;

// ── 6. Clear ─────────────────────────────────────────────────────────────────
section('6. Clear: the lead only, with a note, audited');
const CLEAR = (id: string) => `${BASE}/${id}/clear`;
{
  const before = await snapshot(P);
  const body = { note: 'Reviewed in clinic.' };
  r = await http('POST', CLEAR(f1.id), null, body);
  check('no token -> 401', r.status === 401, r.status);
  r = await http('POST', CLEAR(f1.id), p3.token, body);
  check('doctor member (not the lead) -> 403', r.status === 403, r);
  r = await http('POST', CLEAR(f1.id), p2.token, body);
  check('nutrition member -> 403', r.status === 403, r.status);
  r = await http('POST', CLEAR(f1.id), ownerA.token, body);
  check('account holder (no permission) -> 403', r.status === 403, r.status);
  r = await http('POST', `/profiles/${PB}/red-flags/${uuid()}/clear`, ownerBToken, body);
  check(
    'account holder WITH the permission on their own profile -> 403 from the service',
    r.status === 403,
    r,
  );
  r = await http('POST', CLEAR(f1.id), admin.token, body);
  check('admin -> 403', r.status === 403, r.status);
  r = await http('POST', CLEAR(f1.id), p4.token, body);
  check('provider with no seat -> 404', r.status === 404, r.status);
  r = await http('POST', CLEAR(f1.id), ownerBToken, body);
  check('another account holder -> 404', r.status === 404, r.status);
  r = await http('POST', `/profiles/${uuid()}/red-flags/${f1.id}/clear`, p1.token, body);
  check('unknown profile -> 404', r.status === 404, r.status);
  r = await http('POST', `/profiles/oops/red-flags/${f1.id}/clear`, p1.token, body);
  check('malformed profile id -> 400', r.status === 400, r.status);
  r = await http('POST', `${BASE}/not-a-uuid/clear`, p1.token, body);
  check('malformed flag id -> 400', r.status === 400, r.status);
  r = await http('POST', CLEAR(uuid()), p1.token, body);
  check('unknown flag id -> 404', r.status === 404, r.status);
  // A real, open flag of ANOTHER patient of the same lead must not clear through this patient's path.
  r = await http('POST', `/profiles/${PZ}/red-flags`, p1.token, {
    flag: 'suspected_serious_disease',
    note: 'Mass on imaging.',
  });
  const fz: Json = r.body.data;
  check('(setup) lead raises a flag on the second patient PZ', r.status === 201, r);
  r = await http('POST', CLEAR(fz.id), p1.token, body);
  check(
    'a flag of another profile through this profile’s path -> 404 (cross-profile)',
    r.status === 404,
    r.status,
  );
  check('and PZ’s flag is still open', (await flagRow(fz.id)).status === 'open');
  r = await http('POST', CLEAR(f1.id), p1.token, {});
  check('missing note -> 400', r.status === 400, r);
  r = await http('POST', CLEAR(f1.id), p1.token, { note: '  ' });
  check('blank note -> 400', r.status === 400, r);
  r = await http('POST', CLEAR(f1.id), p1.token, { note: 'ok', status: 'open' });
  check('extra field -> 400', r.status === 400, r);
  r = await malformedJson('POST', CLEAR(f1.id), p1.token);
  check('unparseable JSON -> 400', r.status === 400, r);
  const after = await snapshot(P);
  check(
    'none of the refusals changed any row of P',
    sameSnapshot(before, after).length === 0,
    sameSnapshot(before, after),
  );
  await expectRevoked(p1.account, 'POST', CLEAR(f1.id), body);
}

const clearNote = 'Seen in clinic; BP 128/80 on a repeat reading, medication adjusted.';
{
  const before = await snapshot(P);
  r = await http('POST', CLEAR(f1.id), p1.token, { note: clearNote });
  check('lead clears the first flag (200)', r.status === 200, r);
  const row = await flagRow(f1.id);
  check(
    'response equals the row',
    rowDiff(r.body.data, row).length === 0,
    rowDiff(r.body.data, row),
  );
  check(
    'row: cleared by the lead, when, and why; raising data untouched',
    row.status === 'cleared' &&
      row.cleared_by_auth_id === p1.credentialId &&
      row.cleared_at !== null &&
      row.clear_note === clearNote &&
      row.raised_by_auth_id === p1.credentialId &&
      row.note === note1 &&
      row.flag_key === 'severe_hypertension' &&
      iso(row.raised_at) === iso(f1.raised_at),
    row,
  );
  const au = await auditRows(P, 'red_flag_cleared');
  check(
    'care_team_audit: red_flag_cleared under the lead’s seat with the remaining count',
    au.length === 1 &&
      au[0]?.membership_id === mP1 &&
      au[0]?.actor_user_id === p1.userId &&
      au[0]?.metadata?.flag_id === f1.id &&
      au[0]?.metadata?.remaining_open === 4,
    au,
  );
  const s = await stateRow(P);
  check(
    'still in review (4 flags remain open)',
    s.review_required === true && s.review_reason?.startsWith('Open red flags (4)'),
    s,
  );
  const changed = sameSnapshot(before, await snapshot(P));
  check(
    'only profile_red_flags, rro_state and care_team_audit changed',
    changed.sort().join(',') === 'care_team_audit,profile_red_flags,rro_state',
    changed,
  );
  r = await http('POST', CLEAR(f1.id), p1.token, { note: 'again' });
  check(
    'clearing it again -> 409 RED_FLAG_ALREADY_CLEARED',
    r.status === 409 && r.body.error?.code === 'RED_FLAG_ALREADY_CLEARED',
    r,
  );
  check(
    'and the clearing data is as first written',
    (await flagRow(f1.id)).clear_note === clearNote,
  );
  r = await http('POST', `${PLANS}/${planId}/approve`, p1.token);
  check('approval is still refused while others are open (409)', r.status === 409, r.status);
  r = await http('GET', `${BASE}?status=cleared`, p1.token);
  check(
    '?status=cleared lists exactly the cleared one',
    r.body.data.flags.length === 1 &&
      r.body.data.flags[0].id === f1.id &&
      r.body.data.open_count === 4,
    r.body.data,
  );
}

section('6b. The way out: clear every flag, then approve and confirm work again');
for (const f of [f2, f3, f5]) {
  r = await http('POST', CLEAR(f.id), p1.token, { note: `Reviewed ${f.flag_key}.` });
  check(`clear ${f.flag_key} (200)`, r.status === 200, r);
}
{
  const [last] =
    await sql`SELECT id FROM profile_red_flags WHERE profile_id = ${P}::uuid AND status = 'open'`;
  check('one flag (p7’s) is still open', !!last);
  const s = await stateRow(P);
  check(
    'review_reason names the last one',
    s.review_required === true && s.review_reason === 'Open red flag (1): unexplained_weight_loss',
    s,
  );
  const before = await snapshot(P);
  r = await http('POST', CLEAR(last?.id), p1.token, { note: 'Weight stable at follow-up.' });
  check('lead clears the last flag (200)', r.status === 200, r);
  const s2 = await stateRow(P);
  check(
    'review_required false, reason null; the Reverse suggestion is left for the lead',
    s2.review_required === false &&
      s2.review_reason === null &&
      s2.suggested_state === 'reverse' &&
      s2.current_state === 'intake',
    s2,
  );
  const au = await auditRows(P, 'red_flag_cleared');
  check(
    'five cleared audit rows, the last with remaining_open 0',
    au.length === 5 && au[4]?.metadata?.remaining_open === 0,
    au.map((a) => a.metadata?.remaining_open),
  );
  check(
    'only flags, state and audit changed',
    sameSnapshot(before, await snapshot(P))
      .sort()
      .join(',') === 'care_team_audit,profile_red_flags,rro_state',
  );
  r = await http('GET', BASE, p1.token);
  check(
    'GET: review not required, open_count 0, five cleared + 0 open',
    r.body.data.review_required === false &&
      r.body.data.open_count === 0 &&
      r.body.data.flags.length === 5 &&
      r.body.data.flags.every((f: Json) => f.status === 'cleared'),
    r.body.data,
  );
  r = await http('GET', `/profiles/${P}/rro-state`, ownerA.token);
  check(
    'the account holder sees review_required false, 0 open',
    r.body.data.review_required === false && r.body.data.open_red_flag_count === 0,
    r.body.data,
  );
  check(
    'G77: and the owner review_reason is null (field present) once nothing is open',
    'review_reason' in r.body.data && r.body.data.review_reason === null,
    r.body.data.review_reason,
  );
}
{
  const before = await snapshot(P);
  r = await http('POST', `${PLANS}/${planId}/approve`, p1.token);
  check(
    'plan v2 approval works again (200)',
    r.status === 200 &&
      r.body.data?.versions?.find((v: Json) => v.version === 2)?.status === 'approved',
    r,
  );
  const tasks =
    await sql`SELECT item_key, status, version FROM care_plan_task WHERE profile_id = ${P}::uuid AND status = 'active'`;
  check(
    'v2 tasks were created (3 active)',
    tasks.length === 3 && tasks.every((t) => t.version === 2),
    tasks,
  );
  check(
    'the approval wrote its care_plan_approved audit row',
    (await auditRows(P, 'care_plan_approved')).length === 2,
  );
  r = await http('POST', `/profiles/${P}/rro-state/confirm`, p1.token, {
    state: 'reverse',
    reason: 'Hypertension reviewed; reverse confirmed.',
  });
  check(
    'RRO confirm works again (200)',
    r.status === 200 &&
      r.body.data?.rroState?.current_state === 'reverse' &&
      r.body.data.stateChanged === true,
    r,
  );
  const s = await stateRow(P);
  const tr =
    await sql`SELECT * FROM rro_transition WHERE profile_id = ${P}::uuid ORDER BY created_at`;
  check(
    'the stage moved by the physician: intake -> reverse, source clinician, suggestion answered',
    s.current_state === 'reverse' &&
      s.suggested_state === null &&
      tr.length === 2 &&
      tr[1]?.from_state === 'intake' &&
      tr[1]?.to_state === 'reverse' &&
      tr[1]?.source === 'clinician',
    { s, tr },
  );
  const changed = sameSnapshot(before, await snapshot(P));
  check(
    'red flag rows were not touched by approve and confirm',
    !changed.includes('profile_red_flags'),
    changed,
  );
}

// ── 7. Database guards ───────────────────────────────────────────────────────
section('7. The database refuses what the API never does (constraint and trigger probes)');
{
  // Constraint/trigger probes: direct SQL is allowed here to prove the database, not the service, holds the rule.
  const attempt = async (name: string, run: () => Promise<unknown>) => {
    let refused = false;
    try {
      await run();
    } catch {
      refused = true;
    }
    check(name, refused);
  };
  const dup = (await flagRow(f1.id)) as Json;
  await attempt(
    'UPDATE cleared -> open is refused (append-only)',
    () =>
      sql`UPDATE profile_red_flags SET status = 'open', cleared_by_auth_id = NULL, cleared_at = NULL, clear_note = NULL WHERE id = ${f1.id}::uuid`,
  );
  await attempt(
    'UPDATE of the note on a cleared flag is refused',
    () => sql`UPDATE profile_red_flags SET note = 'edited' WHERE id = ${f1.id}::uuid`,
  );
  await attempt(
    'UPDATE of the clear note on a cleared flag is refused',
    () => sql`UPDATE profile_red_flags SET clear_note = 'edited' WHERE id = ${f1.id}::uuid`,
  );
  await attempt(
    'DELETE is refused',
    () => sql`DELETE FROM profile_red_flags WHERE id = ${f1.id}::uuid`,
  );
  check(
    'the cleared row is exactly as it was',
    JSON.stringify(await flagRow(f1.id)) === JSON.stringify(dup),
  );
  const ins = (cols: string) => sql.unsafe(`INSERT INTO profile_red_flags (profile_id, ${cols}`);
  await attempt('INSERT with an unknown flag_key is refused', () =>
    ins(
      `flag_key, source, raised_by_auth_id, note) VALUES ('${PZ}', 'fever', 'clinician', '${p1.credentialId}', 'x')`,
    ),
  );
  await attempt('INSERT of a clinician flag without raised_by is refused', () =>
    ins(`flag_key, source, note) VALUES ('${PZ}', 'gi_bleeding', 'clinician', 'x')`),
  );
  await attempt('INSERT of a classifier flag without a classification is refused', () =>
    ins(`flag_key, source, note) VALUES ('${PZ}', 'gi_bleeding', 'classifier', 'x')`),
  );
  await attempt('INSERT of a clinician "acute" flag is refused', () =>
    ins(
      `flag_key, source, raised_by_auth_id, note) VALUES ('${PZ}', 'acute', 'clinician', '${p1.credentialId}', 'x')`,
    ),
  );
  await attempt('INSERT of "other" without a note is refused', () =>
    ins(
      `flag_key, source, raised_by_auth_id) VALUES ('${PZ}', 'other', 'clinician', '${p1.credentialId}')`,
    ),
  );
  await attempt('INSERT already cleared without clearing data is refused', () =>
    ins(
      `flag_key, source, raised_by_auth_id, note, status) VALUES ('${PZ}', 'gi_bleeding', 'clinician', '${p1.credentialId}', 'x', 'cleared')`,
    ),
  );
  await attempt('INSERT open WITH clearing data is refused', () =>
    ins(
      `flag_key, source, raised_by_auth_id, note, cleared_by_auth_id, cleared_at, clear_note) VALUES ('${PZ}', 'gi_bleeding', 'clinician', '${p1.credentialId}', 'x', '${p1.credentialId}', now(), 'y')`,
    ),
  );
  await attempt('INSERT with an unknown status is refused', () =>
    ins(
      `flag_key, source, raised_by_auth_id, note, status) VALUES ('${PZ}', 'gi_bleeding', 'clinician', '${p1.credentialId}', 'x', 'closed')`,
    ),
  );
  check('no probe left a row on PZ beyond its one real flag', (await flagRows(PZ)).length === 1);
}

// ── 8. The classifier path: the real internal HMAC route ─────────────────────
section(
  '8. Classifier-raised flags through POST /internal/rro-state/suggestion (HMAC, signed like ai-content)',
);
const SUGGEST = '/internal/rro-state/suggestion';
const cls1 = uuid();
const body8 = (over: Json = {}) => ({
  profileId: PC,
  suggestedState: 'reverse',
  suggestedBy: 'rules',
  classificationId: cls1,
  rationale: 'Red flag: gi_bleeding. Metabolic domain scored 4.',
  redFlags: [{ code: 'gi_bleeding', matched: 'black stools for two days' }],
  acuteDomains: ['metabolic', 'liver'],
  ...over,
});
r = await hmac('POST', SUGGEST, body8(), { signature: 'deadbeef' });
check('bad signature -> 401', r.status === 401, r.status);
r = await hmac('POST', SUGGEST, body8(), { omitHeaders: true });
check('missing signature headers -> 401', r.status === 401, r.status);
r = await hmac('POST', SUGGEST, body8(), { timestamp: Date.now() - 3_600_000 });
check('stale timestamp -> 401', r.status === 401, r.status);
r = await hmac('POST', SUGGEST, body8({ redFlags: [{ code: 'fever', matched: 'x' }] }));
check('unknown red-flag code -> 400', r.status === 400, r);
r = await hmac('POST', SUGGEST, body8({ acuteDomains: ['heart'] }));
check('unknown acute domain -> 400', r.status === 400, r);
r = await hmac('POST', SUGGEST, body8({ profileId: uuid() }));
check('unknown profile -> 404', r.status === 404, r.status);
check(
  'nothing was written by the refusals',
  (await flagRows(PC)).length === 0 && (await alertRows(PC)).length === 0,
);
{
  const before = await snapshot(PC);
  r = await hmac('POST', SUGGEST, body8());
  check('legit signed call -> 200', r.status === 200, r);
  check(
    'recorded: Reverse suggested; two flags raised, none duplicated; review required',
    r.body.data?.recorded === true &&
      r.body.data?.suggestedState === 'reverse' &&
      r.body.data?.redFlags?.raised === 2 &&
      r.body.data?.redFlags?.duplicates === 0 &&
      r.body.data?.redFlags?.openCount === 2 &&
      r.body.data?.redFlags?.reviewRequired === true,
    r.body.data,
  );
  const rows = await flagRows(PC);
  const gi = rows.find((x) => x.flag_key === 'gi_bleeding');
  const ac = rows.find((x) => x.flag_key === 'acute');
  check(
    'rows: classifier source, the classification id, no raiser, open; notes are what matched',
    rows.length === 2 &&
      gi?.source === 'classifier' &&
      gi?.classification_id === cls1 &&
      gi?.raised_by_auth_id === null &&
      gi?.status === 'open' &&
      gi?.note === 'black stools for two days' &&
      ac?.source === 'classifier' &&
      ac?.classification_id === cls1 &&
      ac?.note === 'Domain scored 4 (acute): metabolic, liver',
    rows,
  );
  const s = await stateRow(PC);
  check(
    'rro_state: review_required, reason, Reverse suggested by rules with the classification, stage untouched',
    s.review_required === true &&
      s.review_reason === 'Open red flags (2): acute, gi_bleeding' &&
      s.current_state === 'intake' &&
      s.suggested_state === 'reverse' &&
      s.suggested_by === 'rules' &&
      s.suggested_classification_id === cls1 &&
      s.suggested_rationale === 'Red flag: gi_bleeding. Metabolic domain scored 4.',
    s,
  );
  const au = await auditRows(PC, 'red_flag_raised');
  const mPC = (
    await sql`SELECT id FROM care_team_member WHERE profile_id = ${PC}::uuid AND is_lead AND status = 'active'`
  )[0]?.id;
  check(
    'two audit rows: system actor, filed under the lead’s seat, with the classification',
    au.length === 2 &&
      au.every(
        (a) =>
          a.actor_user_id === '00000000-0000-0000-0000-000000000000' &&
          a.membership_id === mPC &&
          a.metadata?.source === 'classifier' &&
          a.metadata?.classification_id === cls1,
      ),
    au,
  );
  const changed = sameSnapshot(before, await snapshot(PC));
  check(
    'only flags, state, audit and the lead alert changed',
    changed.sort().join(',') === 'care_team_audit,notification_log,profile_red_flags,rro_state',
    changed,
  );
}

section(
  '8b. Acute: the lead is notified (notification row + a real email), once for the two flags',
);
{
  const rows = await waitFor(
    () => alertRows(PC),
    (x) => x.length >= 1 && x[0]?.status !== 'queued',
    6000,
  );
  check('exactly one alert row for the classification’s two flags', rows.length === 1, rows.length);
  const a = rows[0];
  check(
    'it is acute, email, sent, to the lead, naming both flags, carrying both flag ids',
    a?.channel === 'email' &&
      a?.status === 'sent' &&
      a?.metadata?.acute === true &&
      a?.metadata?.recipient_user_id === p1.userId &&
      a?.subject.startsWith('ACUTE: Clinical review required for ') &&
      (a?.metadata?.flag_ids as string[]).length === 2 &&
      JSON.stringify([...(a?.metadata?.flag_keys ?? [])].sort()) ===
        JSON.stringify(['acute', 'gi_bleeding']) &&
      !a?.body.includes('black stools'),
    a,
  );
  const mails = await mailTo(p1.account.email, 'ACUTE: Clinical review required');
  check('Mailpit holds the ACUTE message for the lead', mails.length === 1, mails.length);
  r = await http('GET', `/profiles/${PC}/notifications`, ownerA.token);
  check(
    'the account holder does not see it in their notification list',
    r.status === 200 && r.body.data.length === 0,
    r.body,
  );
}

section(
  '8c. Idempotency: redelivery adds nothing; a newer classification does not stack an open flag',
);
{
  // rro_state is excluded: re-recording the (same) suggestion refreshes its timestamps, as a suggestion always did.
  const before = await snapshot(PC, ['rro_state']);
  r = await hmac('POST', SUGGEST, body8());
  check('the same request again -> 200', r.status === 200, r);
  check(
    'raised 0, duplicates 2, still 2 open',
    r.body.data?.redFlags?.raised === 0 &&
      r.body.data?.redFlags?.duplicates === 2 &&
      r.body.data?.redFlags?.openCount === 2,
    r.body.data,
  );
  await Bun.sleep(500);
  const changed = sameSnapshot(before, await snapshot(PC, ['rro_state']));
  check('no row changed (no new flag, no audit, no second email)', changed.length === 0, changed);
  const cls2 = uuid();
  r = await hmac(
    'POST',
    SUGGEST,
    body8({
      classificationId: cls2,
      suggestedState: 'restore',
      redFlags: [{ code: 'gi_bleeding', matched: 'still bleeding' }],
      acuteDomains: [],
    }),
  );
  check(
    'a NEWER classification with the same flag still open -> 200, raised 0, duplicates 1',
    r.status === 200 &&
      r.body.data?.redFlags?.raised === 0 &&
      r.body.data?.redFlags?.duplicates === 1,
    r.body.data,
  );
  check(
    'and its suggestion is forced to Reverse while the flags are open (it said restore)',
    r.body.data?.suggestedState === 'reverse' &&
      (await stateRow(PC)).suggested_classification_id === cls2 &&
      (await stateRow(PC)).suggested_state === 'reverse',
    r.body.data,
  );
  check('still exactly two flag rows', (await flagRows(PC)).length === 2);
  // Once the lead clears the flag, a repeat of the SAME classification must not re-raise it.
  const gi = (await flagRows(PC)).find((x) => x.flag_key === 'gi_bleeding') as Json;
  r = await http('POST', `/profiles/${PC}/red-flags/${gi.id}/clear`, p1.token, {
    note: 'Endoscopy normal.',
  });
  check('(lead clears the gi_bleeding flag)', r.status === 200, r);
  r = await hmac('POST', SUGGEST, body8());
  check(
    'redelivering the ORIGINAL classification after the clear raises nothing',
    r.status === 200 &&
      r.body.data?.redFlags?.raised === 0 &&
      r.body.data?.redFlags?.duplicates === 2,
    r.body.data,
  );
  check('gi_bleeding stays cleared', (await flagRow(gi.id)).status === 'cleared');
  const cls3 = uuid();
  r = await hmac('POST', SUGGEST, body8({ classificationId: cls3, acuteDomains: [] }));
  check(
    'a NEW classification that finds it again after the clear raises a fresh flag',
    r.status === 200 && r.body.data?.redFlags?.raised === 1,
    r.body.data,
  );
  check(
    'three rows for PC now: cleared gi_bleeding, open acute, open gi_bleeding',
    (await flagRows(PC)).length === 3,
  );
}

section(
  '8d. A suggestion without flags is unchanged; a flagged profile in optimise is offered Reverse directly (D19)',
);
{
  r = await hmac('POST', SUGGEST, {
    profileId: PZ,
    suggestedState: 'reverse',
    suggestedBy: 'rules',
    classificationId: uuid(),
    rationale: 'plain',
  });
  check(
    'no flags in the body -> 200, no redFlags block in the answer',
    r.status === 200 && r.body.data?.recorded === true && !('redFlags' in r.body.data),
    r.body.data,
  );
  check(
    'PZ’s lead-raised flag keeps PZ in review: the suggestion is Reverse regardless',
    (await stateRow(PZ)).review_required === true,
  );
  // Walk PO up to optimise through the real physician confirm (no flags, so each step is allowed).
  for (const st of ['reverse', 'restore', 'optimise']) {
    r = await http('POST', `/profiles/${PO}/rro-state/confirm`, p1.token, {
      state: st,
      reason: `Moving to ${st}.`,
    });
    check(`(setup) lead confirms ${st}`, r.status === 200, r);
  }
  const clsO = uuid();
  r = await hmac('POST', SUGGEST, {
    profileId: PO,
    suggestedState: 'reverse',
    suggestedBy: 'rules',
    classificationId: clsO,
    rationale: 'x',
    redFlags: [{ code: 'major_deterioration', matched: 'collapsed at home' }],
  });
  check(
    'flag from optimise -> 200, the Reverse suggestion IS placed (D19: an open flag makes Reverse reachable from optimise)',
    r.status === 200 &&
      r.body.data?.recorded === true &&
      r.body.data?.suggestedState === 'reverse' &&
      r.body.data?.redFlags?.raised === 1,
    r.body.data,
  );
  const s = await stateRow(PO);
  check(
    'PO: flagged, review_required, still optimise, Reverse pending (the stage moves only on the lead’s confirm)',
    s.review_required === true &&
      s.current_state === 'optimise' &&
      s.suggested_state === 'reverse' &&
      s.suggested_classification_id === clsO,
    s,
  );
  r = await http('POST', `/profiles/${PO}/rro-state/confirm`, p1.token, {
    state: 'restore',
    reason: 'Step back.',
  });
  check(
    'and the lead’s step-back confirm is refused 409 until the flag is cleared',
    r.status === 409 && r.body.error?.code === 'CLINICAL_REVIEW_REQUIRED',
    r,
  );
}

section(
  '8e. A profile with no care team: the flag stands, the alert row says there is nobody to tell',
);
{
  r = await hmac('POST', SUGGEST, {
    profileId: PN,
    suggestedState: 'reverse',
    suggestedBy: 'ai_classifier',
    classificationId: uuid(),
    rationale: 'x',
    acuteDomains: ['brain_mental'],
  });
  check(
    '200, one acute flag raised',
    r.status === 200 && r.body.data?.redFlags?.raised === 1,
    r.body.data,
  );
  const rows = await waitFor(
    () => alertRows(PN),
    (x) => x.length >= 1,
    4000,
  );
  check(
    'notification_log: failed, "No active lead", acute, no recipient',
    rows.length === 1 &&
      rows[0]?.status === 'failed' &&
      rows[0]?.error === 'No active lead on the care team' &&
      rows[0]?.metadata?.recipient_user_id === null &&
      rows[0]?.metadata?.acute === true,
    rows,
  );
  const au = await auditRows(PN, 'red_flag_raised');
  check(
    'audit row still written (system actor, no seat to file it under)',
    au.length === 1 && au[0]?.membership_id === '00000000-0000-0000-0000-000000000000',
    au,
  );
}

// ── 9. Inactive profile ──────────────────────────────────────────────────────
section('9. A deactivated profile is gone to every route');
{
  r = await http('POST', `/profiles/${PI}/red-flags`, p1.token, {
    flag: 'other',
    note: 'before it goes',
  });
  check('(setup) lead raises a flag on PI while active', r.status === 201, r);
  const fi: Json = r.body.data;
  r = await deactivateProfile(ownerA.token, PI);
  check('(setup) account holder deactivates PI', r.status === 200 || r.status === 204, r.status);
  const before = JSON.stringify(await flagRows(PI));
  r = await http('POST', `/profiles/${PI}/red-flags`, p1.token, { flag: 'other', note: 'after' });
  check('raise -> 404', r.status === 404, r.status);
  r = await http('GET', `/profiles/${PI}/red-flags`, p1.token);
  check('list -> 404', r.status === 404, r.status);
  r = await http('GET', `/profiles/${PI}/red-flags`, admin.token);
  check('list as admin -> 404 as well', r.status === 404, r.status);
  r = await http('POST', `/profiles/${PI}/red-flags/${fi.id}/clear`, p1.token, { note: 'x' });
  check('clear -> 404', r.status === 404, r.status);
  r = await hmac('POST', SUGGEST, {
    profileId: PI,
    suggestedState: 'reverse',
    suggestedBy: 'rules',
    classificationId: uuid(),
    rationale: 'x',
    redFlags: [{ code: 'gi_bleeding', matched: 'x' }],
  });
  check('classifier delivery for it -> 404', r.status === 404, r.status);
  check('nothing was written to PI', JSON.stringify(await flagRows(PI)) === before);
  check('no alert was sent for PI', (await alertRows(PI)).length === 0);
}

// ── 10. 429 ──────────────────────────────────────────────────────────────────
section('10. 429: the red-flag routes are rate limited per account');
{
  await clearRateLimit('red-flags', p8.credentialId);
  await clearRateLimit('red-flags', p2.credentialId);
  let limitedAt = -1;
  for (let i = 1; i <= 200 && limitedAt < 0; i++) {
    const res = await http('GET', BASE, p8.token);
    if (res.status === 429) limitedAt = i;
  }
  check('an account hammering the list is eventually refused with 429', limitedAt > 10, {
    limitedAt,
  });
  const same = await http('POST', BASE, p8.token, { flag: 'other', note: 'x' });
  check('and a write from it is refused too', same.status === 429, same.status);
  const neighbour = await http('GET', BASE, p2.token);
  check(
    'another account in the same window is unaffected (200)',
    neighbour.status === 200,
    neighbour.status,
  );
  await clearRateLimit('red-flags', p8.credentialId);
  await clearRateLimit('red-flags', p2.credentialId);
}

// ── 11. PHI audit ────────────────────────────────────────────────────────────
section('11. Every request is in the PHI access log, refusals included');
{
  const read = () =>
    sql`SELECT status_code, success, actor_id, method, path, resource_type, resource_id FROM phi_access_log
         WHERE profile_id = ${P}::uuid AND resource_type = 'red_flag'`;
  const rows = await waitFor(read, (x) => x.length > 50, 8000);
  const statuses = new Set(rows.map((x) => x.status_code));
  check('rows exist for this profile', rows.length > 50, rows.length);
  for (const code of [200, 201, 400, 401, 403, 404, 409, 429]) {
    check(`${code} is recorded`, statuses.has(code));
  }
  check(
    'success follows the status code on every row',
    rows.every((x) => x.success === x.status_code < 400),
  );
  check(
    'reads are attributed to the lead',
    rows.some((x) => x.method === 'GET' && x.actor_id === p1.credentialId && x.status_code === 200),
  );
  check(
    'a stranger’s refused read is attributed to them',
    rows.some((x) => x.method === 'GET' && x.actor_id === p4.credentialId && x.status_code === 404),
  );
  check(
    'the account holder’s refused read is attributed to them',
    rows.some(
      (x) => x.method === 'GET' && x.actor_id === ownerA.credentialId && x.status_code === 403,
    ),
  );
  check(
    'clear calls carry the flag id as the resource',
    rows.some((x) => x.path.endsWith('/clear') && x.resource_id === f1.id && x.status_code === 200),
  );
  const count = rows.length;
  await http('GET', BASE, p1.token);
  const after = await waitFor(read, (x) => x.length > count, 4000);
  check('one more read adds exactly one row', after.length === count + 1, {
    count,
    after: after.length,
  });
}

// ── 12. End to end through ai-content ────────────────────────────────────────
section('12. A real classification in ai-content raises the flag in user-provider');
let aiUp = false;
try {
  aiUp = (await fetch(`${AI}/health`)).ok;
} catch {}
if (!aiUp) {
  skip('ai-content end to end', `ai-content is not reachable at ${AI} (set AI_CONTENT_URL)`);
} else {
  const PE = (await createProfile(ownerA.token, 'Eknath')).id;
  await addTeamMember(PE, p1, 'lead', admin.token, ownerA.token);
  r = await http(
    'POST',
    '/intake',
    ownerA.token,
    { symptoms: ['black tarry stool', 'denies suicidal thoughts'], conditions: [] },
    AI,
    { 'X-Active-Profile-Id': PE },
  );
  check('intake with a red-flag symptom through the real route (201)', r.status === 201, r);
  r = await http('POST', `/profiles/${PE}/rro/domain-classification`, ownerA.token, undefined, AI);
  check('the real domain classification runs (200/201)', r.status === 200 || r.status === 201, r);
  const cls = r.body.data;
  check(
    'ai-content delivered the suggestion to user-provider',
    cls?.suggestionDelivered === true && cls?.suggested_state === 'reverse',
    cls?.suggestionDelivered,
  );
  const aiDb = db('AI_CONTENT_DATABASE_URL');
  const [stored] =
    await aiDb`SELECT id, domain_scores FROM rro_classifications WHERE id = ${cls?.id}::uuid`;
  check(
    'the stored classification carries the gi_bleeding red flag (ai-content database)',
    JSON.stringify(stored?.domain_scores?.redFlags?.map((f: Json) => f.code)) ===
      JSON.stringify(['gi_bleeding']),
    stored?.domain_scores?.redFlags,
  );
  const rows = await flagRows(PE);
  check(
    'user-provider holds exactly that one classifier flag, tied to that classification',
    rows.length === 1 &&
      rows[0]?.flag_key === 'gi_bleeding' &&
      rows[0]?.source === 'classifier' &&
      rows[0]?.classification_id === cls?.id &&
      rows[0]?.status === 'open' &&
      rows[0]?.raised_by_auth_id === null,
    rows,
  );
  const s = await stateRow(PE);
  check(
    'the profile is in clinical review with Reverse pending, stage untouched',
    s.review_required === true && s.suggested_state === 'reverse' && s.current_state === 'intake',
    s,
  );
  r = await http('POST', `/profiles/${PE}/rro-state/confirm`, p1.token, {
    state: 'reverse',
    classificationId: cls?.id,
    reason: 'x',
  });
  check('the lead’s confirm is refused 409 until the flag is cleared', r.status === 409, r);
  const mails = await mailTo(p1.account.email, 'Clinical review required for Eknath');
  check('and the lead was emailed about it', mails.length === 1, mails.length);
  r = await http('POST', `/profiles/${PE}/red-flags/${rows[0]?.id}/clear`, p1.token, {
    note: 'Seen; endoscopy arranged.',
  });
  check('lead clears it (200)', r.status === 200, r);
  r = await http('POST', `/profiles/${PE}/rro-state/confirm`, p1.token, {
    state: 'reverse',
    classificationId: cls?.id,
    reason: 'Confirmed after review.',
  });
  check(
    'and then confirms the stage with the classification (200)',
    r.status === 200 && r.body.data?.rroState?.current_state === 'reverse',
    r,
  );
}

check('the account row of the owner resolved', Boolean(ownerARow));
await finish();
