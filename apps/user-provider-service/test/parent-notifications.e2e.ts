/**
 * Account-holder ("parent") notifications (V-W13-8), under the testing improvement principle
 * (prep/testing/README.md): zero mock, zero stub, zero seeding.
 *
 * Reviewer decision D21 / G92 / G93; CARRY-FORWARD A4; framework section 12 step 8 "Delivery &
 * monitoring"; diagram "8 Delivery & monitoring". For a DEPENDENT profile, the ACCOUNT HOLDER gets
 * one email when (a) the care plan is approved, (b) a red flag is raised (a clinician's, or the
 * classifier's incl. acute), but only when the `notifications` caregiver consent is granted, never
 * while verified consent blocks the profile, once per event, and never with clinical detail.
 *
 * Every actor is created through the real routes: accounts register and log in through auth-service;
 * providers register, are verified by an admin and get the provider role from the seeded super admin;
 * profiles come from POST /profiles; consent through POST /profiles/{id}/consent; the care team is
 * proposed and confirmed through its routes; plans are drafted and approved through the care-plan
 * routes; flags through the red-flag route; the classifier path is the real internal HMAC route,
 * signed the way ai-content signs it. The emails are read out of Mailpit (SMTP is real). No token is
 * signed here and no row is inserted except the one commented constraint probe in section 8.
 *
 * Run:
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3301 TEST_BASE_URL=http://localhost:3302 \
 *     bun run apps/user-provider-service/test/parent-notifications.e2e.ts
 * Needs auth-service, user-provider-service, Postgres, Redis, Mailpit.
 */
import { withUrgentLine } from '../../../testing/real-api.js';
import {
  http,
  AUTH,
  type Json,
  MAILPIT,
  UP,
  addTeamMember,
  check,
  createProfile,
  finish,
  hmac,
  loginSuperAdmin,
  mailSearch,
  makeAdmin,
  makeProvider,
  register,
  requireServices,
  section,
  selfProfileId,
  skip,
  core as sql,
  waitFor,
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
const X = Date.now()
  .toString(36)
  .replace(/[0-9]/g, (d) => 'abcdefghij'[Number(d)]);
const LAST = 'Kulkarni';
const mailTo = (email: string) => mailSearch(`to:${email}`);
const message = async (id: string): Promise<Json> =>
  (await (await fetch(`${MAILPIT}/api/v1/message/${id}`)).json()) as Json;

/** Mails to an address, after giving the (real) SMTP delivery a moment. */
async function settle(email: string, atLeast: number): Promise<Json[]> {
  await waitFor(
    () => mailTo(email),
    (m) => m.length >= atLeast,
    8000,
  );
  await Bun.sleep(500); // a second message, if one wrongly went out, would arrive in this time
  return mailTo(email);
}

// ── setup: all through real routes ───────────────────────────────────────────

section('setup through real routes');
const sup = await loginSuperAdmin();
const admin = await makeAdmin('admin', 'pnot');
const parent = await register('parent', 'pnot'); // account holder A: self + dependents
const other = await register('other', 'pnot'); // a second account holder
const lead = await makeProvider('lead', 'pnot', { superToken: sup });
const doc = await makeProvider('doc', 'pnot', { superToken: sup });

const mkDependent = async (token: string, first: string) =>
  (
    await createProfile(token, {
      relation: 'mother',
      firstName: `${first}${X}`,
      lastName: LAST,
    })
  ).id;

const D1 = await mkDependent(parent.token, 'Asha'); // consent granted: the full path
const D3 = await mkDependent(parent.token, 'Bina'); // consent granted: the classifier path
const D4 = await mkDependent(parent.token, 'Chitra'); // NO notifications consent
const D6 = await mkDependent(parent.token, 'Devi'); // consent granted, but verified consent pending
const D7 = await mkDependent(parent.token, 'Esha'); // consent granted, then revoked
const S = await selfProfileId(parent.token); // the account holder's own profile
const DB = await mkDependent(other.token, 'Farida'); // the second account's dependent
const NAME = (first: string) => `${first}${X}`;

for (const p of [D1, D3, D4, D6, D7, S])
  await addTeamMember(p, lead, 'lead', admin.token, parent.token);
await addTeamMember(DB, lead, 'lead', admin.token, other.token);
await addTeamMember(D1, doc, 'doctor', lead.token, parent.token);

const grant = (token: string, profileId: string, status: 'granted' | 'revoked' = 'granted') =>
  http('POST', `/profiles/${profileId}/consent`, token, { consentType: 'notifications', status });

const PLAN = {
  title: 'Knee rehabilitation, phase 1',
  summary: 'Low-impact strengthening for the left knee.',
  notes_for_patient: 'Stop if the knee swells.',
  items: [
    {
      item_key: 'quad_strength_set',
      label: 'Quadriceps strengthening',
      category: 'movement',
      frequency: 'daily',
      target_count: 1,
      instructions: 'Ten slow repetitions, left leg.',
    },
  ],
};
/** Text that must never reach the account holder's mailbox. */
const SECRETS = [
  'Knee rehabilitation',
  'Quadriceps',
  'strengthening',
  'Ten slow repetitions',
  'quad_strength_set',
  'swells',
];

const approve = async (profileId: string, token = lead.token) => {
  const c = await http('POST', `/profiles/${profileId}/care-plans`, token, withUrgentLine(PLAN));
  if (c.status !== 201) throw new Error(`draft: ${c.status} ${JSON.stringify(c.body)}`);
  const planId = c.body.data.id as string;
  const a = await http('POST', `/profiles/${profileId}/care-plans/${planId}/approve`, token);
  return { planId, res: a };
};
const parentRows = (profileId: string) =>
  sql`SELECT * FROM notification_log
       WHERE profile_id = ${profileId}::uuid AND metadata->>'kind' = 'parent_notification'
       ORDER BY created_at, id`;
const flagRows = (profileId: string) =>
  sql`SELECT * FROM profile_red_flags WHERE profile_id = ${profileId}::uuid ORDER BY raised_at, id`;
const subjectsOf = (msgs: Json[]) => msgs.map((m) => m.Subject as string);
const only = (msgs: Json[], first: string) =>
  msgs.filter((m) => (m.Subject as string).includes(NAME(first)));

/** The mail, the row and the API agree, and the mail holds nothing but the name and the event. */
async function checkMessage(
  label: string,
  mail: Json,
  row: Json,
  profileId: string,
  first: string,
  event: 'care_plan_approved' | 'red_flag_raised',
  forbidden: string[],
  toAddress = parent.email,
) {
  const full = await message(mail.ID);
  const text = (full.Text as string).replace(/\r\n/g, '\n');
  const wanted =
    event === 'care_plan_approved' ? 'A care plan was approved for' : 'A red flag was raised for';
  check(
    `${label}: addressed to the account holder alone`,
    full.To?.length === 1 && full.To[0].Address === toAddress,
    full.To,
  );
  check(
    `${label}: subject names the first name and the event`,
    full.Subject.includes(NAME(first)) && full.Subject.includes(wanted),
    full.Subject,
  );
  check(
    `${label}: body names the first name and the event`,
    text.includes(NAME(first)) && text.includes(wanted),
    text,
  );
  check(`${label}: no last name`, !text.includes(LAST) && !full.Subject.includes(LAST));
  check(
    `${label}: nothing clinical: no plan text, flag key, note, domain, stage`,
    forbidden
      .concat(SECRETS)
      .every(
        (s) =>
          !text.toLowerCase().includes(s.toLowerCase()) &&
          !full.Subject.toLowerCase().includes(s.toLowerCase()),
      ),
    text,
  );
  check(
    `${label}: one generic link line to the app, no ids`,
    /Open Longeny/.test(text) &&
      !text.includes(profileId) &&
      !/[0-9a-f]{8}-[0-9a-f]{4}-/.test(text),
    text,
  );
  // notification_log, field by field
  check(
    `${label}: log row: profile, channel email, status sent, no target`,
    row.profile_id === profileId &&
      row.channel === 'email' &&
      row.status === 'sent' &&
      row.target_id === null,
    row,
  );
  check(
    `${label}: log row: subject and body are exactly what was mailed`,
    row.subject === full.Subject && row.body.replace(/\r\n/g, '\n').trim() === text.trim(),
    { row: row.subject, mail: full.Subject },
  );
  check(
    `${label}: log row: sent_at set, no error`,
    row.sent_at instanceof Date && row.error === null,
    row,
  );
  check(
    `${label}: log row: audience owner, event type, key, recipient`,
    row.metadata?.kind === 'parent_notification' &&
      row.metadata?.audience === 'owner' &&
      row.metadata?.event_type === event &&
      row.metadata?.idempotency_key === `${event}:${row.metadata?.event_ref}`,
    row.metadata,
  );
}

let r: Awaited<ReturnType<typeof http>>;

// ── 1. A dependent with the notifications consent: plan approval ─────────────

section('1. D1 (consent granted through the real route): plan approval -> exactly one email');
r = await grant(parent.token, D1);
check(
  'POST /profiles/{id}/consent notifications -> 201',
  r.status === 201 && r.body.data?.status === 'granted',
  r.body,
);
const c1 = (
  await sql`SELECT * FROM caregiver_consent WHERE profile_id = ${D1}::uuid AND consent_type = 'notifications'`
)[0];
check(
  'caregiver_consent row: type notifications, granted, by the account holder',
  c1?.status === 'granted' && c1?.account_user_id === c1?.granted_by,
  c1,
);

const before1 = (await mailTo(parent.email)).length;
const ap1 = await approve(D1);
check('lead approves the plan (200)', ap1.res.status === 200, ap1.res.body);
let mails = await settle(parent.email, before1 + 1);
const m1 = only(mails, 'Asha');
check(
  'exactly one email to the account holder for D1, a plan approval',
  m1.length === 1 && m1[0].Subject.includes('care plan was approved'),
  subjectsOf(mails),
);
const ver = (
  await sql`SELECT id FROM care_plan_versions WHERE care_plan_id = ${ap1.planId}::uuid AND status = 'approved'`
)[0];
let rows = await parentRows(D1);
check('one notification_log row for D1', rows.length === 1, rows.length);
await checkMessage('plan approved', m1[0], rows[0], D1, 'Asha', 'care_plan_approved', [
  'approved by',
  'lead',
]);
check(
  'the idempotency key is the approved care plan version id',
  rows[0]?.metadata?.event_ref === ver?.id,
  { ref: rows[0]?.metadata?.event_ref, ver },
);
check(
  'the lead was not mailed this (their alert is a different event)',
  (await mailTo(lead.account.email)).every(
    (m: Json) => !m.Subject.includes('care plan was approved'),
  ),
);

section('1b. a duplicate approval attempt is refused and sends nothing new');
r = await http('POST', `/profiles/${D1}/care-plans/${ap1.planId}/approve`, lead.token);
check('approving again -> 409 (no draft version to approve)', r.status === 409, r.body);
await Bun.sleep(700);
check(
  'still one email and one row',
  (await only(await mailTo(parent.email), 'Asha')).length === 1 &&
    (await parentRows(D1)).length === 1,
);

// ── 2. A red flag raised by a clinician ──────────────────────────────────────

section('2. D1: a clinician raises a red flag -> exactly one email, no flag key, no note');
const NOTE = 'Blood pressure 210 over 130 at the clinic visit.';
r = await http('POST', `/profiles/${D1}/red-flags`, doc.token, {
  flag: 'severe_hypertension',
  note: NOTE,
});
check('a team doctor raises severe_hypertension (201)', r.status === 201, r.body);
const flag1: string = r.body.data?.id;
mails = await settle(parent.email, before1 + 2);
const m2 = only(mails, 'Asha').filter((m) => m.Subject.includes('red flag'));
check(
  'exactly one red-flag email to the account holder for D1',
  m2.length === 1,
  subjectsOf(only(mails, 'Asha')),
);
rows = await parentRows(D1);
check('two parent rows for D1 now (plan, flag)', rows.length === 2, rows.length);
const fr = rows.find((x) => x.metadata?.event_type === 'red_flag_raised') as Json;
await checkMessage('red flag', m2[0], fr, D1, 'Asha', 'red_flag_raised', [
  'severe',
  'hypertension',
  'pressure',
  '210',
  'clinic',
  'acute',
]);
check(
  'the key is the flag id; flag ids and acute=false are recorded for the audit, not mailed',
  fr?.metadata?.event_ref === flag1 &&
    fr?.metadata?.acute === false &&
    JSON.stringify(fr?.metadata?.flag_ids) === JSON.stringify([flag1]),
  fr?.metadata,
);
check(
  'the lead was told too (their alert is separate and names the flag)',
  (
    await waitFor(
      () => mailTo(lead.account.email),
      (m) => m.some((x: Json) => x.Subject.includes('Clinical review required')),
      6000,
    )
  ).some((x: Json) => x.Subject.includes(NAME('Asha'))),
);
r = await http('GET', `/profiles/${D1}/notifications`, parent.token);
const listed = (r.body?.data ?? []).filter((n: Json) => n.metadata?.kind === 'parent_notification');
check(
  'the owner sees both messages in GET /profiles/{id}/notifications, newest first',
  r.status === 200 && listed.length === 2 && listed[0].id === fr.id,
  listed.map((n: Json) => n.subject),
);
check(
  'and not the lead alert (audience care_team stays hidden)',
  (r.body?.data ?? []).every((n: Json) => n.metadata?.audience !== 'care_team'),
);

// ── 3. The classifier path, incl. acute ──────────────────────────────────────

section(
  '3. D3: the classifier raises flags incl. acute through the HMAC route -> exactly one email',
);
r = await grant(parent.token, D3);
check('notifications consent granted on D3', r.status === 201, r.body);
const cls = uuid();
const suggestion = (profileId: string, classificationId = cls) => ({
  profileId,
  suggestedState: 'reverse',
  suggestedBy: 'rules',
  classificationId,
  rationale: 'Red flag: gi_bleeding. Metabolic domain scored 4.',
  redFlags: [{ code: 'gi_bleeding', matched: 'black stools for two days' }],
  acuteDomains: ['metabolic', 'liver'],
});
const SUGGEST = '/internal/rro-state/suggestion';
const b3 = (await mailTo(parent.email)).length;
r = await hmac('POST', SUGGEST, suggestion(D3), { service: 'ai-content-service' });
check(
  'signed classifier call -> 200, two flags raised',
  r.status === 200 && r.body.data?.redFlags?.raised === 2,
  r.body,
);
mails = await settle(parent.email, b3 + 1);
const m3 = only(mails, 'Bina');
check(
  'exactly one email for the call (not one per flag)',
  m3.length === 1 && m3[0].Subject.includes('red flag'),
  subjectsOf(m3),
);
rows = await parentRows(D3);
const flags3 = await flagRows(D3);
check('two flags stored, one parent row', flags3.length === 2 && rows.length === 1, {
  flags: flags3.length,
  rows: rows.length,
});
await checkMessage('classifier + acute', m3[0], rows[0], D3, 'Bina', 'red_flag_raised', [
  'gi_bleeding',
  'bleeding',
  'black stools',
  'acute',
  'metabolic',
  'liver',
  'domain',
]);
check(
  'row records acute=true, both flag ids, and the key is the lowest flag id',
  rows[0]?.metadata?.acute === true &&
    JSON.stringify([...rows[0].metadata.flag_ids].sort()) ===
      JSON.stringify(flags3.map((f) => f.id).sort()) &&
    rows[0]?.metadata?.event_ref === flags3.map((f) => f.id).sort()[0],
  rows[0]?.metadata,
);

section(
  '3b. idempotency: the same classifier call again, and three of them at once, send nothing new',
);
r = await hmac('POST', SUGGEST, suggestion(D3), { service: 'ai-content-service' });
check(
  'replay -> 200, no flag raised, none duplicated beyond the two',
  r.status === 200 && (r.body.data?.redFlags?.raised ?? 0) === 0,
  r.body.data?.redFlags,
);
await Promise.all(
  [1, 2, 3].map(() => hmac('POST', SUGGEST, suggestion(D3), { service: 'ai-content-service' })),
);
await Bun.sleep(900);
check(
  'still one email and one row',
  only(await mailTo(parent.email), 'Bina').length === 1 && (await parentRows(D3)).length === 1,
);
// A NEW classification is a new event and a new email (the rule is once per event, not once ever).
const cls2 = uuid();
r = await hmac(
  'POST',
  SUGGEST,
  {
    ...suggestion(D3, cls2),
    redFlags: [{ code: 'major_deterioration', matched: 'collapsed twice' }],
    acuteDomains: [],
  },
  { service: 'ai-content-service' },
);
check(
  'a new classification with a new flag -> 200, one raised',
  r.status === 200 && r.body.data?.redFlags?.raised === 1,
  r.body.data?.redFlags,
);
await settle(parent.email, b3 + 2);
check(
  'and it gets its own email (two for D3 now)',
  only(await mailTo(parent.email), 'Bina').length === 2 && (await parentRows(D3)).length === 2,
);

// ── 4. No consent: nothing, no row ───────────────────────────────────────────

section(
  '4. D4 (no notifications consent): approval, a clinician flag and a classifier flag send NOTHING',
);
const noConsent =
  await sql`SELECT id FROM caregiver_consent WHERE profile_id = ${D4}::uuid AND consent_type = 'notifications'`;
check('D4 has no notifications consent row', noConsent.length === 0);
const ap4 = await approve(D4);
check('lead approves D4 plan (200)', ap4.res.status === 200, ap4.res.body);
r = await http('POST', `/profiles/${D4}/red-flags`, lead.token, {
  flag: 'gi_bleeding',
  note: 'Black stools for two days.',
});
check('lead raises a flag on D4 (201)', r.status === 201, r.body);
r = await hmac('POST', SUGGEST, suggestion(D4), { service: 'ai-content-service' });
check('classifier call on D4 (200)', r.status === 200, r.body);
await Bun.sleep(1500);
check(
  'no email to the account holder mentions D4',
  only(await mailTo(parent.email), 'Chitra').length === 0,
  subjectsOf(await mailTo(parent.email)),
);
check(
  'no parent notification_log row for D4 (no "sent", no skipped row)',
  (await parentRows(D4)).length === 0,
);
check(
  'D4 notification list holds no parent message',
  ((await http('GET', `/profiles/${D4}/notifications`, parent.token)).body?.data ?? []).every(
    (n: Json) => n.metadata?.kind !== 'parent_notification',
  ),
);

section('4b. consent revoked later: nothing more; granted again: sending resumes');
const bRev = only(await mailTo(parent.email), 'Asha').length;
r = await grant(parent.token, D1, 'revoked');
check(
  'consent revoked through the real route',
  r.status === 201 && r.body.data?.status === 'revoked',
  r.body,
);
r = await http('POST', `/profiles/${D1}/red-flags`, doc.token, {
  flag: 'other',
  note: 'Second finding, raised after consent was withdrawn.',
});
check('a second flag on D1 is raised (201)', r.status === 201, r.body);
await Bun.sleep(1500);
check(
  'no new email after the revocation',
  only(await mailTo(parent.email), 'Asha').length === bRev,
  bRev,
);
check('and no new row (still two)', (await parentRows(D1)).length === 2);
r = await grant(parent.token, D1, 'granted');
check('consent granted again (201)', r.status === 201 && r.body.data?.status === 'granted', r.body);
r = await http('POST', `/profiles/${D1}/red-flags`, doc.token, {
  flag: 'unexplained_weight_loss',
  note: 'Third finding, after consent was granted again.',
});
check('a third flag is raised (201)', r.status === 201, r.body);
await waitFor(
  () => mailTo(parent.email),
  (m) => only(m, 'Asha').length === bRev + 1,
  8000,
);
check(
  'sending resumed: one new email, one new row',
  only(await mailTo(parent.email), 'Asha').length === bRev + 1 &&
    (await parentRows(D1)).length === 3,
);

section('4c. D7: consent granted then revoked BEFORE any event: approval sends nothing');
await grant(parent.token, D7);
r = await grant(parent.token, D7, 'revoked');
check('D7 consent is revoked', r.body.data?.status === 'revoked', r.body);
const ap7 = await approve(D7);
check('lead approves D7 plan (200)', ap7.res.status === 200, ap7.res.body);
await Bun.sleep(1200);
check(
  'no email for D7, no row',
  only(await mailTo(parent.email), 'Esha').length === 0 && (await parentRows(D7)).length === 0,
);

// ── 5. Verified consent blocks ───────────────────────────────────────────────

section(
  '5. D6 (notifications consent granted, verified consent PENDING): clinical-event email is held back',
);
r = await grant(parent.token, D6);
check('notifications consent granted on D6', r.status === 201, r.body);
const guardian = `guardian-${X}@example.test`;
r = await http('POST', `/profiles/${D6}/consent-verification`, parent.token, { email: guardian });
check(
  'a verified-consent request is made (201, pending)',
  r.status === 201 && r.body.data?.status === 'pending',
  r.body,
);
r = await hmac('POST', SUGGEST, suggestion(D6), { service: 'ai-content-service' });
check(
  'the classifier call is not gated, so it raises its flags (200)',
  r.status === 200 && r.body.data?.redFlags?.raised === 2,
  r.body,
);
await Bun.sleep(1500);
check(
  'but no email goes to the account holder while consent is pending',
  only(await mailTo(parent.email), 'Devi').length === 0,
);
check('no row for D6', (await parentRows(D6)).length === 0);
check(
  '(the consent email itself went to the guardian address, a different message)',
  (await mailTo(guardian)).length === 1,
);

// ── 6. The account holder's own profile ──────────────────────────────────────

section('6. the self profile: the account holder is the actor, nothing is sent');
r = await grant(parent.token, S);
check('notifications consent recorded on the self profile (201)', r.status === 201, r.body);
const selfFirst = (await sql`SELECT first_name FROM profiles WHERE id = ${S}::uuid`)[0]
  ?.first_name as string;
const ap6 = await approve(S);
check('lead approves the self profile plan (200)', ap6.res.status === 200, ap6.res.body);
r = await http('POST', `/profiles/${S}/red-flags`, lead.token, {
  flag: 'gi_bleeding',
  note: 'Black stools for two days.',
});
check('lead raises a flag on the self profile (201)', r.status === 201, r.body);
r = await hmac('POST', SUGGEST, suggestion(S), { service: 'ai-content-service' });
check('classifier call on the self profile (200)', r.status === 200, r.body);
await Bun.sleep(1500);
check(
  'no email about the self profile reaches the account holder; no parent row',
  (await mailTo(parent.email)).every((m: Json) => !m.Subject.includes(`for ${selfFirst}`)) &&
    (await parentRows(S)).length === 0,
  subjectsOf(await mailTo(parent.email)),
);

// ── 7. A second account ──────────────────────────────────────────────────────

section('7. a second account holder is unaffected, and nothing crosses between accounts');
const bO = (await mailTo(other.email)).length;
r = await grant(other.token, DB);
check('second account grants the consent on its own dependent', r.status === 201, r.body);
const apB = await approve(DB);
check(
  'lead approves the second account dependent plan (200)',
  apB.res.status === 200,
  apB.res.body,
);
const otherMails = await settle(other.email, bO + 1);
check(
  'exactly one email to the second account holder',
  only(otherMails, 'Farida').length === 1,
  subjectsOf(otherMails),
);
const rowsB = await parentRows(DB);
await checkMessage(
  'second account',
  only(otherMails, 'Farida')[0],
  rowsB[0],
  DB,
  'Farida',
  'care_plan_approved',
  [],
  other.email,
);
check(
  "the first account holder's mailbox never carries the second account's dependent",
  only(await mailTo(parent.email), 'Farida').length === 0,
);
r = await grant(parent.token, DB);
check(
  'the first account cannot grant consent on another account profile (404)',
  r.status === 404,
  r.body,
);

// ── 8. DB-level guarantees ───────────────────────────────────────────────────

section('8. the database refuses a second row for the same event');
{
  // Constraint probe (allowed direct SQL, README): notification_log_idempotency_idx must refuse a
  // second row with an existing idempotency key, and must not touch rows without one.
  const key = rows[0]?.metadata?.idempotency_key as string;
  let code = '';
  try {
    await sql`INSERT INTO notification_log (profile_id, channel, status, metadata)
              VALUES (${D1}::uuid, 'email', 'queued', ${sql.json({ idempotency_key: key })})`;
  } catch (e) {
    code = (e as { code?: string }).code ?? String(e);
  }
  check('INSERT of a duplicate idempotency_key -> unique violation 23505', code === '23505', code);
  const idx =
    await sql`SELECT indexdef FROM pg_indexes WHERE indexname = 'notification_log_idempotency_idx'`;
  check(
    'the partial unique index exists (only rows that carry a key)',
    idx[0]?.indexdef?.includes('UNIQUE') && idx[0]?.indexdef?.includes('IS NOT NULL'),
    idx[0],
  );
}
const rowsAll =
  await sql`SELECT status, count(*)::int AS n FROM notification_log WHERE metadata->>'kind' = 'parent_notification' AND profile_id = ANY(${[D1, D3, D4, D6, D7, S, DB]}::uuid[]) GROUP BY status`;
check(
  'every parent row of this run is "sent" (no queued row left behind, none failed)',
  rowsAll.length === 1 && rowsAll[0].status === 'sent',
  rowsAll,
);

section('9. what cannot be proven here');
skip(
  'SMTP failure never fails the approval or the flag; a failed send leaves a "failed" row with the reason',
  'a real SMTP failure cannot be forced against Mailpit without mocking the transport (same position as G148); the code path is the same as the lead alert and the consent email (best-effort send, row updated either way)',
);
skip('SMS', 'no SMS transport exists (C3); these messages are email only');

await finish();
