/**
 * Outcome-review narrative through the real routes (P-W13-1). Framework section 12 step 9
 * (review, adjust and optimise); diagram "9 Review, adjust & optimise".
 *
 * Zero mock, zero stub, zero seeding (prep/testing/README.md): accounts, providers, the care team,
 * profiles, intake, the domain classification, the lead's confirmation (which sets each domain's
 * baseline), the care plan, the check-ins and the recorded outcome all go through the real routes
 * with real login tokens. Direct SQL is READ-ONLY verification, the append-only trigger probe, the
 * reference data seed (marker -> domain map; the product creates it by seed, not by API) and the
 * cleanup of this run's own ai_usage rows. The outcome row is written by the real internal route
 * `POST /internal/outcomes/compute`, HMAC-signed the way a calling service signs it.
 *
 * Provider: this suite runs the RULES narrative against the running ai-content (RRO_AI_PROVIDER
 * rules). The model-answered path can only be shown by a paid run (plan/rro/real-pipeline.md). The
 * model that cannot be reached is run IN-PROCESS with the REAL Bedrock SDK client pointed at a dead
 * local port (ai-content's boot refuses RRO_AI_PROVIDER=bedrock unless the STS guard passes, and
 * the guard is not bypassed), exactly like care-plan-draft-fallback.e2e.ts. Nothing here signs an
 * AWS request.
 *
 * Needs auth, user-provider, ai-content (REPORT_OCR_PROVIDER=fake is fine), Redis (w7redis).
 *
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3221 USER_PROVIDER_URL=http://localhost:3222 \
 *   USER_PROVIDER_SERVICE_URL=http://localhost:3222 TEST_BASE_URL=http://localhost:3224 \
 *   bun run apps/ai-content-service/test/outcome-narrative.e2e.ts
 */
import crypto from 'node:crypto';

// Before anything reads config or builds a client. The toolkit reads TEST_BASE_URL as "the
// service under test" for user-provider calls; here that is ai-content, so it is kept aside.
const AIB = process.env.TEST_BASE_URL ?? 'http://localhost:3004';
process.env.TEST_BASE_URL = process.env.USER_PROVIDER_URL ?? 'http://localhost:3002';
process.env.AWS_ENDPOINT_URL = 'http://127.0.0.1:9';
process.env.AWS_ACCESS_KEY_ID = 'AKIAEXAMPLEDEADLOCAL';
process.env.AWS_SECRET_ACCESS_KEY = 'dead-local-secret-not-real';
process.env.AWS_SHARED_CREDENTIALS_FILE = '/nonexistent/credentials';
process.env.AWS_CONFIG_FILE = '/nonexistent/config';
process.env.AWS_EC2_METADATA_DISABLED = 'true';

const {
  AUTH,
  UP,
  RUN,
  addTeamMember,
  check,
  claims,
  clearRateLimit,
  core,
  createProfile,
  db,
  deactivateProfile,
  expectRevoked,
  finish,
  hmac,
  http,
  loginSuperAdmin,
  makeAdmin,
  makeProvider,
  register,
  requireServices,
  section,
  waitFor,
  withPermissions,
  withUrgentLine,
} = await import('../../../testing/real-api.js');
const { config } = await import('../src/config/index.js');
const { seedRroDomain } = await import('../src/db/seed-rro-domain.js');
const { BedrockNarrativeGenerator } = await import(
  '../src/services/outcome-narrative/bedrock-generator.js'
);
const { OutcomeNarrativeService } = await import('../src/services/outcome-narrative/service.js');
const { validateNarrative } = await import('../src/services/outcome-narrative/validator.js');
const { toNarrativeInput } = await import(
  '../src/services/outcome-narrative/user-provider-client.js'
);
// biome-ignore lint/suspicious/noExplicitAny: parsed JSON in a test helper
type Json = any;

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
  ['ai-content', AIB],
]);
if (config.USER_PROVIDER_SERVICE_URL !== UP) {
  console.error(
    `USER_PROVIDER_SERVICE_URL (${config.USER_PROVIDER_SERVICE_URL}) must equal the user-provider under test (${UP})`,
  );
  process.exit(1);
}
const ai = db('AI_CONTENT_DATABASE_URL');

const ai$ = (method: string, path: string, token?: string | null, body?: unknown, h = {}) =>
  http(method, path, token, body, AIB, h);
const NARR = (pid: string) => `/profiles/${pid}/outcome-review/narrative`;
const LIST = (pid: string) => `/profiles/${pid}/outcome-review/narratives`;
const REVIEW = (pid: string) => `/profiles/${pid}/outcome-review`;
const gen = (token: string | null, pid: string) => ai$('POST', NARR(pid), token);
const RL = 'outcome.narrative';
const DAY = 86_400_000;
const utc = (offsetDays = 0) => new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);

/** Key-order-insensitive form: jsonb stores keys in its own order. */
const canon = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canon)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, x]) => [k, canon(x)]),
        )
      : v;
const same = (a: unknown, b: unknown) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

/** Independent of the app's validator: no drug/dose/diagnosis/decision wording in any narrative. */
const FORBIDDEN =
  /metformin|insulin|\b\d+\s?(mg|mcg|iu|units?)\b|tablet|capsule|\bdose|prescrib|diagnos|\bcure/i;

const PLAN = {
  title: 'Daily movement and breathing',
  summary: 'Low-impact routine.',
  items: [
    {
      item_key: 'morning_walk',
      label: 'Morning walk',
      category: 'movement',
      frequency: 'daily',
      target_count: 1,
      instructions: '20 minutes, flat ground.',
    },
    {
      item_key: 'breathing_session',
      label: 'Breathing session',
      frequency: 'custom',
      target_count: 5,
    },
  ],
};

const profileIds: string[] = [];
const phiRows = async (pid: string, action = 'outcome_narrative.access') =>
  ai`SELECT * FROM phi_access_log WHERE profile_id = ${pid}::uuid AND action = ${action} ORDER BY occurred_at, id`;
const logRows = (pid: string) =>
  ai`SELECT * FROM outcome_narratives_log WHERE profile_id = ${pid}::uuid ORDER BY created_at, id`;
const usageRows = (pid: string) =>
  ai`SELECT * FROM ai_usage WHERE profile_id = ${pid}::uuid AND purpose = 'outcome_narrative'`;
/** Rows of user-provider the narrative must never touch. */
const upState = async (pid: string) => ({
  rro_state: await core`SELECT * FROM rro_state WHERE profile_id = ${pid}::uuid`,
  rro_transition:
    await core`SELECT id FROM rro_transition WHERE profile_id = ${pid}::uuid ORDER BY id`,
  care_plans: await core`SELECT * FROM care_plans WHERE profile_id = ${pid}::uuid ORDER BY id`,
  care_outcome_review:
    await core`SELECT id FROM care_outcome_review WHERE profile_id = ${pid}::uuid ORDER BY id`,
  reassessment_trigger:
    await core`SELECT * FROM reassessment_trigger WHERE profile_id = ${pid}::uuid ORDER BY id`,
  care_team_member:
    await core`SELECT * FROM care_team_member WHERE profile_id = ${pid}::uuid ORDER BY id`,
  care_team_audit:
    await core`SELECT id FROM care_team_audit WHERE profile_id = ${pid}::uuid ORDER BY id`,
  profile_outcome:
    await core`SELECT id FROM profile_outcome WHERE profile_id = ${pid}::uuid ORDER BY id`,
});

try {
  await seedRroDomain(); // reference data the product never creates through an API

  // ── Setup: every actor through the real API ─────────────────────────────────────
  section('setup through real routes');
  const superToken = await loginSuperAdmin();
  const A = await register('owner', 'w13on'); // account holder of dad / mum / gone
  const B = await register('stranger', 'w13on'); // account holder of bProfile
  const C = await register('noperm', 'w13on');
  const O2 = await register('owner2', 'w13on'); // an owner who ALSO holds outcome_review:read
  const admin = await makeAdmin('admin', 'w13on');
  const P1 = await makeProvider('lead', 'w13on', { superToken }); // lead of dad / mum / gone / o2Profile
  const P2 = await makeProvider('outsider', 'w13on', { superToken }); // no membership on dad
  const P3 = await makeProvider('nutrition', 'w13on', { superToken }); // nutrition member of dad
  const P4 = await makeProvider('revoked', 'w13on', { superToken }); // member of dad, logs out
  const P5 = await makeProvider('bLead', 'w13on', { superToken }); // lead of bProfile
  const P6 = await makeProvider('coachRestricted', 'w13on', { superToken }); // coach seat, token lacks care_plan:write
  const P7 = await makeProvider('leadRestricted', 'w13on', { superToken }); // lead seat, token lacks care_plan:write
  const noPermToken = await withPermissions(superToken, C, ['profiles:read'], 'w13on');
  check(
    'provider token carries outcome_review:read; owner and noperm do not',
    claims(P1.token).permissions.includes('outcome_review:read') &&
      !claims(A.token).permissions.includes('outcome_review:read') &&
      !claims(noPermToken).permissions.includes('outcome_review:read'),
  );

  const dadId = (await createProfile(A.token, 'Dad')).id;
  const mumId = (await createProfile(A.token, { relation: 'mother', firstName: `Mum-${RUN}` })).id;
  const goneId = (await createProfile(A.token, { relation: 'mother', firstName: `Gone-${RUN}` }))
    .id;
  const bProfile = (await createProfile(B.token, 'Bee')).id;
  const o2Profile = (await createProfile(O2.token, 'Oak')).id;
  const teamId = (await createProfile(A.token, { relation: 'father', firstName: `Team-${RUN}` }))
    .id;
  profileIds.push(dadId, mumId, goneId, bProfile, o2Profile, teamId);
  await addTeamMember(dadId, P1, 'lead', admin.token, A.token);
  await addTeamMember(dadId, P3, 'nutrition', P1.token, A.token);
  await addTeamMember(dadId, P4, 'doctor', P1.token, A.token);
  await addTeamMember(mumId, P1, 'lead', admin.token, A.token);
  await addTeamMember(goneId, P1, 'lead', admin.token, A.token);
  await addTeamMember(bProfile, P5, 'lead', admin.token, B.token);
  await addTeamMember(o2Profile, P1, 'lead', admin.token, O2.token);
  await addTeamMember(teamId, P7, 'lead', admin.token, A.token);
  await addTeamMember(teamId, P6, 'coach', P7.token, A.token);
  // Roles replaced by a custom role holding ONLY the read permission: the seats stay, the
  // care_plan:write permission goes. (Seed gives it to every provider, so this is the only way
  // to build a member without it through the real role routes.)
  const coachToken = await withPermissions(
    superToken,
    P6.account,
    ['outcome_review:read'],
    'w13on',
  );
  const leadNoWriteToken = await withPermissions(
    superToken,
    P7.account,
    ['outcome_review:read'],
    'w13on',
  );
  check(
    'restricted seats: outcome_review:read yes, care_plan:write no',
    [coachToken, leadNoWriteToken].every(
      (t) =>
        claims(t).permissions.includes('outcome_review:read') &&
        !claims(t).permissions.includes('care_plan:write'),
    ) && claims(P1.token).permissions.includes('care_plan:write'),
  );
  const del = await deactivateProfile(A.token, goneId);
  check('owner deactivates a profile (inactive-profile case)', del.status === 200, del.body);
  // O2 keeps its profile, but its token now carries outcome_review:read only: the permission
  // check passes, so a refusal can only come from the seat check in user-provider.
  const ownerPermToken = await withPermissions(superToken, O2, ['outcome_review:read'], 'w13on');
  check(
    'owner2 token holds outcome_review:read',
    claims(ownerPermToken).permissions.includes('outcome_review:read'),
  );

  // ── 1. Refusals before any evidence exists ──────────────────────────────────────
  section('1. negative matrix (nothing is written)');
  await clearRateLimit(RL, P1.account.credentialId);
  const logsBefore = (await logRows(dadId)).length;
  const upBefore = JSON.stringify(await upState(dadId));
  let r = await gen(null, dadId);
  check('no token -> 401', r.status === 401, r.body);
  r = await gen('not.a.token', dadId);
  check('garbage token -> 401', r.status === 401, r.body);
  r = await gen(noPermToken, dadId);
  check('role without outcome_review:read -> 403', r.status === 403, r.body);
  r = await gen(A.token, dadId);
  check(
    'account holder (owner of the profile) -> 403, never a narrative',
    r.status === 403,
    r.body,
  );
  r = await gen(ownerPermToken, o2Profile);
  check(
    'an owner who HOLDS outcome_review:read is still refused by the seat check -> 403',
    r.status === 403 && r.body?.error?.code === 'FORBIDDEN',
    r.body,
  );
  r = await gen(B.token, dadId);
  check("another account's holder (no permission) -> 403", r.status === 403, r.body);
  r = await gen(ownerPermToken, dadId);
  check("a permitted account that owns another profile, on dad's -> 404", r.status === 404, r.body);
  r = await gen(P2.token, dadId);
  check('provider without a seat -> 404', r.status === 404, r.body);
  r = await gen(P1.token, bProfile);
  check(
    "cross-tenant: lead of dad's team on another account's profile -> 404",
    r.status === 404,
    r.body,
  );
  r = await gen(P5.token, dadId);
  check('cross-tenant: lead of another account on dad -> 404', r.status === 404, r.body);
  r = await gen(P1.token, crypto.randomUUID());
  check('unknown profile -> 404', r.status === 404, r.body);
  r = await gen(P1.token, goneId);
  check('deactivated profile -> 404', r.status === 404, r.body);
  r = await gen(P1.token, 'not-a-uuid');
  check('malformed profile id -> 400', r.status === 400, r.body);
  r = await ai$('PUT', NARR(dadId), P1.token);
  check('wrong method (PUT) -> 404', r.status === 404, r.status);
  r = await gen(P1.token, mumId);
  check(
    'lead on a profile with nothing classified -> 422 INSUFFICIENT_DATA (refuse rather than invent)',
    r.status === 422 && r.body?.error?.code === 'INSUFFICIENT_DATA',
    r.body,
  );
  r = await gen(P1.token, dadId);
  check(
    'dad before any classification -> 422 INSUFFICIENT_DATA',
    r.status === 422 && r.body?.error?.code === 'INSUFFICIENT_DATA',
    r.body,
  );
  check(
    'none of those wrote a log row, a usage row, or touched user-provider state',
    (await logRows(dadId)).length === logsBefore &&
      (await logRows(mumId)).length === 0 &&
      (await usageRows(dadId)).length === 0 &&
      JSON.stringify(await upState(dadId)) === upBefore,
  );
  const deniedPhi = await waitFor(
    () => phiRows(dadId),
    (x) => x.length >= 4,
  );
  check(
    'refusals are audited too: 403 and 404 rows against dad, none successful',
    deniedPhi.length >= 4 &&
      deniedPhi.every((x: Json) => x.success === false) &&
      deniedPhi.some((x: Json) => x.status_code === 403) &&
      deniedPhi.some((x: Json) => x.status_code === 404),
    deniedPhi.map((x: Json) => x.status_code),
  );

  // 429: the limit counts every request from the account, refusals included.
  await clearRateLimit(RL, C.credentialId);
  const statuses: number[] = [];
  for (let i = 0; i < 8; i++) statuses.push((await gen(noPermToken, dadId)).status);
  check(
    'rate limit: 6 per minute per account, then 429',
    statuses.slice(0, 6).every((s) => s === 403) && statuses[6] === 429 && statuses[7] === 429,
    statuses,
  );
  const limited = await gen(noPermToken, dadId);
  check(
    '429 carries the RATE_LIMITED code',
    limited.body?.error?.code === 'RATE_LIMITED',
    limited.body,
  );
  await clearRateLimit(RL, C.credentialId);

  // ── 2. Evidence through the real routes ─────────────────────────────────────────
  section('2. evidence: intake, classification, lead confirmation, plan, check-ins, outcome');
  const intakeRes = await ai$(
    'POST',
    '/intake',
    A.token,
    {
      symptoms: ['bloating', 'zq-private-symptom'],
      conditions: ['type 2 diabetes'],
      medications: ['metformin 500 mg'],
      goals: ['reverse diabetes'],
    },
    { 'X-Active-Profile-Id': dadId },
  );
  check('POST /intake -> 201', intakeRes.status === 201, intakeRes.body);
  const cls = await ai$('POST', `/profiles/${dadId}/rro/domain-classification`, A.token);
  check('real domain classification (200)', cls.status === 200, cls.body);
  const classificationId = cls.body?.data?.id as string;
  const scored = Object.entries(
    (cls.body?.data?.classification?.domains ?? {}) as Record<string, Json>,
  )
    .filter(([, d]) => d.status !== 'insufficient_data')
    .map(([name, d]) => ({ name, status: d.status as string, score: d.score as number }));
  check('the classification scored at least two domains', scored.length >= 2, scored);
  const [dWorse, dBetter, ...dRest] = scored;

  // The lead's confirmation sets each domain's baseline (never overwritten later). One baseline is
  // set better than today (-> worse), one worse than today (-> improved); the rest stay as scored
  // (-> unchanged). Overrides are the lead's own statuses, the documented way to say so.
  const baselineWorse = dWorse?.status === 'optimise' ? 'restore' : 'optimise';
  const baselineBetter = dBetter?.status === 'acute' ? 'reverse' : 'acute';
  r = await http('POST', `/profiles/${dadId}/rro-state/confirm`, P1.token, {
    state: 'reverse',
    classificationId,
    domains: [
      { domain: dWorse?.name, status: baselineWorse, score: baselineWorse === 'optimise' ? 1 : 2 },
      { domain: dBetter?.name, status: baselineBetter, score: baselineBetter === 'acute' ? 4 : 3 },
    ],
    reason: 'First review: baselines recorded.',
  });
  check(
    'lead confirms Reverse with the classification and baselines (200)',
    r.status === 200,
    r.body,
  );

  r = await http('POST', `/profiles/${dadId}/care-plans`, P1.token, withUrgentLine(PLAN));
  check('lead drafts a care plan (201)', r.status === 201, r.body);
  const planId = r.body?.data?.id as string;
  r = await http('POST', `/profiles/${dadId}/care-plans/${planId}/approve`, P1.token);
  check('lead approves it (200)', r.status === 200, r.body);
  for (const [i, off] of [0, -1, -2].entries()) {
    r = await http('POST', `/profiles/${dadId}/check-ins`, A.token, {
      check_in_date: utc(off),
      entries: [{ item_key: 'morning_walk', done_count: i === 2 ? 0 : 1 }],
      wellbeing_score: 4,
    });
    check(`owner submits check-in ${i + 1} (201)`, r.status === 201, r.body);
  }
  r = await hmac(
    'POST',
    '/internal/outcomes/compute',
    { periodStart: utc(-27), periodEnd: utc(0), profileId: dadId },
    { service: 'scheduler' },
  );
  check(
    'outcome row computed through the real internal route (200)',
    r.status === 200 && r.body?.data?.created === 1,
    r.body,
  );

  // What the care team sees, read independently of the narrative route.
  const rv = (await http('GET', REVIEW(dadId), P1.token)).body?.data as Json;
  check(
    'the outcome review shows worse, improved and unchanged domains (the story under test)',
    rv?.domains?.some((d: Json) => d.trend_vs_baseline === 'worse') &&
      rv?.domains?.some((d: Json) => d.trend_vs_baseline === 'improved'),
    rv?.domains,
  );

  // ── 3. The narrative (rules provider) ───────────────────────────────────────────
  section('3. lead writes a narrative');
  await clearRateLimit(RL, P1.account.credentialId);
  const upBefore3 = JSON.stringify(await upState(dadId));
  const t0 = Date.now();
  r = await gen(P1.token, dadId);
  check('201', r.status === 201 && r.body?.success === true, r.body);
  const d = r.body?.data as Json;
  check(
    'response: id, profile, provider rules, no model, rules prompt label, no fallback fields, notice',
    Boolean(d?.id) &&
      d.profile_id === dadId &&
      d.provider === 'rules' &&
      d.modelId === null &&
      d.promptVersion === 'outcome-narrative-rules-1' &&
      d.fallbackFrom === undefined &&
      d.fallbackReason === undefined &&
      typeof d.notice === 'string' &&
      d.notice.includes('not a decision'),
    d,
  );
  const n = d?.narrative as Json;
  check(
    'contract outcome-narrative-v1 with summary, domain_notes, discussion_points',
    n?.contract === 'outcome-narrative-v1' &&
      typeof n.summary === 'string' &&
      Array.isArray(n.domain_notes) &&
      Array.isArray(n.discussion_points) &&
      n.discussion_points.length >= 1 &&
      Object.keys(n).sort().join() === 'contract,discussion_points,domain_notes,summary',
    Object.keys(n ?? {}),
  );

  console.log('  content matches the review');
  check(
    "one domain note per reviewed domain, same order, change = the review's trend_vs_baseline",
    n.domain_notes.length === rv.domains.length &&
      rv.domains.every(
        (x: Json, i: number) =>
          n.domain_notes[i].domain === x.domain &&
          n.domain_notes[i].change === (x.trend_vs_baseline ?? 'unknown'),
      ),
    {
      notes: n.domain_notes.map((x: Json) => [x.domain, x.change]),
      review: rv.domains.map((x: Json) => [x.domain, x.trend_vs_baseline]),
    },
  );
  check(
    'the worse and the improved domain are named in their notes with the figures',
    n.domain_notes.some((x: Json) => x.change === 'worse' && x.text.includes(baselineWorse)) &&
      n.domain_notes.some((x: Json) => x.change === 'improved' && x.text.includes(baselineBetter)),
    n.domain_notes,
  );
  check(
    'summary carries the adherence figure from the review',
    rv.adherence.overall_pct === null
      ? n.summary.includes('not measured')
      : n.summary.includes(`${rv.adherence.overall_pct}%`),
    { summary: n.summary, adherence: rv.adherence },
  );
  check(
    'summary reflects the transition review outcome',
    (rv.transition_review.outcome === 'criteria_not_met' && n.summary.includes('not met yet')) ||
      (rv.transition_review.outcome === 'meets_suggested_criteria' &&
        n.summary.includes('criteria')) ||
      rv.transition_review.outcome === 'step_back_suggested' ||
      rv.transition_review.outcome === 'insufficient_data' ||
      rv.transition_review.outcome === 'no_change' ||
      rv.transition_review.unavailable === true,
    { outcome: rv.transition_review, summary: n.summary },
  );
  check(
    'open red flags in the review are in the summary (or there are none)',
    rv.open_red_flags.length === 0 || n.summary.includes('open red'),
    { flags: rv.open_red_flags.length, summary: n.summary },
  );
  check(
    'the worse domain is a discussion point',
    n.discussion_points.some((p: string) =>
      p.includes(String(dWorse?.name).replaceAll('_', ' ')),
    ) || dWorse === undefined,
    n.discussion_points,
  );
  check(
    'the app validator accepts what the route returned (independent re-validation)',
    validateNarrative(n, toNarrativeInput(rv)).ok,
  );
  // The fixed notice says "not a diagnosis" on purpose; the narrative itself must not.
  const everything = JSON.stringify(n);
  check(
    'no medicine, dose, diagnosis or cure wording anywhere (the intake held "metformin 500 mg")',
    !FORBIDDEN.test(everything),
    everything.match(FORBIDDEN),
  );
  check(
    'intake text and the profile name are not echoed',
    !everything.includes('zq-private-symptom') && !everything.includes(RUN.toUpperCase()),
  );
  check(
    'no decision wording: it states no stage, plan or team change as done',
    !/\b(has|have|was|were)\s+(been\s+)?(moved|transitioned|discharged|approved)\b/i.test(
      everything,
    ),
  );
  check(
    'lengths within the contract caps',
    n.summary.length <= 700 && n.discussion_points.length <= 6,
  );

  console.log('  database');
  const rows = await logRows(dadId);
  const row = rows.at(-1) as Json;
  check(
    'exactly one new outcome_narratives_log row',
    rows.length === 1 && row.id === d.id,
    rows.length,
  );
  check(
    'row equals the response: profile, requester (lead credential), provider, model null, prompt label',
    row.profile_id === dadId &&
      row.requested_by_auth_id === P1.account.credentialId &&
      row.provider === 'rules' &&
      row.model_id === null &&
      row.prompt_version === d.promptVersion &&
      row.fallback_from === null &&
      row.fallback_reason === null,
    row,
  );
  check('stored narrative jsonb equals the response narrative', same(row.narrative, d.narrative));
  check(
    'created_at is this request',
    Math.abs(new Date(row.created_at).getTime() - Date.now()) < 60_000 &&
      new Date(row.created_at).getTime() >= t0 - 2000 &&
      new Date(d.created_at).getTime() === new Date(row.created_at).getTime(),
    { row: row.created_at, resp: d.created_at },
  );
  check(
    'the rules path is not metered (consistent with the sections and draft rules writers): no ai_usage row',
    (await usageRows(dadId)).length === 0,
  );
  const okPhi = await waitFor(
    () =>
      ai`SELECT * FROM phi_access_log WHERE profile_id = ${dadId}::uuid AND action = 'outcome_narrative.access' AND success = true AND method = 'POST'`,
    (x) => x.length >= 1,
  );
  check(
    'PHI audit row: the lead, 201, care_delivery, this profile, narrative resource',
    okPhi.length === 1 &&
      okPhi[0].actor_id === P1.account.credentialId &&
      okPhi[0].status_code === 201 &&
      okPhi[0].purpose === 'care_delivery' &&
      okPhi[0].resource_type === 'outcome_narrative',
    okPhi,
  );
  check(
    'it decided nothing: stage, transitions, plan, review decisions, reassessments, team and outcomes unchanged',
    JSON.stringify(await upState(dadId)) === upBefore3,
  );
  check(
    'the profile still sits at the stage the lead confirmed',
    ((await core`SELECT current_state FROM rro_state WHERE profile_id = ${dadId}::uuid`)[0] as Json)
      .current_state === 'reverse',
  );

  console.log('  same data, same narrative; every call is its own row');
  r = await gen(P1.token, dadId);
  check('a second request -> 201', r.status === 201, r.body);
  check(
    'identical narrative, new id and new row (append-only history)',
    same(r.body.data.narrative, d.narrative) &&
      r.body.data.id !== d.id &&
      (await logRows(dadId)).length === 2,
  );

  // ── 4. Who else may ask ─────────────────────────────────────────────────────────
  section('4. who may write (G97): seat + care_plan:write, or the lead; read: any seat and admins');
  await clearRateLimit(RL, P3.account.credentialId);
  r = await gen(P3.token, dadId);
  check('nutrition member WITH care_plan:write -> 201', r.status === 201, r.body);
  check(
    '  the row records that member as the requester',
    ((await logRows(dadId)).at(-1) as Json).requested_by_auth_id === P3.account.credentialId,
  );
  await clearRateLimit(RL, P4.account.credentialId);
  r = await gen(P4.token, dadId);
  check('doctor member WITH care_plan:write -> 201', r.status === 201, r.body);
  check('dad has 4 narratives so far', (await logRows(dadId)).length === 4);

  const rowsBefore = (await logRows(dadId)).length;
  const usageBefore = (await usageRows(dadId)).length;
  const teamRowsBefore = (await logRows(teamId)).length;
  await clearRateLimit(RL, admin.credentialId);
  r = await gen(admin.token, dadId);
  check(
    'admin WITHOUT a seat cannot write -> 403',
    r.status === 403 && r.body?.error?.code === 'FORBIDDEN',
    r.body,
  );
  r = await gen(A.token, dadId);
  check('owner write -> 403', r.status === 403, r.body);
  r = await gen(coachToken, teamId);
  check(
    'coach seat WITHOUT care_plan:write -> 403 (checked before the evidence check)',
    r.status === 403 && r.body?.error?.code === 'FORBIDDEN',
    r.body,
  );
  r = await gen(leadNoWriteToken, teamId);
  check(
    'lead WITHOUT care_plan:write passes the write check (422 no evidence, not 403)',
    r.status === 422 && r.body?.error?.code === 'INSUFFICIENT_DATA',
    r.body,
  );
  check(
    'refused writes stored nothing and metered nothing',
    (await logRows(dadId)).length === rowsBefore &&
      (await logRows(teamId)).length === teamRowsBefore &&
      (await usageRows(dadId)).length === usageBefore,
  );
  r = await gen(P5.token, dadId);
  check('cross-tenant lead write -> 404', r.status === 404, r.body);

  await clearRateLimit(`${RL}.list`, admin.credentialId);
  await clearRateLimit(`${RL}.list`, P6.account.credentialId);
  await clearRateLimit(`${RL}.list`, P3.account.credentialId);
  await clearRateLimit(`${RL}.list`, P4.account.credentialId);
  for (const [who, tok] of [
    ['admin without a seat', admin.token],
    ['nutrition member', P3.token],
    ['doctor member', P4.token],
    ['lead', P1.token],
  ] as const) {
    r = await ai$('GET', LIST(dadId), tok);
    check(`read: ${who} -> 200`, r.status === 200 && r.body.data.length === 4, r.body);
  }
  r = await ai$('GET', LIST(teamId), coachToken);
  check('read: coach seat without care_plan:write -> 200', r.status === 200, r.body);
  r = await ai$('GET', LIST(dadId), A.token);
  check('read: owner -> 403', r.status === 403, r.body);
  r = await ai$('GET', LIST(dadId), P5.token);
  check('read: cross-tenant -> 404', r.status === 404, r.body);

  // ── 5. History ──────────────────────────────────────────────────────────────────
  section('5. GET narratives');
  await clearRateLimit(`${RL}.list`, P1.account.credentialId);
  const all = await logRows(dadId);
  r = await ai$('GET', LIST(dadId), P1.token);
  check('lead lists narratives (200)', r.status === 200 && Array.isArray(r.body?.data), r.body);
  check(
    'all rows, newest first, equal to the table',
    r.body.data.length === all.length &&
      r.body.data.every(
        (x: Json, i: number) =>
          x.id === all[all.length - 1 - i]?.id &&
          x.provider === all[all.length - 1 - i]?.provider &&
          same(x.narrative, all[all.length - 1 - i]?.narrative),
      ),
    { api: r.body.data.map((x: Json) => x.id), db: all.map((x: Json) => x.id) },
  );
  r = await ai$('GET', `${LIST(dadId)}?limit=2`, P1.token);
  check(
    '?limit=2 -> the two newest',
    r.status === 200 && r.body.data.length === 2 && r.body.data[0].id === all.at(-1)?.id,
    r.body,
  );
  for (const bad of ['limit=0', 'limit=51', 'limit=abc']) {
    r = await ai$('GET', `${LIST(dadId)}?${bad}`, P1.token);
    check(`?${bad} -> 400`, r.status === 400, r.body);
  }
  r = await ai$('GET', LIST(mumId), P1.token);
  check(
    'a profile with no narratives -> 200 and []',
    r.status === 200 && r.body.data.length === 0,
    r.body,
  );
  r = await ai$('GET', LIST(dadId), null);
  check('list: no token -> 401', r.status === 401);
  r = await ai$('GET', LIST(dadId), A.token);
  check(
    'list: account holder -> 403 (never reads what was written about them)',
    r.status === 403,
    r.body,
  );
  r = await ai$('GET', LIST(o2Profile), ownerPermToken);
  check(
    'list: owner holding outcome_review:read -> 403 from the seat check',
    r.status === 403,
    r.body,
  );
  r = await ai$('GET', LIST(dadId), noPermToken);
  check('list: token without outcome_review:read -> 403', r.status === 403, r.body);
  r = await ai$('GET', LIST(dadId), P2.token);
  check('list: provider without a seat -> 404', r.status === 404, r.body);
  r = await ai$('GET', LIST(dadId), P5.token);
  check('list: cross-tenant lead -> 404', r.status === 404, r.body);
  r = await ai$('GET', LIST(goneId), P1.token);
  check('list: deactivated profile -> 404', r.status === 404, r.body);
  r = await ai$('GET', LIST(crypto.randomUUID()), P1.token);
  check('list: unknown profile -> 404', r.status === 404, r.body);
  r = await ai$('GET', LIST('nope'), P1.token);
  check('list: malformed profile id -> 400', r.status === 400, r.body);
  const listPhi = await waitFor(
    () =>
      ai`SELECT * FROM phi_access_log WHERE profile_id = ${dadId}::uuid AND action = 'outcome_narrative.access' AND method = 'GET'`,
    (x) => x.length >= 6,
  );
  check(
    'list calls are audited (successes and denials)',
    listPhi.some((x: Json) => x.success) && listPhi.some((x: Json) => !x.success),
    listPhi.length,
  );

  // ── 6. Revoked token ────────────────────────────────────────────────────────────
  section('6. revoked token');
  await expectRevoked(P4.account, 'POST', NARR(dadId), undefined, AIB);
  await expectRevoked(P4.account, 'GET', LIST(dadId), undefined, AIB);

  // ── 7. The model cannot be reached ──────────────────────────────────────────────
  section('7. model unreachable: fallback to rules (in-process, REAL SDK client, dead local port)');
  const modelService = new OutcomeNarrativeService(new BedrockNarrativeGenerator());
  const caller = { userId: P1.account.credentialId };
  const before7 = (await logRows(dadId)).length;
  const fb = await modelService.generate(caller, dadId, `Bearer ${P1.token}`);
  check(
    'the rules writer answered, and the response says why',
    fb.provider === 'rules' &&
      fb.modelId === null &&
      fb.fallbackFrom === 'bedrock' &&
      (fb.fallbackReason ?? '').startsWith('model_unreachable') &&
      fb.promptVersion === 'outcome-narrative-rules-1',
    fb,
  );
  check(
    'fallback narrative equals the rules narrative of the same data',
    same(fb.narrative, d.narrative),
  );
  const fbRow = ((await logRows(dadId)).at(-1) as Json) ?? {};
  check(
    'log row: provider rules, fallback_from bedrock, reason recorded, no patient text',
    (await logRows(dadId)).length === before7 + 1 &&
      fbRow.id === fb.id &&
      fbRow.provider === 'rules' &&
      fbRow.fallback_from === 'bedrock' &&
      String(fbRow.fallback_reason).startsWith('model_unreachable') &&
      !String(fbRow.fallback_reason).includes('zq-private'),
    fbRow,
  );
  const usage = await waitFor(
    () => usageRows(dadId),
    (x) => x.length >= 1,
  );
  check(
    'the failed model attempt is metered: purpose outcome_narrative, provider bedrock, status error, no cost, the model prompt version, the requester',
    usage.length === 1 &&
      usage[0].kind === 'model' &&
      usage[0].provider === 'bedrock' &&
      usage[0].status === 'error' &&
      usage[0].cost_usd === null &&
      usage[0].input_tokens === 0 &&
      usage[0].prompt_version === 'outcome-narrative-1' &&
      usage[0].actor_auth_id === P1.account.credentialId &&
      Boolean(usage[0].error_code),
    usage,
  );

  const refused = await modelService
    .generate(caller, mumId, `Bearer ${P1.token}`)
    .then(() => null)
    .catch((e: Json) => e);
  check(
    'with no evidence the model is not called: 422 and no usage row',
    refused?.statusCode === 422 && (await usageRows(mumId)).length === 0,
    refused?.message,
  );
  const denied = await modelService
    .generate({ userId: P2.account.credentialId }, dadId, `Bearer ${P2.token}`)
    .then(() => null)
    .catch((e: Json) => e);
  check(
    'a caller user-provider refuses (no seat) never reaches the model: 404 and no new usage row',
    denied?.statusCode === 404 && (await usageRows(dadId)).length === 1,
    denied?.message,
  );

  // ── 8. user-provider cannot be reached ──────────────────────────────────────────
  section('8. user-provider unreachable -> 503, nothing stored');
  const realUrl = config.USER_PROVIDER_SERVICE_URL;
  const logsBefore8 = (await logRows(dadId)).length;
  let down: Json = null;
  try {
    (config as Json).USER_PROVIDER_SERVICE_URL = 'http://127.0.0.1:9';
    down = await modelService.generate(caller, dadId, `Bearer ${P1.token}`).catch((e: Json) => e);
  } finally {
    (config as Json).USER_PROVIDER_SERVICE_URL = realUrl;
  }
  check(
    'user-provider down -> ServiceUnavailable (503 SERVICE_UNAVAILABLE), no row, no model call',
    down?.statusCode === 503 &&
      down?.code === 'SERVICE_UNAVAILABLE' &&
      (await logRows(dadId)).length === logsBefore8 &&
      (await usageRows(dadId)).length === 1,
    { status: down?.statusCode, code: down?.code },
  );

  // ── 9. The table is append-only ─────────────────────────────────────────────────
  section('9. append-only (constraint probe: statements the database must refuse)');
  const target = (await logRows(dadId))[0] as Json;
  const upd =
    await ai`UPDATE outcome_narratives_log SET prompt_version = 'tampered' WHERE id = ${target.id}::uuid`.then(
      () => null,
      (e: Json) => e,
    );
  check(
    'UPDATE refused by the trigger',
    String(upd?.message).includes('append-only'),
    upd?.message,
  );
  const delt = await ai`DELETE FROM outcome_narratives_log WHERE id = ${target.id}::uuid`.then(
    () => null,
    (e: Json) => e,
  );
  check(
    'DELETE refused by the trigger',
    String(delt?.message).includes('append-only'),
    delt?.message,
  );
  check(
    'the row is unchanged',
    same((await logRows(dadId))[0]?.narrative, target.narrative) &&
      (await logRows(dadId))[0]?.prompt_version === target.prompt_version,
  );

  // ── 10. Nothing leaked across tenants ───────────────────────────────────────────
  section('10. tenants');
  check(
    "no narrative row exists for the other accounts' profiles or the deactivated one",
    (await logRows(bProfile)).length === 0 &&
      (await logRows(o2Profile)).length === 0 &&
      (await logRows(goneId)).length === 0 &&
      (await logRows(mumId)).length === 0,
  );
} finally {
  // Cleanup of this run's own ai_usage rows (narratives_log is append-only and keyed by this run's profiles).
  await ai`DELETE FROM ai_usage WHERE profile_id = ANY(${profileIds}::uuid[])`.catch(() => {});
  await finish();
}
