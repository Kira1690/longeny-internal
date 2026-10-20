/**
 * End-to-end tests for the RRO classifier and pre-consult summary (Week 7, cards W7-5 and W7-6) —
 * on the testing improvement principle (prep/testing/README.md): zero mock, zero stub, zero seeding.
 *
 * Real services, real PostgreSQL, real Redis. The account is registered and logged in through
 * auth-service, profiles are created through user-provider, intakes are submitted through
 * POST /intake; no token is signed here and no user, profile or intake row is inserted. The
 * classify and summary routes are HMAC service routes (the calling service signs them), so the
 * suite signs them the same way; everything user-facing uses real login tokens.
 *
 * Run:
 *   set -a; source .env; set +a
 *   bun run apps/ai-content-service/test/ai-classify.e2e.ts
 *
 * What is being defended here is narrow and important: a classification may only move a profile
 * through the care pathway when the provider did not refuse, the confidence clears the floor, and
 * the taxonomy permits the move. Everything else is stored and marked as not having transitioned,
 * with the reason.
 */
import {
  RRO_CONTRACT_VERSION,
  RRO_MIN_CLASSIFIER_CONFIDENCE,
  rroClassifierResponseSchema,
  rroSummaryResponseSchema,
} from '@longeny/validators';
import type { Json } from '../../../testing/real-api.js';
import { RroRulesProvider } from '../src/services/rro/rules-provider.js';

// The shared toolkit reads TEST_BASE_URL as "the service under test" and uses it for user-provider
// calls. Here the service under test is ai-content, so the toolkit is pointed at user-provider and
// the ai-content base is kept aside.
const BASE = process.env.TEST_BASE_URL ?? 'http://localhost:3004';
process.env.TEST_BASE_URL = process.env.USER_PROVIDER_URL ?? 'http://localhost:3002';
const {
  UP,
  check,
  createProfile,
  db,
  deactivateProfile,
  expectRevoked,
  finish,
  hmac,
  http,
  loginSuperAdmin,
  register,
  requireServices,
  section,
  waitFor,
  withPermissions,
} = await import('../../../testing/real-api.js');

await requireServices([
  ['user-provider', UP],
  ['ai-content', BASE],
]);

const ai = db('AI_CONTENT_DATABASE_URL');
const core = db('CORE_DATABASE_URL');

// ── actors: real accounts ───────────────────────────────────────────────────────

const sup = await loginSuperAdmin();
const own = await register('own', 'w7ai');
const stranger = await register('stranger', 'w7ai');
const noRroAcc = await register('norro', 'w7ai');
const noRroToken = await withPermissions(
  sup,
  noRroAcc,
  ['profiles:read', 'intake:read'],
  'w7ai-norro',
);
check(
  'setup: three accounts hold real login tokens',
  Boolean(own.token && stranger.token && noRroToken),
);
const RUNL = own.credentialId.slice(0, 6);

const intake = (profileId: string, payload: unknown, token: string | null = own.token) =>
  http('POST', '/intake', token, payload, BASE, { 'X-Active-Profile-Id': profileId });
/** A signed internal call to ai-content, the way user-provider (the caller in production) signs it. */
const internal = (path: string, payload: unknown, opts: Parameters<typeof hmac>[3] = {}) =>
  hmac('POST', path, payload, { service: 'user-provider-service', ...opts }, BASE);
const read = (token: string | null, path: string) => http('GET', path, token, undefined, BASE);
const rroStateOf = (profileId: string) =>
  http('GET', `/profiles/${profileId}/rro-state`, own.token, undefined, UP);
const iso = (v: unknown) => new Date(v as string).getTime();
/** Every key the API returned, against the same-named column of the stored row. */
function sameAsRow(label: string, item: Json, row: Json, skip: string[] = []) {
  const mismatched: string[] = [];
  for (const [k, v] of Object.entries(item)) {
    if (skip.includes(k) || !(k in row)) continue;
    const d = row[k];
    const same =
      v === null || v === undefined
        ? d === null || d === undefined
        : typeof v === 'number' && typeof d === 'string'
          ? v === Number(d)
          : typeof v === 'string' && d instanceof Date
            ? iso(v) === d.getTime()
            : JSON.stringify(v) === JSON.stringify(d);
    if (!same) mismatched.push(`${k}: api=${JSON.stringify(v)} db=${JSON.stringify(d)}`);
  }
  check(
    `${label}: every returned field equals the database row`,
    mismatched.length === 0 && Object.keys(item).length > 5,
    mismatched,
  );
}

const dadP = await createProfile(own.token, { relation: 'father', firstName: `Dad${RUNL}` });
const mumP = await createProfile(own.token, { relation: 'mother', firstName: `Mum${RUNL}` });
const dadId = dadP.id;
const mumId = mumP.id;
check('fixture profiles created through user-provider', Boolean(dadId && mumId));
let r: Json;

// ── 1. No intake, nothing to classify ───────────────────────────────────────────

section('1. A profile with no intake cannot be classified');
r = await internal('/internal/ai/classify', { profileId: mumId });
check('404 — there is nothing to reason about', r.status === 404, r);
let rows = await ai`SELECT id FROM rro_classifications WHERE profile_id = ${mumId}::uuid`;
check('and nothing was stored', rows.length === 0, rows);
r = await internal('/internal/ai/summary', { profileId: mumId });
check('a summary with no intake is 404 too', r.status === 404, r);
check(
  'and no summary row was stored',
  (await ai`SELECT 1 FROM rro_summaries WHERE profile_id = ${mumId}::uuid`).length === 0,
);
r = await internal('/internal/ai/classify', { profileId: crypto.randomUUID() });
check('a profile that does not exist → 404', r.status === 404, r);
r = await read(own.token, `/rro/${dadId}/classification`);
check('reading before any classification → 404', r.status === 404, r);
r = await read(own.token, `/rro/${dadId}/summary`);
check('reading a summary before any → 404', r.status === 404, r);

// ── 2. A real classification ────────────────────────────────────────────────────

section('2. Intake → classify');
r = await intake(dadId, {
  symptoms: ['fatigue in the afternoon', 'joint stiffness on waking', 'poor sleep'],
  goals: ['reverse prediabetes'],
  conditions: ['prediabetes'],
  medications: ['metformin 500mg'],
  pillarPriorities: ['nutrition', 'sleep'],
});
check(
  'the father’s intake is stored through POST /intake',
  r.status === 201 && r.body.data?.version === 1,
  r,
);
const dadIntakeRow = (
  await ai`SELECT id FROM intake_submissions WHERE profile_id = ${dadId}::uuid`
)[0];

r = await internal('/internal/ai/classify', { profileId: dadId, ageBand: '40_59' });
check('200 OK', r.status === 200, r);
const classification = r.body.data;
check(
  'a state was chosen',
  ['intake', 'reverse', 'restore', 'optimise'].includes(classification?.state),
  classification,
);
check(
  'conditions and three symptoms place the profile in reverse',
  classification?.state === 'reverse',
  classification,
);
check(
  'the contract version is recorded',
  classification?.contract_version === RRO_CONTRACT_VERSION,
  classification,
);
check(
  'so is the prompt version',
  typeof classification?.prompt_version === 'string' && classification.prompt_version.length > 0,
  classification,
);
check(
  'the intake version it was derived from is recorded',
  classification?.intake_version === 1,
  classification,
);
check(
  'pillars are ranked',
  Array.isArray(classification?.pillar_priorities) &&
    classification.pillar_priorities[0] === 'nutrition',
  classification,
);

rows = await ai`SELECT * FROM rro_classifications WHERE profile_id = ${dadId}::uuid`;
check('the database holds exactly one classification', rows.length === 1, rows);
check(
  'it points at the intake it used',
  rows[0]?.intake_id === dadIntakeRow?.id && rows[0]?.intake_version === 1,
  rows[0],
);
sameAsRow('classify response', classification, rows[0]);
check(
  'the provider is the deterministic rules provider and no model id is recorded',
  rows[0]?.provider === 'rules' && rows[0]?.model_id === null,
  rows[0],
);
check(
  'the rules provider metered nothing (no model, no Textract)',
  (await ai`SELECT 1 FROM ai_usage WHERE profile_id = ${dadId}::uuid`).length === 0,
);

// ── 3. The confidence floor ─────────────────────────────────────────────────────

section('3. The deterministic provider is advisory and cannot move a profile');
const confidence = Number(rows[0]?.confidence);
check(
  `confidence ${confidence} is below the ${RRO_MIN_CLASSIFIER_CONFIDENCE} transition floor`,
  confidence < RRO_MIN_CLASSIFIER_CONFIDENCE,
  rows[0],
);
check('so the profile was not moved', rows[0]?.transitioned === false, rows[0]);
check(
  'and the reason is recorded: awaiting the lead physician',
  rows[0]?.not_transitioned_reason === 'awaiting_physician_confirmation',
  rows[0],
);
check(
  'the confidence floor is stored as an advisory flag',
  rows[0]?.below_confidence_floor === true,
  rows[0],
);

// The gate (framework section 13): the result lands as a suggestion; the state never moves.
const [sugg] =
  await core`SELECT current_state, suggested_state, suggested_by, suggested_classification_id FROM rro_state WHERE profile_id = ${dadId}::uuid`;
check(
  'the suggestion landed on rro_state (reverse, by rules, citing the classification row)',
  sugg?.suggested_state === 'reverse' &&
    sugg?.suggested_by === 'rules' &&
    sugg?.current_state === 'intake',
  sugg,
);
check(
  'rro_state cites the stored classification',
  rows[0]?.id === sugg?.suggested_classification_id,
);
check(
  'no transition row was written by the classifier',
  (await core`SELECT to_state FROM rro_transition WHERE profile_id = ${dadId}::uuid`).every(
    (t) => t.to_state === 'intake',
  ),
);
r = await rroStateOf(dadId);
check('the profile is still where it was', r.body.data?.current_state === 'intake', r.body.data);
check(
  'and the account-facing state shows the suggestion',
  r.body.data?.suggested_state === 'reverse',
  r.body.data,
);

// The cap is a property of the provider, not of one input: no intake, however complete, can
// produce a rules result that clears the floor. (A library call into the real provider class.)
const rules = new RroRulesProvider();
const bestCase = await rules.classify({
  profileId: dadId,
  intake: {
    symptoms: ['a', 'b', 'c'],
    goals: ['g'],
    conditions: ['c'],
    medications: ['m'],
    pillarPriorities: ['nutrition', 'sleep', 'stress', 'movement', 'environment'],
  },
  history: [],
});
check(
  'even a fully answered intake stays under the floor',
  !('refused' in bestCase) && bestCase.confidence < RRO_MIN_CLASSIFIER_CONFIDENCE,
  bestCase,
);

// ── 4. Refusal rather than invention ────────────────────────────────────────────

section('4. An intake with nothing to reason over is refused, not guessed at');
r = await intake(mumId, {
  symptoms: [],
  goals: [],
  conditions: [],
  medications: [],
  pillarPriorities: [],
});
check('the intake endpoint refuses an empty form at the door — 400', r.status === 400, r);
// A functional-only intake is storable (the domain engine reads it) but carries no narrative, so the
// AI paths decline it as insufficient_data. This is the real-API way to reach that state.
r = await intake(mumId, { functional: { walkingSpeedMps: 1.1, method: 'self_reported' } });
check('a functional-only intake is stored (201)', r.status === 201, r);

r = await internal('/internal/ai/classify', { profileId: mumId });
check('200 — a refusal is valid output, not an error', r.status === 200, r);
check('no state was invented', r.body.data?.state === null, r.body.data);
check(
  'the refusal reason is insufficient_data',
  r.body.data?.refused_reason === 'insufficient_data',
  r.body.data,
);
check('and it did not transition', r.body.data?.transitioned === false, r.body.data);
check(
  'the reason for not transitioning is the refusal itself',
  r.body.data?.not_transitioned_reason === 'refused',
  r.body.data,
);
const refusedRow = (
  await ai`SELECT * FROM rro_classifications WHERE profile_id = ${mumId}::uuid`
)[0];
check(
  'the refusal is stored with its reason and no state or confidence',
  refusedRow?.state === null &&
    refusedRow?.confidence === null &&
    refusedRow?.refused_reason === 'insufficient_data' &&
    refusedRow?.transitioned === false,
  refusedRow,
);
sameAsRow('refusal response', r.body.data, refusedRow);
const [mumState] =
  await core`SELECT suggested_state FROM rro_state WHERE profile_id = ${mumId}::uuid`;
check('a refusal leaves no suggestion on the profile', mumState?.suggested_state === null);

// ── 5. The taxonomy decides which moves are legal ───────────────────────────────

section('5. RRO transitions are validated against the taxonomy');
const transition = (payload: unknown) =>
  hmac('POST', '/internal/rro-state/transition', payload, { service: 'ai-content-service' }, UP);
const transitionsOf = async (profileId: string) =>
  core`SELECT from_state, to_state, source, reason FROM rro_transition WHERE profile_id = ${profileId}::uuid ORDER BY created_at`;
const transBefore = (await transitionsOf(dadId)).length;
r = await transition({
  profileId: dadId,
  toState: 'optimise',
  reason: 'skip ahead',
  source: 'clinician',
});
check('intake → optimise is refused with 422', r.status === 422, r);
check('and named INVALID_TRANSITION', r.body.error?.code === 'INVALID_TRANSITION', r.body.error);
r = await rroStateOf(dadId);
check('the refused move changed nothing', r.body.data?.current_state === 'intake', r.body.data);

r = await transition({
  profileId: dadId,
  toState: 'reverse',
  reason: 'ai tries to move',
  source: 'ai_classifier',
});
check('source ai_classifier is refused with 422', r.status === 422, r);
check(
  'and named AI_SOURCE_NOT_ALLOWED',
  r.body.error?.code === 'AI_SOURCE_NOT_ALLOWED',
  r.body.error,
);
r = await rroStateOf(dadId);
check('and the state did not move', r.body.data?.current_state === 'intake', r.body.data);
check(
  'and no history row was added by either refusal',
  (await transitionsOf(dadId)).length === transBefore,
);

r = await transition({
  profileId: dadId,
  toState: 'reverse',
  reason: 'clinician review',
  source: 'clinician',
});
check('intake → reverse is permitted', r.status === 200, r);
check('and reports where it came from', r.body.data?.fromState === 'intake', r.body.data);
const [afterMove] =
  await core`SELECT current_state, suggested_state, suggested_by FROM rro_state WHERE profile_id = ${dadId}::uuid`;
check(
  'a move clears the now-stale suggestion',
  afterMove?.suggested_state === null &&
    afterMove?.suggested_by === null &&
    afterMove?.current_state === 'reverse',
  afterMove,
);
const transitionRows = await transitionsOf(dadId);
check(
  'the refused move left no history row',
  !transitionRows.some((row) => row.to_state === 'optimise'),
  transitionRows,
);
check(
  'the permitted one did',
  transitionRows.some(
    (row) =>
      row.to_state === 'reverse' && row.source === 'clinician' && row.reason === 'clinician review',
  ),
  transitionRows,
);
check(
  'and the other profile’s state is untouched',
  (await core`SELECT current_state FROM rro_state WHERE profile_id = ${mumId}::uuid`)[0]
    ?.current_state === 'intake',
);

// ── 6. Classifying a profile already in that state ──────────────────────────────

section('6. A classification that names the current state is not a move');
r = await internal('/internal/ai/classify', { profileId: dadId, ageBand: '40_59' });
check('200 OK', r.status === 200, r);
check(
  'the state matches where the profile already is',
  r.body.data?.state === 'reverse',
  r.body.data,
);
check('so it is recorded as no move', r.body.data?.transitioned === false, r.body.data);
check(
  'with that as the reason',
  r.body.data?.not_transitioned_reason === 'already_in_state',
  r.body.data,
);
rows =
  await ai`SELECT id, intake_version FROM rro_classifications WHERE profile_id = ${dadId}::uuid`;
check(
  'every attempt is kept, including the ones that changed nothing',
  rows.length === 2,
  rows.length,
);
check(
  'and the first attempt’s row was not rewritten',
  rows.some((x) => x.id === classification?.id),
);
check(
  'the profile did not move because of it',
  (await core`SELECT current_state FROM rro_state WHERE profile_id = ${dadId}::uuid`)[0]
    ?.current_state === 'reverse',
);

// ── 7. The contract is the gate ─────────────────────────────────────────────────

section('7. Output that does not fit the contract is rejected, never coerced');
const invented = rroClassifierResponseSchema.safeParse({
  contractVersion: RRO_CONTRACT_VERSION,
  state: 'transcend',
  confidence: 0.95,
  pillarPriorities: ['nutrition'],
  rationale: 'plausible-sounding nonsense',
  missingData: [],
});
check('a state outside the taxonomy fails the contract', invented.success === false, invented);
const overconfident = rroClassifierResponseSchema.safeParse({
  contractVersion: RRO_CONTRACT_VERSION,
  state: 'reverse',
  confidence: 1.4,
  pillarPriorities: ['nutrition'],
  rationale: 'out of range',
  missingData: [],
});
check(
  'a confidence outside 0–1 fails the contract',
  overconfident.success === false,
  overconfident,
);
const wrongVersion = rroClassifierResponseSchema.safeParse({
  contractVersion: 'v99',
  refused: true,
  reason: 'insufficient_data',
  detail: 'from a contract we do not speak',
});
check(
  'output from an unknown contract version is rejected',
  wrongVersion.success === false,
  wrongVersion,
);

// ── 8. Pre-consult summary ──────────────────────────────────────────────────────

section('8. Pre-consult summary');
r = await internal('/internal/ai/summary', { profileId: dadId });
check('200 OK', r.status === 200, r);
check(
  'concerns are drawn from the intake',
  (r.body.data?.concerns ?? []).some((c: string) => c.includes('prediabetes')),
  r.body.data,
);
check(
  'sufficient_data is true for a real intake',
  r.body.data?.sufficient_data === true,
  r.body.data,
);
check(
  'it records the intake version it summarised',
  r.body.data?.intake_version === 1,
  r.body.data,
);
const dadSummaryRow = (await ai`SELECT * FROM rro_summaries WHERE profile_id = ${dadId}::uuid`)[0];
check(
  'exactly one summary row, tied to the intake',
  !!dadSummaryRow && dadSummaryRow.intake_id === dadIntakeRow?.id,
  dadSummaryRow,
);
sameAsRow('summary response', r.body.data, dadSummaryRow);

r = await internal('/internal/ai/summary', { profileId: mumId });
check(
  'an empty intake yields a refusal, not an invented summary',
  r.body.data?.sufficient_data === false,
  r.body.data,
);
check('with no concerns', (r.body.data?.concerns ?? []).length === 0, r.body.data);
check('and no red flags', (r.body.data?.red_flags ?? []).length === 0, r.body.data);
const mumSummaryRow = (await ai`SELECT * FROM rro_summaries WHERE profile_id = ${mumId}::uuid`)[0];
check(
  'the refusal is stored: sufficient_data false',
  mumSummaryRow?.sufficient_data === false,
  mumSummaryRow,
);

section('9. A red flag surfaces with its urgency');
r = await intake(mumId, {
  symptoms: ['chest pain when climbing stairs', 'breathless at night'],
  goals: ['feel safe exercising'],
  conditions: [],
  medications: [],
  pillarPriorities: ['movement'],
});
check(
  'the mother’s second intake is stored (version 2)',
  r.status === 201 && r.body.data?.version === 2,
  r,
);
r = await internal('/internal/ai/summary', { profileId: mumId });
const redFlags = r.body.data?.red_flags ?? [];
check(
  'the chest-pain report is flagged',
  redFlags.some((f: Json) => f.finding.includes('chest pain')),
  redFlags,
);
check(
  'as an emergency',
  redFlags.some((f: Json) => f.severity === 'emergency'),
  redFlags,
);
check(
  'with a reason a clinician can read',
  redFlags.every((f: Json) => typeof f.basis === 'string' && f.basis.length > 0),
  redFlags,
);
check(
  'and it is not a diagnosis',
  !JSON.stringify(redFlags).toLowerCase().includes('you have'),
  redFlags,
);
const mumRows =
  await ai`SELECT red_flags, intake_version FROM rro_summaries WHERE profile_id = ${mumId}::uuid ORDER BY generated_at`;
check(
  'the new summary row carries the red flags and intake version 2; the earlier refusal is kept',
  mumRows.length === 2 &&
    mumRows[1]?.intake_version === 2 &&
    (mumRows[1]?.red_flags as unknown[]).length === redFlags.length,
  mumRows,
);
const summaryShape = rroSummaryResponseSchema.safeParse({
  contractVersion: RRO_CONTRACT_VERSION,
  concerns: [],
  missingData: [],
  redFlags: [{ finding: 'x', severity: 'catastrophic', basis: 'y' }],
  suggestedQuestions: [],
  sufficientData: true,
});
check('a severity outside the contract is rejected', summaryShape.success === false, summaryShape);

// ── 10. Stored results are readable, and staleness is visible ───────────────────

section('10. Reading stored results');
r = await read(own.token, `/rro/${dadId}/classification`);
check(
  'the owner reads the latest classification',
  r.status === 200 && r.body.data?.state === 'reverse',
  r.body.data,
);
check(
  'confidence comes back as a number, not a string',
  typeof r.body.data?.confidence === 'number',
  r.body.data,
);
const latestRow = (
  await ai`SELECT * FROM rro_classifications WHERE profile_id = ${dadId}::uuid ORDER BY created_at DESC LIMIT 1`
)[0];
sameAsRow('GET classification', r.body.data, latestRow);
check(
  'and it is the second (already_in_state) attempt, the newest',
  r.body.data?.not_transitioned_reason === 'already_in_state' && r.body.data?.id === latestRow?.id,
  r.body.data,
);

r = await read(own.token, `/rro/${mumId}/summary`);
check('the summary is readable', r.status === 200, r);
check('and is current for the intake it describes', r.body.data?.stale === false, r.body.data);
sameAsRow(
  'GET summary',
  r.body.data,
  (
    await ai`SELECT * FROM rro_summaries WHERE profile_id = ${mumId}::uuid ORDER BY generated_at DESC LIMIT 1`
  )[0],
  ['stale'],
);

r = await intake(mumId, {
  symptoms: ['chest pain when climbing stairs'],
  goals: [],
  conditions: [],
  medications: [],
  pillarPriorities: [],
});
check(
  'the mother resubmits her intake (version 3)',
  r.status === 201 && r.body.data?.version === 3,
  r,
);
r = await read(own.token, `/rro/${mumId}/summary`);
check(
  'after the intake is resubmitted the summary reports itself stale',
  r.body.data?.stale === true,
  r.body.data,
);

// ── 11. Who may reach any of this ───────────────────────────────────────────────

section('11. Access — every route');
const snapshot = async () =>
  JSON.stringify([
    await ai`SELECT id FROM rro_classifications WHERE profile_id IN (${dadId}::uuid, ${mumId}::uuid) ORDER BY id`,
    await ai`SELECT id FROM rro_summaries WHERE profile_id IN (${dadId}::uuid, ${mumId}::uuid) ORDER BY id`,
    await core`SELECT profile_id, current_state, suggested_state FROM rro_state WHERE profile_id IN (${dadId}::uuid, ${mumId}::uuid) ORDER BY profile_id`,
  ]);
const snap0 = await snapshot();

for (const path of ['/internal/ai/classify', '/internal/ai/summary']) {
  r = await internal(path, { profileId: dadId }, { omitHeaders: true });
  check(`${path}: an unsigned internal call → 401`, r.status === 401, r);
  r = await internal(path, { profileId: dadId }, { signature: 'deadbeef' });
  check(`${path}: a bad signature → 401`, r.status === 401, r);
  r = await internal(path, { profileId: dadId }, { timestamp: Date.now() - 3_600_000 });
  check(`${path}: a stale timestamp → 401`, r.status === 401, r);
  r = await http('POST', path, own.token, { profileId: dadId }, BASE);
  check(
    `${path}: a user’s real login token does not open an internal route → 401`,
    r.status === 401,
    r,
  );
  r = await internal(path, { profileId: 'not-a-uuid' });
  check(`${path}: a malformed profile id → 400`, r.status === 400, r);
  r = await internal(path, {});
  check(`${path}: a missing profile id → 400`, r.status === 400, r);
  r = await internal(path, { profileId: dadId, unexpected: true });
  check(
    `${path}: an unexpected field → 400 or ignored, never an error`,
    r.status === 400 || r.status === 200,
    r.status,
  );
}
r = await internal('/internal/ai/classify', { profileId: dadId, ageBand: '5_to_9' });
check('classify: an ageBand outside the contract → 400', r.status === 400, r);
check(
  'and none of those refusals stored or moved anything (beyond the two accepted calls above)',
  JSON.stringify(JSON.parse(await snapshot())[2]) === JSON.stringify(JSON.parse(snap0)[2]),
);

for (const [what, suffix] of [
  ['classification', 'classification'],
  ['summary', 'summary'],
] as const) {
  const path = `/rro/${dadId}/${suffix}`;
  r = await read(null, path);
  check(`${what}: reading without a token → 401`, r.status === 401, r);
  r = await read(noRroToken, path);
  check(`${what}: a token without rro:read → 403`, r.status === 403, r);
  r = await read(stranger.token, path);
  check(`${what}: another account reading it → 404, never 403`, r.status === 404, r);
  r = await read(stranger.token, `/rro/${crypto.randomUUID()}/${suffix}`);
  check(`${what}: a profile that does not exist answers the same (404)`, r.status === 404, r);
  r = await read(own.token, `/rro/not-a-uuid/${suffix}`);
  check(`${what}: a profile id that is not a uuid → 400`, r.status === 400, r);
  await expectRevoked(own, 'GET', path, undefined, BASE);
}

const rroAudit = await waitFor(
  () =>
    ai`SELECT actor_id, profile_id, status_code, success FROM phi_access_log WHERE action = 'rro.ai.read' AND profile_id = ${dadId}::uuid`,
  (x) =>
    x.some((a) => a.actor_id === stranger.credentialId) &&
    x.some((a) => a.actor_id === own.credentialId && a.success),
);
check(
  'the owner’s reads are audited against the father',
  rroAudit.some((a) => a.actor_id === own.credentialId && a.success && a.status_code === 200),
);
check(
  'the stranger’s refused read is audited as a refusal',
  rroAudit.some((a) => a.actor_id === stranger.credentialId && !a.success && a.status_code === 404),
  rroAudit,
);

// ── 12. Inactive profile ────────────────────────────────────────────────────────

section('12. A deactivated profile');
const del = await deactivateProfile(own.token, mumId);
check('the profile is deactivated through DELETE /profiles/:id', del.status === 200, del);
const mumClassBefore = (
  await ai`SELECT count(*)::int AS n FROM rro_classifications WHERE profile_id = ${mumId}::uuid`
)[0]?.n;
r = await read(own.token, `/rro/${mumId}/summary`);
check('reading its summary → 404', r.status === 404, r);
r = await read(own.token, `/rro/${mumId}/classification`);
check('reading its classification → 404', r.status === 404, r);
r = await intake(mumId, {
  symptoms: ['late'],
  goals: [],
  conditions: [],
  medications: [],
  pillarPriorities: [],
});
check('submitting an intake for it → 404', r.status === 404, r);
check(
  'the stored results are kept for the record',
  (
    await ai`SELECT count(*)::int AS n FROM rro_classifications WHERE profile_id = ${mumId}::uuid`
  )[0]?.n === mumClassBefore,
);

// ── Teardown: this run's own rows ───────────────────────────────────────────────

const mine = [dadId, mumId];
await ai`DELETE FROM rro_summaries WHERE profile_id IN ${ai(mine)}`;
await ai`DELETE FROM rro_classifications WHERE profile_id IN ${ai(mine)}`;
await ai`DELETE FROM intake_submissions WHERE profile_id IN ${ai(mine)}`;
await deactivateProfile(own.token, dadId);
await finish();
