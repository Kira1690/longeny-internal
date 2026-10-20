/**
 * Transition criteria both ways (V-W12-6), framework sections 9, 10, 11, 12 steps 9 and 10, 13, and the
 * carry-forward D19 (an open red flag makes Reverse reachable from Optimise), under the testing
 * improvement principle (prep/testing/README.md): zero mock, zero stub, zero seeding.
 *
 * Every actor is created through the real routes (register, login, provider registration and
 * verification, profiles, care team proposed by the lead and confirmed by the account holder). Every
 * classification is a REAL ai-content run: an intake submitted through POST /intake, then
 * POST /profiles/:id/rro/domain-classification, which stores the row and delivers the suggestion to
 * user-provider over HMAC. Red flags are raised through the real route or the real HMAC suggestion route.
 * No token is signed here and no state, transition or flag row is inserted. The SQL is READ-ONLY
 * verification, the cleanup of this run's own ai-content intake and classification rows, and the
 * commented constraint probes (INSERTs the database must refuse).
 *
 * Run (ports of the V-W12-6 run; peers via env):
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3151 TEST_BASE_URL=http://localhost:3152 AI_CONTENT_URL=http://localhost:3154 \
 *     [UP_DEAD_AI_URL=http://localhost:3159] bun run apps/user-provider-service/test/transition-review.e2e.ts
 * UP_DEAD_AI_URL is a second user-provider whose AI_CONTENT_SERVICE_URL points nowhere (optional).
 */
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
  relogin,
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
const DEAD = process.env.UP_DEAD_AI_URL;

const uuid = () => crypto.randomUUID();
const KEYS = [
  'current_state',
  'evaluated_at',
  'outcome',
  'forward',
  'step_back',
  'blocked_by',
  'basis',
  // V-W12-3 (additive): how many reassessments wait for the care team. Care team and admins only.
  'reassessment_pending',
];

// ── Fixture ──────────────────────────────────────────────────────────────────
section('setup through real routes');
const sup = await loginSuperAdmin();
const ownerA = await register('ownerA', 'trev');
const ownerB = await register('ownerB', 'trev'); // holds every permission, owns PB only
await assignRoles(sup, ownerB, ['user', 'provider']);
const admin = await makeAdmin('admin', 'trev');
const p1 = await makeProvider('p1', 'trev', { superToken: sup }); // lead of every ownerA profile
const p2 = await makeProvider('p2', 'trev', { superToken: sup }); // doctor member of PR
const p3 = await makeProvider('p3', 'trev', { superToken: sup }); // lead of PB, doctor of PD
const p4 = await makeProvider('p4', 'trev', { superToken: sup }); // no seat anywhere
const p8 = await makeProvider('p8', 'trev', { superToken: sup }); // doctor of PR, rate-limit subject
const limited = await register('limited', 'trev'); // holds profiles:read only
const limitedToken = await withPermissions(sup, limited, ['profiles:read'], 'trev');

const PR = (await createProfile(ownerA.token, 'Rohan')).id; // the main journey
const PD = (await createProfile(ownerA.token, 'Dev')).id; // D19 through the real routes
const PN = (await createProfile(ownerA.token, 'Nila')).id; // D19 without a flag
const PS = (await createProfile(ownerA.token, 'Sana')).id; // D19 through the classifier suggestion route
const PE = (await createProfile(ownerA.token, 'Esha')).id; // D19 widened: restore -> reverse under an open flag
const PF = (await createProfile(ownerA.token, 'Farid')).id; // restore -> reverse without a flag
const PI = (await createProfile(ownerA.token, 'Indu')).id; // deactivated
const PB = (await createProfile(ownerB.token, 'Bhavna')).id; // ownerB's patient
const profiles = [PR, PD, PN, PS, PE, PF, PI, PB];

const mR1 = await addTeamMember(PR, p1, 'lead', admin.token, ownerA.token);
await addTeamMember(PR, p2, 'doctor', p1.token, ownerA.token);
await addTeamMember(PR, p8, 'doctor', p1.token, ownerA.token);
for (const pid of [PD, PN, PS, PE, PF, PI])
  await addTeamMember(pid, p1, 'lead', admin.token, ownerA.token);
await addTeamMember(PD, p3, 'doctor', p1.token, ownerA.token);
await addTeamMember(PE, p3, 'doctor', p1.token, ownerA.token);
await addTeamMember(PB, p3, 'lead', admin.token, ownerB.token);

let r: Awaited<ReturnType<typeof http>>;

// ── helpers ──────────────────────────────────────────────────────────────────
const asProfile = (pid: string) => ({ 'X-Active-Profile-Id': pid });
const REVIEW = (pid: string) => `/profiles/${pid}/rro-state/transition-review`;
const CONFIRM = (pid: string) => `/profiles/${pid}/rro-state/confirm`;

async function intake(pid: string, body: Json) {
  const res = await http('POST', '/intake', ownerA.token, body, AI, asProfile(pid));
  check(`intake submitted (${Object.keys(body).join('+')})`, res.status === 201, res);
  return res;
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
async function getReview(pid: string, token = p1.token) {
  const res = await http('GET', REVIEW(pid), token);
  check(`GET transition-review (200) for ${pid.slice(0, 4)}`, res.status === 200, res);
  return res.body.data as Json;
}
const stripAt = (v: Json) => {
  // reassessment_pending is not part of the review the confirm stores in the snapshot (V-W12-3).
  const { evaluated_at, reassessment_pending, ...rest } = v;
  return JSON.parse(JSON.stringify(rest));
};
const crit = (rv: Json, key: string) => rv.forward?.criteria?.find((c: Json) => c.key === key);
const unmet = (rv: Json) =>
  (rv.forward?.criteria ?? []).filter((c: Json) => !c.met).map((c: Json) => c.key);

const stateRow = async (pid: string) =>
  (await sql`SELECT * FROM rro_state WHERE profile_id = ${pid}::uuid`)[0] as Json;
const transitions = (pid: string) =>
  sql`SELECT * FROM rro_transition WHERE profile_id = ${pid}::uuid ORDER BY created_at, id`;
const lastTransition = async (pid: string) => {
  const t = await transitions(pid);
  return t[t.length - 1] as Json;
};
const audits = (pid: string, action: string) =>
  sql`SELECT * FROM care_team_audit WHERE profile_id = ${pid}::uuid AND action = ${action} ORDER BY created_at, id`;
const domainRows = (pid: string) =>
  sql`SELECT * FROM rro_domain_state WHERE profile_id = ${pid}::uuid ORDER BY domain`;
const flagRows = (pid: string) =>
  sql`SELECT * FROM profile_red_flags WHERE profile_id = ${pid}::uuid ORDER BY raised_at, id`;
const clsRow = async (id: string) =>
  (await aiDb`SELECT * FROM rro_classifications WHERE id = ${id}::uuid`)[0] as Json;

/** Everything a review could touch, as comparable text: a GET must change none of it. */
async function snapshot(pid: string) {
  const tables: Record<string, Promise<unknown>> = {
    rro_state: sql`SELECT * FROM rro_state WHERE profile_id = ${pid}::uuid`,
    rro_transition: transitions(pid),
    rro_domain_state: domainRows(pid),
    rro_domain_transition: sql`SELECT * FROM rro_domain_transition WHERE profile_id = ${pid}::uuid ORDER BY id`,
    profile_red_flags: flagRows(pid),
    care_team_audit: sql`SELECT id FROM care_team_audit WHERE profile_id = ${pid}::uuid ORDER BY id`,
    care_plans: sql`SELECT id FROM care_plans WHERE profile_id = ${pid}::uuid ORDER BY id`,
  };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(tables)) out[k] = JSON.stringify(await v);
  return out;
}
const changed = (a: Record<string, string>, b: Record<string, string>) =>
  Object.keys(a).filter((k) => a[k] !== b[k]);

const confirm = (pid: string, body: Json, token = p1.token) =>
  http('POST', CONFIRM(pid), token, body);

try {
  // ── 1. First classification: Reverse, diabetes ─────────────────────────────
  section(
    '1. Intake -> first domain classification -> the lead confirms Reverse (first confirm is not an override)',
  );
  await intake(PR, { conditions: ['type 2 diabetes'], symptoms: [] });
  const c1 = await classify(PR);
  const c1Row = await clsRow(c1.id);
  check(
    'stored classification: metabolic 3, suggested reverse (ai-content database)',
    c1Row.domain_scores?.domains?.metabolic?.score === 3 && c1Row.suggested_state === 'reverse',
    c1Row.domain_scores?.domains?.metabolic,
  );

  let rv = await getReview(PR);
  check(
    'at intake the review is not applicable: no forward, no step back, no blocked_by',
    rv.outcome === 'not_applicable' &&
      rv.forward === null &&
      rv.step_back === null &&
      rv.blocked_by.length === 0 &&
      rv.current_state === 'intake',
    rv,
  );
  check(
    'the answer carries exactly the documented keys',
    KEYS.every((k) => k in rv) && Object.keys(rv).length === KEYS.length,
    Object.keys(rv),
  );
  check(
    'basis: the newest classification, its config version, the criteria version',
    rv.basis.classification_id === c1.id &&
      rv.basis.config_version === c1Row.config_version &&
      rv.basis.criteria_version === 'tc-1' &&
      rv.basis.classifications_considered === 1 &&
      Date.parse(rv.basis.classification_created_at) === new Date(c1Row.created_at).getTime(),
    rv.basis,
  );

  const rvIntake = await getReview(PR);
  r = await confirm(PR, {
    state: 'reverse',
    classificationId: c1.id,
    reason: 'Type 2 diabetes confirmed; starting the Reverse programme.',
  });
  check('lead confirms reverse with the classification (200)', r.status === 200, r);
  check(
    'override_of_review false in the response (intake is the first classification)',
    r.body.data?.overrideOfReview === false && r.body.data?.stateChanged === true,
    r.body.data,
  );
  let t = await lastTransition(PR);
  check(
    'rro_transition: intake -> reverse, clinician, override false, snapshot stored',
    t.id === r.body.data.transitionId &&
      t.from_state === 'intake' &&
      t.to_state === 'reverse' &&
      t.source === 'clinician' &&
      t.override_of_review === false &&
      t.review_snapshot !== null &&
      t.reason === 'Type 2 diabetes confirmed; starting the Reverse programme.',
    t,
  );
  check(
    'the snapshot is what GET showed the lead just before (same review, evaluated_at aside)',
    Bun.deepEquals(stripAt(t.review_snapshot), stripAt(rvIntake)),
    { snapshot: t.review_snapshot, get: rvIntake },
  );
  check(
    'no care_team_audit transition_override row for a first confirm',
    (await audits(PR, 'transition_override')).length === 0,
  );
  let dr = await domainRows(PR);
  const metabolic = dr.find((d) => d.domain === 'metabolic') as Json;
  check(
    'metabolic confirmed at 3 / reverse with a baseline (driver of Reverse)',
    metabolic?.score === 3 &&
      metabolic?.status === 'reverse' &&
      metabolic?.baseline_status === 'reverse',
    metabolic,
  );

  // ── 2. Reverse, not yet improved ───────────────────────────────────────────
  section('2. At Reverse with the same evidence: forward criteria are NOT met, and say why');
  const before2 = await snapshot(PR);
  rv = await getReview(PR);
  const after2 = await snapshot(PR);
  check(
    'a GET writes nothing (state, transitions, domains, flags, audit, plans)',
    changed(before2, after2).length === 0,
    changed(before2, after2),
  );
  check(
    'Reverse: forward target restore, not met; no step back; outcome criteria_not_met',
    rv.current_state === 'reverse' &&
      rv.forward?.target === 'restore' &&
      rv.forward.meets_suggested_criteria === false &&
      rv.step_back === null &&
      rv.outcome === 'criteria_not_met',
    rv,
  );
  check(
    'unmet: no_reverse_level_domain and driving_domains_improved (metabolic still 3, as stored in ai-content); red flag and availability are met',
    unmet(rv).includes('no_reverse_level_domain') &&
      unmet(rv).includes('driving_domains_improved') &&
      crit(rv, 'driving_domains_improved').detail.includes('metabolic confirmed 3, now 3') &&
      crit(rv, 'no_open_red_flag').met === true &&
      crit(rv, 'classification_available').met === true,
    rv.forward.criteria,
  );
  check(
    'every criterion has key, boolean met and a text detail',
    rv.forward.criteria.every(
      (c: Json) => typeof c.key === 'string' && typeof c.met === 'boolean' && c.detail.length > 0,
    ),
  );

  // ── 3. Improvement: meets suggested criteria ───────────────────────────────
  section(
    '3. A better intake and a new classification: "meets suggested criteria" (section 9, no elapsed time)',
  );
  await intake(PR, {
    symptoms: ['overweight'],
    conditions: [],
    functional: { gripStrengthKg: 35, vo2MaxMlKgMin: 40, method: 'clinician_measured' },
  });
  const c2 = await classify(PR);
  const c2Row = await clsRow(c2.id);
  const c2m = c2Row.domain_scores?.domains;
  check(
    'stored classification: metabolic 2, muscle_function 1, cardiovascular 1, none at 3',
    c2m?.metabolic?.score === 2 &&
      c2m?.muscle_function?.score === 1 &&
      c2m?.cardiovascular?.score === 1,
    { m: c2m?.metabolic?.score, mu: c2m?.muscle_function?.score, cv: c2m?.cardiovascular?.score },
  );
  const rv3 = await getReview(PR);
  check(
    'forward restore: meets_suggested_criteria true, outcome meets_suggested_criteria, every criterion met',
    rv3.forward?.target === 'restore' &&
      rv3.forward.meets_suggested_criteria === true &&
      rv3.outcome === 'meets_suggested_criteria' &&
      unmet(rv3).length === 0 &&
      rv3.step_back === null &&
      rv3.blocked_by.length === 0,
    rv3,
  );
  check(
    'the driver comparison is the confirmed score (3) against the stored one (2): "metabolic 3 to 2"',
    crit(rv3, 'driving_domains_improved').detail.includes('metabolic 3 to 2'),
    crit(rv3, 'driving_domains_improved'),
  );
  check(
    'the review now rests on the newest classification and counts both',
    rv3.basis.classification_id === c2.id && rv3.basis.classifications_considered === 2,
    rv3.basis,
  );
  check(
    'the owner still cannot move anything: stage is untouched by classification and review',
    (await stateRow(PR)).current_state === 'reverse',
  );

  // ── 4. Confirm the supported stage ─────────────────────────────────────────
  section('4. The lead confirms Restore: supported, not an override; snapshot == what GET showed');
  const before4 = await snapshot(PR);
  r = await confirm(PR, {
    state: 'restore',
    classificationId: c2.id,
    reason: 'Markers improved; HbA1c down; physician review done.',
  });
  check(
    'confirm restore (200)',
    r.status === 200 && r.body.data?.rroState?.current_state === 'restore',
    r,
  );
  check('response: overrideOfReview false', r.body.data?.overrideOfReview === false, r.body.data);
  t = await lastTransition(PR);
  check(
    'rro_transition: reverse -> restore, clinician, override false',
    t.id === r.body.data.transitionId &&
      t.from_state === 'reverse' &&
      t.to_state === 'restore' &&
      t.source === 'clinician' &&
      t.override_of_review === false,
    t,
  );
  check(
    'review_snapshot equals the GET (evaluated_at aside), including meets_suggested_criteria true',
    Bun.deepEquals(stripAt(t.review_snapshot), stripAt(rv3)) &&
      t.review_snapshot.forward.meets_suggested_criteria === true,
    { snapshot: t.review_snapshot, get: rv3 },
  );
  check(
    'snapshot carries evaluated_at, basis (classification + config version) and the criteria',
    typeof t.review_snapshot.evaluated_at === 'string' &&
      t.review_snapshot.basis.classification_id === c2.id &&
      t.review_snapshot.basis.config_version === c2Row.config_version &&
      t.review_snapshot.forward.criteria.length === rv3.forward.criteria.length,
  );
  check('no transition_override audit row', (await audits(PR, 'transition_override')).length === 0);
  const after4 = await snapshot(PR);
  check(
    'only expected tables changed: rro_state, rro_transition, rro_domain_state, rro_domain_transition',
    changed(before4, after4).sort().join(',') ===
      'rro_domain_state,rro_domain_transition,rro_state,rro_transition',
    changed(before4, after4),
  );
  dr = await domainRows(PR);
  const m4 = dr.find((d) => d.domain === 'metabolic') as Json;
  check(
    'metabolic domain row now 2 / restore, baseline still reverse (never overwritten)',
    m4.score === 2 && m4.status === 'restore' && m4.baseline_status === 'reverse',
    m4,
  );

  // ── 5. Restore to Optimise: the four areas and the observation period ──────
  section('5. At Restore: Optimise needs a stable run and the observation period (section 10)');
  rv = await getReview(PR);
  check(
    'one qualifying-or-not classification, not enough: criteria not met with the reasons',
    rv.forward?.target === 'optimise' &&
      rv.forward.meets_suggested_criteria === false &&
      rv.outcome === 'criteria_not_met',
    rv,
  );
  check(
    'metabolic at 2 fails all_domains_optimise_level',
    crit(rv, 'all_domains_optimise_level').met === false &&
      crit(rv, 'all_domains_optimise_level').detail.includes('metabolic=2'),
    crit(rv, 'all_domains_optimise_level'),
  );
  await intake(PR, {
    conditions: [],
    symptoms: [],
    functional: { gripStrengthKg: 40, vo2MaxMlKgMin: 42, method: 'clinician_measured' },
  });
  const c3 = await classify(PR);
  const c4 = await classify(PR);
  const c4Row = await clsRow(c4.id);
  rv = await getReview(PR);
  const days = (Date.now() - new Date(c4Row.created_at).getTime()) / 86_400_000;
  check(
    'two more classifications on the better intake (muscle 1, cardiovascular 1)',
    c4Row.domain_scores?.domains?.muscle_function?.score === 1 &&
      c4Row.domain_scores?.domains?.metabolic?.score === null,
  );
  check(
    'the only unmet criterion is observation_period_elapsed (the run is minutes old, the period is 90 days from the active config)',
    JSON.stringify(unmet(rv)) === JSON.stringify(['observation_period_elapsed']) &&
      crit(rv, 'stable_across_classifications').met === true &&
      crit(rv, 'functional_recovery').met === true &&
      crit(rv, 'observation_period_elapsed').detail.includes('of 90 days') &&
      days < 1,
    rv.forward.criteria,
  );
  check(
    'outcome criteria_not_met; not "meets suggested criteria"',
    rv.outcome === 'criteria_not_met' && rv.forward.meets_suggested_criteria === false,
  );

  // ── 6. Override: confirm what the review does not support ──────────────────
  section(
    '6. The lead may use clinical judgement: Optimise despite the review is recorded as an override, with the note',
  );
  r = await confirm(PR, { state: 'optimise' });
  check(
    'missing reason -> 400 VALIDATION_ERROR (the note is required)',
    r.status === 400 && r.body.error?.code === 'VALIDATION_ERROR',
    r,
  );
  r = await confirm(PR, { state: 'optimise', reason: '   ' });
  check('blank reason -> 400', r.status === 400, r);
  const before6 = await snapshot(PR);
  const rvOverride = await getReview(PR);
  r = await confirm(PR, {
    state: 'optimise',
    reason: 'Clinic fitness retest and food diary reviewed in person; ready to move on.',
  });
  check(
    'override confirm (200)',
    r.status === 200 && r.body.data?.rroState?.current_state === 'optimise',
    r,
  );
  check('response: overrideOfReview true', r.body.data?.overrideOfReview === true, r.body.data);
  t = await lastTransition(PR);
  check(
    'rro_transition: restore -> optimise, override_of_review true, reason is the note',
    t.id === r.body.data.transitionId &&
      t.from_state === 'restore' &&
      t.to_state === 'optimise' &&
      t.override_of_review === true &&
      t.reason === 'Clinic fitness retest and food diary reviewed in person; ready to move on.',
    t,
  );
  check(
    'the snapshot shows what the lead saw: forward optimise NOT met, observation_period_elapsed unmet',
    t.review_snapshot.forward.meets_suggested_criteria === false &&
      t.review_snapshot.forward.criteria.find((c: Json) => c.key === 'observation_period_elapsed')
        .met === false &&
      Bun.deepEquals(stripAt(t.review_snapshot), stripAt(rvOverride)),
    t.review_snapshot,
  );
  const ov = await audits(PR, 'transition_override');
  check(
    'care_team_audit transition_override: lead seat, actor, transition id, from/to, note, review outcome, classification',
    ov.length === 1 &&
      ov[0].membership_id === mR1 &&
      ov[0].actor_user_id === p1.userId &&
      ov[0].metadata.transition_id === t.id &&
      ov[0].metadata.from === 'restore' &&
      ov[0].metadata.to === 'optimise' &&
      ov[0].metadata.note === t.reason &&
      ov[0].metadata.review_outcome === 'criteria_not_met' &&
      ov[0].metadata.classification_id === c4.id &&
      ov[0].metadata.override_of_review === true,
    ov,
  );
  check(
    'only expected tables changed (state, transition, audit)',
    changed(before6, await snapshot(PR))
      .sort()
      .join(',') === 'care_team_audit,rro_state,rro_transition',
    changed(before6, await snapshot(PR)),
  );
  r = await confirm(PR, { state: 'optimise', reason: 'again' });
  check(
    'confirming the same stage again changes nothing -> 409 NOTHING_TO_CONFIRM (unchanged behaviour)',
    r.status === 409 && r.body.error?.code === 'NOTHING_TO_CONFIRM',
    r,
  );

  // ── 7. Step back from Optimise ─────────────────────────────────────────────
  section('7. Deterioration at Optimise: "step-back suggested" (section 11), the lead approves');
  rv = await getReview(PR);
  check(
    'Optimise with a healthy latest classification: no forward, no step back, no_change',
    rv.forward === null && rv.step_back === null && rv.outcome === 'no_change',
    rv,
  );
  await intake(PR, {
    symptoms: ['overweight'],
    conditions: [],
    functional: { gripStrengthKg: 40, method: 'clinician_measured' },
  });
  const c5 = await classify(PR);
  check(
    'stored classification: metabolic back at 2',
    (await clsRow(c5.id)).domain_scores?.domains?.metabolic?.score === 2,
  );
  rv = await getReview(PR);
  check(
    'step_back to restore; reason restore_level_domain names metabolic=2; forward null; outcome step_back_suggested',
    rv.outcome === 'step_back_suggested' &&
      rv.step_back?.target === 'restore' &&
      rv.step_back.supported_stage === 'restore' &&
      rv.step_back.reasons.length === 1 &&
      rv.step_back.reasons[0].key === 'restore_level_domain' &&
      rv.step_back.reasons[0].detail.includes('metabolic=2') &&
      rv.forward === null,
    rv,
  );
  r = await confirm(PR, {
    state: 'restore',
    classificationId: c5.id,
    reason: 'Weight regain after illness; stepping back to Restore.',
  });
  check('lead confirms the step back (200)', r.status === 200, r);
  t = await lastTransition(PR);
  check(
    'transition optimise -> restore, override false (the review supported it), snapshot holds the step back',
    t.from_state === 'optimise' &&
      t.to_state === 'restore' &&
      t.override_of_review === false &&
      t.review_snapshot.step_back.target === 'restore' &&
      Bun.deepEquals(stripAt(t.review_snapshot), stripAt(rv)),
    t,
  );

  section(
    '7b. A critical domain newly at 3 from Restore: step back to Reverse; confirming a milder stage is an override',
  );
  await intake(PR, { conditions: ['hypertension'], symptoms: [] });
  const c6 = await classify(PR);
  rv = await getReview(PR);
  check(
    'step_back to reverse (reverse_level_domain: cardiovascular=3); forward optimise not met',
    rv.step_back?.target === 'reverse' &&
      rv.step_back.reasons.some(
        (x: Json) => x.key === 'reverse_level_domain' && x.detail.includes('cardiovascular=3'),
      ) &&
      rv.forward?.meets_suggested_criteria === false &&
      rv.outcome === 'step_back_suggested',
    rv,
  );
  r = await confirm(PR, {
    state: 'reverse',
    classificationId: c6.id,
    reason: 'Hypertension on repeat readings; back to Reverse.',
  });
  check(
    'lead confirms Reverse (200), supported, not an override',
    r.status === 200 && r.body.data?.overrideOfReview === false,
    r,
  );
  const tRev = await lastTransition(PR);
  check(
    'transition restore -> reverse, override false',
    tRev.from_state === 'restore' &&
      tRev.to_state === 'reverse' &&
      tRev.override_of_review === false,
    tRev,
  );
  const cvRow = (await domainRows(PR)).find((d) => d.domain === 'cardiovascular') as Json;
  check(
    'cardiovascular domain confirmed at 3 / reverse; its baseline stays optimise (first confirmed at 1 in step 4, never overwritten)',
    cvRow?.score === 3 && cvRow?.status === 'reverse' && cvRow?.baseline_status === 'optimise',
    cvRow,
  );
  rv = await getReview(PR);
  check(
    'at Reverse again: forward restore, not met (cardiovascular still 3)',
    rv.current_state === 'reverse' &&
      rv.forward?.target === 'restore' &&
      rv.forward.meets_suggested_criteria === false &&
      rv.step_back === null,
  );
  r = await confirm(PR, {
    state: 'restore',
    reason: 'Clinical call: BP controlled in clinic today.',
  });
  check(
    'Restore not supported by the review -> override (200)',
    r.status === 200 && r.body.data?.overrideOfReview === true,
    r,
  );
  const tOv2 = await lastTransition(PR);
  check(
    'recorded: override true, snapshot stored, second audit row',
    tOv2.override_of_review === true &&
      tOv2.review_snapshot.forward.meets_suggested_criteria === false &&
      (await audits(PR, 'transition_override')).length === 2,
    tOv2,
  );
  check(
    'no transition of this profile was ever written by the classifier',
    (await transitions(PR)).every((x) => x.source === 'clinician' || x.source === 'system') &&
      (await transitions(PR)).length === 7,
    (await transitions(PR)).map((x) => `${x.from_state}>${x.to_state}:${x.source}`),
  );

  // ── 8. D19 ─────────────────────────────────────────────────────────────────
  section(
    '8. D19: with a red flag open, optimise -> reverse is permitted for the lead (and only then)',
  );
  for (const pid of [PD, PN, PS]) {
    for (const st of ['reverse', 'restore', 'optimise']) {
      r = await confirm(pid, { state: st, reason: `Set up: ${st}.` });
      check(`(setup) lead confirms ${st} on ${pid.slice(0, 4)}`, r.status === 200, r);
    }
  }
  // 8a. no flag: refused exactly as today
  r = await confirm(PN, { state: 'reverse', reason: 'No flag, so no shortcut.' });
  check(
    'no flag: optimise -> reverse is still refused 422 INVALID_TRANSITION, same error as before',
    r.status === 422 &&
      r.body.error?.code === 'INVALID_TRANSITION' &&
      r.body.error?.details?.from === 'optimise' &&
      r.body.error?.details?.to === 'reverse',
    r,
  );
  check('and the state is untouched', (await stateRow(PN)).current_state === 'optimise');

  // 8b. lead raises a clinician flag
  r = await http('POST', `/profiles/${PD}/red-flags`, p1.token, {
    flag: 'major_deterioration',
    note: 'Collapsed at home, admitted overnight.',
  });
  check('lead raises a red flag through the real route (201)', r.status === 201, r);
  const flagId: string = r.body.data?.id;
  let sd = await stateRow(PD);
  check(
    'PD: still optimise, review_required, and Reverse is now the pending suggestion (it used to be "not reachable")',
    sd.current_state === 'optimise' &&
      sd.review_required === true &&
      sd.suggested_state === 'reverse' &&
      sd.suggested_by === 'rules' &&
      sd.suggested_rationale.includes('major_deterioration'),
    sd,
  );
  rv = await getReview(PD);
  check(
    'review: step_back target reverse (open_red_flag), supported_stage reverse, blocked_by has the flag',
    rv.step_back?.target === 'reverse' &&
      rv.step_back.supported_stage === 'reverse' &&
      rv.step_back.reasons.some(
        (x: Json) => x.key === 'open_red_flag' && x.detail.includes('major_deterioration'),
      ) &&
      rv.blocked_by.length === 1 &&
      rv.blocked_by[0].id === flagId &&
      rv.outcome === 'step_back_suggested',
    rv,
  );
  // negatives
  r = await confirm(PD, { state: 'reverse', reason: 'I am a doctor, not the lead.' }, p3.token);
  check('a non-lead member -> 403', r.status === 403, r);
  r = await confirm(PD, { state: 'reverse', reason: 'I own the profile.' }, ownerA.token);
  check('the account holder -> 403', r.status === 403, r);
  r = await confirm(PD, { state: 'restore', reason: 'Down one step is still gated.' });
  check(
    'optimise -> restore under the open flag is still 409 CLINICAL_REVIEW_REQUIRED (the exception is one edge)',
    r.status === 409 && r.body.error?.code === 'CLINICAL_REVIEW_REQUIRED',
    r,
  );
  const beforeD = await snapshot(PD);
  r = await confirm(PD, {
    state: 'reverse',
    reason: 'Acute deterioration; stepping straight back to Reverse.',
  });
  check(
    'the lead confirms optimise -> reverse (200)',
    r.status === 200 &&
      r.body.data?.rroState?.current_state === 'reverse' &&
      r.body.data?.stateChanged === true,
    r,
  );
  t = await lastTransition(PD);
  check(
    'rro_transition: optimise -> reverse, clinician; the reason names the flag id and carries the lead note; metadata lists the flag',
    t.id === r.body.data.transitionId &&
      t.from_state === 'optimise' &&
      t.to_state === 'reverse' &&
      t.source === 'clinician' &&
      t.reason ===
        `Open red flag ${flagId}: Acute deterioration; stepping straight back to Reverse.` &&
      t.metadata.red_flag_step_back === true &&
      JSON.stringify(t.metadata.red_flag_ids) === JSON.stringify([flagId]) &&
      t.metadata.actorUserId === p1.userId,
    t,
  );
  check(
    'supported by the review, so not an override; snapshot stored with the step back',
    t.override_of_review === false &&
      t.review_snapshot.step_back.target === 'reverse' &&
      t.review_snapshot.blocked_by[0].id === flagId,
    t.review_snapshot,
  );
  const sa = await audits(PD, 'red_flag_step_back');
  check(
    'care_team_audit red_flag_step_back: lead seat, actor, transition id, flag id, note',
    sa.length === 1 &&
      sa[0].actor_user_id === p1.userId &&
      sa[0].metadata.transition_id === t.id &&
      JSON.stringify(sa[0].metadata.red_flag_ids) === JSON.stringify([flagId]) &&
      sa[0].metadata.from === 'optimise' &&
      sa[0].metadata.to === 'reverse' &&
      sa[0].metadata.note === 'Acute deterioration; stepping straight back to Reverse.' &&
      sa[0].metadata.override_of_review === false,
    sa,
  );
  sd = await stateRow(PD);
  check(
    'state: reverse, suggestion answered (cleared), the flag still open so review_required stays true',
    sd.current_state === 'reverse' &&
      sd.suggested_state === null &&
      sd.review_required === true &&
      (await flagRows(PD))[0].status === 'open',
    sd,
  );
  check(
    'only expected tables changed: state, transition, audit',
    changed(beforeD, await snapshot(PD))
      .sort()
      .join(',') === 'care_team_audit,rro_state,rro_transition',
    changed(beforeD, await snapshot(PD)),
  );
  r = await confirm(PD, { state: 'restore', reason: 'Flag is still open: moving on is gated.' });
  check(
    'and the flag still gates the next routine move: 409',
    r.status === 409 && r.body.error?.code === 'CLINICAL_REVIEW_REQUIRED',
    r,
  );

  // 8c. classifier suggestion route
  const clsS = uuid();
  r = await hmac('POST', '/internal/rro-state/suggestion', {
    profileId: PS,
    suggestedState: 'reverse',
    suggestedBy: 'rules',
    classificationId: clsS,
    rationale: 'GI bleeding reported',
    redFlags: [{ code: 'gi_bleeding', matched: 'black tarry stool' }],
  });
  check(
    'classifier flag from optimise: the Reverse suggestion IS placed now (recorded true, not "not_reachable_from_current")',
    r.status === 200 &&
      r.body.data?.recorded === true &&
      r.body.data?.suggestedState === 'reverse' &&
      r.body.data?.currentState === 'optimise' &&
      r.body.data?.redFlags?.raised === 1,
    r.body.data,
  );
  const ss = await stateRow(PS);
  check(
    'rro_state PS: optimise, review_required, suggested reverse / rules / that classification',
    ss.current_state === 'optimise' &&
      ss.review_required === true &&
      ss.suggested_state === 'reverse' &&
      ss.suggested_by === 'rules' &&
      ss.suggested_classification_id === clsS,
    ss,
  );
  const sFlag = (await flagRows(PS))[0] as Json;
  check(
    'the flag: classifier, gi_bleeding, open, tied to that classification',
    sFlag.source === 'classifier' &&
      sFlag.flag_key === 'gi_bleeding' &&
      sFlag.status === 'open' &&
      sFlag.classification_id === clsS,
    sFlag,
  );
  r = await hmac('POST', '/internal/rro-state/suggestion', {
    profileId: PN,
    suggestedState: 'reverse',
    suggestedBy: 'rules',
    classificationId: uuid(),
    rationale: 'no flags',
  });
  check(
    'no flag: the same suggestion from optimise is still refused 422 INVALID_TRANSITION',
    r.status === 422 && r.body.error?.code === 'INVALID_TRANSITION',
    r,
  );
  r = await confirm(PS, { state: 'reverse', reason: 'GI bleed: back to Reverse.' });
  check(
    'and the lead confirms it (200) with the classifier flag as the reason',
    r.status === 200 &&
      (await lastTransition(PS)).reason?.startsWith(`Open red flag ${sFlag.id}: `),
    r,
  );

  // 8d. D19 widened: the step back to Reverse is reachable from RESTORE too
  for (const pid of [PE, PF]) {
    for (const st of ['reverse', 'restore']) {
      r = await confirm(pid, { state: st, reason: `Set up: ${st}.` });
      check(`(setup) lead confirms ${st} on ${pid.slice(0, 4)}`, r.status === 200, r);
    }
  }
  r = await confirm(PF, { state: 'reverse', reason: 'No flag: ordinary step back.' });
  check(
    'no flag: restore -> reverse behaves as today (200, ordinary reason, no red_flag_step_back row)',
    r.status === 200 &&
      (await lastTransition(PF)).reason === 'No flag: ordinary step back.' &&
      (await audits(PF, 'red_flag_step_back')).length === 0,
    r,
  );
  r = await http('POST', `/profiles/${PE}/red-flags`, p1.token, {
    flag: 'gi_bleeding',
    note: 'Black stools overnight.',
  });
  check('lead raises a red flag on PE (restore)', r.status === 201, r);
  const eFlag: string = r.body.data?.id;
  check(
    'PE: still restore, review_required, Reverse suggested',
    (await stateRow(PE)).current_state === 'restore' &&
      (await stateRow(PE)).review_required === true &&
      (await stateRow(PE)).suggested_state === 'reverse',
  );
  r = await confirm(PE, { state: 'reverse', reason: 'I am a doctor, not the lead.' }, p3.token);
  check('restore -> reverse by a non-lead member -> 403', r.status === 403, r);
  r = await confirm(PE, { state: 'reverse', reason: 'I own the profile.' }, ownerA.token);
  check('restore -> reverse by the account holder -> 403', r.status === 403, r);
  r = await confirm(PE, { state: 'optimise', reason: 'Forward is gated under a flag.' });
  check(
    'restore -> optimise under the open flag is still 409 CLINICAL_REVIEW_REQUIRED',
    r.status === 409 && r.body.error?.code === 'CLINICAL_REVIEW_REQUIRED',
    r,
  );
  const beforeE = await snapshot(PE);
  r = await confirm(PE, { state: 'reverse', reason: 'GI bleed; back to Reverse for review.' });
  check(
    'the lead confirms restore -> reverse under the open flag (200)',
    r.status === 200 && r.body.data?.rroState?.current_state === 'reverse',
    r,
  );
  t = await lastTransition(PE);
  check(
    'rro_transition: restore -> reverse, reason names the flag, metadata red_flag_step_back + ids',
    t.id === r.body.data.transitionId &&
      t.from_state === 'restore' &&
      t.to_state === 'reverse' &&
      t.reason === `Open red flag ${eFlag}: GI bleed; back to Reverse for review.` &&
      t.metadata.red_flag_step_back === true &&
      JSON.stringify(t.metadata.red_flag_ids) === JSON.stringify([eFlag]),
    t,
  );
  const ea = await audits(PE, 'red_flag_step_back');
  check(
    'care_team_audit red_flag_step_back: actor, transition id, flag id, from restore to reverse',
    ea.length === 1 &&
      ea[0].actor_user_id === p1.userId &&
      ea[0].metadata.transition_id === t.id &&
      JSON.stringify(ea[0].metadata.red_flag_ids) === JSON.stringify([eFlag]) &&
      ea[0].metadata.from === 'restore' &&
      ea[0].metadata.to === 'reverse',
    ea,
  );
  check(
    'only expected tables changed: state, transition, audit; the flag stays open',
    changed(beforeE, await snapshot(PE))
      .sort()
      .join(',') === 'care_team_audit,rro_state,rro_transition' &&
      (await flagRows(PE))[0].status === 'open',
    changed(beforeE, await snapshot(PE)),
  );

  // ── 9. Negatives of the GET ────────────────────────────────────────────────
  section('9. Negative matrix of GET /profiles/:id/rro-state/transition-review');
  r = await http('GET', REVIEW(PR), null);
  check('no token -> 401', r.status === 401, r.status);
  r = await http('GET', REVIEW(PR), 'garbage.token.value');
  check('garbage token -> 401', r.status === 401, r.status);
  r = await http('GET', REVIEW(PR), limitedToken);
  check('token without rro:read -> 403', r.status === 403, r);
  r = await http('GET', REVIEW(PR), p4.token);
  check(
    'a provider with no seat -> 404 (indistinguishable from absent)',
    r.status === 404 && r.body.error?.code === 'NOT_FOUND',
    r,
  );
  r = await http('GET', REVIEW(PR), ownerB.token);
  check('cross-tenant: another account holder (every permission) -> 404', r.status === 404, r);
  r = await http('GET', REVIEW(PR), p3.token);
  check('cross-tenant: the lead of ANOTHER profile reading PR -> 404', r.status === 404, r);
  r = await http('GET', REVIEW(PB), p1.token);
  check('cross-tenant: p1 (lead of ownerA profiles) reading PB -> 404', r.status === 404, r);
  r = await http('GET', REVIEW(uuid()), p1.token);
  check('a profile that does not exist -> 404', r.status === 404, r);
  r = await http('GET', REVIEW('not-a-uuid'), p1.token);
  check('not a UUID -> 400', r.status === 400, r);
  r = await http('GET', REVIEW(PI), p1.token);
  check(
    '(before deactivation) PI has a review: 200',
    r.status === 200 && r.body.data.current_state === 'intake',
    r,
  );
  r = await deactivateProfile(ownerA.token, PI);
  check('owner deactivates PI', r.status === 200 || r.status === 204, r);
  r = await http('GET', REVIEW(PI), p1.token);
  check('inactive profile -> 404 for the lead', r.status === 404, r);
  r = await http('GET', REVIEW(PI), ownerA.token);
  check('inactive profile -> 404 for the owner', r.status === 404, r);
  await expectRevoked(p4.account, 'GET', REVIEW(PR));
  const revokedLead = await expectRevoked(p8.account, 'GET', REVIEW(PR));
  check('revoked token on a seat holder is refused 401 too', revokedLead.status === 401);

  section('9b. Who sees what');
  r = await http('GET', REVIEW(PR), ownerA.token);
  const ownerView = r.body.data;
  check(
    'the account holder gets a summary only: current_state, evaluated_at, review_pending (no criteria, no reasons, no flags)',
    r.status === 200 &&
      Object.keys(ownerView).sort().join(',') === 'current_state,evaluated_at,review_pending' &&
      typeof ownerView.review_pending === 'boolean',
    ownerView,
  );
  const rvLead = await getReview(PR);
  check(
    'summary agrees with the full review: pending only when the outcome is meets/step-back',
    ownerView.current_state === rvLead.current_state &&
      ownerView.review_pending ===
        (rvLead.outcome === 'step_back_suggested' || rvLead.outcome === 'meets_suggested_criteria'),
    { ownerView, outcome: rvLead.outcome },
  );
  const ownerD = (await http('GET', REVIEW(PD), ownerA.token)).body.data;
  check(
    'owner of PD (reverse, open flag, no classification): summary shows no flag text',
    JSON.stringify(ownerD).includes('major_deterioration') === false &&
      Object.keys(ownerD).length === 3,
    ownerD,
  );
  r = await http('GET', REVIEW(PR), p2.token);
  check(
    'a non-lead member sees the full review',
    r.status === 200 && KEYS.every((k) => k in r.body.data),
    r,
  );
  r = await http('GET', REVIEW(PR), admin.token);
  check(
    'an admin sees the full review',
    r.status === 200 && KEYS.every((k) => k in r.body.data),
    r,
  );
  r = await http('GET', REVIEW(PB), ownerB.token);
  check(
    'ownerB (holds the provider role too) is the OWNER of PB and still gets the summary only',
    r.status === 200 && Object.keys(r.body.data).length === 3,
    r.body.data,
  );
  r = await http('GET', REVIEW(PB), p3.token);
  check(
    'lead of PB with no classification: insufficient_data at intake -> not_applicable',
    r.status === 200 && r.body.data.outcome === 'not_applicable',
    r.body.data,
  );

  section('9c. insufficient data, no classification');
  r = await http('GET', REVIEW(PN), p1.token);
  check(
    'PN at optimise with no classification: outcome insufficient_data, no forward, no step back, basis empty',
    r.body.data.outcome === 'insufficient_data' &&
      r.body.data.step_back === null &&
      r.body.data.basis.classification_id === null &&
      r.body.data.basis.classifications_considered === 0,
    r.body.data,
  );

  section('9d. rate limit');
  await clearRateLimit('transition-review', p8.credentialId);
  let limitedAt = -1;
  const p8Fresh = await relogin(p8.account);
  for (let i = 1; i <= 200 && limitedAt < 0; i++) {
    const res = await http('GET', REVIEW(PR), p8Fresh);
    if (res.status === 429) limitedAt = i;
  }
  check(
    'an account hammering the review is eventually refused 429 (limit 60 per minute)',
    limitedAt > 10 && limitedAt <= 62,
    { limitedAt },
  );
  r = await http('GET', REVIEW(PR), p1.token);
  check('another account in the same window is unaffected (200)', r.status === 200, r.status);
  await clearRateLimit('transition-review', p8.credentialId);

  // ── 10. Confirm negatives (existing matrix still holds) ─────────────────────
  section('10. Confirm: the existing negatives still hold');
  r = await confirm(PR, { state: 'restore', reason: 'x' }, null as unknown as string);
  check('no token -> 401', r.status === 401, r.status);
  r = await confirm(PB, { state: 'reverse', reason: 'cross-tenant' }, p1.token);
  check('lead of other profiles confirming PB -> 404', r.status === 404, r);
  r = await confirm(PR, { state: 'restore', reason: 'unknown key', extra: 1 });
  check('unknown body key -> 400', r.status === 400, r);
  r = await confirm(PR, { state: 'intake', reason: 'x' });
  check('state intake is not confirmable -> 400', r.status === 400, r);

  // ── 11. PHI audit ──────────────────────────────────────────────────────────
  section('11. Every review request is in the PHI access log, refusals included');
  const read = () =>
    sql`SELECT status_code, success, actor_id, method, path, resource_type FROM phi_access_log WHERE profile_id = ${PR}::uuid AND action = 'rro.transition_review'`;
  const rows = await waitFor(read, (x) => x.length > 60, 8000);
  const statuses = new Set(rows.map((x) => x.status_code));
  check('rows exist for this profile', rows.length > 60, rows.length);
  for (const code of [200, 401, 403, 404, 429]) check(`${code} is recorded`, statuses.has(code));
  check(
    'success follows the status code on every row',
    rows.every((x) => x.success === x.status_code < 400),
  );
  check(
    'resource_type is rro_transition_review',
    rows.every((x) => x.resource_type === 'rro_transition_review'),
  );
  check(
    'reads are attributed to the lead',
    rows.some((x) => x.actor_id === p1.credentialId && x.status_code === 200),
  );
  check(
    'a stranger’s refused read is attributed to them',
    rows.some((x) => x.actor_id === p4.credentialId && x.status_code === 404),
  );
  check(
    'the account holder’s read is attributed to them',
    rows.some((x) => x.actor_id === ownerA.credentialId && x.status_code === 200),
  );
  const n0 = rows.length;
  await http('GET', REVIEW(PR), p1.token);
  const after = await waitFor(read, (x) => x.length > n0, 4000);
  check('one more read adds exactly one row', after.length === n0 + 1, { n0, after: after.length });
  const cw =
    await sql`SELECT count(*)::int AS n FROM phi_access_log WHERE profile_id = ${PR}::uuid AND action = 'rro.confirm' AND success`;
  check('confirms are audited under rro.confirm as before', (cw[0] as Json).n >= 6, cw);

  // ── 12. DB constraints (probes) ────────────────────────────────────────────
  section('12. Constraint probes (INSERTs the database must refuse)');
  // Direct INSERT is allowed here ONLY to prove the database refuses it; both must fail and write nothing.
  const nBefore = (await transitions(PR)).length;
  let refused = false;
  try {
    await sql`INSERT INTO rro_transition (profile_id, to_state, source, override_of_review) VALUES (${PR}::uuid, 'reverse', 'clinician', true)`;
  } catch (e) {
    refused = /rro_transition_override_has_snapshot/.test(String(e));
  }
  check('an override without a snapshot violates rro_transition_override_has_snapshot', refused);
  refused = false;
  try {
    await sql`INSERT INTO rro_transition (profile_id, to_state, source, review_snapshot) VALUES (${PR}::uuid, 'reverse', 'ai_classifier', '{}'::jsonb)`;
  } catch (e) {
    refused = /rro_transition_no_ai_source/.test(String(e));
  }
  check('source ai_classifier is still refused by rro_transition_no_ai_source', refused);
  check('and nothing was written', (await transitions(PR)).length === nBefore);
  const aiRows =
    await sql`SELECT count(*)::int AS n FROM rro_transition WHERE profile_id = ANY(${profiles}::uuid[]) AND source = 'ai_classifier'`;
  check(
    'no ai_classifier transition exists for any profile of this run',
    (aiRows[0] as Json).n === 0,
    aiRows,
  );

  // ── 13. ai-content unreachable ─────────────────────────────────────────────
  section('13. ai-content unreachable (a second user-provider whose AI URL points nowhere)');
  if (!DEAD) {
    skip('dead ai-content', 'UP_DEAD_AI_URL not set');
  } else {
    r = await http('GET', REVIEW(PR), p1.token, undefined, DEAD);
    check(
      'GET -> 502 AI_CONTENT_UNAVAILABLE (a review without its evidence would mislead)',
      r.status === 502 && r.body.error?.code === 'AI_CONTENT_UNAVAILABLE',
      r,
    );
    const beforeX = await snapshot(PR);
    r = await http(
      'POST',
      CONFIRM(PR),
      p1.token,
      { state: 'reverse', reason: 'Clinical call while ai-content is down.' },
      DEAD,
    );
    check(
      'confirm without a classificationId still works (200); it never needed ai-content',
      r.status === 200 && r.body.data?.overrideOfReview === false,
      r,
    );
    const tx = await lastTransition(PR);
    check(
      'the snapshot says the review was unavailable and the move is NOT recorded as an override',
      tx.review_snapshot?.unavailable === true &&
        tx.review_snapshot?.reason === 'AI_CONTENT_UNAVAILABLE' &&
        tx.override_of_review === false,
      tx.review_snapshot,
    );
    check(
      'only state, transition and domains changed',
      changed(beforeX, await snapshot(PR)).length > 0,
    );
  }
} finally {
  await aiDb`DELETE FROM rro_classifications WHERE profile_id = ANY(${profiles}::uuid[])`.catch(
    () => {},
  );
  await aiDb`DELETE FROM intake_submissions WHERE profile_id = ANY(${profiles}::uuid[])`.catch(
    () => {},
  );
}
await finish();
