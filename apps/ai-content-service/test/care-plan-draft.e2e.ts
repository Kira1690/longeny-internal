/**
 * Care plan draft generation through the real routes (P-W11-2), across ai-content and
 * user-provider. Framework section 12 step 6 (Care Plan Created); diagram "7 Care plan creation".
 *
 * Zero mock, zero stub, zero seeding (prep/testing/README.md): accounts, providers, the care team,
 * profiles, intake, the report upload + extraction + confirmation, the report sections, the domain
 * classification, the draft, the lead's edit and the approval all go through the real routes with
 * real login tokens. Direct SQL is READ-ONLY verification, the append-only trigger probe, the
 * reference data seed (marker -> domain map, as in domain-engine.e2e.ts) and cleanup of this
 * run's own rows. The model path is covered by the unit tests (SDK boundary) and by
 * care-plan-draft-fallback.e2e.ts; this suite runs the rules provider.
 *
 * Needs auth, user-provider, ai-content, LocalStack S3, Redis (w7redis).
 *
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3051 USER_PROVIDER_URL=http://localhost:3052 \
 *   TEST_BASE_URL=http://localhost:3054 bun run apps/ai-content-service/test/care-plan-draft.e2e.ts
 */
import crypto from 'node:crypto';
import { PDFDocument, StandardFonts } from 'pdf-lib';

// The shared toolkit reads TEST_BASE_URL as "the service under test" and uses it for user-provider
// calls (providers, profiles, care team). Here the service under test is ai-content, so the
// toolkit is pointed at user-provider and the ai-content base is kept aside.
const AIB = process.env.TEST_BASE_URL ?? 'http://localhost:3004';
process.env.TEST_BASE_URL = process.env.USER_PROVIDER_URL ?? 'http://localhost:3002';
const S3 = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566';
const BUCKET = process.env.S3_DOCUMENTS_BUCKET ?? 'longeny-documents';

const {
  AUTH,
  UP,
  check,
  clearRateLimit,
  core,
  createProfile,
  db,
  deactivateProfile,
  addTeamMember,
  finish,
  http,
  loginSuperAdmin,
  makeAdmin,
  makeProvider,
  register,
  requireServices,
  section,
  selfProfileId,
  withPermissions,
  claims,
  RUN,
} = await import('../../../testing/real-api.js');
const { seedRroDomain } = await import('../src/db/seed-rro-domain.js');
type Json = any; // biome-ignore lint/suspicious/noExplicitAny: parsed JSON in a test helper

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
  ['ai-content', AIB],
]);
await fetch(`${S3}/${BUCKET}`, { method: 'PUT' });
const ai = db('AI_CONTENT_DATABASE_URL');

const ai$ = (method: string, path: string, token?: string | null, body?: unknown, h = {}) =>
  http(method, path, token, body, AIB, h);
const draftUrl = (pid: string) => `/profiles/${pid}/care-plan/draft`;
const draft = (token: string | null, pid: string) => ai$('POST', draftUrl(pid), token);
const RL_PREFIX = 'care_plan.draft';

const PLACEHOLDER_LABEL = 'Prescription — to be written by the lead clinician';
const CATEGORIES = ['nutrition', 'training', 'lifestyle', 'monitoring', 'prescription', 'safety'];
const URGENT_LABEL = 'When to seek urgent care — to be written by the lead clinician';
/** Independent of the app's validator: no drug/dose wording may reach a stored draft. */
const MEDICATION_WORDS =
  /metformin|insulin|\b\d+\s?(mg|mcg|iu|units?)\b|tablet|capsule|dose|prescribed/i;

const profileIds: string[] = [];
const reportIds: string[] = [];

async function pdf(lines: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Courier);
  const page = doc.addPage();
  lines.forEach((l, i) => page.drawText(l, { x: 30, y: 780 - i * 18, size: 10, font }));
  return doc.save();
}

try {
  await seedRroDomain(); // reference data the product never creates through an API

  // ── Setup: every actor through the real API ─────────────────────────────────────
  section('setup through real routes');
  const superToken = await loginSuperAdmin();
  const A = await register('owner', 'w11cpd'); // account holder
  const B = await register('stranger', 'w11cpd');
  const C = await register('noperm', 'w11cpd');
  const admin = await makeAdmin('admin', 'w11cpd');
  const P1 = await makeProvider('lead', 'w11cpd', { superToken }); // lead on dad, mum, gone
  const P2 = await makeProvider('outsider', 'w11cpd', { superToken }); // no membership anywhere
  const P3 = await makeProvider('nutrition', 'w11cpd', { superToken }); // nutrition member of dad
  const noPermToken = await withPermissions(superToken, C, ['profiles:read'], 'w11cpd');
  check(
    'provider token carries care_plan:write; owner and noperm do not',
    claims(P1.token).permissions.includes('care_plan:write') &&
      !claims(A.token).permissions.includes('care_plan:write') &&
      !claims(noPermToken).permissions.includes('care_plan:write'),
  );
  check('admin token carries role admin', claims(admin.token).role === 'admin');

  const selfB = await selfProfileId(B.token);
  const dadId = (await createProfile(A.token, 'Dad')).id;
  const mumId = (await createProfile(A.token, { relation: 'mother', firstName: `Mum-${RUN}` })).id;
  const goneId = (await createProfile(A.token, { relation: 'mother', firstName: `Gone-${RUN}` }))
    .id;
  profileIds.push(selfB, dadId, mumId, goneId);

  const leadMembership = await addTeamMember(dadId, P1, 'lead', admin.token, A.token);
  await addTeamMember(dadId, P3, 'nutrition', P1.token, A.token);
  await addTeamMember(mumId, P1, 'lead', admin.token, A.token);
  await addTeamMember(goneId, P1, 'lead', admin.token, A.token);
  const del = await deactivateProfile(A.token, goneId);
  check('owner deactivates a profile (inactive-profile case)', del.status === 200, del.body);

  const [p1User] =
    await core`SELECT id FROM users WHERE auth_id = ${P1.account.credentialId}::uuid`;
  const p1UserId = p1User?.id as string;

  const counts = async (pid: string) => ({
    plans: (
      (
        await core`SELECT count(*)::int AS n FROM care_plans WHERE profile_id = ${pid}::uuid`
      )[0] as Json
    ).n as number,
    versions: (
      (
        await core`SELECT count(*)::int AS n FROM care_plan_versions v JOIN care_plans p ON p.id = v.care_plan_id WHERE p.profile_id = ${pid}::uuid`
      )[0] as Json
    ).n as number,
    tasks: (
      (
        await core`SELECT count(*)::int AS n FROM care_plan_task WHERE profile_id = ${pid}::uuid`
      )[0] as Json
    ).n as number,
    audit: (
      (
        await core`SELECT count(*)::int AS n FROM care_team_audit WHERE profile_id = ${pid}::uuid AND action = 'care_plan_draft_generated'`
      )[0] as Json
    ).n as number,
    log: (
      (
        await ai`SELECT count(*)::int AS n FROM care_plan_drafts_log WHERE profile_id = ${pid}::uuid`
      )[0] as Json
    ).n as number,
  });
  const rroSnapshot = async () => ({
    state:
      await core`SELECT profile_id, current_state, goal FROM rro_state WHERE profile_id = ANY(${profileIds}::uuid[]) ORDER BY profile_id`,
    transitions:
      await core`SELECT count(*)::int AS n FROM rro_transition WHERE profile_id = ANY(${profileIds}::uuid[])`,
  });
  const rroBefore = await rroSnapshot();

  // ── 1. Refusals before any evidence exists ──────────────────────────────────────
  section('1. negative matrix and refusal to invent');
  await clearRateLimit(RL_PREFIX, P1.account.credentialId);
  const base = await counts(dadId);
  let r = await draft(null, dadId);
  check('no token -> 401', r.status === 401, r.body);
  r = await draft('not.a.token', dadId);
  check('garbage token -> 401', r.status === 401, r.body);
  r = await draft(noPermToken, dadId);
  check('role without care_plan:write -> 403', r.status === 403, r.body);
  r = await draft(A.token, dadId);
  check('account holder (owner of the profile) -> 403, never a draft', r.status === 403, r.body);
  r = await draft(B.token, dadId);
  check("another account's holder -> 403", r.status === 403, r.body);
  r = await draft(admin.token, dadId);
  check(
    'admin -> 403 (not a care team clinician)',
    r.status === 403 && r.body?.error?.code === 'FORBIDDEN',
    r.body,
  );
  r = await draft(P2.token, dadId);
  check('provider without a membership -> 404', r.status === 404, r.body);
  r = await draft(P1.token, selfB);
  check("lead of another profile on someone else's profile -> 404", r.status === 404, r.body);
  r = await draft(P1.token, crypto.randomUUID());
  check('unknown profile -> 404', r.status === 404, r.body);
  r = await draft(P1.token, goneId);
  check('deactivated profile -> 404', r.status === 404, r.body);
  r = await draft(P1.token, 'not-a-uuid');
  check('malformed profile id -> 400', r.status === 400, r.body);
  r = await ai$('GET', draftUrl(dadId), P1.token);
  check('wrong method (GET) -> 404', r.status === 404, r.status);
  r = await draft(P3.token, dadId);
  check('active member whose role may not draft (nutrition) -> 403', r.status === 403, r.body);
  const afterNeg = await counts(dadId);
  check(
    'none of those wrote a plan, version, task, audit or log row',
    Bun.deepEquals(afterNeg, base),
    { base, afterNeg },
  );

  r = await draft(P1.token, dadId);
  check(
    'lead with NO classification yet -> 422 INSUFFICIENT_DATA (refuse rather than invent)',
    r.status === 422 && r.body?.error?.code === 'INSUFFICIENT_DATA',
    r.body,
  );
  const mumClassify = await ai$('POST', `/profiles/${mumId}/rro/domain-classification`, A.token);
  check(
    'mum: classification stores a refusal (no evidence)',
    mumClassify.status === 200 && mumClassify.body?.data?.refused_reason === 'insufficient_data',
    mumClassify.body,
  );
  r = await draft(P1.token, mumId);
  check(
    'latest classification is a refusal -> 422 INSUFFICIENT_DATA',
    r.status === 422 && r.body?.error?.code === 'INSUFFICIENT_DATA',
    r.body,
  );
  check(
    '  and mum has no plan, audit or log row',
    Bun.deepEquals(await counts(mumId), { plans: 0, versions: 0, tasks: 0, audit: 0, log: 0 }),
  );

  // 429: the limit counts every request from the account, refusals included.
  await clearRateLimit(RL_PREFIX, C.credentialId);
  const statuses: number[] = [];
  for (let i = 0; i < 8; i++) statuses.push((await draft(noPermToken, dadId)).status);
  check(
    'rate limit: 6 per minute per account, then 429',
    statuses.slice(0, 6).every((s) => s === 403) && statuses[6] === 429 && statuses[7] === 429,
    statuses,
  );
  await clearRateLimit(RL_PREFIX, C.credentialId);

  // ── 2. Evidence through the real routes ─────────────────────────────────────────
  section('2. evidence: intake, report, confirmed reading, sections, classification');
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

  const bytes = await pdf([
    'City Diagnostics Laboratory',
    'Patient: Test Father    Sample date: 01/09/2026',
    'Test Name                          Result   Unit     Reference Range',
    'HbA1c (Glycosylated Haemoglobin)   6.2      %        4.0 - 5.6',
    'Fasting Blood Sugar                104      mg/dL    70 - 100',
  ]);
  const decl = await ai$('POST', `/profiles/${dadId}/reports`, A.token, {
    title: `Draft report ${RUN}`,
    fileName: 'panel.pdf',
    fileSize: bytes.byteLength,
    mimeType: 'application/pdf',
    documentType: 'lab_report',
    reportedAt: '2026-09-01',
  });
  const reportId = decl.body?.data?.report?.id as string;
  reportIds.push(reportId);
  check('report declared', decl.status === 201 || decl.status === 200, decl.body);
  const put = await fetch(decl.body.data.upload.url, {
    method: 'PUT',
    headers: decl.body.data.upload.headers,
    body: bytes,
  });
  check('uploaded to S3', put.ok, put.status);
  await ai$('POST', `/reports/${reportId}/complete`, A.token);
  for (let i = 0; i < 80; i++) {
    const s = (await ai$('GET', `/reports/${reportId}`, A.token)).body?.data?.processing_status;
    if (s === 'read' || s === 'failed') break;
    await Bun.sleep(250);
  }
  const ext = await ai$('POST', `/reports/${reportId}/extract`, A.token);
  check('extract -> 202', ext.status === 202, ext.body);
  const list = await ai$('GET', `/reports/${reportId}/readings`, A.token);
  const hba1c = (list.body?.data as Json[] | undefined)?.find((x) => x.marker_code === 'hba1c');
  check('HbA1c reading proposed', hba1c?.status === 'proposed', list.body);
  const conf = await ai$('POST', `/readings/${hba1c?.id}/confirm`, P1.token);
  check(
    'lead confirms the HbA1c reading',
    conf.status === 200 && conf.body?.data?.status === 'confirmed',
    conf.body,
  );

  const gen = await ai$('POST', `/reports/${reportId}/sections/generate`, A.token);
  check(
    'report sections written (owner)',
    gen.status === 200 && Array.isArray(gen.body?.data) && gen.body.data.length > 0,
    gen.body,
  );

  const cls = await ai$('POST', `/profiles/${dadId}/rro/domain-classification`, A.token);
  check(
    'domain classification: metabolic reverse',
    cls.status === 200 && cls.body?.data?.classification?.domains?.metabolic?.status === 'reverse',
    cls.body?.data?.classification?.domains?.metabolic,
  );
  const classificationId = cls.body?.data?.id as string;

  // ── 3. The draft ────────────────────────────────────────────────────────────────
  section('3. lead generates a draft');
  const before3 = await counts(dadId);
  const planStateBefore =
    await core`SELECT status FROM care_plans WHERE profile_id = ${dadId}::uuid`;
  check('no plan existed before', planStateBefore.length === 0);
  r = await draft(P1.token, dadId);
  check('201', r.status === 201, r.body);
  const d = r.body?.data as Json;
  const v = d?.version as Json;
  const items = v?.items as Json[];
  check(
    'response: care_plan_id, plan_status draft, version 1 draft with id',
    Boolean(d?.care_plan_id) &&
      d.plan_status === 'draft' &&
      v?.version === 1 &&
      v?.status === 'draft' &&
      Boolean(v?.id),
    d,
  );
  check(
    'response names the provider: rules, modelId null, promptVersion care-plan-rules-1, no fallback fields',
    d?.provider === 'rules' &&
      d?.modelId === null &&
      d?.promptVersion === 'care-plan-rules-1' &&
      d?.fallbackFrom === undefined &&
      d?.fallbackReason === undefined,
    d,
  );

  console.log('  domain-dependent content');
  const keys = items.map((i) => i.item_key);
  const metabolicNutrition = items.find((i) => i.item_key === 'metabolic_limit_refined_sugar');
  const monitoring = items.find((i) => i.item_key === 'metabolic_fasting_glucose_check');
  check(
    'metabolic reverse -> nutrition item "limit refined sugar"',
    metabolicNutrition?.category === 'nutrition' && metabolicNutrition?.frequency === 'daily',
    metabolicNutrition,
  );
  check(
    'metabolic reverse -> monitoring item "fasting glucose check", weekly, target 1',
    monitoring?.category === 'monitoring' &&
      monitoring?.frequency === 'weekly' &&
      monitoring?.target_count === 1,
    monitoring,
  );
  check(
    'metabolic reverse -> a training item',
    items.some((i) => i.category === 'training'),
  );
  const domainsIn = cls.body.data.classification.domains as Record<string, Json>;
  const domainKeys = Object.keys(domainsIn).sort((a, b) => b.length - a.length);
  const itemDomains = new Set(
    keys.flatMap((k) => {
      const dom = domainKeys.find((x) => k.startsWith(`${x}_`));
      return dom ? [dom] : [];
    }),
  );
  check(
    'items exist only for domains the classification scored reverse/restore/acute (here metabolic and gut, from the bloating symptom)',
    itemDomains.has('metabolic') &&
      [...itemDomains].every((x) =>
        ['reverse', 'restore', 'acute'].includes(domainsIn[x]?.status),
      ) &&
      domainKeys
        .filter((x) => domainsIn[x]?.status === 'insufficient_data')
        .every((x) => !itemDomains.has(x)),
    {
      itemDomains: [...itemDomains],
      statuses: Object.fromEntries(Object.entries(domainsIn).map(([k, x]) => [k, x.status])),
    },
  );
  check(
    'every category is one of the five; item keys unique snake_case',
    items.every((i) => CATEGORIES.includes(i.category)) &&
      new Set(keys).size === keys.length &&
      keys.every((k) => /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(k)),
    keys,
  );

  console.log('  prescription: placeholder only');
  const rx = items.filter((i) => i.category === 'prescription');
  check(
    'exactly one prescription item: the clinician placeholder',
    rx.length === 1 &&
      rx[0].label === PLACEHOLDER_LABEL &&
      rx[0].clinician_to_complete === true &&
      rx[0].instructions === undefined,
    rx,
  );
  const urgent = items.filter((i) => i.item_key === 'general_urgent_care_clinician_line');
  check(
    'G230: exactly one urgent-care line, the clinician placeholder: stable key, category safety, no AI text',
    urgent.length === 1 &&
      urgent[0].label === URGENT_LABEL &&
      urgent[0].category === 'safety' &&
      urgent[0].clinician_to_complete === true &&
      urgent[0].instructions === undefined &&
      items.filter((i) => i.category === 'safety').length === 1,
    urgent,
  );
  check(
    'no other item is flagged clinician_to_complete (the two placeholders only)',
    items.filter((i) => i.clinician_to_complete).length === 2,
  );
  check(
    'no medication name, dose or unit anywhere in the draft (the intake held "metformin 500 mg")',
    !MEDICATION_WORDS.test(JSON.stringify({ title: v.title, summary: v.summary, items })),
    items,
  );
  check(
    'intake text is not echoed (symptom marker string absent)',
    !JSON.stringify(d).includes('zq-private-symptom'),
  );
  check(
    'title and summary are plain strings; summary says it is unapproved',
    typeof v.title === 'string' &&
      v.title.length > 0 &&
      v.summary.includes('nothing in it has been approved'),
    v.summary,
  );

  console.log('  cross-check against the database, field by field');
  const [vRow] = await core`SELECT * FROM care_plan_versions WHERE id = ${v.id}::uuid`;
  const [pRow] = await core`SELECT * FROM care_plans WHERE id = ${d.care_plan_id}::uuid`;
  check(
    'care_plan_versions.items equals the response items',
    Bun.deepEquals(vRow?.items, items),
    vRow?.items,
  );
  check(
    'version / title / summary / status / care_plan_id match',
    vRow?.version === v.version &&
      vRow?.title === v.title &&
      vRow?.summary === v.summary &&
      vRow?.status === 'draft' &&
      vRow?.care_plan_id === d.care_plan_id,
    vRow,
  );
  check(
    'notes_for_patient null, not approved (approved_by / approved_at null)',
    vRow?.notes_for_patient === null && vRow?.approved_by === null && vRow?.approved_at === null,
  );
  check(
    'created_by is the lead (users.id), matching the response',
    vRow?.created_by === p1UserId && v.created_by === p1UserId,
    [vRow?.created_by, p1UserId],
  );
  check('created_at matches', new Date(vRow?.created_at).toISOString() === v.created_at);
  check(
    'care_plans row: profile, status draft, current_version 1, created_by lead',
    pRow?.profile_id === dadId &&
      pRow?.status === 'draft' &&
      pRow?.current_version === 1 &&
      pRow?.created_by === p1UserId,
    pRow,
  );

  console.log('  provenance (generation jsonb)');
  const gnr = vRow?.generation as Json;
  check('generation column equals the response generation', Bun.deepEquals(gnr, v.generation), gnr);
  check(
    'generation: provider rules, model null, promptVersion, generatedAt, no fallback',
    gnr?.provider === 'rules' &&
      gnr?.model === null &&
      gnr?.promptVersion === 'care-plan-rules-1' &&
      typeof gnr?.generatedAt === 'string' &&
      gnr?.fallbackFrom === undefined,
    gnr,
  );
  check(
    'generation.sourceIds = [classification id, ...section ids]',
    gnr?.sourceIds?.[0] === classificationId &&
      Bun.deepEquals(gnr.sourceIds.slice(1), d.sourceSectionIds),
    gnr?.sourceIds,
  );
  check(
    'response domainClassificationId = the latest classification row',
    d.domainClassificationId === classificationId,
  );
  const expectedSections = await ai`
    SELECT s.id FROM report_sections s JOIN documents d ON d.id = s.document_id
     WHERE s.profile_id = ${dadId}::uuid AND s.section_type IN ('suggestion', 'next_step', 'flag') AND d.status <> 'deleted'
       AND (s.marker_code IS NULL OR s.marker_code IN (SELECT marker_code FROM biomarker_readings WHERE profile_id = ${dadId}::uuid AND status = 'confirmed'))`;
  check(
    'source section ids = the suggestion/next_step/flag sections of confirmed (or report-wide) content',
    Bun.deepEquals(
      [...d.sourceSectionIds].sort(),
      expectedSections.map((s) => s.id as string).sort(),
    ) && d.sourceSectionIds.length > 0,
    { got: d.sourceSectionIds, expected: expectedSections.length },
  );
  const proposedOnly =
    await ai`SELECT s.id FROM report_sections s WHERE s.profile_id = ${dadId}::uuid AND s.section_type IN ('suggestion','next_step','flag') AND s.marker_code IS NOT NULL AND s.marker_code NOT IN (SELECT marker_code FROM biomarker_readings WHERE profile_id = ${dadId}::uuid AND status = 'confirmed')`;
  check(
    `sections of unconfirmed markers are not sources (${proposedOnly.length} existed)`,
    proposedOnly.every((s) => !d.sourceSectionIds.includes(s.id)),
  );

  console.log('  care_team_audit, drafts log, PHI audit');
  const aud =
    await core`SELECT * FROM care_team_audit WHERE profile_id = ${dadId}::uuid AND action = 'care_plan_draft_generated'`;
  check(
    'one care_team_audit row: membership, actor, metadata',
    aud.length === 1 &&
      aud[0]?.membership_id === leadMembership &&
      aud[0]?.actor_user_id === p1UserId &&
      aud[0]?.metadata?.version_id === v.id &&
      aud[0]?.metadata?.version === 1 &&
      aud[0]?.metadata?.provider === 'rules' &&
      aud[0]?.metadata?.items_count === items.length &&
      aud[0]?.metadata?.care_plan_id === d.care_plan_id,
    aud,
  );
  const logRows = await ai`SELECT * FROM care_plan_drafts_log WHERE profile_id = ${dadId}::uuid`;
  const lg = logRows[0] as Json;
  check(
    'one care_plan_drafts_log row; id = response logId',
    logRows.length === 1 && lg?.id === d.logId,
    logRows,
  );
  check(
    'log: requested_by, provider, model, prompt_version, sources, classification, version, count',
    lg?.requested_by_auth_id === P1.account.credentialId &&
      lg?.provider === 'rules' &&
      lg?.model_id === null &&
      lg?.prompt_version === 'care-plan-rules-1' &&
      Bun.deepEquals(lg?.source_section_ids, d.sourceSectionIds) &&
      lg?.domain_classification_id === classificationId &&
      lg?.plan_version_id === v.id &&
      lg?.items_count === items.length,
    lg,
  );
  check(
    'log: no fallback columns, created_at set',
    lg?.fallback_from === null && lg?.fallback_reason === null && lg?.created_at instanceof Date,
  );
  let probe = '';
  try {
    await ai`UPDATE care_plan_drafts_log SET items_count = 0 WHERE id = ${lg.id}::uuid`;
  } catch (e) {
    probe = String(e);
  }
  check(
    'care_plan_drafts_log is append-only (UPDATE rejected by trigger)',
    probe.includes('append-only'),
    probe,
  );
  await Bun.sleep(500);
  const phi =
    await ai`SELECT * FROM phi_access_log WHERE profile_id = ${dadId}::uuid AND action = 'care_plan.draft_generate' AND success = true`;
  check(
    'one successful PHI audit row for the generation: lead, 201, POST, path',
    phi.length === 1 &&
      phi[0]?.actor_id === P1.account.credentialId &&
      phi[0]?.status_code === 201 &&
      phi[0]?.method === 'POST' &&
      phi[0]?.path === draftUrl(dadId) &&
      phi[0]?.purpose === 'care_delivery',
    phi,
  );
  const phiDenied =
    await ai`SELECT status_code FROM phi_access_log WHERE profile_id = ${dadId}::uuid AND action = 'care_plan.draft_generate' AND success = false`;
  check(
    'refusals are audited under the profile (401s carry no actor and are not required)',
    phiDenied.length >= 5,
    phiDenied.map((x) => x.status_code),
  );

  console.log('  nothing approved, no tasks, no stage change, the model was not asked');
  const after3 = await counts(dadId);
  check(
    'one plan, one version, one audit, one log; ZERO tasks',
    after3.plans === 1 &&
      after3.versions === 1 &&
      after3.audit === 1 &&
      after3.log === 1 &&
      after3.tasks === 0,
    after3,
  );
  check(
    'no version is approved or superseded; plan is not active',
    (
      await core`SELECT count(*)::int AS n FROM care_plan_versions WHERE care_plan_id = ${d.care_plan_id}::uuid AND status <> 'draft'`
    )[0]?.n === 0 && pRow?.status === 'draft',
  );
  const usage =
    await ai`SELECT count(*)::int AS n FROM ai_usage WHERE profile_id = ${dadId}::uuid AND purpose = 'care_plan_draft'`;
  check('the rules run meters no model usage', (usage[0] as Json).n === 0);
  check(
    'rro_state, domain state and transitions unchanged',
    Bun.deepEquals(await rroSnapshot(), rroBefore),
  );

  // ── 4. Visibility ───────────────────────────────────────────────────────────────
  section('4. the owner never sees the draft; the team does, with provenance');
  r = await http('GET', `/profiles/${dadId}/care-plans`, A.token);
  check(
    'owner list: 200 and empty (no draft leaks)',
    r.status === 200 && r.body?.data?.length === 0,
    r.body,
  );
  r = await http('GET', `/profiles/${dadId}/care-plans/${d.care_plan_id}`, A.token);
  check('owner GET the plan -> 404', r.status === 404, r.body);
  r = await http('GET', `/profiles/${dadId}/care-plans/${d.care_plan_id}/versions/1`, A.token);
  check('owner GET version 1 -> 404', r.status === 404, r.body);
  r = await http('GET', `/profiles/${dadId}/care-plan/tasks`, A.token);
  check('owner tasks: 200, none', r.status === 200 && r.body?.data?.length === 0, r.body);
  r = await http('GET', `/profiles/${dadId}/care-plans`, P1.token);
  const teamVersion = r.body?.data?.[0]?.versions?.[0];
  check(
    'lead sees the draft with created_by and generation provenance',
    r.status === 200 &&
      teamVersion?.status === 'draft' &&
      teamVersion?.created_by === p1UserId &&
      Bun.deepEquals(teamVersion?.generation, gnr) &&
      Bun.deepEquals(teamVersion?.items, items),
    r.body,
  );
  r = await http('GET', `/profiles/${dadId}/care-plans/${d.care_plan_id}`, P3.token);
  check(
    'another team member (nutrition) can read the draft',
    r.status === 200 && r.body?.data?.versions?.[0]?.status === 'draft',
    r.body,
  );
  r = await http('GET', `/profiles/${dadId}/care-plans`, P2.token);
  check('provider outside the team: 404', r.status === 404, r.body);

  // ── 5. Second draft while one exists ────────────────────────────────────────────
  section('5. a second draft while one exists');
  await clearRateLimit(RL_PREFIX, P1.account.credentialId);
  r = await draft(P1.token, dadId);
  check(
    '409 CARE_PLAN_DRAFT_EXISTS',
    r.status === 409 && r.body?.error?.code === 'CARE_PLAN_DRAFT_EXISTS',
    r.body,
  );
  const after5 = await counts(dadId);
  check(
    'refused before generating: still one version, one audit, one log row',
    after5.versions === 1 && after5.audit === 1 && after5.log === 1,
    after5,
  );
  check(
    'the stored draft is untouched',
    Bun.deepEquals(
      (await core`SELECT items, generation FROM care_plan_versions WHERE id = ${v.id}::uuid`)[0]
        ?.items,
      items,
    ),
  );

  // ── 6. The lead approves: placeholder first, then edit, then approve ───────────
  section('6. lead edits and approves through the existing routes');
  r = await http('POST', `/profiles/${dadId}/care-plans/${d.care_plan_id}/approve`, P3.token);
  check('non-lead member cannot approve -> 403', r.status === 403, r.body);
  r = await http('POST', `/profiles/${dadId}/care-plans/${d.care_plan_id}/approve`, P1.token);
  check(
    'lead cannot approve while the prescription placeholder remains -> 409 CARE_PLAN_CLINICIAN_ITEMS_PENDING',
    r.status === 409 && r.body?.error?.code === 'CARE_PLAN_CLINICIAN_ITEMS_PENDING',
    r.body,
  );
  check(
    '  version still a draft, no tasks',
    (await core`SELECT status FROM care_plan_versions WHERE id = ${v.id}::uuid`)[0]?.status ===
      'draft' && (await counts(dadId)).tasks === 0,
  );

  const edited = items.filter((i) => !i.clinician_to_complete).map((i) => ({ ...i }));
  edited[0].target_count = 2;
  edited.push({
    item_key: 'prescription_as_written',
    label: 'Prescription as agreed with your clinician',
    category: 'prescription',
    frequency: 'daily',
    target_count: 1,
  });
  edited.push({
    item_key: 'general_urgent_care_clinician_line',
    label: 'When to seek urgent care',
    category: 'safety',
    frequency: 'custom',
    target_count: 1,
    instructions: 'Written by the lead clinician for this patient.',
  });
  r = await http('PUT', `/profiles/${dadId}/care-plans/${d.care_plan_id}`, P1.token, {
    title: 'Dad plan, reviewed by lead',
    summary: v.summary,
    items: edited,
  });
  check(
    'lead edits the draft (PUT) -> 200, still version 1 draft',
    r.status === 200 && r.body?.data?.version === 1 && r.body?.data?.status === 'draft',
    r.body,
  );
  const [edRow] = await core`SELECT * FROM care_plan_versions WHERE id = ${v.id}::uuid`;
  check(
    'edit replaced the items in place; generation provenance kept',
    Bun.deepEquals(edRow?.items, edited) &&
      Bun.deepEquals(edRow?.generation, gnr) &&
      edRow?.title === 'Dad plan, reviewed by lead',
    edRow,
  );
  check(
    '  the clinician-written prescription line carries no placeholder flag',
    !edited.some((i) => i.clinician_to_complete),
  );

  r = await http('POST', `/profiles/${dadId}/care-plans/${d.care_plan_id}/approve`, P1.token);
  check('lead approves -> 200', r.status === 200, r.body);
  const [okRow] = await core`SELECT * FROM care_plan_versions WHERE id = ${v.id}::uuid`;
  const [okPlan] = await core`SELECT * FROM care_plans WHERE id = ${d.care_plan_id}::uuid`;
  check(
    'version approved by the lead; plan active, current_version 1',
    okRow?.status === 'approved' &&
      okRow?.approved_by === p1UserId &&
      okRow?.approved_at &&
      okPlan?.status === 'active' &&
      okPlan?.current_version === 1,
    [okRow?.status, okPlan?.status],
  );
  check('approved version keeps its AI provenance', Bun.deepEquals(okRow?.generation, gnr));
  // The urgent-care line is shown in the plan but creates no task (G252/G255).
  const taskItems = edited.filter((i) => i.item_key !== 'general_urgent_care_clinician_line');
  const tasks =
    await core`SELECT item_key, category, frequency, target_count, status, plan_version_id FROM care_plan_task WHERE care_plan_id = ${d.care_plan_id}::uuid ORDER BY item_key`;
  check(
    'tasks generated on approval: one per approved item, active, linked to the version',
    Bun.deepEquals(
      tasks.map((t) => t.item_key as string).sort(),
      taskItems.map((i) => i.item_key as string).sort(),
    ) && tasks.every((t) => t.status === 'active' && t.plan_version_id === v.id),
    tasks,
  );
  check(
    '  no task for the placeholders',
    !tasks.some((t) => t.item_key === 'prescription_clinician_placeholder') &&
      !tasks.some((t) => t.label === URGENT_LABEL) &&
      !tasks.some((t) => t.item_key === 'general_urgent_care_clinician_line'),
  );
  check(
    '  task fields match the approved items (category, frequency, target_count)',
    tasks.every((t) => {
      const i = edited.find((x) => x.item_key === t.item_key);
      return (
        i &&
        i.category === t.category &&
        i.frequency === t.frequency &&
        i.target_count === t.target_count
      );
    }),
  );

  r = await http('GET', `/profiles/${dadId}/care-plans`, A.token);
  const ownerPlan = r.body?.data?.[0];
  const ownerVer = ownerPlan?.versions?.[0];
  check(
    "owner now sees the approved version with the lead's edited items",
    r.status === 200 &&
      r.body?.data?.length === 1 &&
      ownerVer?.status === 'approved' &&
      Bun.deepEquals(ownerVer?.items, edited),
    r.body,
  );
  check(
    '  owner view carries no created_by and no generation provenance',
    ownerVer && !('created_by' in ownerVer) && !('generation' in ownerVer),
    Object.keys(ownerVer ?? {}),
  );
  r = await http('GET', `/profiles/${dadId}/care-plan/tasks`, A.token);
  check(
    'owner sees the generated tasks',
    r.status === 200 && r.body?.data?.length === taskItems.length,
    r.body,
  );

  // ── 7. A new draft on an active plan ────────────────────────────────────────────
  section('7. next draft on an active plan -> version 2 draft');
  await clearRateLimit(RL_PREFIX, P1.account.credentialId);
  r = await draft(P1.token, dadId);
  check(
    '201, version 2, plan_status active',
    r.status === 201 &&
      r.body?.data?.version?.version === 2 &&
      r.body?.data?.plan_status === 'active' &&
      r.body?.data?.care_plan_id === d.care_plan_id,
    r.body,
  );
  const v2 = r.body?.data?.version;
  const [v2Row] = await core`SELECT * FROM care_plan_versions WHERE id = ${v2?.id}::uuid`;
  const [plan7] =
    await core`SELECT status, current_version FROM care_plans WHERE id = ${d.care_plan_id}::uuid`;
  check(
    'v2 is a draft with generation; plan stays active at version 1',
    v2Row?.status === 'draft' &&
      v2Row?.version === 2 &&
      v2Row?.generation?.provider === 'rules' &&
      plan7?.status === 'active' &&
      plan7?.current_version === 1 &&
      Bun.deepEquals(v2Row?.items, v2?.items),
  );
  check(
    'tasks of version 1 untouched (still active, none for v2)',
    (
      await core`SELECT count(*)::int AS n FROM care_plan_task WHERE care_plan_id = ${d.care_plan_id}::uuid AND status = 'active'`
    )[0]?.n === taskItems.length,
  );
  r = await http('GET', `/profiles/${dadId}/care-plans`, A.token);
  check(
    'owner still sees only version 1 (v2 draft hidden)',
    r.body?.data?.[0]?.versions?.length === 1 && r.body.data[0].versions[0].version === 1,
    r.body,
  );
  r = await draft(P1.token, dadId);
  check(
    'and a further draft -> 409 again',
    r.status === 409 && r.body?.error?.code === 'CARE_PLAN_DRAFT_EXISTS',
    r.body,
  );
  const fin = await counts(dadId);
  check(
    'audit and log rows: two generations, two rows each',
    fin.audit === 2 && fin.log === 2 && fin.versions === 2,
    fin,
  );

  // ── 8. Invariants ───────────────────────────────────────────────────────────────
  section('8. invariants');
  check(
    'rro_state, domain state and transitions unchanged after everything',
    Bun.deepEquals(await rroSnapshot(), rroBefore),
  );
  check(
    'every drafts-log row for these profiles is a rules row with a version id',
    (
      await ai`SELECT count(*)::int AS n FROM care_plan_drafts_log WHERE profile_id = ANY(${profileIds}::uuid[]) AND (provider <> 'rules' OR plan_version_id IS NULL)`
    )[0]?.n === 0,
  );
} finally {
  const pids = profileIds.filter(Boolean);
  if (pids.length) {
    await ai`DELETE FROM rro_classifications WHERE profile_id = ANY(${pids}::uuid[])`.catch(
      () => {},
    );
    await ai`DELETE FROM report_sections WHERE profile_id = ANY(${pids}::uuid[])`.catch(() => {});
    await ai`DELETE FROM intake_submissions WHERE profile_id = ANY(${pids}::uuid[])`.catch(
      () => {},
    );
    await ai`DELETE FROM biomarker_readings WHERE profile_id = ANY(${pids}::uuid[]) AND supersedes_id IS NOT NULL`.catch(
      () => {},
    );
    await ai`DELETE FROM biomarker_readings WHERE profile_id = ANY(${pids}::uuid[])`.catch(
      () => {},
    );
  }
  if (reportIds.length)
    await ai`DELETE FROM documents WHERE id = ANY(${reportIds}::uuid[])`.catch(() => {});
  await finish();
}
