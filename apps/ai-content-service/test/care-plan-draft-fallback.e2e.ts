/**
 * Care plan draft when the configured model cannot answer, and when it can (P-W11-2).
 *
 * Real PostgreSQL, real user-provider, real accounts/team/profiles/intake/classification through
 * the real routes; the draft service runs IN-PROCESS (like domain-provider-fallback.e2e.ts)
 * because ai-content's boot refuses RRO_AI_PROVIDER=bedrock unless the STS account guard passes,
 * and the guard is not bypassed. Zero stub: the REAL Bedrock SDK client is pointed at a dead local
 * port with placeholder keys and the AWS config files switched off, so nothing real is reachable
 * and no credential source is consulted.
 *
 * What it proves: the fallback to the rules drafter is recorded (response, drafts log, version
 * `generation`), the failed model attempt is metered, the prescription placeholder is added, and
 * refusals happen before any model call. A model that ANSWERS (valid draft, dose, prescription
 * line, provenance of a model draft) can only be verified by a paid run; see
 * plan/rro/care-plan-draft.md. Reply parsing and validation are covered by the unit tests.
 *
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3051 USER_PROVIDER_URL=http://localhost:3052 \
 *   TEST_BASE_URL=http://localhost:3054 USER_PROVIDER_SERVICE_URL=http://localhost:3052 \
 *   bun run apps/ai-content-service/test/care-plan-draft-fallback.e2e.ts
 */

// Before anything reads config or builds a client.
const AIB = process.env.TEST_BASE_URL ?? 'http://localhost:3004';
process.env.TEST_BASE_URL = process.env.USER_PROVIDER_URL ?? 'http://localhost:3002';
process.env.AWS_ENDPOINT_URL = 'http://127.0.0.1:9';
process.env.AWS_ACCESS_KEY_ID = 'AKIAEXAMPLEDEADLOCAL';
process.env.AWS_SECRET_ACCESS_KEY = 'dead-local-secret-not-real';
process.env.AWS_SHARED_CREDENTIALS_FILE = '/nonexistent/credentials';
process.env.AWS_CONFIG_FILE = '/nonexistent/config';
process.env.AWS_EC2_METADATA_DISABLED = 'true';
process.env.RRO_AI_PROVIDER = 'bedrock';

const {
  AUTH,
  UP,
  check,
  claims,
  core,
  createProfile,
  addTeamMember,
  db,
  finish,
  http,
  loginSuperAdmin,
  makeAdmin,
  makeProvider,
  register,
  requireServices,
  section,
  RUN,
} = await import('../../../testing/real-api.js');
const { config } = await import('../src/config/index.js');
const { BedrockDraftGenerator } = await import(
  '../src/services/care-plan-draft/bedrock-generator.js'
);
const { CarePlanDraftService } = await import('../src/services/care-plan-draft/service.js');
const { selectDraftGenerator } = await import('../src/services/care-plan-draft/index.js');
const { seedRroDomain } = await import('../src/db/seed-rro-domain.js');
type Json = any; // biome-ignore lint/suspicious/noExplicitAny: parsed JSON in a test helper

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
check(
  'RRO_AI_PROVIDER=bedrock selects the model drafter',
  selectDraftGenerator().name === 'bedrock',
);
const ai = db('AI_CONTENT_DATABASE_URL');
const profileIds: string[] = [];

const ai$ = (method: string, path: string, token?: string | null, body?: unknown, h = {}) =>
  http(method, path, token, body, AIB, h);

try {
  await seedRroDomain();
  section('setup through real routes');
  const superToken = await loginSuperAdmin();
  const A = await register('owner', 'w11cpf');
  const admin = await makeAdmin('admin', 'w11cpf');
  const P1 = await makeProvider('lead', 'w11cpf', { superToken });
  check('lead token carries the provider role', claims(P1.token).role === 'provider');
  const caller = { userId: P1.account.credentialId, userRole: 'provider', userRoles: ['provider'] };
  const [p1User] =
    await core`SELECT id FROM users WHERE auth_id = ${P1.account.credentialId}::uuid`;

  const mk = async (label: string) => {
    const id = (await createProfile(A.token, { relation: 'father', firstName: `${label}-${RUN}` }))
      .id;
    profileIds.push(id);
    await addTeamMember(id, P1, 'lead', admin.token, A.token);
    const intake = await ai$(
      'POST',
      '/intake',
      A.token,
      {
        symptoms: ['bloating'],
        conditions: ['type 2 diabetes'],
        medications: ['metformin 500 mg'],
        goals: [],
      },
      { 'X-Active-Profile-Id': id },
    );
    check(`${label}: intake -> 201`, intake.status === 201, intake.body);
    const cls = await ai$('POST', `/profiles/${id}/rro/domain-classification`, A.token);
    check(
      `${label}: classification stored`,
      cls.status === 200 &&
        cls.body?.data?.classification?.domains?.metabolic?.status === 'reverse',
      cls.body,
    );
    return { id, classificationId: cls.body.data.id as string };
  };

  // ── 1. Model unreachable: the real SDK client at a dead port ─────────────────────
  section('1. model unreachable -> rules draft, recorded');
  const dead = await mk('Unreachable');
  const out = await new CarePlanDraftService().generate(caller, dead.id);
  check(
    'stored by the rules drafter after a fallback',
    out.provider === 'rules' && out.modelId === null && out.fallbackFrom === 'bedrock',
    out,
  );
  check(
    'fallbackReason names the failure class, short, no patient text',
    /^model_unreachable: model call failed: /.test(out.fallbackReason ?? '') &&
      (out.fallbackReason ?? '').length <= 200,
    out.fallbackReason,
  );
  const [vRow] = await core`SELECT * FROM care_plan_versions WHERE id = ${out.version.id}::uuid`;
  check(
    'stored version: draft, items equal the response, one prescription placeholder and one urgent-care placeholder',
    vRow?.status === 'draft' &&
      Bun.deepEquals(vRow?.items, out.version.items) &&
      (vRow?.items as Json[]).filter((i) => i.category === 'prescription').length === 1 &&
      (vRow?.items as Json[]).filter(
        (i) =>
          i.item_key === 'general_urgent_care_clinician_line' && i.clinician_to_complete === true,
      ).length === 1 &&
      (vRow?.items as Json[]).some((i) => i.item_key === 'metabolic_limit_refined_sugar'),
    vRow?.items,
  );
  check(
    'version.generation records the fallback and the rules provider',
    vRow?.generation?.provider === 'rules' &&
      vRow?.generation?.fallbackFrom === 'bedrock' &&
      vRow?.generation?.fallbackReason === out.fallbackReason &&
      vRow?.generation?.sourceIds?.[0] === dead.classificationId,
    vRow?.generation,
  );
  const [lg] = await ai`SELECT * FROM care_plan_drafts_log WHERE id = ${out.logId}::uuid`;
  check(
    'drafts log: provider rules, fallback_from bedrock, reason, version, classification',
    lg?.provider === 'rules' &&
      lg?.model_id === null &&
      lg?.fallback_from === 'bedrock' &&
      lg?.fallback_reason === out.fallbackReason &&
      lg?.plan_version_id === out.version.id &&
      lg?.domain_classification_id === dead.classificationId &&
      lg?.requested_by_auth_id === P1.account.credentialId &&
      lg?.items_count === (vRow?.items as Json[]).length,
    lg,
  );
  const usage =
    await ai`SELECT * FROM ai_usage WHERE profile_id = ${dead.id}::uuid AND purpose = 'care_plan_draft'`;
  check(
    'the failed model attempt is metered (error row, no cost, actor, profile)',
    usage.length === 1 &&
      usage[0]?.status === 'error' &&
      usage[0]?.cost_usd === null &&
      usage[0]?.actor_auth_id === P1.account.credentialId &&
      usage[0]?.model_id === config.BEDROCK_MODEL_ID_RRO &&
      usage[0]?.prompt_version === 'care-plan-draft-4',
    usage,
  );
  const [aud] =
    await core`SELECT metadata, actor_user_id FROM care_team_audit WHERE profile_id = ${dead.id}::uuid AND action = 'care_plan_draft_generated'`;
  check(
    'care_team_audit row says rules / care-plan-rules-1',
    aud?.actor_user_id === p1User?.id &&
      aud?.metadata?.provider === 'rules' &&
      aud?.metadata?.prompt_version === 'care-plan-rules-1',
    aud,
  );

  // ── 2. A refused draft costs nothing: no model call when a draft exists / no evidence ─
  section('2. refusals happen before the model is asked');
  const u4Before = (
    await ai`SELECT count(*)::int AS n FROM ai_usage WHERE profile_id = ${dead.id}::uuid AND purpose = 'care_plan_draft'`
  )[0]?.n;
  let code = '';
  try {
    await new CarePlanDraftService().generate(caller, dead.id);
  } catch (e) {
    code = (e as { code?: string }).code ?? String(e);
  }
  check(
    'second draft while one exists -> CARE_PLAN_DRAFT_EXISTS, before any model call',
    code === 'CARE_PLAN_DRAFT_EXISTS' &&
      (
        await ai`SELECT count(*)::int AS n FROM ai_usage WHERE profile_id = ${dead.id}::uuid AND purpose = 'care_plan_draft'`
      )[0]?.n === u4Before,
    code,
  );
  const empty = (await createProfile(A.token, { relation: 'mother', firstName: `Empty-${RUN}` }))
    .id;
  profileIds.push(empty);
  await addTeamMember(empty, P1, 'lead', admin.token, A.token);
  let code2 = '';
  try {
    await new CarePlanDraftService().generate(caller, empty);
  } catch (e) {
    code2 = (e as { code?: string }).code ?? String(e);
  }
  check(
    'no evidence -> INSUFFICIENT_DATA, no usage row',
    code2 === 'INSUFFICIENT_DATA' &&
      (await ai`SELECT count(*)::int AS n FROM ai_usage WHERE profile_id = ${empty}::uuid`)[0]
        ?.n === 0,
    code2,
  );
} finally {
  const pids = profileIds.filter(Boolean);
  if (pids.length) {
    await ai`DELETE FROM rro_classifications WHERE profile_id = ANY(${pids}::uuid[])`.catch(
      () => {},
    );
    await ai`DELETE FROM intake_submissions WHERE profile_id = ANY(${pids}::uuid[])`.catch(
      () => {},
    );
    await ai`DELETE FROM ai_usage WHERE profile_id = ANY(${pids}::uuid[])`.catch(() => {});
  }
  await finish();
}
