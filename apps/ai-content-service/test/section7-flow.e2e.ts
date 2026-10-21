import crypto from 'node:crypto';
/**
 * Section 7 end to end (P-W12-2): report -> readings -> sections -> domain classification ->
 * care plan DRAFT -> lead completes the placeholder -> approval, then the clinical-review gate.
 *
 * Spec: RRO framework section 12 steps 3 to 7 and section 7 (prep/planning/13), the care team and
 * care plan model (prep/planning/12-week10), docs/22 (care plans), docs/23 (red flags and
 * clinical review) and docs/24 (step back). Diagram nodes: "3 AI triage & health summary",
 * "7 Care plan creation", "5 Clinical review & RRO pathway".
 *
 * FAKE mode: REPORT_OCR_PROVIDER=fake, RRO_AI_PROVIDER=rules. No model, no Textract, no AWS (the
 * only S3 is LocalStack). Everything goes through REAL routes with REAL login tokens: accounts,
 * the provider, the lead (proposed by an admin, confirmed by the account holder), the profile,
 * the ORIGINAL Drlogy PDF (test/fixtures/real-layouts/drlogy-hba1c.pdf), the upload, the reader,
 * the extraction, the lead's reading confirmation, the sections, the classification, the draft, the
 * edit, the approval, the stage confirms and the red flag. Direct SQL is READ-ONLY verification,
 * the append-only trigger probe, the reference-data seed (as in domain-engine.e2e.ts) and cleanup
 * of this run's own ai-content rows.
 *
 * What the PAID run adds (model draft provenance, metering for report_sections and
 * care_plan_draft) is listed in plan/rro/real-pipeline.md ("P-W12-2"); real-pipeline.e2e.ts
 * already runs those stages with a real model.
 *
 * Needs auth, user-provider, ai-content, LocalStack S3, Redis (w7redis), Postgres (w7pg).
 *
 *   set -a; source .env; set +a
 *   AUTH_URL=http://localhost:3181 USER_PROVIDER_URL=http://localhost:3182 \
 *   TEST_BASE_URL=http://localhost:3184 bun run apps/ai-content-service/test/section7-flow.e2e.ts
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Json } from '../../../testing/real-api.js';

// The shared toolkit reads TEST_BASE_URL as "the service under test" and uses it for user-provider
// calls. Here the service under test is ai-content: point the toolkit at user-provider first.
const AIB = process.env.TEST_BASE_URL ?? 'http://localhost:3004';
process.env.TEST_BASE_URL = process.env.USER_PROVIDER_URL ?? 'http://localhost:3002';
const S3 = process.env.AWS_ENDPOINT_URL ?? 'http://localhost:4566';
const BUCKET = process.env.S3_DOCUMENTS_BUCKET ?? 'longeny-documents';
const FIXTURE = path.join(import.meta.dir, 'fixtures', 'real-layouts', 'drlogy-hba1c.pdf');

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
  expectRevoked,
  finish,
  http,
  loginSuperAdmin,
  makeAdmin,
  makeProvider,
  register,
  requireServices,
  section,
  selfProfileId,
  claims,
  RUN,
} = await import('../../../testing/real-api.js');
const { declareReport, putBytes, waitReport } = await import('./support/real-reports.js');
const { seedRroDomain } = await import('../src/db/seed-rro-domain.js');

await requireServices([
  ['auth', AUTH],
  ['user-provider', UP],
  ['ai-content', AIB],
]);
await fetch(`${S3}/${BUCKET}`, { method: 'PUT' });
const ai = db('AI_CONTENT_DATABASE_URL');

const ai$ = (method: string, p: string, token?: string | null, body?: unknown, h = {}) =>
  http(method, p, token, body, AIB, h);
const draftUrl = (pid: string) => `/profiles/${pid}/care-plan/draft`;
const draft = (token: string | null, pid: string) => ai$('POST', draftUrl(pid), token);
const plansUrl = (pid: string) => `/profiles/${pid}/care-plans`;
const approveUrl = (pid: string, planId: string) => `${plansUrl(pid)}/${planId}/approve`;
const confirmUrl = (pid: string) => `/profiles/${pid}/rro-state/confirm`;
const flagsUrl = (pid: string) => `/profiles/${pid}/red-flags`;
const RL_DRAFT = 'care_plan.draft';

const PLACEHOLDER_LABEL = 'Prescription — to be written by the lead clinician';
const MEDICATION_WORDS =
  /metformin|insulin|\b\d+\s?(mg|mcg|iu|units?)\b|tablet|capsule|dose|prescribed/i;

const profileIds: string[] = [];
const reportIds: string[] = [];

const one = async <T = Json>(q: PromiseLike<readonly unknown[]>): Promise<T> => (await q)[0] as T;
const n = async (q: PromiseLike<readonly unknown[]>) => ((await q)[0] as Json).n as number;
const auditRows = (pid: string, action: string) =>
  core`SELECT * FROM care_team_audit WHERE profile_id = ${pid}::uuid AND action = ${action} ORDER BY created_at`;
const phiCore = (pid: string, action: string) =>
  core`SELECT * FROM phi_access_log WHERE profile_id = ${pid}::uuid AND action = ${action} ORDER BY occurred_at`;
const phiAi = (pid: string, action: string) =>
  ai`SELECT * FROM phi_access_log WHERE profile_id = ${pid}::uuid AND action = ${action} ORDER BY occurred_at`;

try {
  await seedRroDomain(); // reference data (marker -> domain map) the product never creates through an API

  // ── 0. Setup: every actor through the real API ──────────────────────────────────
  section('0. setup through real routes');
  const superToken = await loginSuperAdmin();
  const A = await register('owner', 'w12s7'); // account holder, tenant 1
  const B = await register('stranger', 'w12s7'); // account holder, tenant 2
  const admin = await makeAdmin('admin', 'w12s7');
  const P1 = await makeProvider('lead', 'w12s7', { superToken }); // lead
  const P2 = await makeProvider('outsider', 'w12s7', { superToken }); // no seat anywhere
  const P3 = await makeProvider('nutrition', 'w12s7', { superToken }); // nutrition member
  check(
    'provider token carries care_plan:write, red_flag:raise; owner carries neither',
    claims(P1.token).permissions.includes('care_plan:write') &&
      claims(P1.token).permissions.includes('red_flag:raise') &&
      !claims(A.token).permissions.includes('care_plan:write') &&
      !claims(A.token).permissions.includes('red_flag:raise'),
  );

  const selfB = await selfProfileId(B.token);
  const dadId = (await createProfile(A.token, 'Dad')).id;
  const goneId = (await createProfile(A.token, { relation: 'mother', firstName: `Gone-${RUN}` }))
    .id;
  profileIds.push(selfB, dadId, goneId);

  const leadMembership = await addTeamMember(dadId, P1, 'lead', admin.token, A.token);
  await addTeamMember(dadId, P3, 'nutrition', P1.token, A.token);
  await addTeamMember(goneId, P1, 'lead', admin.token, A.token);
  const del = await deactivateProfile(A.token, goneId);
  check('owner deactivates a profile (inactive-profile case)', del.status === 200, del.body);
  const p1UserId = P1.userId;
  const [cal] =
    await core`SELECT is_lead, status FROM care_team_member WHERE id = ${leadMembership}::uuid`;
  check(
    'the lead seat is active and is_lead',
    cal?.is_lead === true && cal?.status === 'active',
    cal,
  );

  // Every table the flow may touch, for profiles that must NOT change (selfB, goneId).
  const bystanders = [selfB, goneId];
  const footprint = async () => ({
    plans:
      await core`SELECT count(*)::int AS n FROM care_plans WHERE profile_id = ANY(${bystanders}::uuid[])`,
    tasks:
      await core`SELECT count(*)::int AS n FROM care_plan_task WHERE profile_id = ANY(${bystanders}::uuid[])`,
    flags:
      await core`SELECT count(*)::int AS n FROM profile_red_flags WHERE profile_id = ANY(${bystanders}::uuid[])`,
    transitions:
      await core`SELECT count(*)::int AS n FROM rro_transition WHERE profile_id = ANY(${bystanders}::uuid[])`,
    audit:
      await core`SELECT count(*)::int AS n FROM care_team_audit WHERE profile_id = ANY(${bystanders}::uuid[]) AND action NOT IN ('added','consented','removed')`,
    docs: await ai`SELECT count(*)::int AS n FROM documents WHERE profile_id = ANY(${bystanders}::uuid[])`,
    cls: await ai`SELECT count(*)::int AS n FROM rro_classifications WHERE profile_id = ANY(${bystanders}::uuid[])`,
    logs: await ai`SELECT count(*)::int AS n FROM care_plan_drafts_log WHERE profile_id = ANY(${bystanders}::uuid[])`,
  });
  const bystanderBefore = await footprint();

  const dadCounts = async () => ({
    plans: await n(
      core`SELECT count(*)::int AS n FROM care_plans WHERE profile_id = ${dadId}::uuid`,
    ),
    versions: await n(
      core`SELECT count(*)::int AS n FROM care_plan_versions v JOIN care_plans p ON p.id = v.care_plan_id WHERE p.profile_id = ${dadId}::uuid`,
    ),
    tasks: await n(
      core`SELECT count(*)::int AS n FROM care_plan_task WHERE profile_id = ${dadId}::uuid`,
    ),
    flags: await n(
      core`SELECT count(*)::int AS n FROM profile_red_flags WHERE profile_id = ${dadId}::uuid`,
    ),
    transitions: await n(
      core`SELECT count(*)::int AS n FROM rro_transition WHERE profile_id = ${dadId}::uuid`,
    ),
    log: await n(
      ai`SELECT count(*)::int AS n FROM care_plan_drafts_log WHERE profile_id = ${dadId}::uuid`,
    ),
    cls: await n(
      ai`SELECT count(*)::int AS n FROM rro_classifications WHERE profile_id = ${dadId}::uuid`,
    ),
  });

  // ── 1. Wrong order and access refusals before any evidence ──────────────────────
  section('1. refusals before any evidence (draft)');
  await clearRateLimit(RL_DRAFT, P1.account.credentialId);
  const c0 = await dadCounts();
  let r = await draft(null, dadId);
  check('draft: no token -> 401', r.status === 401, r.body);
  r = await draft('not.a.token', dadId);
  check('draft: garbage token -> 401', r.status === 401, r.body);
  r = await draft(A.token, dadId);
  check('draft: the account holder is not a clinician -> 403', r.status === 403, r.body);
  r = await draft(B.token, dadId);
  check("draft: another tenant's account holder -> 403", r.status === 403, r.body);
  r = await draft(admin.token, dadId);
  check('draft: admin (no seat) -> 403', r.status === 403, r.body);
  r = await draft(P2.token, dadId);
  check('draft: provider with no seat -> 404', r.status === 404, r.body);
  r = await draft(P3.token, dadId);
  check('draft: nutrition member may not draft -> 403', r.status === 403, r.body);
  r = await draft(P1.token, selfB);
  check("draft: lead of dad on the stranger's profile -> 404", r.status === 404, r.body);
  r = await draft(P1.token, goneId);
  check('draft: deactivated profile -> 404', r.status === 404, r.body);
  r = await draft(P1.token, 'not-a-uuid');
  check('draft: malformed profile id -> 400', r.status === 400, r.body);
  r = await draft(P1.token, dadId);
  check(
    'draft before ANY classification -> 422 INSUFFICIENT_DATA (refuse rather than invent)',
    r.status === 422 && r.body?.error?.code === 'INSUFFICIENT_DATA',
    r.body,
  );
  check(
    '  none of that wrote a plan, version, task, flag, transition, log or classification',
    Bun.deepEquals(await dadCounts(), c0),
  );
  await expectRevoked(P1.account, 'POST', draftUrl(dadId), undefined, AIB);
  await clearRateLimit(RL_DRAFT, P1.account.credentialId);
  const phiDraftDenied = await phiAi(dadId, 'care_plan.draft_generate');
  check(
    'every refusal under the profile is in the ai-content PHI log (no success row yet)',
    phiDraftDenied.length >= 8 && phiDraftDenied.every((x) => x.success === false),
    phiDraftDenied.map((x) => x.status_code),
  );

  // ── 2. The original Drlogy PDF through the real upload flow ─────────────────────
  section('2. owner uploads the ORIGINAL Drlogy PDF; the reader reads it; readings extracted');
  const bytes = new Uint8Array(readFileSync(FIXTURE));
  let dec = await declareReport(AIB, null, dadId, bytes, 'application/pdf');
  check('upload: no token -> 401', dec.status === 401, dec.body);
  dec = await declareReport(AIB, B.token, dadId, bytes, 'application/pdf');
  check("upload: another tenant's account holder -> 404", dec.status === 404, dec.body);
  dec = await declareReport(AIB, A.token, goneId, bytes, 'application/pdf');
  check('upload: deactivated profile -> 404', dec.status === 404, dec.body);
  dec = await declareReport(AIB, A.token, dadId, bytes, 'application/pdf', {
    title: `Drlogy HbA1c ${RUN}`,
    fileName: 'drlogy-hba1c.pdf',
    reportedAt: '2026-09-01',
  });
  check('upload: declare -> 201', dec.status === 201 || dec.status === 200, dec.body);
  const reportId = dec.id;
  reportIds.push(reportId);
  check(
    'upload: bytes PUT to the LocalStack presigned URL -> 200',
    (await putBytes(dec, bytes)) === 200,
  );
  r = await ai$('POST', `/reports/${reportId}/complete`, A.token);
  check('upload: complete -> 2xx', r.status >= 200 && r.status < 300, r.body);
  const rep = await waitReport(AIB, A.token, reportId);
  check(
    'reader: processing_status read, read_method text_layer',
    rep?.processing_status === 'read' && rep?.read_method === 'text_layer',
    rep,
  );
  const [docRow] = await ai`SELECT * FROM documents WHERE id = ${reportId}::uuid`;
  check(
    'documents row: profile, mime, size, status read, one page',
    docRow?.profile_id === dadId &&
      docRow?.mime_type === 'application/pdf' &&
      Number(docRow?.file_size) === bytes.byteLength &&
      docRow?.processing_status === 'read' &&
      docRow?.page_count === 1,
    docRow,
  );
  const pages = await ai`SELECT * FROM report_pages WHERE document_id = ${reportId}::uuid`;
  check(
    'one report_pages row from the text layer, no OCR confidence, text mentions HbA1c',
    pages.length === 1 &&
      pages[0]?.method === 'text_layer' &&
      pages[0]?.ocr_confidence === null &&
      /hba1c|glycosylated/i.test(pages[0]?.text as string),
  );

  r = await ai$('POST', `/reports/${reportId}/extract`, null);
  check('extract: no token -> 401', r.status === 401, r.body);
  r = await ai$('POST', `/reports/${reportId}/extract`, B.token);
  check('extract: another tenant -> 404', r.status === 404, r.body);
  r = await ai$('POST', `/reports/${reportId}/extract`, A.token);
  check('extract -> 202', r.status === 202, r.body);
  const list = await ai$('GET', `/reports/${reportId}/readings`, A.token);
  const readings: Json[] = list.body?.data ?? [];
  const hba1c = readings.find((x) => x.marker_code === 'hba1c');
  check(
    'one reading: HbA1c 8.9 %, proposed and provisional (gold: drlogy-hba1c.expected.json)',
    readings.length === 1 &&
      Number(hba1c?.value) === 8.9 &&
      hba1c?.unit === '%' &&
      hba1c?.status === 'proposed' &&
      hba1c?.provisional === true,
    readings,
  );
  const [rdRow] = await ai`SELECT * FROM biomarker_readings WHERE id = ${hba1c?.id}::uuid`;
  check(
    'biomarker_readings row equals the response: profile, document, marker, value, unit, proposed',
    rdRow?.profile_id === dadId &&
      rdRow?.document_id === reportId &&
      rdRow?.marker_code === 'hba1c' &&
      Number(rdRow?.value) === Number(hba1c?.value) &&
      rdRow?.unit === hba1c?.unit &&
      rdRow?.status === 'proposed',
    rdRow,
  );
  r = await ai$('GET', `/reports/${reportId}/readings`, B.token);
  check('readings: another tenant -> 404', r.status === 404, r.body);

  // ── 3. Wrong order: classification and draft before the lead confirmed anything ─
  section('3. no confirmed evidence: classification refuses, the draft refuses 422');
  r = await ai$('POST', `/profiles/${dadId}/rro/domain-classification`, null);
  check('classification: no token -> 401', r.status === 401, r.body);
  r = await ai$('POST', `/profiles/${dadId}/rro/domain-classification`, B.token);
  check(
    "classification: another tenant's account holder -> 404 or 403",
    [403, 404].includes(r.status),
    r.body,
  );
  r = await ai$('POST', `/profiles/${dadId}/rro/domain-classification`, A.token);
  check(
    'classification with only a PROPOSED reading stores a refusal (insufficient_data, no suggestion)',
    r.status === 200 &&
      r.body?.data?.refused_reason === 'insufficient_data' &&
      r.body?.data?.suggested_state === null,
    r.body?.data,
  );
  const refusalId = r.body?.data?.id as string;
  r = await draft(P1.token, dadId);
  check(
    'draft: the latest classification is a refusal -> 422 INSUFFICIENT_DATA',
    r.status === 422 && r.body?.error?.code === 'INSUFFICIENT_DATA',
    r.body,
  );
  const stateRow = () => one(core`SELECT * FROM rro_state WHERE profile_id = ${dadId}::uuid`);
  const s0 = await stateRow();
  check(
    'rro_state is still intake with no suggestion',
    s0?.current_state === 'intake' && s0?.suggested_state === null,
    s0,
  );

  // ── 4. The lead confirms the reading ────────────────────────────────────────────
  section('4. lead confirms the reading (owner cannot)');
  r = await ai$('POST', `/readings/${hba1c.id}/confirm`, null);
  check('confirm: no token -> 401', r.status === 401, r.body);
  r = await ai$('POST', `/readings/${hba1c.id}/confirm`, A.token);
  check(
    'confirm: the account holder cannot decide -> 403/409',
    [403, 409].includes(r.status),
    r.body,
  );
  r = await ai$('POST', `/readings/${hba1c.id}/confirm`, P2.token);
  check('confirm: provider with no seat -> 404', r.status === 404, r.body);
  r = await ai$('POST', `/readings/${hba1c.id}/confirm`, P1.token);
  check(
    'confirm: the lead -> 200 confirmed',
    r.status === 200 && r.body?.data?.status === 'confirmed',
    r.body,
  );
  const [cfRow] = await ai`SELECT * FROM biomarker_readings WHERE id = ${hba1c.id}::uuid`;
  check(
    'biomarker_readings: status confirmed, reviewed_by the lead',
    cfRow?.status === 'confirmed' &&
      cfRow?.reviewed_by_auth_id === P1.account.credentialId &&
      Boolean(cfRow?.reviewed_at),
    cfRow,
  );

  // ── 5. Report sections (rules writer) ───────────────────────────────────────────
  section('5. report sections (rules writer, fake mode)');
  r = await ai$('POST', `/reports/${reportId}/sections/generate`, null);
  check('sections: no token -> 401', r.status === 401, r.body);
  r = await ai$('POST', `/reports/${reportId}/sections/generate`, B.token);
  check('sections: another tenant -> 404', r.status === 404, r.body);
  r = await ai$('POST', `/reports/${reportId}/sections/generate`, A.token);
  const made: Json[] = r.body?.data ?? [];
  check(
    'sections: owner generates -> 200 with sections',
    r.status === 200 && made.length > 0,
    r.body,
  );
  const secRows =
    await ai`SELECT * FROM report_sections WHERE document_id = ${reportId}::uuid ORDER BY sort_order`;
  check(
    'report_sections rows equal the response field by field (id, report, type, order, title, body; writer deterministic, prompt sections-rules-1)',
    secRows.length === made.length &&
      made.every((m, i) => {
        const d = secRows[i];
        return (
          m.id === d?.id &&
          d?.profile_id === dadId &&
          m.section_type === d?.section_type &&
          m.sort_order === d?.sort_order &&
          m.title === d?.title &&
          m.body === d?.body &&
          m.report_id === d?.document_id &&
          m.model === d?.model &&
          m.prompt_version === d?.prompt_version
        );
      }) &&
      secRows.every((x) => x.model === 'deterministic' && x.prompt_version === 'sections-rules-1'),
    { made: made[0], row: secRows[0] },
  );
  check(
    'sections include the confirmed HbA1c and at least one suggestion/next_step/flag section',
    secRows.some((x) => x.marker_code === 'hba1c') &&
      secRows.some((x) => ['suggestion', 'next_step', 'flag'].includes(x.section_type as string)),
    secRows.map((x) => `${x.section_type}:${x.marker_code}`),
  );
  r = await ai$('GET', `/reports/${reportId}/sections`, A.token);
  check(
    'sections: owner lists them (200, same count)',
    r.status === 200 && r.body?.data?.length === made.length,
    r.body,
  );
  r = await ai$('GET', `/reports/${reportId}/sections`, B.token);
  check('sections: another tenant -> 404', r.status === 404, r.body);

  // ── 6. Domain classification ────────────────────────────────────────────────────
  section('6. domain classification (rules): metabolic reverse, suggestion lands in user-provider');
  const cBefore = await dadCounts();
  r = await ai$('POST', `/profiles/${dadId}/rro/domain-classification`, A.token);
  check('classification -> 200', r.status === 200, r.body);
  const cl = r.body?.data as Json;
  const classificationId = cl?.id as string;
  check(
    'engine answered as itself: provider rules, modelId null, no fallback, suggested_state reverse, not transitioned',
    cl?.provider === 'rules' &&
      cl?.modelId === null &&
      cl?.fallbackFrom === undefined &&
      cl?.suggested_state === 'reverse' &&
      cl?.transitioned === false &&
      cl?.classification?.domains?.metabolic?.status === 'reverse' &&
      cl?.classification?.domains?.metabolic?.score === 3,
    { ...cl, classification: cl?.classification?.domains?.metabolic },
  );
  const [clRow] = await ai`SELECT * FROM rro_classifications WHERE id = ${classificationId}::uuid`;
  check(
    'rro_classifications row equals the response (profile, provider, prompt_version, suggested_state, scores, transitioned false)',
    clRow?.profile_id === dadId &&
      clRow?.provider === cl.provider &&
      clRow?.prompt_version === cl.promptVersion &&
      clRow?.suggested_state === 'reverse' &&
      clRow?.refused_reason === null &&
      clRow?.transitioned === false &&
      Bun.deepEquals(clRow?.domain_scores, cl.classification),
    clRow,
  );
  check('classification count grew by exactly 1', (await dadCounts()).cls === cBefore.cls + 1);
  const s1 = await stateRow();
  check(
    'user-provider rro_state: stage UNCHANGED (intake), Reverse suggested by rules citing this classification',
    s1?.current_state === 'intake' &&
      s1?.suggested_state === 'reverse' &&
      s1?.suggested_classification_id === classificationId &&
      s1?.review_required === false,
    s1,
  );
  check(
    'the classifier raised no red flag for a plain high HbA1c',
    (await dadCounts()).flags === 0,
  );
  check(
    'classification PHI audit rows exist under the profile',
    (await phiAi(dadId, 'rro.domain_classification')).filter((x) => x.success === true).length >= 2,
  );

  // ── 7. The care plan DRAFT ──────────────────────────────────────────────────────
  section('7. lead requests the DRAFT; provenance, placeholder, audit');
  await clearRateLimit(RL_DRAFT, P1.account.credentialId);
  const before7 = await dadCounts();
  r = await draft(P1.token, dadId);
  check('draft -> 201', r.status === 201, r.body);
  const d = r.body?.data as Json;
  const v = d?.version as Json;
  const items = v?.items as Json[];
  check(
    'response: plan_status draft, version 1 draft with id; provider rules, modelId null, promptVersion care-plan-rules-1, no fallback',
    Boolean(d?.care_plan_id) &&
      d.plan_status === 'draft' &&
      v?.version === 1 &&
      v?.status === 'draft' &&
      Boolean(v?.id) &&
      d?.provider === 'rules' &&
      d?.modelId === null &&
      d?.promptVersion === 'care-plan-rules-1' &&
      d?.fallbackFrom === undefined,
    d,
  );
  const rx = items.filter((i) => i.category === 'prescription');
  check(
    'exactly one prescription item (clinician placeholder) and one urgent-care placeholder (G230); they are the only clinician_to_complete lines',
    rx.length === 1 &&
      rx[0].label === PLACEHOLDER_LABEL &&
      rx[0].clinician_to_complete === true &&
      items.filter((i) => i.clinician_to_complete).length === 2 &&
      items.filter(
        (i) =>
          i.item_key === 'general_urgent_care_clinician_line' &&
          i.category === 'safety' &&
          i.clinician_to_complete === true &&
          i.instructions === undefined,
      ).length === 1,
    rx,
  );
  check(
    'metabolic reverse content present (refined sugar nutrition, weekly fasting glucose check)',
    items.some((i) => i.item_key === 'metabolic_limit_refined_sugar') &&
      items.some(
        (i) => i.item_key === 'metabolic_fasting_glucose_check' && i.frequency === 'weekly',
      ),
    items.map((i) => i.item_key),
  );
  check(
    'no medication name, dose or unit anywhere in the draft',
    !MEDICATION_WORDS.test(JSON.stringify({ t: v.title, s: v.summary, items })),
  );
  check(
    'summary says nothing is approved yet',
    v.summary.includes('nothing in it has been approved'),
    v.summary,
  );

  const [vRow] = await core`SELECT * FROM care_plan_versions WHERE id = ${v.id}::uuid`;
  const [pRow] = await core`SELECT * FROM care_plans WHERE id = ${d.care_plan_id}::uuid`;
  check(
    'care_plan_versions equals the response: items, version, title, summary, status draft, created_by lead, not approved',
    Bun.deepEquals(vRow?.items, items) &&
      vRow?.version === 1 &&
      vRow?.title === v.title &&
      vRow?.summary === v.summary &&
      vRow?.status === 'draft' &&
      vRow?.care_plan_id === d.care_plan_id &&
      vRow?.created_by === p1UserId &&
      v.created_by === p1UserId &&
      vRow?.approved_by === null &&
      vRow?.approved_at === null &&
      new Date(vRow?.created_at).toISOString() === v.created_at,
    vRow,
  );
  check(
    'care_plans: profile, status draft (never approved), current_version 1, created_by the lead',
    pRow?.profile_id === dadId &&
      pRow?.status === 'draft' &&
      pRow?.current_version === 1 &&
      pRow?.created_by === p1UserId,
    pRow,
  );
  const gnr = vRow?.generation as Json;
  check(
    'generation provenance stored and equal to the response: rules, model null, promptVersion, generatedAt',
    Bun.deepEquals(gnr, v.generation) &&
      gnr?.provider === 'rules' &&
      gnr?.model === null &&
      gnr?.promptVersion === 'care-plan-rules-1' &&
      typeof gnr?.generatedAt === 'string',
    gnr,
  );
  check(
    'generation.sourceIds = [the LATEST classification (not the earlier refusal), ...section ids]',
    gnr?.sourceIds?.[0] === classificationId &&
      classificationId !== refusalId &&
      d.domainClassificationId === classificationId &&
      Bun.deepEquals(gnr.sourceIds.slice(1), d.sourceSectionIds) &&
      d.sourceSectionIds.length > 0 &&
      d.sourceSectionIds.every((id: string) => secRows.some((x) => x.id === id)),
    { sourceIds: gnr?.sourceIds, classificationId, refusalId },
  );
  const aud = await auditRows(dadId, 'care_plan_draft_generated');
  check(
    'care_team_audit care_plan_draft_generated: lead seat, lead user, version id, provider rules, item count',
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
  const [lg] = await ai`SELECT * FROM care_plan_drafts_log WHERE profile_id = ${dadId}::uuid`;
  check(
    'care_plan_drafts_log: one row = logId; requester, rules, no model, sources, classification, version, count, no fallback',
    lg?.id === d.logId &&
      lg?.requested_by_auth_id === P1.account.credentialId &&
      lg?.provider === 'rules' &&
      lg?.model_id === null &&
      lg?.prompt_version === 'care-plan-rules-1' &&
      Bun.deepEquals(lg?.source_section_ids, d.sourceSectionIds) &&
      lg?.domain_classification_id === classificationId &&
      lg?.plan_version_id === v.id &&
      lg?.items_count === items.length &&
      lg?.fallback_from === null &&
      lg?.fallback_reason === null,
    lg,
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
  const phiOk = (await phiAi(dadId, 'care_plan.draft_generate')).filter((x) => x.success === true);
  check(
    'ai-content PHI audit: one successful care_plan.draft_generate (lead, 201, POST, path, care_delivery)',
    phiOk.length === 1 &&
      phiOk[0]?.actor_id === P1.account.credentialId &&
      phiOk[0]?.status_code === 201 &&
      phiOk[0]?.method === 'POST' &&
      phiOk[0]?.path === draftUrl(dadId) &&
      phiOk[0]?.purpose === 'care_delivery',
    phiOk,
  );
  const after7 = await dadCounts();
  check(
    'only expected rows changed: +1 plan, +1 version, +1 log; ZERO tasks, flags, transitions, classifications',
    after7.plans === before7.plans + 1 &&
      after7.versions === before7.versions + 1 &&
      after7.log === before7.log + 1 &&
      after7.tasks === 0 &&
      after7.flags === 0 &&
      after7.transitions === before7.transitions &&
      after7.cls === before7.cls,
    { before7, after7 },
  );
  const s7 = await stateRow();
  check(
    'rro_state untouched by the draft (intake, same suggestion)',
    s7?.current_state === 'intake' &&
      s7?.suggested_state === 'reverse' &&
      s7?.updated_at?.getTime() === s1?.updated_at?.getTime(),
  );
  const usage =
    await ai`SELECT purpose, provider, kind, cost_usd FROM ai_usage WHERE profile_id = ${dadId}::uuid OR document_id = ${reportId}::uuid`;
  check(
    'metering in fake mode: rules write NO report_sections / care_plan_draft / domain usage rows, nothing billed (no bedrock, no textract, cost 0)',
    usage.every(
      (u) =>
        u.provider !== 'bedrock' &&
        u.provider !== 'textract' &&
        Number(u.cost_usd ?? 0) === 0 &&
        !['report_sections', 'care_plan_draft'].includes(u.purpose as string),
    ),
    usage,
  );

  // ── 8. The owner never sees the draft ───────────────────────────────────────────
  section('8. the draft is invisible to the owner and to other tenants');
  r = await http('GET', plansUrl(dadId), A.token);
  check('owner list: 200 and EMPTY', r.status === 200 && r.body?.data?.length === 0, r.body);
  r = await http('GET', `${plansUrl(dadId)}/${d.care_plan_id}`, A.token);
  check('owner GET the plan -> 404', r.status === 404, r.body);
  r = await http('GET', `${plansUrl(dadId)}/${d.care_plan_id}/versions/1`, A.token);
  check('owner GET version 1 -> 404', r.status === 404, r.body);
  r = await http('GET', `/profiles/${dadId}/care-plan/tasks`, A.token);
  check('owner tasks: 200, none', r.status === 200 && r.body?.data?.length === 0, r.body);
  r = await http('GET', plansUrl(dadId), B.token);
  check("another tenant's account holder: list -> 404", r.status === 404, r.body);
  r = await http('GET', `${plansUrl(dadId)}/${d.care_plan_id}`, B.token);
  check("another tenant's account holder: GET plan -> 404", r.status === 404, r.body);
  r = await http('GET', plansUrl(dadId), P2.token);
  check('provider with no seat: list -> 404', r.status === 404, r.body);
  r = await http('GET', plansUrl(dadId), null);
  check('list: no token -> 401', r.status === 401, r.body);
  r = await http('GET', plansUrl(dadId), P1.token);
  const tv = r.body?.data?.[0]?.versions?.[0];
  check(
    'the lead DOES see the draft with created_by and generation provenance',
    r.status === 200 &&
      tv?.status === 'draft' &&
      tv?.created_by === p1UserId &&
      Bun.deepEquals(tv?.generation, gnr) &&
      Bun.deepEquals(tv?.items, items),
    r.body,
  );
  r = await http('GET', `${plansUrl(dadId)}/${d.care_plan_id}`, P3.token);
  check(
    'the nutrition member can read the draft',
    r.status === 200 && r.body?.data?.versions?.[0]?.status === 'draft',
    r.body,
  );
  await clearRateLimit(RL_DRAFT, P1.account.credentialId);
  r = await draft(P1.token, dadId);
  check(
    'a second draft while one exists -> 409 CARE_PLAN_DRAFT_EXISTS',
    r.status === 409 && r.body?.error?.code === 'CARE_PLAN_DRAFT_EXISTS',
    r.body,
  );
  check(
    '  refused before generating: still one version and one log row',
    (await dadCounts()).versions === 1 && (await dadCounts()).log === 1,
  );

  // ── 9. Wrong order on approval, then the lead completes the placeholder ────────
  section('9. approve: wrong order, then edit the placeholder, then approve');
  r = await http('POST', approveUrl(dadId, d.care_plan_id), null);
  check('approve: no token -> 401', r.status === 401, r.body);
  r = await http('POST', approveUrl(dadId, d.care_plan_id), A.token);
  check('approve: the account holder -> 403', r.status === 403, r.body);
  r = await http('POST', approveUrl(dadId, d.care_plan_id), B.token);
  check("approve: another tenant's account holder -> 403", r.status === 403, r.body);
  r = await http('POST', approveUrl(dadId, d.care_plan_id), P2.token);
  check('approve: provider with no seat -> 404', r.status === 404, r.body);
  r = await http('POST', approveUrl(dadId, d.care_plan_id), P3.token);
  check('approve: non-lead member -> 403', r.status === 403, r.body);
  r = await http('POST', approveUrl(dadId, d.care_plan_id), admin.token);
  check('approve: admin -> 403', r.status === 403, r.body);
  r = await http('POST', approveUrl(dadId, d.care_plan_id), P1.token);
  check(
    'approve BEFORE the placeholder is edited -> 409 CARE_PLAN_CLINICIAN_ITEMS_PENDING',
    r.status === 409 && r.body?.error?.code === 'CARE_PLAN_CLINICIAN_ITEMS_PENDING',
    r.body,
  );
  check(
    '  version still a draft, plan still draft, no tasks, no approval audit',
    (await one(core`SELECT status FROM care_plan_versions WHERE id = ${v.id}::uuid`)).status ===
      'draft' &&
      (await dadCounts()).tasks === 0 &&
      (await auditRows(dadId, 'care_plan_approved')).length === 0,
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
  const edit = { title: 'Dad plan, reviewed by lead', summary: v.summary, items: edited };
  r = await http('PUT', `${plansUrl(dadId)}/${d.care_plan_id}`, A.token, edit);
  check('edit: the account holder -> 403', r.status === 403, r.body);
  r = await http('PUT', `${plansUrl(dadId)}/${d.care_plan_id}`, P3.token, edit);
  check('edit: a nutrition member -> 403', r.status === 403, r.body);
  r = await http('PUT', `${plansUrl(dadId)}/${d.care_plan_id}`, B.token, edit);
  check(
    "edit: another tenant's account holder -> 403 or 404",
    [403, 404].includes(r.status),
    r.body,
  );
  r = await http('PUT', `${plansUrl(dadId)}/${d.care_plan_id}`, P1.token, edit);
  check(
    'edit: the lead replaces the placeholder -> 200, still version 1 draft',
    r.status === 200 && r.body?.data?.version === 1 && r.body?.data?.status === 'draft',
    r.body,
  );
  const [edRow] = await core`SELECT * FROM care_plan_versions WHERE id = ${v.id}::uuid`;
  check(
    'edit replaced the items in place; generation provenance and created_by kept',
    Bun.deepEquals(edRow?.items, edited) &&
      Bun.deepEquals(edRow?.generation, gnr) &&
      edRow?.title === edit.title &&
      edRow?.created_by === p1UserId,
    edRow,
  );
  const owner0 = await http('GET', plansUrl(dadId), A.token);
  check(
    'after the edit the owner STILL sees nothing',
    owner0.status === 200 && owner0.body?.data?.length === 0,
    owner0.body,
  );

  const beforeApprove = await dadCounts();
  r = await http('POST', approveUrl(dadId, d.care_plan_id), P1.token);
  check('approve: the lead -> 200', r.status === 200, r.body);
  const [okV] = await core`SELECT * FROM care_plan_versions WHERE id = ${v.id}::uuid`;
  const [okP] = await core`SELECT * FROM care_plans WHERE id = ${d.care_plan_id}::uuid`;
  check(
    'version approved by the lead (approved_at set); plan active, current_version 1; provenance kept',
    okV?.status === 'approved' &&
      okV?.approved_by === p1UserId &&
      Boolean(okV?.approved_at) &&
      okP?.status === 'active' &&
      okP?.current_version === 1 &&
      Bun.deepEquals(okV?.generation, gnr),
    [okV?.status, okP?.status],
  );
  // The urgent-care line is shown in the plan but creates no task (G252/G255).
  const taskItems = edited.filter((i) => i.item_key !== 'general_urgent_care_clinician_line');
  const tasks =
    await core`SELECT item_key, category, frequency, target_count, status, plan_version_id FROM care_plan_task WHERE care_plan_id = ${d.care_plan_id}::uuid ORDER BY item_key`;
  check(
    'tasks materialised on approval: one per approved item, active, linked to the version, none for the placeholder',
    Bun.deepEquals(
      tasks.map((t) => t.item_key as string).sort(),
      taskItems.map((i) => i.item_key as string).sort(),
    ) &&
      !tasks.some((t) => t.item_key === 'general_urgent_care_clinician_line') &&
      tasks.every((t) => t.status === 'active' && t.plan_version_id === v.id) &&
      !tasks.some((t) => t.item_key === 'prescription_clinician_placeholder') &&
      tasks.every((t) => {
        const i = edited.find((x) => x.item_key === t.item_key);
        return (
          i &&
          i.category === t.category &&
          i.frequency === t.frequency &&
          i.target_count === t.target_count
        );
      }),
    tasks,
  );
  const apAud = await auditRows(dadId, 'care_plan_approved');
  check(
    'care_team_audit care_plan_approved: one row, lead seat and user',
    apAud.length === 1 &&
      apAud[0]?.membership_id === leadMembership &&
      apAud[0]?.actor_user_id === p1UserId,
    apAud,
  );
  const phiAp = (await phiCore(dadId, 'care_plan.access')).filter(
    (x) => x.path === approveUrl(dadId, d.care_plan_id) && x.method === 'POST',
  );
  check(
    'user-provider PHI audit (care_plan.access, POST .../approve): one 200 success by the lead, refusals logged as failures',
    phiAp.filter((x) => x.success === true).length === 1 &&
      phiAp.find((x) => x.success === true)?.status_code === 200 &&
      phiAp.find((x) => x.success === true)?.actor_id === P1.account.credentialId &&
      phiAp.some((x) => x.status_code === 401) &&
      phiAp.filter((x) => x.status_code === 409).length >= 1,
    phiAp.map((x) => [x.status_code, x.success]),
  );
  const afterApprove = await dadCounts();
  check(
    'only expected rows changed by the approval: +tasks, nothing else (plans, versions, flags, transitions, log, classifications)',
    afterApprove.tasks === taskItems.length &&
      afterApprove.plans === beforeApprove.plans &&
      afterApprove.versions === beforeApprove.versions &&
      afterApprove.flags === 0 &&
      afterApprove.transitions === beforeApprove.transitions &&
      afterApprove.log === beforeApprove.log,
    { beforeApprove, afterApprove },
  );
  r = await http('GET', plansUrl(dadId), A.token);
  const ov = r.body?.data?.[0]?.versions?.[0];
  check(
    "owner now sees the APPROVED version with the lead's edited items, without created_by or generation",
    r.status === 200 &&
      r.body?.data?.length === 1 &&
      ov?.status === 'approved' &&
      Bun.deepEquals(ov?.items, edited) &&
      !('created_by' in ov) &&
      !('generation' in ov),
    r.body,
  );
  r = await http('GET', `/profiles/${dadId}/care-plan/tasks`, A.token);
  check(
    'owner sees the tasks',
    r.status === 200 && r.body?.data?.length === taskItems.length,
    r.body,
  );
  r = await http('POST', approveUrl(dadId, d.care_plan_id), P1.token);
  check(
    'approve again with no draft -> 409 NO_DRAFT_VERSION',
    r.status === 409 && r.body?.error?.code === 'NO_DRAFT_VERSION',
    r.body,
  );

  // ── 10. Stage confirms (the lead's decision, never the AI's) ───────────────────
  section('10. the lead walks the stage to optimise (so the step back can be tested)');
  const tBefore = (await dadCounts()).transitions;
  r = await http('POST', confirmUrl(dadId), A.token, { state: 'reverse', reason: 'owner tries' });
  check('stage confirm: the account holder -> 403', r.status === 403, r.body);
  r = await http('POST', confirmUrl(dadId), P3.token, { state: 'reverse', reason: 'member tries' });
  check('stage confirm: a non-lead member -> 403', r.status === 403, r.body);
  r = await http('POST', confirmUrl(dadId), P1.token, {
    state: 'reverse',
    reason: 'Agree with the suggestion.',
    classificationId,
  });
  check(
    'stage confirm intake -> reverse (the suggestion, with the classification) -> 200',
    r.status === 200 &&
      r.body?.data?.rroState?.current_state === 'reverse' &&
      r.body?.data?.stateChanged === true,
    r.body,
  );
  const t1 = await one(
    core`SELECT * FROM rro_transition WHERE id = ${r.body?.data?.transitionId}::uuid`,
  );
  check(
    'rro_transition: intake -> reverse, source clinician (never ai_classifier), reason kept',
    t1?.from_state === 'intake' &&
      t1?.to_state === 'reverse' &&
      t1?.source === 'clinician' &&
      t1?.reason === 'Agree with the suggestion.',
    t1,
  );
  for (const st of ['restore', 'optimise']) {
    r = await http('POST', confirmUrl(dadId), P1.token, {
      state: st,
      reason: `Clinical judgement: ${st}.`,
    });
    check(
      `stage confirm -> ${st} (200, lead's judgement)`,
      r.status === 200 && r.body?.data?.rroState?.current_state === st,
      r.body,
    );
  }
  const trs =
    await core`SELECT from_state, to_state, source, override_of_review FROM rro_transition WHERE profile_id = ${dadId}::uuid ORDER BY created_at`;
  check(
    'three transitions added; all by the clinician (the only other row is the system intake row); restore and optimise were overrides of the review (criteria not met) and say so',
    (await dadCounts()).transitions === tBefore + 3 &&
      trs.filter((x) => x.source !== 'clinician').length === 1 &&
      trs.filter((x) => x.source !== 'clinician')[0]?.to_state === 'intake' &&
      trs.find((x) => x.to_state === 'restore')?.override_of_review === true &&
      trs.find((x) => x.to_state === 'optimise')?.override_of_review === true &&
      (await auditRows(dadId, 'transition_override')).length === 2,
    trs,
  );
  check(
    "the draft step did not move the stage: the only moves are the lead's confirms",
    (await stateRow()).current_state === 'optimise',
  );

  // ── 11. A second draft on the active plan (version 2) ──────────────────────────
  section('11. next draft on an active plan -> version 2 draft; owner still sees version 1');
  await clearRateLimit(RL_DRAFT, P1.account.credentialId);
  r = await draft(P1.token, dadId);
  check(
    'draft -> 201, version 2, plan_status active, same plan',
    r.status === 201 &&
      r.body?.data?.version?.version === 2 &&
      r.body?.data?.plan_status === 'active' &&
      r.body?.data?.care_plan_id === d.care_plan_id,
    r.body,
  );
  const d2 = r.body?.data as Json;
  const v2 = d2?.version as Json;
  const [v2Row] = await core`SELECT * FROM care_plan_versions WHERE id = ${v2?.id}::uuid`;
  check(
    'v2 row: draft, version 2, rules provenance, items equal the response; plan stays active at version 1',
    v2Row?.status === 'draft' &&
      v2Row?.version === 2 &&
      v2Row?.generation?.provider === 'rules' &&
      Bun.deepEquals(v2Row?.items, v2?.items) &&
      (
        await one(
          core`SELECT status, current_version FROM care_plans WHERE id = ${d.care_plan_id}::uuid`,
        )
      ).current_version === 1,
  );
  check(
    'two drafts logged and audited',
    (await dadCounts()).log === 2 &&
      (await auditRows(dadId, 'care_plan_draft_generated')).length === 2,
  );
  r = await http('GET', plansUrl(dadId), A.token);
  check(
    'owner still sees only version 1 (v2 draft hidden)',
    r.body?.data?.[0]?.versions?.length === 1 && r.body.data[0].versions[0].version === 1,
    r.body,
  );
  const v2Items = (v2.items as Json[])
    .filter((i) => !i.clinician_to_complete)
    .map((i) => ({ ...i }));
  v2Items.push({
    item_key: 'prescription_as_written',
    label: 'Prescription as agreed with your clinician',
    category: 'prescription',
    frequency: 'daily',
    target_count: 1,
  });
  v2Items.push({
    item_key: 'general_urgent_care_clinician_line',
    label: 'When to seek urgent care',
    category: 'safety',
    frequency: 'custom',
    target_count: 1,
    instructions: 'Written by the lead clinician for this patient.',
  });
  r = await http('PUT', `${plansUrl(dadId)}/${d.care_plan_id}`, P1.token, {
    title: 'Dad plan v2, reviewed by lead',
    summary: v2.summary,
    items: v2Items,
  });
  check(
    'the lead completes the v2 placeholder (200, still the draft v2)',
    r.status === 200 && r.body?.data?.version === 2 && r.body?.data?.status === 'draft',
    r.body,
  );

  // ── 12. Red flag: raise ────────────────────────────────────────────────────────
  section('12. red flag: negatives, then the lead raises one');
  const flagBody = {
    flag: 'severe_hypertension',
    note: 'BP 190/120 at the clinic visit, repeated after rest.',
  };
  r = await http('POST', flagsUrl(dadId), null, flagBody);
  check('raise: no token -> 401', r.status === 401, r.body);
  r = await http('POST', flagsUrl(dadId), A.token, flagBody);
  check('raise: the account holder -> 403', r.status === 403, r.body);
  r = await http('POST', flagsUrl(dadId), admin.token, flagBody);
  check('raise: admin -> 403', r.status === 403, r.body);
  r = await http('POST', flagsUrl(dadId), B.token, flagBody);
  check("raise: another tenant's account holder -> 403", r.status === 403, r.body);
  r = await http('POST', flagsUrl(dadId), P2.token, flagBody);
  check('raise: provider with no seat -> 404', r.status === 404, r.body);
  r = await http('POST', flagsUrl(goneId), P1.token, flagBody);
  check('raise: deactivated profile -> 404', r.status === 404, r.body);
  r = await http('POST', flagsUrl(dadId), P1.token, { flag: 'acute', note: 'x' });
  check('raise: flag "acute" is classifier-only -> 400', r.status === 400, r.body);
  r = await http('POST', flagsUrl(dadId), P1.token, { flag: 'severe_hypertension' });
  check('raise: missing note -> 400', r.status === 400, r.body);
  await expectRevoked(P1.account, 'POST', flagsUrl(dadId), flagBody);
  check('  no flag was written by any refusal', (await dadCounts()).flags === 0);

  const mailsBefore = (
    await core`SELECT count(*)::int AS n FROM notification_log WHERE profile_id = ${dadId}::uuid`
  )[0]?.n as number;
  r = await http('POST', flagsUrl(dadId), P1.token, flagBody);
  check('raise: the lead -> 201', r.status === 201, r.body);
  const flag = r.body?.data as Json;
  const [fRow] = await core`SELECT * FROM profile_red_flags WHERE id = ${flag?.id}::uuid`;
  check(
    'profile_red_flags row equals the response: key, source clinician, raised_by the lead, note, open, classification null',
    fRow?.profile_id === dadId &&
      fRow?.flag_key === 'severe_hypertension' &&
      fRow?.source === 'clinician' &&
      fRow?.raised_by_auth_id === P1.account.credentialId &&
      fRow?.note === flagBody.note &&
      fRow?.status === 'open' &&
      fRow?.classification_id === null &&
      flag?.status === 'open' &&
      flag?.flag_key === fRow?.flag_key,
    fRow,
  );
  const raised = await auditRows(dadId, 'red_flag_raised');
  check(
    'care_team_audit red_flag_raised: one row, the lead',
    raised.length === 1 &&
      raised[0]?.actor_user_id === p1UserId &&
      raised[0]?.membership_id === leadMembership,
    raised,
  );
  const s12 = await stateRow();
  check(
    'rro_state: review_required true, stage still optimise, Reverse is the pending suggestion',
    s12?.review_required === true &&
      s12?.current_state === 'optimise' &&
      s12?.suggested_state === 'reverse',
    s12,
  );
  r = await http('GET', `/profiles/${dadId}/rro-state`, A.token);
  check(
    'the owner is told a review is open and how many; the clinician note never reaches the owner (G77: review_reason does carry the flag key)',
    r.status === 200 &&
      r.body?.data?.review_required === true &&
      r.body?.data?.open_red_flag_count === 1 &&
      !JSON.stringify(r.body).includes('BP 190/120') &&
      !JSON.stringify(r.body).includes(flagBody.note),
    r.body,
  );
  r = await http('GET', flagsUrl(dadId), A.token);
  check('list flags: the account holder -> 403', r.status === 403, r.body);
  r = await http('GET', `${flagsUrl(dadId)}?status=open`, P1.token);
  check(
    'list flags: the lead sees the open flag',
    r.status === 200 && r.body?.data?.open_count === 1 && r.body?.data?.flags?.[0]?.id === flag.id,
    r.body,
  );
  const mailsAfter = (
    await core`SELECT count(*)::int AS n FROM notification_log WHERE profile_id = ${dadId}::uuid`
  )[0]?.n as number;
  const alertRows =
    await core`SELECT metadata FROM notification_log WHERE profile_id = ${dadId}::uuid AND metadata->>'kind' = 'red_flag_lead_alert'`;
  check(
    'the lead raised it, so nobody is alerted: no red_flag_lead_alert and no new notification_log row (docs/23)',
    alertRows.length === 0 && mailsAfter === mailsBefore,
    alertRows,
  );

  // ── 13. Red flag: approval blocked ─────────────────────────────────────────────
  section('13. approval under an open flag -> 409 CLINICAL_REVIEW_REQUIRED');
  const beforeBlocked = await dadCounts();
  r = await http('POST', approveUrl(dadId, d.care_plan_id), P1.token);
  check(
    'approve v2 -> 409 CLINICAL_REVIEW_REQUIRED, details.openFlags names the flag',
    r.status === 409 &&
      r.body?.error?.code === 'CLINICAL_REVIEW_REQUIRED' &&
      r.body?.error?.details?.openFlags?.length === 1 &&
      r.body.error.details.openFlags[0].id === flag.id &&
      r.body.error.details.openFlags[0].flag_key === 'severe_hypertension',
    r.body,
  );
  const [v2Still] =
    await core`SELECT status, approved_by FROM care_plan_versions WHERE id = ${v2.id}::uuid`;
  check(
    '  v2 is still a draft, v1 still approved, plan current_version 1, no new tasks',
    v2Still?.status === 'draft' &&
      v2Still?.approved_by === null &&
      (await dadCounts()).tasks === beforeBlocked.tasks &&
      (await one(core`SELECT status FROM care_plan_versions WHERE id = ${v.id}::uuid`)).status ===
        'approved',
  );
  const blocked = await auditRows(dadId, 'red_flag_blocked');
  check(
    'care_team_audit red_flag_blocked: operation care_plan_approve, open_flag_ids lists the flag',
    blocked.length === 1 &&
      blocked[0]?.metadata?.operation === 'care_plan_approve' &&
      blocked[0]?.metadata?.open_flag_ids?.[0] === flag.id,
    blocked,
  );
  check(
    'PHI audit records the 409 on approve (success false)',
    (await phiCore(dadId, 'care_plan.access')).some(
      (x) =>
        x.status_code === 409 &&
        x.success === false &&
        x.path === approveUrl(dadId, d.care_plan_id),
    ),
  );
  r = await http('GET', plansUrl(dadId), A.token);
  check(
    'the owner still sees version 1 only',
    r.body?.data?.[0]?.versions?.length === 1 && r.body.data[0].versions[0].version === 1,
    r.body,
  );
  r = await http('POST', confirmUrl(dadId), P1.token, {
    state: 'restore',
    reason: 'Not allowed under a flag.',
  });
  check(
    'optimise -> restore under an open flag is refused too -> 409 CLINICAL_REVIEW_REQUIRED',
    r.status === 409 && r.body?.error?.code === 'CLINICAL_REVIEW_REQUIRED',
    r.body,
  );
  check('  and the stage did not move', (await stateRow()).current_state === 'optimise');

  // ── 14. Step back to Reverse under the flag (docs/23) ──────────────────────────
  section('14. the lead steps back optimise -> reverse under the open flag');
  const tPre = (await dadCounts()).transitions;
  r = await http('POST', confirmUrl(dadId), P3.token, { state: 'reverse', reason: 'member tries' });
  check('step back: a non-lead member -> 403', r.status === 403, r.body);
  r = await http('POST', confirmUrl(dadId), A.token, { state: 'reverse', reason: 'owner tries' });
  check('step back: the account holder -> 403', r.status === 403, r.body);
  r = await http('POST', confirmUrl(dadId), P1.token, {
    state: 'reverse',
    reason: 'Acute deterioration; stepping straight back to Reverse.',
  });
  check(
    'step back: the lead -> 200 optimise -> reverse',
    r.status === 200 &&
      r.body?.data?.rroState?.current_state === 'reverse' &&
      r.body?.data?.stateChanged === true,
    r.body,
  );
  const tsb = await one(
    core`SELECT * FROM rro_transition WHERE id = ${r.body?.data?.transitionId}::uuid`,
  );
  check(
    'rro_transition: optimise -> reverse, clinician, reason names the flag, metadata red_flag_step_back + flag ids',
    tsb?.from_state === 'optimise' &&
      tsb?.to_state === 'reverse' &&
      tsb?.source === 'clinician' &&
      tsb?.reason ===
        `Open red flag ${flag.id}: Acute deterioration; stepping straight back to Reverse.` &&
      tsb?.metadata?.red_flag_step_back === true &&
      Bun.deepEquals(tsb?.metadata?.red_flag_ids, [flag.id]),
    tsb,
  );
  const sb = await auditRows(dadId, 'red_flag_step_back');
  check(
    'care_team_audit red_flag_step_back: lead, transition id, flag ids, from optimise to reverse, note',
    sb.length === 1 &&
      sb[0]?.actor_user_id === p1UserId &&
      sb[0]?.metadata?.transition_id === tsb.id &&
      Bun.deepEquals(sb[0]?.metadata?.red_flag_ids, [flag.id]) &&
      sb[0]?.metadata?.from === 'optimise' &&
      sb[0]?.metadata?.to === 'reverse' &&
      sb[0]?.metadata?.note === 'Acute deterioration; stepping straight back to Reverse.',
    sb,
  );
  check(
    'exactly one new transition; the flag stays OPEN and the review stays required',
    (await dadCounts()).transitions === tPre + 1 &&
      (await one(core`SELECT status FROM profile_red_flags WHERE id = ${flag.id}::uuid`)).status ===
        'open' &&
      (await stateRow()).review_required === true,
  );
  r = await http('POST', approveUrl(dadId, d.care_plan_id), P1.token);
  check(
    'approve v2 is STILL refused after the step back (the flag is open) -> 409 CLINICAL_REVIEW_REQUIRED',
    r.status === 409 && r.body?.error?.code === 'CLINICAL_REVIEW_REQUIRED',
    r.body,
  );
  const blocked3 = await auditRows(dadId, 'red_flag_blocked');
  check(
    '  red_flag_blocked now has 3 rows: approve, the refused stage confirm, and this approve',
    blocked3.length === 3 &&
      blocked3.filter((x) => x.metadata?.operation === 'care_plan_approve').length === 2 &&
      blocked3.every((x) => x.metadata?.open_flag_ids?.[0] === flag.id),
    blocked3.map((x) => x.metadata),
  );

  // ── 15. Clear the flag, then approve ───────────────────────────────────────────
  section('15. only the lead clears the flag; then v2 approves');
  const clearUrl = `${flagsUrl(dadId)}/${flag.id}/clear`;
  const clearBody = { note: 'Seen in clinic; BP 128/80 on a repeat reading, medication adjusted.' };
  r = await http('POST', clearUrl, null, clearBody);
  check('clear: no token -> 401', r.status === 401, r.body);
  r = await http('POST', clearUrl, A.token, clearBody);
  check('clear: the account holder -> 403', r.status === 403, r.body);
  r = await http('POST', clearUrl, P3.token, clearBody);
  check('clear: a non-lead member -> 403', r.status === 403, r.body);
  r = await http('POST', clearUrl, admin.token, clearBody);
  check('clear: admin -> 403', r.status === 403, r.body);
  r = await http('POST', clearUrl, P2.token, clearBody);
  check('clear: provider with no seat -> 404', r.status === 404, r.body);
  r = await http('POST', clearUrl, P1.token, {});
  check('clear: missing note -> 400', r.status === 400, r.body);
  r = await http('POST', `${flagsUrl(selfB)}/${flag.id}/clear`, P1.token, clearBody);
  check("clear: the flag under another profile's path -> 404", r.status === 404, r.body);
  r = await http('POST', clearUrl, P1.token, clearBody);
  check(
    'clear: the lead -> 200 cleared',
    r.status === 200 && r.body?.data?.status === 'cleared',
    r.body,
  );
  const [cRow] = await core`SELECT * FROM profile_red_flags WHERE id = ${flag.id}::uuid`;
  check(
    'profile_red_flags: cleared by the lead with time and note; raise fields unchanged',
    cRow?.status === 'cleared' &&
      cRow?.cleared_by_auth_id === P1.account.credentialId &&
      Boolean(cRow?.cleared_at) &&
      cRow?.clear_note === clearBody.note &&
      cRow?.raised_by_auth_id === P1.account.credentialId &&
      cRow?.note === flagBody.note,
    cRow,
  );
  const clrAud = await auditRows(dadId, 'red_flag_cleared');
  check(
    'care_team_audit red_flag_cleared: one row by the lead, nothing left open',
    clrAud.length === 1 &&
      clrAud[0]?.actor_user_id === p1UserId &&
      clrAud[0]?.metadata?.remaining_open === 0 &&
      clrAud[0]?.metadata?.flag_id === flag.id,
    clrAud,
  );
  r = await http('POST', clearUrl, P1.token, clearBody);
  check(
    'clear again -> 409 RED_FLAG_ALREADY_CLEARED',
    r.status === 409 && r.body?.error?.code === 'RED_FLAG_ALREADY_CLEARED',
    r.body,
  );
  check('rro_state: review no longer required', (await stateRow()).review_required === false);
  r = await http('GET', `/profiles/${dadId}/rro-state`, A.token);
  check(
    'the owner sees open_red_flag_count 0',
    r.body?.data?.review_required === false && r.body?.data?.open_red_flag_count === 0,
    r.body,
  );

  r = await http('POST', approveUrl(dadId, d.care_plan_id), P1.token);
  check('approve v2 after the flag is cleared -> 200', r.status === 200, r.body);
  const [a1] =
    await core`SELECT status, approved_by, approved_at FROM care_plan_versions WHERE id = ${v.id}::uuid`;
  const [a2] =
    await core`SELECT status, approved_by, approved_at FROM care_plan_versions WHERE id = ${v2.id}::uuid`;
  const [aP] =
    await core`SELECT status, current_version FROM care_plans WHERE id = ${d.care_plan_id}::uuid`;
  check(
    'v1 superseded, v2 approved by the lead, plan active at current_version 2',
    a1?.status === 'superseded' &&
      a2?.status === 'approved' &&
      a2?.approved_by === p1UserId &&
      Boolean(a2?.approved_at) &&
      aP?.status === 'active' &&
      aP?.current_version === 2,
    { a1, a2, aP },
  );
  const v2Tasks =
    await core`SELECT item_key, status, plan_version_id FROM care_plan_task WHERE care_plan_id = ${d.care_plan_id}::uuid AND plan_version_id = ${v2.id}::uuid`;
  check(
    'tasks for v2 materialised one per approved item (no placeholder)',
    Bun.deepEquals(
      v2Tasks.map((t) => t.item_key as string).sort(),
      v2Items
        .filter((i) => i.item_key !== 'general_urgent_care_clinician_line')
        .map((i) => i.item_key as string)
        .sort(),
    ) &&
      !v2Tasks.some((t) => t.item_key === 'general_urgent_care_clinician_line') &&
      v2Tasks.every((t) => t.status === 'active'),
    v2Tasks,
  );
  check(
    'care_team_audit: two care_plan_approved rows in total',
    (await auditRows(dadId, 'care_plan_approved')).length === 2,
  );
  r = await http('GET', plansUrl(dadId), A.token);
  const ownerVersions = r.body?.data?.[0]?.versions as Json[];
  check(
    'owner now sees the approved v2 (and only approved content, no draft, no provenance)',
    r.status === 200 &&
      ownerVersions?.some(
        (x) => x.version === 2 && x.status === 'approved' && Bun.deepEquals(x.items, v2Items),
      ) &&
      ownerVersions.every(
        (x) => x.status === 'approved' && !('generation' in x) && !('created_by' in x),
      ),
    r.body,
  );

  // ── 16. Revoked tokens and inactive profile across the chain ───────────────────
  section('16. revoked tokens (real logout) and the inactive profile');
  await expectRevoked(A, 'GET', plansUrl(dadId));
  await expectRevoked(A, 'POST', `/profiles/${dadId}/rro/domain-classification`, undefined, AIB);
  await expectRevoked(P1.account, 'POST', approveUrl(dadId, d.care_plan_id));
  await expectRevoked(P1.account, 'POST', confirmUrl(dadId), { state: 'reverse', reason: 'x' });
  r = await http('GET', plansUrl(goneId), A.token);
  check('inactive profile: owner care plans -> 404', r.status === 404, r.body);
  r = await http('GET', flagsUrl(goneId), P1.token);
  check('inactive profile: lead red flags -> 404', r.status === 404, r.body);
  r = await ai$('POST', `/profiles/${goneId}/rro/domain-classification`, A.token);
  check('inactive profile: classification -> 404', r.status === 404, r.body);

  // ── 17. Invariants ─────────────────────────────────────────────────────────────
  section('17. invariants');
  const finalAudit =
    await core`SELECT action, count(*)::int AS n FROM care_team_audit WHERE profile_id = ${dadId}::uuid AND action NOT IN ('added','consented') GROUP BY action ORDER BY action`;
  const got = Object.fromEntries(finalAudit.map((x) => [x.action as string, x.n as number]));
  check(
    'care_team_audit for dad holds exactly the expected actions and counts (no stray rows)',
    Bun.deepEquals(got, {
      care_plan_approved: 2,
      care_plan_draft_generated: 2,
      red_flag_blocked: 3,
      red_flag_cleared: 1,
      red_flag_raised: 1,
      red_flag_step_back: 1,
      transition_override: 2,
    }),
    got,
  );
  check(
    'bystander profiles (the stranger self profile and the inactive profile) gained no plan, task, flag, transition, audit, document, classification or draft log',
    Bun.deepEquals(await footprint(), bystanderBefore),
  );
  check(
    'every drafts-log row of this run is a rules row linked to a version; no fallback',
    (await n(
      ai`SELECT count(*)::int AS n FROM care_plan_drafts_log WHERE profile_id = ${dadId}::uuid AND (provider <> 'rules' OR plan_version_id IS NULL OR fallback_from IS NOT NULL)`,
    )) === 0,
  );
  const usageEnd =
    await ai`SELECT provider, cost_usd FROM ai_usage WHERE profile_id = ${dadId}::uuid OR document_id = ${reportId}::uuid`;
  check(
    'nothing billed in this run: no ai_usage row with a non-zero cost or a paid provider',
    usageEnd.every(
      (u) => u.provider !== 'bedrock' && u.provider !== 'textract' && Number(u.cost_usd ?? 0) === 0,
    ),
    usageEnd,
  );
  check(
    'exactly two plans-versions exist for dad (v1 superseded, v2 approved), one plan',
    (await dadCounts()).versions === 2 && (await dadCounts()).plans === 1,
  );
} catch (e) {
  console.error(e);
  check('the suite ran to the end without throwing', false, String(e));
} finally {
  const pids = profileIds.filter(Boolean);
  if (pids.length) {
    await ai`DELETE FROM rro_classifications WHERE profile_id = ANY(${pids}::uuid[])`.catch(
      () => {},
    );
    await ai`DELETE FROM report_sections WHERE profile_id = ANY(${pids}::uuid[])`.catch(() => {});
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
